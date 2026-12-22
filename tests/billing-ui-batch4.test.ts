import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

const h = vi.hoisted(() => ({
  getSession: vi.fn(),
  signOut: vi.fn(),
  rpc: vi.fn(),
  fromSelect: vi.fn(),
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('../src/lib/supabase.js', () => ({
  supabase: {
    auth: { getSession: h.getSession, signOut: h.signOut },
    rpc: h.rpc,
    from: () => ({
      select: () => ({
        eq: (_col: string, val: string) => ({
          order: async () => h.fromSelect(val),
        }),
        order: async () => h.fromSelect(undefined),
      }),
    }),
  },
}));
vi.mock('../src/lib/ext.js', () => ({
  api: {
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      },
    },
    runtime: { sendMessage: vi.fn(async () => ({})), onMessage: { addListener: vi.fn() } },
    tabs: { create: vi.fn() },
    alarms: { create: vi.fn(), clear: vi.fn() },
  },
}));
vi.mock('vue-sonner', () => ({ toast: h.toast }));

import { listDevices } from '../src/sync.js';
import { state, quotaBtn, deviceCountForSpace, deviceSpaceName } from '../src/store.js';

describe('Batch 4 计费闭环、迁移 0058 与设备/档位 UI 一致性回归', () => {
  beforeEach(() => {
    h.fromSelect.mockReset();
    state.profile = null;
    state.spaces = [];
    state.devices = [];
  });

  it('listDevices 映射 last_space_id，且不传参时支持跨空间统计每空间设备数与空间名', async () => {
    h.fromSelect.mockResolvedValue({
      data: [
        {
          id: 'dev-1',
          space_id: 'sp-work',
          name: 'Chrome · macOS',
          last_seen_at: '2026-12-21T00:00:00Z',
        },
        {
          id: 'dev-2',
          space_id: 'sp-home',
          name: 'Firefox · macOS',
          last_seen_at: '2026-12-21T01:00:00Z',
        },
        {
          id: 'dev-3',
          space_id: 'sp-work',
          name: 'Edge · Windows',
          last_seen_at: '2026-12-21T02:00:00Z',
        },
      ],
      error: null,
    });
    const devs = await listDevices();
    expect(devs.length).toBe(3);
    expect(devs[0].last_space_id).toBe('sp-work');

    state.spaces = [
      { id: 'sp-work', name: '工作空间' },
      { id: 'sp-home', name: '个人空间' },
    ];
    state.devices = devs;
    expect(deviceCountForSpace('sp-work')).toBe(2);
    expect(deviceCountForSpace('sp-home')).toBe(1);
    expect(deviceSpaceName(devs[1])).toBe('个人空间');
  });

  it('quotaBtn：手工授予 Pro / Lifetime（has_subscription=false）隐藏无效门户按钮，手工 Plus 仍可升级', () => {
    state.profile = { plan: 'free', has_subscription: false };
    expect(quotaBtn.value).toBe('upgrade');

    state.profile = { plan: 'plus', plan_source: 'manual', has_subscription: false };
    expect(quotaBtn.value).toBe('upgrade');

    state.profile = { plan: 'pro', plan_source: 'manual', has_subscription: false };
    expect(quotaBtn.value).toBe('none');

    state.profile = { plan: 'lifetime', plan_source: 'manual', has_subscription: false };
    expect(quotaBtn.value).toBe('none');

    state.profile = { plan: 'pro', plan_source: 'auto', has_subscription: true };
    expect(quotaBtn.value).toBe('manage');
  });

  it('bsync-creem-webhook 修复契约：消除 unpaid 误判 paid、退款同步更新订阅状态、DB 失败返回 500、保护手工/终身档', () => {
    const src = readFileSync(
      resolve(ROOT, 'supabase/functions/bsync-creem-webhook/index.ts'),
      'utf8',
    );
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '');
    expect(codeOnly).not.toContain("eventType.includes('paid')");
    expect(src).toContain("if (eventType === 'subscription.unpaid') return 'unpaid';");
    expect(src).toContain("status: 'refunded'");
    expect(src).toContain("plan_source: 'auto'");
    expect(src).toContain('cancelPreviousCreemSubscription');
    expect(src).toMatch(/return json\(\{\s*error:\s*'profile_update_failed'\s*\},\s*500\)/);
    expect(src).toMatch(/return json\(\{\s*error:\s*'refund_downgrade_failed'\s*\},\s*500\)/);
  });

  it('0058_billing_and_profile_fixes.sql 修复契约：lifetime 免到期日、free 复位 auto、bsync_get_profile 返回 has_subscription', () => {
    const sql = readFileSync(
      resolve(ROOT, 'supabase/migrations/0058_billing_and_profile_fixes.sql'),
      'utf8',
    );
    expect(sql).toContain("'has_subscription', v_has_sub");
    expect(sql).toMatch(/elsif p_plan = 'lifetime' then/i);
    expect(sql).toMatch(/if p_plan = 'free' then[\s\S]*?v_src := 'auto';/i);
  });
});
