// ============================================================
// bsync-creem-webhook — Creem 支付事件回调（订阅开通/续费/取消/退款的唯一写路径）
//
// 鉴权：verify_jwt=false（部署时 --no-verify-jwt），靠验签：
//   creem-signature = HMAC-SHA256(rawBody, CREEM_WEBHOOK_SECRET) 的 hex
// ============================================================

import { createClient } from 'npm:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SERVICE_ROLE_KEY')!;
const CREEM_WEBHOOK_SECRET = Deno.env.get('CREEM_WEBHOOK_SECRET') || '';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API_BASE =
  Deno.env.get('CREEM_API_BASE') ||
  (CREEM_API_KEY.startsWith('creem_test_') ? 'https://test-api.creem.io' : 'https://api.creem.io');

const PLAN_QUOTA_BYTES: Record<string, number> = {
  free: 5 * 1024 * 1024,
  plus: 20 * 1024 * 1024,
  pro: 500 * 1024 * 1024,
};

const PRODUCT_PLUS_ID = Deno.env.get('CREEM_PRODUCT_PLUS') || '';
const PRODUCT_PRO_ID = Deno.env.get('CREEM_PRODUCT_PRO') || '';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** HMAC-SHA256 hex（Web Crypto，Deno 原生支持） */
async function verifySignature(rawBody: string, signature: string): Promise<boolean> {
  if (!CREEM_WEBHOOK_SECRET || !signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(CREEM_WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  return diff === 0;
}

interface CreemSubscriptionObject {
  id: string;
  status?: string;
  customer?: { id?: string } | string;
  metadata?: Record<string, unknown>;
  current_period_end_date?: string;
  current_period_start_date?: string;
  canceled_at?: string;
  items?: Array<{ product_id?: string }>;
  product?: { id?: string } | string;
}

interface CreemEvent {
  id?: string;
  eventType?: string;
  object?: Record<string, unknown>;
}

function customerIdOf(obj: Record<string, unknown>): string | undefined {
  const c = obj.customer;
  if (typeof c === 'string') return c;
  if (c && typeof c === 'object') return (c as { id?: string }).id;
  return undefined;
}

function customerEmailOf(obj: Record<string, unknown>): string | undefined {
  const pick = (c: unknown): string | undefined => {
    if (c && typeof c === 'object') {
      const e = (c as { email?: unknown }).email;
      if (typeof e === 'string' && e.includes('@')) return e.trim().toLowerCase();
    }
    return undefined;
  };
  return (
    pick(obj.customer) ||
    pick((obj.transaction as Record<string, unknown> | undefined)?.customer) ||
    pick((obj.subscription as Record<string, unknown> | undefined)?.customer)
  );
}

function productIdOf(obj: Record<string, unknown>): string | undefined {
  const p = obj.product;
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') return (p as { id?: string }).id;
  const items = obj.items as Array<{ product_id?: string }> | undefined;
  return items?.[0]?.product_id;
}

function subscriptionIdOf(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.id === 'string' && obj.id.startsWith('sub_')) return obj.id;
  const sub = obj.subscription;
  if (typeof sub === 'string' && sub.startsWith('sub_')) return sub;
  if (sub && typeof sub === 'object') {
    const id = (sub as { id?: string }).id;
    if (typeof id === 'string' && id.startsWith('sub_')) return id;
  }
  const tx = obj.transaction;
  if (tx && typeof tx === 'object') {
    const s = (tx as { subscription?: unknown }).subscription;
    if (typeof s === 'string' && s.startsWith('sub_')) return s;
  }
  return undefined;
}

function orderIdOf(obj: Record<string, unknown>): string | null {
  const tx = obj.transaction;
  if (tx && typeof tx === 'object') {
    const o = (tx as { order?: unknown }).order;
    if (typeof o === 'string') return o;
    if (o && typeof o === 'object') return (o as { id?: string }).id ?? null;
  }
  const o = obj.order;
  if (typeof o === 'string') return o;
  if (o && typeof o === 'object') return (o as { id?: string }).id ?? null;
  return null;
}

/** 精确判定订单状态（严禁用 eventType.includes('paid') —— 会把 'subscription.unpaid' 误判为 'paid'！） */
function orderStatusForEvent(eventType: string): 'paid' | 'unpaid' | 'pending' {
  if (eventType === 'checkout.completed' || eventType === 'subscription.paid') return 'paid';
  if (eventType === 'subscription.unpaid') return 'unpaid';
  return 'pending';
}

function orderAmountOf(obj: Record<string, unknown>): {
  amount_cents: number | null;
  currency: string | null;
} {
  const order =
    obj.order && typeof obj.order === 'object' ? (obj.order as Record<string, unknown>) : null;
  const tx =
    obj.transaction && typeof obj.transaction === 'object'
      ? (obj.transaction as Record<string, unknown>)
      : null;
  const rawAmt = order?.amount ?? tx?.amount ?? obj.amount;
  const rawCur = order?.currency ?? tx?.currency ?? obj.currency;
  const amount_cents =
    typeof rawAmt === 'number' && Number.isFinite(rawAmt) ? Math.round(rawAmt) : null;
  const currency = typeof rawCur === 'string' && rawCur.trim() ? rawCur.trim().toUpperCase() : null;
  return { amount_cents, currency };
}

/** 升级新订阅时最佳努力取消同一用户的旧 Creem 订阅，防止 Plus + Pro 双重自动续费扣款。 */
async function cancelPreviousCreemSubscription(oldSubId: string): Promise<void> {
  if (!CREEM_API_KEY || !oldSubId) return;
  try {
    const res = await fetch(
      `${CREEM_API_BASE}/v1/subscriptions/${encodeURIComponent(oldSubId)}/cancel`,
      {
        method: 'POST',
        headers: {
          'x-api-key': CREEM_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) {
      console.warn(
        `creem-webhook: cancel old subscription ${oldSubId} returned HTTP ${res.status}`,
      );
    } else {
      console.log(`creem-webhook: canceled replaced subscription ${oldSubId}`);
    }
  } catch (e) {
    console.warn(`creem-webhook: cancel old subscription ${oldSubId} failed:`, e);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  const rawBody = await req.text();
  const signature = req.headers.get('creem-signature') || '';
  const valid = await verifySignature(rawBody, signature);
  if (!valid) {
    console.error('creem-webhook: invalid signature');
    return json({ error: 'invalid_signature' }, 401);
  }

  let event: CreemEvent;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  const eventType = event.eventType || 'unknown';
  const obj = (event.object || {}) as Record<string, unknown>;
  const sb = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  try {
    const nestedSub =
      obj.subscription && typeof obj.subscription === 'object'
        ? (obj.subscription as Record<string, unknown>)
        : undefined;
    const metadata = ((obj.metadata ?? nestedSub?.metadata) || {}) as Record<string, unknown>;
    let userId = typeof metadata.user_id === 'string' ? metadata.user_id : undefined;
    let plan = typeof metadata.plan === 'string' ? metadata.plan.toLowerCase() : undefined;
    const subscriptionId = subscriptionIdOf(obj);
    const orderId = orderIdOf(obj);

    if (!userId && subscriptionId) {
      const { data } = await sb
        .from('bsync_subscriptions')
        .select('user_id, plan')
        .eq('creem_subscription_id', subscriptionId)
        .maybeSingle();
      if (data) {
        userId = data.user_id;
        plan = plan || data.plan;
      }
    }

    if (!userId && orderId) {
      const { data: ordRow } = await sb
        .from('bsync_orders')
        .select('user_id, plan')
        .eq('creem_order_id', orderId)
        .limit(1)
        .maybeSingle();
      if (ordRow?.user_id) {
        userId = ordRow.user_id;
        plan = plan || ordRow.plan;
      }
    }

    let resolvedBy = userId ? 'metadata' : undefined;
    if (!userId) {
      const email = customerEmailOf(obj);
      if (email) {
        const { data: found, error: authErr } = await sb.auth.admin.getUserByEmail(email);
        if (authErr) {
          console.warn(`creem-webhook: getUserByEmail failed (${eventType})`, authErr.message);
        } else if (found?.user?.id) {
          userId = found.user.id;
          resolvedBy = 'email';
          console.warn(
            `creem-webhook: ${eventType} resolved user by email fallback ` +
              `(${email.slice(0, 3)}***@${email.split('@')[1] || '?'})`,
          );
        }
      }
    }

    if (userId && !plan) {
      const pid = productIdOf(obj);
      if (pid && pid === PRODUCT_PLUS_ID) plan = 'plus';
      else if (pid && pid === PRODUCT_PRO_ID) plan = 'pro';
    }

    if (!userId) {
      console.warn(
        `creem-webhook: ${eventType} cannot resolve user_id`,
        JSON.stringify({ email: customerEmailOf(obj), obj }).slice(0, 500),
      );
      return json({ ok: true, skipped: 'no_user' });
    }
    const customerId = customerIdOf(obj);

    // 读取当前档案与订阅状态（用于保护 lifetime / manual 档位并检测跨档升级）
    const [{ data: existingProfile }, { data: existingSub }] = await Promise.all([
      sb
        .from('bsync_profiles')
        .select('plan, quota_bytes, plan_source')
        .eq('user_id', userId)
        .maybeSingle(),
      sb
        .from('bsync_subscriptions')
        .select('creem_subscription_id, plan, status')
        .eq('user_id', userId)
        .maybeSingle(),
    ]);

    // ---------- 订单流水（幂等防重投重复入账，准确记录金额与 unpaid 状态） ----------
    if (eventType.startsWith('checkout.') || eventType.startsWith('subscription.')) {
      let alreadyRecorded = false;
      if (orderId) {
        const { data: dup } = await sb
          .from('bsync_orders')
          .select('id')
          .eq('creem_order_id', orderId)
          .eq('event_type', eventType)
          .limit(1)
          .maybeSingle();
        alreadyRecorded = !!dup;
      }
      if (!alreadyRecorded) {
        const { amount_cents, currency } = orderAmountOf(obj);
        const { error: ordErr } = await sb.from('bsync_orders').insert({
          user_id: userId,
          plan: plan || existingSub?.plan || 'unknown',
          creem_checkout_id: typeof obj.checkout_id === 'string' ? obj.checkout_id : null,
          creem_order_id: orderId,
          creem_subscription_id: subscriptionId || null,
          creem_customer_id: customerId || null,
          ...(amount_cents !== null ? { amount_cents } : {}),
          ...(currency !== null ? { currency } : {}),
          status: orderStatusForEvent(eventType),
          event_type: eventType,
          payload: obj,
        });
        if (ordErr) {
          console.warn(`creem-webhook: bsync_orders insert warn (${eventType}):`, ordErr.message);
        }
      }
    }

    const isActivePlan = plan === 'plus' || plan === 'pro';

    // ---------- 开通 / 续期 ----------
    if (
      eventType === 'checkout.completed' ||
      eventType === 'subscription.active' ||
      eventType === 'subscription.paid'
    ) {
      if (!isActivePlan) {
        console.warn(`creem-webhook: ${eventType} unknown plan ${plan}`);
        return json({ ok: true, skipped: 'bad_plan' });
      }
      const subObj = obj as CreemSubscriptionObject;
      const isCheckout = eventType === 'checkout.completed';
      const status = isCheckout ? 'active' : subObj.status || 'active';

      // 若用户已有另一条仍在生效的 Creem 订阅（如 Plus 升级到 Pro），先取消旧订阅防双扣
      if (
        subscriptionId &&
        existingSub?.creem_subscription_id &&
        existingSub.creem_subscription_id !== subscriptionId &&
        ['active', 'trialing', 'past_due'].includes(existingSub.status || '')
      ) {
        await cancelPreviousCreemSubscription(existingSub.creem_subscription_id);
      }

      if (subscriptionId) {
        const { error: subErr } = await sb.from('bsync_subscriptions').upsert(
          {
            user_id: userId,
            plan,
            status,
            creem_subscription_id: subscriptionId,
            creem_customer_id: customerId || null,
            ...(isCheckout
              ? {}
              : {
                  current_period_end: subObj.current_period_end_date || null,
                  canceled_at: subObj.canceled_at || null,
                }),
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id' },
        );
        if (subErr) {
          console.error(
            `creem-webhook: subscription upsert failed (${eventType})`,
            JSON.stringify(subErr),
          );
          return json({ error: 'subscription_upsert_failed' }, 500);
        }
      }

      // 终身档（lifetime）不被订阅覆盖降权；其余切回 plan_source='auto' 并清空手工到期时间
      const keepLifetime = existingProfile?.plan === 'lifetime';
      const profilePatch = keepLifetime
        ? { purchased_at: new Date().toISOString() }
        : {
            plan,
            quota_bytes: PLAN_QUOTA_BYTES[plan],
            plan_source: 'auto',
            plan_expires_at: null,
            purchased_at: new Date().toISOString(),
          };
      const { error: profErr } = await sb
        .from('bsync_profiles')
        .update(profilePatch)
        .eq('user_id', userId);
      if (profErr) {
        console.error(
          `creem-webhook: PROFILE UPDATE FAILED (${eventType}, via ${resolvedBy}) ` +
            `user=${userId} plan=${plan}:`,
          JSON.stringify(profErr),
        );
        return json({ error: 'profile_update_failed' }, 500);
      }
      if (resolvedBy === 'email') {
        console.warn(
          `creem-webhook: ORDER ACTIVATED VIA EMAIL FALLBACK (${eventType}) ` +
            `user=${userId} plan=${plan} sub=${subscriptionId || '-'}`,
        );
      }
      return json({ ok: true, resolved_by: resolvedBy || 'metadata' });
    }

    // ---------- 扣款失败重试中：宽限期，暂不停服 ----------
    if (eventType === 'subscription.past_due' || eventType === 'subscription.paused') {
      if (subscriptionId) {
        const { error: subErr } = await sb
          .from('bsync_subscriptions')
          .update({ status: 'past_due', updated_at: new Date().toISOString() })
          .eq('creem_subscription_id', subscriptionId);
        if (subErr) return json({ error: 'subscription_update_failed' }, 500);
      }
      return json({ ok: true });
    }

    // ---------- 取消 / 到期 / 欠费：按账期且仅对当前生效订阅与 auto 档案降级 ----------
    if (
      eventType === 'subscription.canceled' ||
      eventType === 'subscription.scheduled_cancel' ||
      eventType === 'subscription.expired' ||
      eventType === 'subscription.unpaid'
    ) {
      const sub = obj as CreemSubscriptionObject;
      const periodEnd = sub.current_period_end_date || null;
      const stillPaid =
        eventType !== 'subscription.expired' &&
        !!periodEnd &&
        new Date(periodEnd).getTime() > Date.now();

      if (subscriptionId) {
        const { error: subErr } = await sb
          .from('bsync_subscriptions')
          .update({
            status: stillPaid
              ? 'scheduled_cancel'
              : eventType === 'subscription.canceled'
                ? 'canceled'
                : 'expired',
            canceled_at: sub.canceled_at || new Date().toISOString(),
            current_period_end: periodEnd,
            updated_at: new Date().toISOString(),
          })
          .eq('creem_subscription_id', subscriptionId);
        if (subErr) return json({ error: 'subscription_update_failed' }, 500);
      }

      // 仅当：① 本期已结束，② 非手工授予且非终身档，③ 被取消的就是当前记录的这条订阅
      // （防止升级新订阅后，旧订阅的取消/到期回调把新订阅降回 free！）时降级。
      const isReplacedOldSub =
        !!subscriptionId &&
        !!existingSub?.creem_subscription_id &&
        existingSub.creem_subscription_id !== subscriptionId &&
        ['active', 'trialing', 'scheduled_cancel', 'past_due'].includes(existingSub.status || '');
      const isProtectedManual =
        existingProfile?.plan_source === 'manual' || existingProfile?.plan === 'lifetime';

      if (!stillPaid && !isReplacedOldSub && !isProtectedManual) {
        const { error: profErr } = await sb
          .from('bsync_profiles')
          .update({ plan: 'free', quota_bytes: PLAN_QUOTA_BYTES.free })
          .eq('user_id', userId);
        if (profErr) return json({ error: 'profile_downgrade_failed' }, 500);
      }
      return json({ ok: true });
    }

    // ---------- 退款：同步更新订阅状态为 refunded，并在无其他有效订阅且非手工档时立即降级 ----------
    if (eventType === 'refund.created') {
      let refundedSubId = subscriptionId;
      if (orderId) {
        const { data: updatedOrders, error: ordErr } = await sb
          .from('bsync_orders')
          .update({ status: 'refunded' })
          .eq('creem_order_id', orderId)
          .select('creem_subscription_id');
        if (ordErr) return json({ error: 'order_refund_update_failed' }, 500);
        if (!refundedSubId && updatedOrders?.length) {
          refundedSubId =
            (updatedOrders.find((r) => r.creem_subscription_id)?.creem_subscription_id as
              | string
              | undefined) ?? undefined;
        }
      } else {
        console.warn(
          `creem-webhook: refund.created 无订单号，无法按订单号对账`,
          JSON.stringify(obj).slice(0, 500),
        );
      }

      // 关键修复：同步把对应订阅标记为 refunded（否则 bsync_subscriptions 永远停在 active，
      // 官网仍显示已订阅，且当载荷缺 subscriptionId 时会被下面的 otherLive 误算成「另有生效订阅」而漏降级！）
      if (refundedSubId) {
        const { error: subErr } = await sb
          .from('bsync_subscriptions')
          .update({ status: 'refunded', updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('creem_subscription_id', refundedSubId);
        if (subErr) return json({ error: 'subscription_refund_update_failed' }, 500);
      } else {
        const { error: subErr } = await sb
          .from('bsync_subscriptions')
          .update({ status: 'refunded', updated_at: new Date().toISOString() })
          .eq('user_id', userId);
        if (subErr) return json({ error: 'subscription_refund_update_failed' }, 500);
      }

      const { data: stillActive } = await sb
        .from('bsync_subscriptions')
        .select('creem_subscription_id, plan, status')
        .eq('user_id', userId)
        .neq('status', 'refunded')
        .not('creem_subscription_id', 'is', null);
      const otherLive = (stillActive || []).filter((s) =>
        ['active', 'trialing', 'scheduled_cancel', 'past_due'].includes(s.status || ''),
      );

      const isProtectedManual =
        existingProfile?.plan_source === 'manual' || existingProfile?.plan === 'lifetime';

      if (otherLive.length > 0 || isProtectedManual) {
        console.warn(
          `creem-webhook: refund.created 保留现档位 user=${userId} ` +
            `otherLive=${otherLive.length} manual=${isProtectedManual}`,
        );
        return json({ ok: true, downgraded: false });
      }

      const { error: profErr } = await sb
        .from('bsync_profiles')
        .update({ plan: 'free', quota_bytes: PLAN_QUOTA_BYTES.free })
        .eq('user_id', userId);
      if (profErr) {
        console.error(
          `creem-webhook: REFUND DOWNGRADE FAILED user=${userId}:`,
          JSON.stringify(profErr),
        );
        return json({ error: 'refund_downgrade_failed' }, 500);
      }
      console.warn(
        `creem-webhook: refund.created 已降级 free user=${userId}（订单 ${orderId || '无号'}）`,
      );
      return json({ ok: true, downgraded: true });
    }

    return json({ ok: true, ignored: eventType });
  } catch (e) {
    console.error('creem-webhook error:', e);
    return json({ error: 'internal' }, 500);
  }
});
