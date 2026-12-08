/**
 * 复用的展示组件。
 *
 * 集中在一处而不是每页各写一遍：状态点的配色、空态的结构、提示条的语义色
 * 一旦分叉，同一个「未就绪」在两个页面就会长成两种样子——而这份控制台的价值
 * 恰恰是让人一眼认出问题在哪。
 */

import { type Child, h } from './dom.js';

/** 状态点。语义不靠颜色单独表达：始终带文字（spec 要求）。 */
export function stateDot(tone: 'ok' | 'warn' | 'bad' | 'idle', text: string): HTMLElement {
  return h('span', { class: `dot dot--${tone}` }, text);
}

/** 标记片 */
export function badge(tone: 'ok' | 'warn' | 'bad' | 'neutral', text: string): HTMLElement {
  const cls = tone === 'neutral' ? 'badge' : `badge badge--${tone}`;
  return h('span', { class: cls }, text);
}

export interface CardOptions {
  title?: string;
  desc?: string;
  /**
   * 用节点而不是字符串表达说明区。
   *
   * 调试页的页签要随选中项换说明；若每次切换都重建卡片，面板里的输入与结果会跟着丢。
   * 传一个常驻节点，调用方自己改它的文字即可。
   */
  descNode?: Child;
  /** 标题行右侧的动作区 */
  actions?: Child;
  /** 去掉内边距，让表格或记录列表贴边 */
  flush?: boolean;
}

export function card(options: CardOptions, ...body: Child[]): HTMLElement {
  // `desc` 也算头部内容：只写说明、不写标题的卡片（页签承担标题时）同样要画出这一行，
  // 否则说明会被静默丢掉——页面上看起来像「这段文案根本没写」
  const head =
    options.title || options.desc || options.actions || options.descNode
      ? h(
          'div',
          { class: 'card__head' },
          h(
            'div',
            null,
            options.title ? h('h2', { class: 'card__title' }, options.title) : null,
            options.desc ? h('p', { class: 'card__desc' }, options.desc) : null,
            options.descNode ?? null,
          ),
          options.actions ? h('div', { class: 'row' }, options.actions) : null,
        )
      : null;

  return h(
    'section',
    { class: 'card' },
    head,
    h('div', { class: options.flush ? 'card__body card__body--flush' : 'card__body' }, ...body),
  );
}

/** 键值对列表：概览页的主要信息形态 */
export function kv(rows: Array<[string, Child]>): HTMLElement {
  const children: Child[] = [];
  for (const [key, value] of rows) {
    children.push(h('div', { class: 'kv__k' }, key));
    children.push(h('div', { class: 'kv__v' }, value));
  }
  return h('div', { class: 'kv' }, ...children);
}

/**
 * 空态。
 *
 * 规则文档要求空态写清「现在什么情况 + 下一步做什么」，所以 title 与 hint
 * 都是必填：只写「暂无数据」的信息量为零，用户仍然不知道该干什么。
 */
export function empty(title: string, hint: Child): HTMLElement {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'empty__title' }, title),
    h('div', { class: 'empty__hint' }, hint),
  );
}

export type NoticeTone = 'info' | 'ok' | 'warn' | 'bad';

export function notice(tone: NoticeTone, ...content: Child[]): HTMLElement {
  const cls = tone === 'info' ? 'notice' : `notice notice--${tone}`;
  return h('div', { class: cls }, ...content);
}

/**
 * 加载中占位：转圈 + 一句话。
 *
 * 与空态区分开，避免把「还没回来」误读成「没有数据」。结构上多一个 `.spinner`
 * 与 `role="status"`：读屏把它当状态更新念一次，而不是当普通文字。
 *
 * 转圈是纯 CSS（`components.css` 的 `@keyframes console-spin`），所以这里只放节点；
 * 动画时长、缓动与 `prefers-reduced-motion` 降级都只在样式表里。
 */
export function loading(text = '正在读取…'): HTMLElement {
  return h(
    'div',
    { class: 'empty empty--loading', role: 'status' },
    h('span', { class: 'spinner', 'aria-hidden': 'true' }),
    h('div', { class: 'empty__hint' }, text),
  );
}

/** 行内代码 */
export function code(text: string): HTMLElement {
  return h('code', { class: 'code' }, text);
}

/**
 * 复制按钮。
 *
 * 不依赖剪贴板权限：拿不到 `navigator.clipboard`（http + 非 localhost）时如实写
 * 「无法访问剪贴板」，绝不提示成功。按钮文字就是结果，因此同一个按钮可以被反复点——
 * 每次点击都重新尝试，而不是「复制成功」之后永远不再响应。
 *
 * 放在这里而不是 `pages/request-context.ts`：JSON 树与可折叠正文都要用，两处各写一份
 * 就会出现「树里提示语和正文里不一样」这种只在排障时才发现的偏差。
 */
export function copyButton(text: string, label = '复制'): HTMLElement {
  const button = h(
    'button',
    {
      class: 'btn btn--ghost btn--sm',
      type: 'button',
      onclick: () => {
        const clipboard = (globalThis as { navigator?: { clipboard?: { writeText?: unknown } } })
          .navigator?.clipboard;
        if (!clipboard || typeof clipboard.writeText !== 'function') {
          button.textContent = '无法访问剪贴板';
          return;
        }
        Promise.resolve(clipboard.writeText(text))
          .then(() => {
            button.textContent = '已复制';
          })
          .catch(() => {
            // 非安全上下文（http + 非 localhost）下 clipboard 会被拒绝：
            // 如实说，不让用户以为复制成功了
            button.textContent = '复制失败，请手动选择';
          });
      },
    },
    label,
  );
  return button;
}

/** 分区标题（页面内的次级标题，不是卡片） */
export function sectionTitle(text: string): HTMLElement {
  return h('h2', { class: 'card__title', style: 'margin:4px 0 0' }, text);
}

/**
 * 页头的「刷新」按钮：请求期间自己显示加载态。
 *
 * 六个页面各写一遍的话，一定有页面忘了复位、或忘了禁用——用户连点几次，请求就
 * 叠几份。这里把「进行中」的呈现与语义收在一处：
 * - `aria-busy` 让读屏知道按钮正在忙，而不只是灰掉；
 * - 转圈是装饰（`aria-hidden`），文字仍然是「刷新中…」，不靠颜色或动画单独传达；
 * - 尺寸用 `.spinner--sm`，16 px 的转圈会把 36 px 的按钮撑变形。
 *
 * 按钮是每次重画时新建的（页头随数据更新），所以「进行中」的状态由调用方持有、
 * 传进来——不能存在按钮自己身上，否则重画一次就丢了。
 */
export function refreshButton(options: { busy: boolean; onclick: () => void }): HTMLElement {
  return h(
    'button',
    {
      class: options.busy ? 'btn btn--outline btn--loading' : 'btn btn--outline',
      type: 'button',
      disabled: options.busy,
      'aria-busy': options.busy ? 'true' : false,
      onclick: options.onclick,
    },
    options.busy ? h('span', { class: 'spinner spinner--sm', 'aria-hidden': 'true' }) : null,
    options.busy ? '刷新中…' : '刷新',
  );
}

/* ---------- 数据表格 ---------- */

/**
 * 列定义。
 *
 * `label` 是列名的唯一来源：表头文字与窄屏卡片里的 `data-label` 都从它生成。
 * 两处各写一份的话，改了表头忘了标签，窄屏上就会显示上一版的列名——这种偏差在
 * 宽屏完全看不出来，只在手机上出现，很难被顺手发现。
 */
export interface DataColumn {
  key: string;
  label: string;
}

/**
 * 一格的内容。
 *
 * 少数数据格需要自己的类（时间用 `.mono small`、说明用 `.small`），所以允许写成
 * `{ node, class }`；其余情况直接给内容即可。不把类名塞进 `Child` 里，是为了让
 * 「这一格是文本还是带样式的块」在调用处一眼可辨。
 */
export type DataCell = Child | { node: Child; class?: string };

/**
 * 一行数据。
 *
 * `attrs` 用于「这一行需要被测试或样式识别」的少数场合（例如工具行要按名字找）。
 * 单元格与列按顺序一一对应，数量不一致时按列数补齐——少一列会让整行错位，
 * 这比直接抛错更容易在页面上被忽略。
 */
export interface DataRow {
  key: string;
  cells: DataCell[];
  attrs?: Record<string, unknown>;
}

/** 判断一格是不是「内容 + 类名」的形态 */
function isStyledCell(cell: DataCell): cell is { node: Child; class?: string } {
  return typeof cell === 'object' && cell !== null && 'node' in cell;
}

/**
 * 单格：带列名标签。
 *
 * 工具页的每一行是一个独立 `<tbody>`（行内面板与确认条要挂在这一行下面），无法用
 * `dataTable` 一次铺完，所以这里把「单元格必须带 `data-label`、类名落在 `td` 上」
 * 这条规则抽成一个函数，两处共用同一实现。
 */
export function dataCell(label: string, content: DataCell, klass?: string): HTMLElement {
  if (isStyledCell(content)) {
    return h('td', { 'data-label': label, class: content.class ?? klass ?? null }, content.node);
  }
  return h('td', { 'data-label': label, class: klass ?? null }, content ?? null);
}

/**
 * 数据表格。
 *
 * 宽屏是普通表格，窄屏由 `components.css` 换成「一行一卡」——**同一份 DOM**，
 * 页面代码不感知视口。这要求每个数据格都带 `data-label`：窄屏靠
 * `td::before { content: attr(data-label) }` 显示列名，表头在视觉上被隐藏
 * （`position: absolute` 裁剪，读屏仍能读到）。
 *
 * 跨列行（工具页的行内配置面板、删除确认）直接传入 `<tr>` 元素，它们不带
 * `data-label`，窄屏下不显示列名、内容占满整卡。
 *
 * @param columns 列定义，顺序即列顺序
 * @param rows 数据行或额外的 `<tr>`（跨列行）
 */
export function dataTable(columns: DataColumn[], rows: Array<DataRow | HTMLElement>): HTMLElement {
  const head = h(
    'thead',
    null,
    h('tr', null, ...columns.map((column) => h('th', null, column.label))),
  );

  const body = h(
    'tbody',
    null,
    ...rows.map((row) => {
      // 跨列行直接是 DOM 节点；数据行是普通对象。用 `Node` 判断而不是 `HTMLElement`：
      // 测试桩只提供前者，用后者会让同一份代码在 Node 里走错分支。
      if (row instanceof Node) return row as HTMLElement;
      return h(
        'tr',
        row.attrs ?? null,
        ...columns.map((column, index) => dataCell(column.label, row.cells[index] ?? null)),
      );
    }),
  );

  return h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, head, body));
}

/**
 * 跨列行：行内面板。
 *
 * 包在 `<tr class="table__panel"><td colspan=…>` 里。它排在数据行**下方**而不是弹窗，
 * 弹窗会把清单盖住，用户改完一项想对照上面那条工具的状态时得先关掉。
 */
export function tablePanelRow(content: Child, colspan: number): HTMLElement {
  return h('tr', { class: 'table__panel' }, h('td', { colspan: String(colspan) }, content));
}

/** 跨列行：确认、提示这类不是「某一列的值」的内容 */
export function tableNoticeRow(content: Child, colspan: number): HTMLElement {
  return h('tr', { class: 'table__notice' }, h('td', { colspan: String(colspan) }, content));
}
