/**
 * 把入口 HTML 拷到产物目录。
 *
 * 单独一步而不是塞进 tsup：tsup 的 `publicDir` 只往 outDir 里拷，而我们的 JS/CSS
 * 分处两个层级（`dist/index.html` 在根上，资产在 `dist/assets/`）。用十几行 node:fs
 * 比引一个静态拷贝插件更直接，也不依赖任何跨平台 shell 命令。
 *
 * 两个入口：
 * - `src/index.html`        → `dist/index.html`（控制台本体）
 * - `src/dev/preview.html`  → `dist/assets/preview.html`（组件预览，与它的 js/css 同级）
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const copies = [
  ['src/index.html', 'dist/index.html'],
  ['src/dev/preview.html', 'dist/assets/preview.html'],
];

for (const [from, to] of copies) {
  const source = join(root, from);
  const target = join(root, to);

  if (!existsSync(source)) {
    console.error(`[console] 缺少入口 HTML：${source}`);
    process.exit(1);
  }

  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  console.log(`[console] 已生成 ${to}`);
}
