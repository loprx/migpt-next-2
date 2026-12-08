/**
 * 极小的 DOM 构造助手。
 *
 * 不引框架的理由见 design D2：这里只有两个页面，需要的能力是「按数据拼一棵树」，
 * 一个 40 行的 hyperscript 就够；引入 React 会连带引入构建插件、状态管理和样式方案。
 *
 * 设计上刻意贴近原生：
 * - `class` 属性用小写（与 HTML 一致），内部映射到 `className`；
 * - `on*` 前缀的键当作事件监听器；
 * - `dataset` 键当作 `data-*`；
 * - 其余键走 `setAttribute`，因此 `aria-current`、`disabled` 这类原样可用；
 * - 值为 `null` / `undefined` / `false` 的属性会被跳过，方便条件渲染。
 */

export type Child = Node | string | number | null | undefined | false;
export type Props = Record<string, unknown>;

const kBooleanAttrs = new Set([
  'disabled',
  'checked',
  'selected',
  'readonly',
  'required',
  'hidden',
  /**
   * `open` 是 `<details>` 的展开状态。按属性写 `open="true"` 浏览器也认（有属性即展开），
   * 但按属性写会在收起时留下 `open="false"`——有属性就是展开，那正是「点了收起却没收」
   * 的来源。走可写属性才是唯一无歧义的形式。
   */
  'open',
]);

function appendChild(parent: Node, child: Child) {
  if (child === null || child === undefined || child === false) return;
  if (child instanceof Node) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(document.createTextNode(String(child)));
}

export function h(tag: string, props?: Props | null, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);

  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false) continue;

      if (key === 'class') {
        el.className = String(value);
        continue;
      }
      if (key === 'dataset' && typeof value === 'object') {
        for (const [dk, dv] of Object.entries(value as Record<string, unknown>)) {
          if (dv === null || dv === undefined) continue;
          el.dataset[dk] = String(dv);
        }
        continue;
      }
      if (key.startsWith('on') && typeof value === 'function') {
        el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
        continue;
      }
      if (kBooleanAttrs.has(key)) {
        (el as unknown as Record<string, unknown>)[key] = value === true || value === 'true';
        continue;
      }
      el.setAttribute(key, String(value));
    }
  }

  for (const child of children) appendChild(el, child);
  return el;
}

/** 用给定内容替换容器的全部子节点 */
export function render(container: HTMLElement, ...children: Child[]) {
  container.replaceChildren();
  for (const child of children) appendChild(container, child);
}

/** 拼 class 名，跳过假值，避免到处写模板字符串 */
export function cx(...names: Array<string | false | null | undefined>) {
  return names.filter(Boolean).join(' ');
}
