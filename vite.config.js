import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';

/**
 * 本地开发凭据注入（**仅开发模式生效**）。
 *
 * 真值放在仓库根的 `.dev-creds.json`（已 gitignore，见 .gitignore）：
 *   { "email": "...", "password": "...", "passphrase": "..." }
 *
 * ★ 安全门控：只有 `vite`（`command === 'serve'`）或显式 `--mode development`
 * 且非 CI 环境时才读取 `.dev-creds.json`。常规 `vite build` / `pnpm package`
 * 默认 `mode === 'production'`，一律注入空对象 `{}`，杜绝在开发者本机打包分发时
 * 把 `.dev-creds.json` 明文编译进 `extension/` 或 `dist/*.zip`。
 */
export function resolveDevCreds({ command = '', mode = '', env = process.env } = {}) {
  const allowDevCreds = (command === 'serve' || mode === 'development') && !env.CI;
  if (!allowDevCreds) return {};
  const f = resolve(import.meta.dirname, '.dev-creds.json');
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8'));
    return {
      email: String(raw.email ?? ''),
      password: String(raw.password ?? ''),
      passphrase: String(raw.passphrase ?? ''),
    };
  } catch (e) {
    console.warn('[vite] .dev-creds.json 解析失败，本次构建不注入凭据：', e.message);
    return {};
  }
}

// 多入口构建：options（选项页，Vue 3）+ background（MV3 service worker）
// 产物输出到 extension/，manifest.json 由 public/ 一并拷贝。
export default defineConfig(({ command, mode }) => ({
  base: './',
  plugins: [vue(), tailwindcss()],
  define: {
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
    __DEV_CREDS__: JSON.stringify(resolveDevCreds({ command, mode })),
  },
  server: {
    sourcemap: true,
  },
  build: {
    outDir: 'extension',
    emptyOutDir: true,
    // 显式关闭生产 sourcemap：防止 .map 随扩展 zip 分发泄露源码。
    // （release.yml 的 CI 同样跑 vite build，这里一处关掉即同时覆盖本地和 CI。）
    sourcemap: false,
    rollupOptions: {
      input: {
        options: resolve(import.meta.dirname, 'options.html'),
        popup: resolve(import.meta.dirname, 'popup.html'),
        background: resolve(import.meta.dirname, 'src/background.ts'),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
}));
