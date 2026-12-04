/**
 * 把入口 HTML 拷到产物目录，并把主题内联脚本填进去。
 *
 * 单独一步而不是塞进 tsup：tsup 的 `publicDir` 只往 outDir 里拷，而我们的 JS/CSS
 * 分处两个层级（`dist/index.html` 在根上，资产在 `dist/assets/`）。用十几行 node:fs
 * 比引一个静态拷贝插件更直接，也不依赖任何跨平台 shell 命令。
 *
 * 两个入口：
 * - `src/index.html`        → `dist/index.html`（控制台本体）
 * - `src/dev/preview.html`  → `dist/assets/preview.html`（组件预览，与它的 js/css 同级）
 *
 * 标签页图标不在这里：它由 `make-favicon.mjs` 从几何定义生成（SVG + PNG 两份），
 * 也同样落在 `dist/assets/`。图标必须放在 `assets/` 而不是产物根上——服务端只托管
 * `assets/` 下的文件，其余路径一律回落到 index.html，放根上会让浏览器拿到一份 HTML
 * 当图标。`.svg`/`.png` 都已在 `console.ts` 的扩展名白名单里，不需要改托管逻辑。
 *
 * **为什么脚本是注入而不是写死在 HTML 里**：主题脚本要读 `localStorage` 的键名，那个
 * 键名是 `theme.ts` 导出的常量。抄一份到 HTML 里，两处迟早会漂开——改了常量、HTML 还在
 * 读旧键，表现是「切了深色，刷新又白回来」，而且这种事只在刷新时才暴露。这里把
 * `theme.ts` 里的 `kThemeScript` 取出来填进 `%THEME_SCRIPT%`，规则只有一处定义。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * 从源码里取内联脚本正文。
 *
 * 直接 import `theme.ts` 需要先过一遍 TS；这一段代码本身是纯字符串，所以按标记截取：
 * 找到 `export const kThemeScript = \`` 到下一个反引号，就是脚本正文。截不到时**报错退出**
 * 而不是生成一份没有脚本的 HTML——静默降级的结果是深色主题在刷新后永远闪一下白，
 * 且没人知道构建少了一步。
 */
function readThemeScript() {
  const source = readFileSync(join(root, 'src/theme.ts'), 'utf8');
  const marker = 'export const kThemeScript = `';
  const start = source.indexOf(marker);
  if (start === -1) {
    console.error('[console] src/theme.ts 里找不到 kThemeScript：入口 HTML 的主题脚本无处可取');
    process.exit(1);
  }
  const from = start + marker.length;
  const end = source.indexOf('`', from);
  if (end === -1) {
    console.error('[console] kThemeScript 没有闭合的反引号');
    process.exit(1);
  }
  /*
   * 截出来的是**源码文本**，所以模板占位还没被求值：`${kThemeKey}` 原样在这里。
   * 直接塞进 HTML，首屏脚本会去读一个真的叫 `${kThemeKey}` 的键，永远读不到——
   * 表现是「选了深色，刷新又白回来」，而且不报错，最难查的那种。所以把键名一起取出来替换。
   */
  const keyMarker = "export const kThemeKey = '";
  const keyStart = source.indexOf(keyMarker);
  const keyEnd = keyStart === -1 ? -1 : source.indexOf("'", keyStart + keyMarker.length);
  if (keyEnd === -1) {
    console.error('[console] src/theme.ts 里找不到 kThemeKey：内联脚本里的存储键无处可取');
    process.exit(1);
  }
  const themeKey = source.slice(keyStart + keyMarker.length, keyEnd);
  return source.slice(from, end).split('${kThemeKey}').join(themeKey);
}

const copies = [
  ['src/index.html', 'dist/index.html'],
  ['src/dev/preview.html', 'dist/assets/preview.html'],
];

const themeScript = readThemeScript();

for (const [from, to] of copies) {
  const source = join(root, from);
  const target = join(root, to);

  if (!existsSync(source)) {
    console.error(`[console] 缺少入口 HTML：${source}`);
    process.exit(1);
  }

  mkdirSync(dirname(target), { recursive: true });
  // 占位符按「就地替换」处理，不用模板引擎：这里只有一处替换，引入依赖没有收益
  const html = readFileSync(source, 'utf8').replace('%THEME_SCRIPT%', themeScript);
  writeFileSync(target, html);
  console.log(`[console] 已生成 ${to}`);
}
