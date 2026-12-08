/**
 * 给 `node --test` 用的最小 DOM。
 *
 * # 为什么自己写一个
 *
 * 控制台的页面函数要能被测试，但 Node 里没有 `document`。可选方案只有两种：
 * 引入 jsdom（一个新依赖，而 `add-console-ui` 的规格明确要求「未新增任何 npm 依赖」），
 * 或者造一个够用的壳。页面只用到 `h()` 里那一小组 API，壳可以很小。
 *
 * # 边界
 *
 * 它**不是** DOM 实现，没有布局、没有样式计算、没有事件冒泡。它只保证：
 * 1. `child instanceof Node` 成立（`dom.ts` 的 appendChild 靠这个判断）；
 * 2. 属性/子节点/文本能按写入顺序读回来，供断言用；
 * 3. `addEventListener` 注册的回调能由测试显式触发。
 *
 * 断言的写法因此是「读文本与属性」，而不是「查 computed style」——页面本来也不靠样式
 * 表达语义（spec: 状态同时以文字说明表达），这条限制与规格同向。
 */

class FakeNode {
  constructor() {
    this.childNodes = [];
    this.parentNode = null;
  }

  appendChild(child) {
    if (child === null || child === undefined) return child;
    this.childNodes.push(child);
    if (child instanceof FakeNode) child.parentNode = this;
    return child;
  }

  replaceChildren(...kids) {
    this.childNodes = [];
    for (const kid of kids) {
      if (kid === null || kid === undefined) continue;
      this.appendChild(kid);
    }
  }

  /** 递归拼出全部文本：断言「页面上写了什么」最直接的入口 */
  get textContent() {
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this.childNodes = [new FakeText(String(value))];
  }

  get children() {
    return this.childNodes.filter((child) => child instanceof FakeElement);
  }
}

class FakeText extends FakeNode {
  constructor(text) {
    super();
    this.nodeValue = text;
  }

  get textContent() {
    return this.nodeValue;
  }

  set textContent(value) {
    this.nodeValue = String(value);
  }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.tagName = String(tag).toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    /** 表单类元素的可写属性，页面会直接读它们 */
    this.value = '';
    this.disabled = false;
    this.className = '';
    /**
     * 主题切换直接用 `classList.toggle('dark', …)`。这里给一个最小实现而不是让
     * 被测代码改写成 `className`：改被测代码去迁就测试桩，测的就不是线上那份了。
     */
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !classes.has(name) : force;
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
      get value() {
        return [...classes].join(' ');
      },
    };
  }

  setAttribute(key, value) {
    this.attributes[key] = String(value);
    if (key === 'value') this.value = String(value);
  }

  getAttribute(key) {
    return this.attributes[key] ?? null;
  }

  addEventListener(type, handler) {
    (this.listeners[type] ??= []).push(handler);
  }

  removeEventListener(type, handler) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((item) => item !== handler);
  }

  /** 由测试显式触发某个事件（没有冒泡，因此不会替被测代码补出额外调用） */
  fire(type, event = {}) {
    for (const handler of this.listeners[type] ?? []) handler({ target: this, ...event });
  }

  /** 便捷方法：测试里点按钮 */
  click() {
    this.fire('click');
  }
}

/**
 * 把假的 DOM 装到全局。
 *
 * 必须在 `import` 页面模块**之前**调用：`dom.ts` 在函数体里引用 `document`，而
 * `instanceof Node` 在模块加载后就会求值，早装更稳。
 */
export function installDom() {
  globalThis.Node = FakeNode;
  // 主题模块会读写 `document.documentElement.classList` 与 `localStorage`；
  // 页面测试不测主题时也必须让它们存在（否则模块一导入就抛）
  const root = new FakeElement('html');
  globalThis.document = {
    createElement: (tag) => new FakeElement(tag),
    /**
     * SVG 必须走 `createElementNS`：用 `createElement('svg')` 造出来的是 HTML 元素，
     * 浏览器不会把它当矢量图渲染（页面上会是一片空白）。测试桩里两者返回同一种对象，
     * 所以这里只需存在，但它存在本身就在提醒调用方「别用 createElement 造 svg」。
     */
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: (text) => new FakeText(String(text)),
    querySelector: () => null,
    getElementById: () => null,
    documentElement: root,
  };
  return { FakeElement, FakeText, FakeNode };
}

/** 深度优先找到第一个满足条件的元素 */
export function findElement(root, predicate) {
  for (const child of root.childNodes ?? []) {
    if (child instanceof FakeElement) {
      if (predicate(child)) return child;
      const found = findElement(child, predicate);
      if (found) return found;
    }
  }
  return undefined;
}

/** 找到全部满足条件的元素 */
export function findAll(root, predicate, out = []) {
  for (const child of root.childNodes ?? []) {
    if (child instanceof FakeElement) {
      if (predicate(child)) out.push(child);
      findAll(child, predicate, out);
    }
  }
  return out;
}

/** 按可见文字找按钮：比按 class 找更贴近用户视角，也不怕样式类改名 */
export function findButton(root, text) {
  return findElement(root, (el) => el.tagName === 'BUTTON' && el.textContent.includes(text));
}

/** 按标签名找 */
export function findByTag(root, tag) {
  const upper = tag.toUpperCase();
  return findAll(root, (el) => el.tagName === upper);
}

/** 整体文本（收窄类型，避免每个测试都写 non-null 断言） */
export function textOf(root) {
  return root?.textContent ?? '';
}

/** 造一个可以被页面函数挂载的容器 */
export function makeContainer() {
  return new FakeElement('div');
}

export { FakeElement, FakeNode, FakeText };
