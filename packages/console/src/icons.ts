/**
 * 侧栏图标集。
 *
 * # 从哪来、为什么自己写
 *
 * 几何取自 Lucide（ISC License）的 24×24 网格：**统一 2px 描边、圆角端点、
 * 无填充**。这一套是控制台里唯一需要「成套」的图形，所以三个变量必须全项目一致，
 * 一旦有一枚从别的图标库抄来（比如描边 1.5 或 24×24 但带填充），侧栏就会
 * 看出一枚「不对劲」——而这种不对劲很难指认，只会让人觉得界面粗糙。
 *
 * 十六进制色值一个都不写：全部用 `currentColor`。侧栏在浅色 / 深色两套色板下
 * 颜色不同，图标跟着文字走就能自动适配，不需要为两套主题各维护一份图标。
 *
 * # 为什么是路径字符串而不是 .svg 文件
 *
 * 8 份 .svg 会让「描边宽度、端点样式」分散在 8 个文件里，改一次要改 8 处；
 * 写成数据表后，`stroke-width` / `stroke-linecap` 只在这一处出现。同时也不用给
 * 构建链加 svg loader（本项目刻意不引框架与额外插件）。
 *
 * # 无障碍
 *
 * 图标一律 `aria-hidden="true"`：导航项本身有文字标签，图标是纯装饰。让读屏
 * 把「概览 概览」念两遍是常见的过度标注。
 */

const kIconPaths: Record<string, string[]> = {
  /** 概览：四宫格仪表盘 */
  overview: ['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'],
  /** 调试：对话气泡 */
  debug: ['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'],
  /** 请求记录：时钟（时间线） */
  requests: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 6v6l4 2'],
  /** 工具：扳手 */
  tools: ['M14.7 6.3a4 4 0 0 0 5 5l-9.4 9.4a2.1 2.1 0 0 1-3-3z', 'M6 3l3 3'],
  /** 设备：插座 */
  devices: ['M9 2v6', 'M15 2v6', 'M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6z', 'M12 17v5'],
  /** 会话：多层对话 */
  sessions: ['M4 6h16', 'M4 12h10', 'M4 18h7'],
  /** 记忆：层叠卡片（越靠下的层代表越久远的对话） */
  memory: [
    'M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z',
    'M7 11h10',
    'M7 14.5h6',
  ],
  /** 设置：滑块 */
  settings: [
    'M4 6h10',
    'M18 6h2',
    'M4 12h4',
    'M12 12h8',
    'M4 18h10',
    'M18 18h2',
    'M16 4v4',
    'M10 10v4',
    'M16 16v4',
  ],
};

/**
 * 造一枚图标。
 *
 * 属性顺序固定，便于在测试里按字符串比对：`viewBox` / `fill` / `stroke` /
 * `stroke-width` / `stroke-linecap` / `stroke-linejoin` 一律相同，只有 path 不同。
 * 这些相同的部分抽成常量，是为了让「统一」这件事由代码保证，而不是靠新加图标的人
 * 记得照抄。
 */
const kSvgNs = 'http://www.w3.org/2000/svg';

export function navIcon(name: string): SVGSVGElement | undefined {
  const paths = kIconPaths[name];
  if (!paths) return undefined;

  const svg = document.createElementNS(kSvgNs, 'svg');
  svg.setAttribute('class', 'nav__icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  // 装饰性图形：导航项有文字标签，读屏再念一遍图标没有信息量
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  for (const d of paths) {
    const path = document.createElementNS(kSvgNs, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

/** 有哪些图标；测试据此断言「导航每一项都有对应图标」 */
export function iconNames(): string[] {
  return Object.keys(kIconPaths);
}
