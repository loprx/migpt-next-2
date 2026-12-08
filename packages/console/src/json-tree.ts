/**
 * JSON 树形视图。
 *
 * # 为什么要有它
 *
 * 控制台里要读的 JSON 越来越长：请求体带着完整的 `tools` 定义动辄上万字，模型写的
 * `arguments` 与工具段的最终入参还要逐键对照。纯文本下「有没有这个键、值是什么」只能
 * 靠上下翻找；树把「有哪几个键、每层几条」先摊在眼前，再让人只展开关心的那一支。
 *
 * # 为什么手写、为什么用 `<details>`
 *
 * 控制台的约束是零框架、零新增依赖（`add-console-ui` 的规格），引不进第三方树组件。
 * 容器节点直接用 `<details>/<summary>`：开合、键盘、读屏语义都是浏览器自带的，不需要
 * 自己维护 `aria-expanded` 与焦点；子节点常驻 DOM，切到原文再切回来时已展开的层级还在。
 *
 * # 树与原文是两个视图，不是两种数据
 *
 * 两者同时存在于 DOM，切换只改 `hidden`——所以「切回树时层级丢了」这个问题根本不存在。
 * 复制永远复制逐字原文：剪贴板里的东西要能直接丢给别的工具解析，带类型标注或省略号的
 * 文本没有这个用途。
 *
 * # 成本控制
 *
 * 一份大 JSON 全展开会变成几千个元素。这里用三条上限把它压住：默认只展开两层、更深的
 * 容器首次展开时才建子节点、单个容器最多先摆 100 行。每一条都写出省略了多少，否则会被
 * 当成数据缺失。
 */

import { h } from './dom.js';
import { code, copyButton } from './ui.js';

/** 默认展开到的层级：顶层键在深度 1，深度 ≤ 2 的容器默认展开 */
const kDefaultOpenDepth = 2;

/** 单个容器一次最多渲染多少行；超出的部分给一个展开按钮 */
const kMaxContainerRows = 100;

/**
 * 递归深度硬停。
 *
 * 不是给正常数据用的：真实 JSON 很少有 20 层，走到这里通常意味着某个字段是程序拼出来的
 * 嵌套结构。到顶后不再往下建节点，改为指向原文。
 */
const kMaxDepth = 20;

/** 单个字符串值在行内摘要里最多显示多少字符 */
const kValuePreviewChars = 80;

const kTypeLabels = {
  object: '对象',
  array: '数组',
  string: '字符串',
  number: '数字',
  boolean: '布尔',
  null: '空值',
} as const;

type JsonType = keyof typeof kTypeLabels;

export interface JsonViewOptions {
  /** 场景名：出现在工具栏上，也是无效内容说明里的主语，如「请求 JSON」「工具入参」 */
  label: string;
  /** 覆盖默认展开深度 */
  openDepth?: number;
}

function typeOf(value: unknown): JsonType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'object':
      return 'object';
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    default:
      // undefined / 函数 / symbol 在 JSON 里不出现；真出现时按「空值」处理，不凭空造类型
      return 'null';
  }
}

function isContainer(value: unknown): boolean {
  return typeof value === 'object' && value !== null;
}

/**
 * `h()` 的返回类型是 `HTMLElement`，但 `<details>` 的展开状态是它自己的可写属性。
 *
 * 只在这一处做类型收窄，而不是给 `h()` 加一套按标签推导的类型——那会为了两个成员
 * 把整个 hyperscript 的签名复杂化，而控制台里只有这里要用 `<details>`。
 */
function asDetails(el: HTMLElement): HTMLDetailsElement {
  return el as unknown as HTMLDetailsElement;
}

/**
 * 叶子值的行内摘要。
 *
 * 字符串按「转义后的单行」显示：原文里的换行与引号一旦原样输出，行结构就被撑破了，
 * 而树的作用恰恰是保持一行一个值。超出长度的部分省略并标出原长度，完整内容在原文视图
 * 与复制结果里都有。
 */
function valuePreview(value: unknown): string {
  if (typeof value === 'string') {
    const text = JSON.stringify(value) ?? '""';
    if (text.length <= kValuePreviewChars) return text;
    return `${text.slice(0, kValuePreviewChars)}…（共 ${text.length} 字符）`;
  }
  if (value === null) return 'null';
  return String(value);
}

/**
 * 容器行的摘要：`3 个键` / `12 项`。
 *
 * 不再重复类型名——左边的类型标记已经写了「数组」「对象」。同一行里出现两次「数组」
 * 既占宽度又让人怀疑自己在看两个不同的字段。
 */
function containerSummary(type: JsonType, count: number): string {
  return type === 'array' ? `${count} 项` : `${count} 个键`;
}

/**
 * 一行里的「类型」标记：颜色只是辅助，文字始终存在——与状态点同一条口径，
 * 不靠颜色单独表达语义。
 */
function typeTag(type: JsonType): HTMLElement {
  return h('span', { class: `json-tree__type json-tree__type--${type}` }, kTypeLabels[type]);
}

/** 叶子行 */
function leafRow(keyText: string, value: unknown, depth: number): HTMLElement {
  const type = typeOf(value);
  return h(
    'div',
    {
      class: 'json-tree__row',
      dataset: { jsonKind: type, jsonDepth: String(depth) },
      style: `padding-left:${(depth - 1) * 14 + 18}px`,
    },
    // 键被 CSS 省略时，完整键名仍要能看到：`title` 是浏览器自带的那条路径
    h('span', { class: 'json-tree__key', title: keyText }, keyText),
    h('span', { class: 'json-tree__sep' }, ': '),
    typeTag(type),
    h('span', { class: 'json-tree__value' }, valuePreview(value)),
  );
}

/**
 * 容器节点。
 *
 * 收起状态下子节点**不建**，首次打开时才建（`build`）。这决定了打开抽屉的代价只与
 * 「默认展开的层」有关，与大 JSON 的总量无关。
 */
function containerNode(
  keyText: string,
  value: unknown,
  depth: number,
  openDepth: number,
): HTMLElement {
  const type = typeOf(value);
  const entries = toEntries(value, type);
  const isOpen = depth <= openDepth;

  const details = h(
    'details',
    {
      class: 'json-tree__node',
      open: isOpen,
      dataset: {
        jsonKind: type,
        jsonDepth: String(depth),
        jsonCount: String(entries.length),
      },
      style: `padding-left:${(depth - 1) * 14}px`,
    },
    h(
      'summary',
      { class: 'json-tree__row json-tree__summary' },
      h('span', { class: 'json-tree__key', title: keyText }, keyText),
      h('span', { class: 'json-tree__sep' }, ': '),
      typeTag(type),
      h('span', { class: 'json-tree__value' }, containerSummary(type, entries.length)),
    ),
  );

  if (entries.length === 0) {
    // 空容器不展开：一个点了什么都不出现的三角会被当成坏了
    details.appendChild(indentedNote('（空）', depth));
    return details;
  }

  if (depth >= kMaxDepth) {
    // 到顶后没有可展开的东西，就不该留着开合的暗示
    asDetails(details).open = false;
    details.appendChild(
      indentedNote('层级过深，这里不再往下展开；完整内容请在原文视图查看。', depth),
    );
    return details;
  }

  let built = false;
  const build = () => {
    if (built) return;
    built = true;
    details.appendChild(rowsFor(entries, depth + 1, openDepth, 0));
    details.appendChild(moreRow(details, entries, depth + 1, openDepth, kMaxContainerRows));
  };

  details.addEventListener('toggle', () => {
    if (asDetails(details).open) build();
  });
  if (isOpen) build();

  return details;
}

function indentedNote(text: string, depth: number): HTMLElement {
  return h('div', { class: 'json-tree__note', style: `padding-left:${depth * 14 + 18}px` }, text);
}

/** 容器的键值对；数组的键是序号 */
function toEntries(value: unknown, type: JsonType): Array<[string, unknown]> {
  if (type === 'array') return (value as unknown[]).map((item, index) => [String(index), item]);
  if (type === 'object') return Object.entries(value as Record<string, unknown>);
  return [];
}

/**
 * 「还有 N 项未显示」。
 *
 * 一次补满几千行仍会卡，所以这一层被点开时也只先补 100 行，按钮随之更新；补完了就
 * 把按钮摘掉。文案里必须写出具体数字——「还有更多」无法让人判断要不要点。
 */
function moreRow(
  host: HTMLElement,
  entries: Array<[string, unknown]>,
  depth: number,
  openDepth: number,
  initialShown: number,
): HTMLElement {
  let shown = initialShown;
  const wrap = h('div', {
    class: 'json-tree__more',
    style: `padding-left:${(depth - 1) * 14 + 18}px`,
  });

  const paint = () => {
    const rest = entries.length - shown;
    if (rest <= 0) {
      wrap.hidden = true;
      wrap.replaceChildren();
      return;
    }
    const button = h(
      'button',
      {
        class: 'btn btn--outline btn--sm',
        type: 'button',
        onclick: () => {
          const chunk = Math.min(kMaxContainerRows, entries.length - shown);
          host.appendChild(rowsFor(entries, depth, openDepth, shown, chunk));
          shown += chunk;
          paint();
        },
      },
      `还有 ${rest} 项未显示，点此展开`,
    );
    wrap.replaceChildren(button);
  };

  paint();
  return wrap;
}

/**
 * 渲染一组条目。
 *
 * `from` / `count` 用于「补渲染」：默认展开展到 100 行就停，点「显示其余」时接着补。
 */
function rowsFor(
  entries: Array<[string, unknown]>,
  depth: number,
  openDepth: number,
  from: number,
  count = kMaxContainerRows,
): HTMLElement {
  const fragment = h('div', { class: 'json-tree__children' });
  for (const [key, value] of entries.slice(from, from + count)) {
    fragment.appendChild(
      isContainer(value) ? containerNode(key, value, depth, openDepth) : leafRow(key, value, depth),
    );
  }
  return fragment;
}

/**
 * 顶层容器的子项直接铺开，不再套一层 `$`。
 *
 * 读请求体时第一眼要看到的就是 `model` / `messages` / `tools`；多包一层「根对象 4 个键」
 * 等于每次都要多点一下，只为了看一眼本来该直接出现的东西。
 */
function rootRows(value: unknown, openDepth: number): HTMLElement {
  if (!isContainer(value)) {
    return h(
      'div',
      { class: 'json-tree__children' },
      h(
        'div',
        { class: 'json-tree__row', dataset: { jsonKind: typeOf(value), jsonDepth: '1' } },
        typeTag(typeOf(value)),
        h('span', { class: 'json-tree__value' }, valuePreview(value)),
      ),
    );
  }
  const type = typeOf(value);
  const entries = toEntries(value, type);
  const host = h('div', { class: 'json-tree__children' });
  if (entries.length === 0) {
    host.appendChild(h('div', { class: 'json-tree__note' }, '（空）'));
    return host;
  }
  host.appendChild(rowsFor(entries, 1, openDepth, 0));
  host.appendChild(moreRow(host, entries, 1, openDepth, kMaxContainerRows));
  return host;
}

/**
 * 一份 JSON 的视图。
 *
 * 返回值里同时包含树与原文，二者用 `hidden` 切换。解析失败时只有原文——不渲染一棵
 * 「半截的树」，因为那会让人以为数据本来就这么少。
 */
export function jsonView(raw: string, options: JsonViewOptions): HTMLElement {
  const text = String(raw ?? '');
  const label = options.label || 'JSON';

  if (text.trim() === '') {
    return h('div', { class: 'small muted' }, `没有内容（${label}为空）。`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = (error as Error)?.message ?? '';
    return h(
      'div',
      { class: 'stack', style: 'gap:6px' },
      h('div', { class: 'small muted' }, `这不是合法的 JSON，无法按树查看（${message}）。`),
      h('div', { class: 'record__body trace-drawer__json' }, text),
      h('div', { class: 'row' }, copyButton(text)),
    );
  }

  const openDepth = options.openDepth ?? kDefaultOpenDepth;
  const rootType = typeOf(parsed);

  const treeHost = h('div', { class: 'json-tree', dataset: { jsonRoot: rootType } });
  treeHost.appendChild(rootRows(parsed, openDepth));

  // 原文与树同时存在：切换只是开关 `hidden`，所以展开过的层级不会因为看过原文而丢掉
  const rawHost = h('div', { class: 'json-tree__raw trace-drawer__json', hidden: true }, text);

  const toggle = h('button', { class: 'btn btn--outline btn--sm', type: 'button' }, '原文');
  toggle.addEventListener('click', () => {
    // 当前在原文上就切回树，否则切到原文
    const toRaw = rawHost.hidden;
    treeHost.hidden = toRaw;
    rawHost.hidden = !toRaw;
    toggle.textContent = toRaw ? '树' : '原文';
  });

  return h(
    'div',
    { class: 'stack', style: 'gap:6px' },
    h('div', { class: 'row json-tree__toolbar' }, toggle, code(label), copyButton(text)),
    treeHost,
    rawHost,
  );
}
