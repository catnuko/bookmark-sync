-- ============================================================================
-- 0058_billing_and_profile_fixes.sql — 计费与档案一致性修复（手工/终身档位 + 门户订阅标记）
-- 日期：2026-12-21
--
-- 修复项：
--   1. bsync_get_profile（扩展端档案读取）：
--      补回 plan_source、plan_expires_at 与 has_subscription（是否存在非空
--      creem_customer_id 的订阅记录），使扩展端 QuotaCard 能准确区分「Creem 订阅
--      可跳客户门户」与「手工开通 / Lifetime 无 Creem 门户」，消除点击「管理」报
--      404 no_subscription 的问题。
--   2. admin_set_user_plan（0052 修复）：
--      · 改回 free 时将 plan_source 复位为 'auto'（0052 原实现在旧值为 manual 时
--        仍保留 manual，导致账号后续状态异常）；
--      · 允许 p_plan = 'lifetime' 时不传 p_expires_at（终身档本无到期时间，0052
--        一刀切要求非 free 必填 expires_at 导致后台无法授予终身档）。
--   3. bsync_manual_plan_expire_sweep（0052 修复）：
--      手工会员到期自动降回 free 时同步把 plan_source 复位为 'auto'。
--
-- 幂等性：CREATE OR REPLACE + REVOKE / GRANT，可安全重放。
-- ============================================================================

-- ---------- 1) bsync_get_profile 补充 plan_source / plan_expires_at / has_subscription ----------
create or replace function public.bsync_get_profile()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid;
  v_profile public.bsync_profiles;
  v_has_sub boolean := false;
begin
  v_user := auth.uid();
  if v_user is null then
    return null;
  end if;
  select * into v_profile from public.bsync_profiles where user_id = v_user;
  if v_profile.user_id is null then
    insert into public.bsync_profiles (user_id) values (v_user) returning * into v_profile;
  end if;
  select exists(
    select 1 from public.bsync_subscriptions s
     where s.user_id = v_user
       and s.creem_customer_id is not null
       and s.status in ('active', 'trialing', 'scheduled_cancel', 'past_due')
  ) into v_has_sub;
  return jsonb_build_object(
    'user_id', v_profile.user_id,
    'plan', v_profile.plan,
    'quota_bytes', v_profile.quota_bytes,
    'used_bytes', v_profile.used_bytes,
    'purchased_at', v_profile.purchased_at,
    'used_count', v_profile.used_count,
    'plan_source', v_profile.plan_source,
    'plan_expires_at', v_profile.plan_expires_at,
    'has_subscription', v_has_sub
  );
end;
$$;

comment on function public.bsync_get_profile() is
'当前用户资料；含 used_count、plan_source、plan_expires_at 与 has_subscription（0058 起，供前端区分 Creem 门户管理与手工/终身档位）。';

revoke all on function public.bsync_get_profile() from public, anon;
grant execute on function public.bsync_get_profile() to authenticated;

-- ---------- 2) 手工会员到期扫描：降回 free 时复位 plan_source = 'auto' ----------
create or replace function public.bsync_manual_plan_expire_sweep()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_downgraded int := 0;
begin
  update public.bsync_profiles p
     set plan = 'free',
         quota_bytes = 5242880,
         plan_source = 'auto',
         plan_expires_at = null
   where p.plan_source = 'manual'
     and p.plan <> 'free'
     and p.plan_expires_at is not null
     and p.plan_expires_at <= now();

  get diagnostics v_downgraded = row_count;
  return v_downgraded;
end $$;

comment on function public.bsync_manual_plan_expire_sweep() is
'手工授予到期：plan_source=manual 且 plan_expires_at 已过的账号降为 free，并将 plan_source 复位为 auto（0058）。';

revoke all on function public.bsync_manual_plan_expire_sweep() from public, anon, authenticated;

-- ---------- 3) admin_set_user_plan：支持 lifetime 无到期日 + free 复位 auto ----------
create or replace function public.admin_set_user_plan(
  p_user       uuid,
  p_plan       text,
  p_expires_at timestamptz default null
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_old       text;
  v_new_quota bigint;
  v_src       text;
  v_exp       timestamptz;
begin
  perform public.assert_bsync_admin();
  if p_plan not in ('free', 'plus', 'pro', 'lifetime') then
    raise exception 'invalid plan';
  end if;

  select plan into v_old from public.bsync_profiles where user_id = p_user;

  v_new_quota := case p_plan
    when 'free'     then 5242880
    when 'plus'     then 20971520
    when 'pro'      then 524288000
    when 'lifetime' then 524288000
  end;

  if p_plan = 'free' then
    -- 改回 free：结束手工授予，复位 auto 并清空到期时间
    v_src := 'auto';
    v_exp := null;
  elsif p_plan = 'lifetime' then
    -- 终身档允许不设到期日；若显式传入则要求在未来
    if p_expires_at is not null and p_expires_at <= now() then
      raise exception 'expires_at_in_past';
    end if;
    v_src := 'manual';
    v_exp := p_expires_at;
  else
    -- plus / pro 手工授予必须指定未来到期时间
    if p_expires_at is null then
      raise exception 'expires_at_required';
    end if;
    if p_expires_at <= now() then
      raise exception 'expires_at_in_past';
    end if;
    v_src := 'manual';
    v_exp := p_expires_at;
  end if;

  update public.bsync_profiles
     set plan = p_plan,
         quota_bytes = v_new_quota,
         purchased_at = case when p_plan = 'free' then purchased_at else coalesce(purchased_at, now()) end,
         plan_source = v_src,
         plan_expires_at = v_exp
   where user_id = p_user;

  insert into public.bsync_admin_audit_log (admin_id, action, target_user, detail)
  values (auth.uid(), 'set_plan', p_user,
          jsonb_build_object(
            'old', v_old,
            'new', p_plan,
            'quota_bytes', v_new_quota,
            'plan_source', v_src,
            'expires_at', v_exp
          ));
end;
$$;

comment on function public.admin_set_user_plan(uuid, text, timestamptz) is
'后台手动改用户 plan 并对齐 quota_bytes：plus/pro 必填到期时间，lifetime 可无到期时间，free 复位 plan_source=auto（0058）。写审计日志。';

revoke all on function public.admin_set_user_plan(uuid, text, timestamptz) from public, anon;
grant execute on function public.admin_set_user_plan(uuid, text, timestamptz) to authenticated;
