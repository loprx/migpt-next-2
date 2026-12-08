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
    /**
     * `className` 与 `classList` 共用一份集合。
     *
     * 浏览器里两者是同一个东西；桩里若各存一份，`classList.add('x')` 之后
     * `el.className.includes('x')` 会是 false——测试就会误判「高亮没加上」。
     * 这里按原样同步，被测代码不需要为测试改写写法。
     */
    const classes = new Set();
    Object.defineProperty(this, 'className', {
      get: () => [...classes].join(' '),
      set: (value) => {
        classes.clear();
        for (const name of String(value ?? '').split(/\s+/)) {
          if (name) classes.add(name);
        }
      },
      enumerable: true,
      configurable: true,
    });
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

  hasAttribute(key) {
    return Object.hasOwn(this.attributes, key);
  }

  /**
   * 抽屉开关靠 `removeAttribute('inert')` 还原背景可交互。
   *
   * 测试桩必须实现它，否则「关闭后 inert 消失」这条断言没有可读的落点：被测代码
   * 若把移除写错，桩会静默忽略，测试反而通过。
   */
  removeAttribute(key) {
    delete this.attributes[key];
  }

  /**
   * 焦点被外壳用来做「打开抽屉 → 焦点移入 → 关闭后还给汉堡按钮」的往返。
   * 桩只记录「谁是当前焦点」，没有真实的焦点环，够断言调用顺序。
   */
  focus() {
    if (this.disabled) return;
    const current = globalThis.document?.activeElement;
    if (current && current !== this) current.__focused = false;
    this.__focused = true;
    if (globalThis.document) globalThis.document.activeElement = this;
  }

  /** 与 `focus()` 配套：外部把焦点移到别处时用 */
  blur() {
    this.__focused = false;
    if (globalThis.document?.activeElement === this) {
      globalThis.document.activeElement = null;
    }
  }

  /**
   * 选中输入框内容。浏览器里是原生方法，页面在「凭据无效」后调它让用户直接重输。
   * 桩里只需存在且不抛错：断言不依赖选区，依赖的是「没有把错误吞成别的分支」。
   */
  select() {}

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

  /**
   * `querySelector` 的极小子集：只认 `[data-path="x"]`，在子树里深度优先找。
   *
   * 设置页的字段级子定位（跳到某一项并滚动）靠它取目标节点。桩不实现选择器引擎，
   * 但也**不能返回 null 了事**：那样「跳到具体项」在测试里永远走不到，等于没测。
   * 实现最小可用的一份，比给页面开测试专用分支更接近线上行为。
   */
  querySelector(selector) {
    const match = /^\[data-path="(.+)"\]$/.exec(selector);
    if (!match) return null;
    const want = match[1];
    const walk = (node) => {
      for (const child of node.childNodes ?? []) {
        if (!(child instanceof FakeElement)) continue;
        if (child.dataset?.path === want || child.getAttribute?.('data-path') === want) {
          return child;
        }
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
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

  /**
   * `document.body` 与 `document.activeElement` 是外壳模块（抽屉的滚动锁与焦点往返）
   * 需要的两个成员。`body` 必须是真元素：外壳会在它上面 `classList.toggle`。
   */
  const body = new FakeElement('body');
  const root = new FakeElement('html');
  const documentListeners = {};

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
    body,
    /** 谁当前持有焦点；`FakeElement.focus()` 会写它 */
    activeElement: null,
    /**
     * `document` 级监听：外壳只在抽屉打开期间挂 Esc 监听。
     * `fire()` 由测试显式调用，不会自动冒泡——这正是我们要的，它证明监听确实挂上了。
     */
    addEventListener(type, handler) {
      (documentListeners[type] ??= []).push(handler);
    },
    removeEventListener(type, handler) {
      documentListeners[type] = (documentListeners[type] ?? []).filter((item) => item !== handler);
    },
    fire(type, event = {}) {
      for (const handler of [...(documentListeners[type] ?? [])]) handler({ target: body, ...event });
    },
    /** 看某个类型的监听还剩几个：断言「关闭后 Esc 监听已摘掉」 */
    listenerCount(type) {
      return (documentListeners[type] ?? []).length;
    },
  };

  /**
   * 路由模块读写 `location.hash` 与 `history.replaceState`；页面函数会经过它。
   * 给一个最小可写版本，免得每个页面测试都各自补一遍（拾取 hash 的规则由
   * `console-routes.test.mjs` 单独断言）。
   */
  globalThis.location = { hash: '' };
  globalThis.history = {
    replaceState: (_data, _title, target) => {
      globalThis.location.hash = target;
    },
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

/**
 * 抽屉根节点。
 *
 * 抽屉会按状态追加 `--open` / `--closing`，所以只能按「class 列表包含 trace-drawer」
 * 判断，不能全等——全等的断言在加上动效类之后会集体失效。
 */
export function isDrawerRoot(el) {
  return typeof el.className === 'string' && el.className.split(/\s+/).includes('trace-drawer');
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

/**
 * 把地址栏重置成「刚打开控制台」的样子。
 *
 * 页签的选中态现在会写进 hash（`#/settings/appearance`、`#/requests/calls`），
 * 而 hash 是模块级全局：一个用例点了页签，下一个用例渲染同一页时就会从那个子定位
 * 起步——看起来像「默认页签写错了」。每个用例开头清一次，等价于真实的「重新打开
 * 一个页面」，不是给测试开特例。
 */
export function resetLocation() {
  if (globalThis.location) globalThis.location.hash = '';
}

export { FakeElement, FakeNode, FakeText };
