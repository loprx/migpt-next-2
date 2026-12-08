import { defineConfig } from 'tsup';

/**
 * 控制台的构建配置。
 *
 * 刻意**不**复用 `@mi-gpt/config/tsup` 的 `baseConfig`：那份是给 Node 库用的
 * （esm + cjs 双格式、target node16、自动生成 d.ts）。这里是浏览器产物，
 * 每条目一个单文件 + 一份 CSS 就够，不需要 cjs，也不需要类型声明。
 *
 * 三份产物，各自的去处在注释里写清：
 * 1. `console` → `dist/assets/console.{js,css}`，真正的控制台（main.ts）。
 * 2. `preview` → `dist/assets/preview.{js,css}`，组件预览页（tasks 1.3 要求能
 *    在浏览器里逐项量取尺寸）。不含数据、不请求接口，随产物发布无风险。
 * 3. `api` → `dist/test/api.js`，只为 `node --test` 覆盖 200/401/非 JSON 三种情况。
 * 4. `pages` → `dist/test/pages.js`，把页面渲染函数导出给 `node --test`。
 *    这两份都不在 `assets` 目录里，服务端只从 `assets` 取文件，**永远不会**被 HTTP 发出。
 *
 * 目录一次清、三份分别写：`clean` 只在第一份开启，否则后一份会把前一份删掉。
 */
export default defineConfig([
  {
    entry: { console: 'src/main.ts' },
    outDir: 'dist/assets',
    target: 'es2020',
    platform: 'browser',
    format: ['esm'],
    splitting: false,
    treeshake: true,
    minify: true,
    sourcemap: false,
    clean: true,
    dts: false,
    // CSS 由入口里的 `import './theme.css'` 触发，esbuild 合并成一份同名 CSS
    loader: { '.css': 'css' },
  },
  {
    entry: { preview: 'src/dev/preview.ts' },
    outDir: 'dist/assets',
    target: 'es2020',
    platform: 'browser',
    format: ['esm'],
    splitting: false,
    treeshake: true,
    minify: false,
    sourcemap: false,
    clean: false,
    dts: false,
    loader: { '.css': 'css' },
  },
  {
    entry: { api: 'src/api.ts' },
    outDir: 'dist/test',
    target: 'es2022',
    platform: 'neutral',
    format: ['esm'],
    splitting: false,
    minify: false,
    sourcemap: false,
    clean: false,
    dts: false,
  },
  {
    entry: { pages: 'src/dev/pages.ts' },
    outDir: 'dist/test',
    target: 'es2022',
    platform: 'neutral',
    format: ['esm'],
    splitting: false,
    minify: false,
    sourcemap: false,
    clean: false,
    dts: false,
  },
]);
