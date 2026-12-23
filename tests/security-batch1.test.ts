import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import viteConfigFactory, { resolveDevCreds } from '../vite.config.js';

const ROOT = resolve(import.meta.dirname, '..');

describe('Batch 1 安全与止血回归', () => {
  describe('vite.config.js 开发凭据门控', () => {
    it('production build（vite build / pnpm package）绝不注入 .dev-creds.json', () => {
      expect(resolveDevCreds({ command: 'build', mode: 'production', env: {} })).toEqual({});
      const cfg =
        typeof viteConfigFactory === 'function'
          ? viteConfigFactory({
              command: 'build',
              mode: 'production',
              isSsrBuild: false,
              isPreview: false,
            })
          : viteConfigFactory;
      expect(cfg.define?.__DEV_CREDS__).toBe('{}');
    });

    it('CI 环境下即使 development 模式也不注入 .dev-creds.json', () => {
      expect(
        resolveDevCreds({ command: 'serve', mode: 'development', env: { CI: 'true' } }),
      ).toEqual({});
    });
  });

  describe('0057_security_fixes.sql 迁移安全契约', () => {
    const sql = readFileSync(resolve(ROOT, 'supabase/migrations/0057_security_fixes.sql'), 'utf8');

    it('公开 GitHub Issue 载荷函数不再读取 auth.users 邮箱或拼接 contact_email 明文', () => {
      // 提取 bsync_feedback_issue_payload 函数定义体（到第一个 $$; 结束）
      const fnBody =
        sql
          .split('create or replace function public.bsync_feedback_issue_payload')[1]
          ?.split('$$;')[0] ?? '';
      expect(fnBody).not.toContain('auth.users');
      expect(fnBody).not.toMatch(/\|\|\s*coalesce\(f\.contact_email/);
      expect(fnBody).toContain('已留回信邮箱');
      expect(sql).toMatch(
        /revoke all on function public\.bsync_feedback_issue_payload\(public\.bsync_feedback\)\s+from public, anon, authenticated;/i,
      );
    });

    it('显式下线遗留越权 RPC bsync_snapshot_push', () => {
      expect(sql).toMatch(
        /drop function if exists public\.bsync_snapshot_push\(uuid,\s*bigint,\s*jsonb\);/i,
      );
    });

    it('bsync_set_e2ee_salt 校验登录态、长度上限 16..128 且具备首设不可覆盖保护', () => {
      expect(sql).toMatch(/v_uid is null/i);
      expect(sql).toMatch(/length\(p_salt\)\s*<\s*16\s+or\s+length\(p_salt\)\s*>\s*128/i);
      expect(sql).toMatch(
        /coalesce\(nullif\(public\.bsync_profiles\.e2ee_salt,\s*''\),\s*excluded\.e2ee_salt\)/i,
      );
      expect(sql).toMatch(
        /revoke all on function public\.bsync_set_e2ee_salt\(text\) from public, anon;/i,
      );
    });
  });
});
