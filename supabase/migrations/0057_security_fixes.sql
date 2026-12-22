-- ============================================================================
-- 0057_security_fixes.sql — 安全与权限收口：公开 Issue 脱敏、下线遗留快照写 RPC、口令盐边界防护
-- 日期：2026-12-21
--
-- 修复项：
--   1. bsync_feedback_issue_payload（0054/0055）：
--      0055 将反馈同步目标从私有仓库改为公开开源仓库 catnuko/bookmark-sync，
--      但载荷函数仍拼入提交者 auth.users.email 与明文 contact_email，导致用户
--      邮箱随公开 GitHub Issue 泄露。本迁移移除公开载荷中的邮箱明文，仅保留
--      反馈 ID 与布尔标记「已留回信邮箱: 是/否」（完整邮箱仅在管理后台经
--      admin_list_feedback 鉴权查看）。
--   2. 下线 0017 遗留的 public.bsync_snapshot_push：
--      v2 快照落库已统一由 bsync_op_maybe_gc（0018/0024/0032，带限流与用量回写）
--      接管，旧 bsync_snapshot_push 无客户端调用且缺少 0032 限流与字节配额检查，
--      存在越权无限刷快照绕过配额面，显式 DROP。
--   3. 加固 public.bsync_set_e2ee_salt：
--      补齐 auth.uid() 非空校验、长度上限（16..128 字符，防超大字符串塞爆
--      bsync_profiles）以及首设不可覆盖保护（已有非空盐时保留原值，防并发首设
--      竞争或异常客户端冲掉既有云端盐；后台重置置 NULL 后仍可重新首设），并显式
--      收回 public/anon 的 EXECUTE 权限。
--
-- 幂等性：CREATE OR REPLACE / DROP FUNCTION IF EXISTS / REVOKE + GRANT，可安全重放。
-- ============================================================================

-- ---------- 1) 公开 GitHub Issue 载荷脱敏（不暴露账号邮箱与回信邮箱明文） ----------
create or replace function public.bsync_feedback_issue_payload(f public.bsync_feedback)
returns jsonb
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'title', '[' || f.kind || '] '
      || left(regexp_replace(f.body, E'[\r\n]+', ' ', 'g'), 60),
    'body', concat_ws(E'\n',
      '## 反馈内容',
      '',
      f.body,
      '',
      '## 环境',
      '- 反馈编号: #' || coalesce(f.id::text, '未知'),
      '- 类型: ' || f.kind,
      '- 插件版本: ' || coalesce(nullif(f.app_version, ''), '未知'),
      '- 平台: ' || coalesce(nullif(f.platform, ''), '未知'),
      '- 语言: ' || coalesce(nullif(f.locale, ''), '未知'),
      '- 最近错误阶段: ' || coalesce(nullif(f.last_error_phase, ''), '无'),
      '- 已留回信邮箱: ' || case
          when nullif(btrim(coalesce(f.contact_email, '')), '') is not null
            then '是（仅管理后台可见）'
          else '否'
        end,
      '- 提交时间: '
        || to_char(f.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
    ),
    'labels', jsonb_build_array(f.kind)
  );
$$;

comment on function public.bsync_feedback_issue_payload(public.bsync_feedback) is
'构造公开仓库 GitHub issue 请求载荷（0057 脱敏版）：仅含反馈正文 + 0045 白名单元数据 + 是否留有回信邮箱布尔标记，绝不包含 auth.users.email 或 contact_email 明文（邮箱仅在管理后台查看）。';

revoke all on function public.bsync_feedback_issue_payload(public.bsync_feedback)
  from public, anon, authenticated;

-- ---------- 2) 下线 0014/0017 遗留的未限流无配额快照直推 RPC ----------
drop function if exists public.bsync_snapshot_push(uuid, bigint, jsonb);
drop function if exists public.bsync_snapshot_push(jsonb, bigint, text, text, uuid);
drop function if exists public.bsync_snapshot_push(jsonb, bigint, text, text);

-- ---------- 3) 加固 E2EE 口令盐读写 RPC ----------
create or replace function public.bsync_set_e2ee_salt(p_salt text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_salt is null or length(p_salt) < 16 or length(p_salt) > 128 then
    raise exception 'invalid e2ee salt';
  end if;
  insert into public.bsync_profiles (user_id, e2ee_salt)
  values (v_uid, p_salt)
  on conflict (user_id) do update
    set e2ee_salt = coalesce(nullif(public.bsync_profiles.e2ee_salt, ''), excluded.e2ee_salt);
end;
$$;

comment on function public.bsync_set_e2ee_salt(text) is
'写入当前用户的口令派生盐（0057 加固：要求已登录、长度 16..128 字符，且已有非空盐时不覆盖以防多端首设竞争冲掉盐；管理员重置置空后可重设）。';

revoke all on function public.bsync_get_e2ee_salt() from public, anon;
grant execute on function public.bsync_get_e2ee_salt() to authenticated;

revoke all on function public.bsync_set_e2ee_salt(text) from public, anon;
grant execute on function public.bsync_set_e2ee_salt(text) to authenticated;
