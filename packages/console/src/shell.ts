/**
 * 控制台外壳：顶栏 + 导航 + 内容区。
 *
 * # 为什么单独成模块
 *
 * 外壳在桌面与手机上形态不同（侧栏 / 抽屉），而抽屉的开关、焦点往返与「当前页高亮」
 * 都是容易回归的行为。`main.ts` 在导入时就要取 `#app`、构造整个壳，Node 里导不进来
 * （与 `nav.ts` 当初分离是同一个原因）；不抽出来的话，抽屉只能靠手工点，回归了也没人
 * 知道。这里只负责结构与交互，**不决定渲什么页面**——导航项仍由 `main.ts` 用
 * `navPlan()` 渲染进 `navItems` / `settingsItem`。
 *
 * # 两种形态，一份 DOM
 *
 * 窄屏不是「另一份导航」，而是同一个 `.nav` 换位置（`components.css` 的窄屏块里把它
 * 变成左滑抽屉）。复制一份导航会让 `aria-current` 与点击处理各存两份，迟早出现
 * 「抽屉里高亮着上一页」。顶栏在宽屏由样式隐藏，条件渲染会让「切换视口」变成重建 DOM，
 * 页面里没提交的输入就丢了。
 *
 * # 无障碍
 *
 * 抽屉打开时给内容区与顶栏加 `inert`：键盘与读屏都进不到背景（`aria-modal` 只影响
 * 读屏，挡不住 Tab）。焦点移入抽屉的关闭按钮，关闭后还给汉堡按钮——不还回去的话，
 * 焦点会落在 `body`，下一次 Tab 从页面最顶上重新开始。
 */

import { type Child, h } from './dom.js';
import { closeIcon, menuIcon } from './icons.js';

export interface ShellOptions {
  /** 导航品牌区的内容（logo 与标题），由调用方给出，外壳不关心它是几个节点 */
  brand?: Child[];
  /** 导航底栏（凭据掩码、退出登录） */
  footer?: Child[];
  /** 顶栏右侧的「退出登录」。与底栏那个是同一个动作，窄屏下顶栏是唯一常驻入口 */
  onExit?: () => void;
}

export interface Shell {
  /** 挂到 `#app` 的根节点 */
  root: HTMLElement;
  /** 可滚动导航项的容器：`paintNav` 往这里写 */
  navItems: HTMLElement;
  /** 固定在底栏上方的「设置」容器 */
  settingsItem: HTMLElement;
  /** 页面挂载点（路由的 mount） */
  content: HTMLElement;
  /** 更新当前页标记：导航项由调用方负责，这里只更新顶栏标题 */
  setActive: (id: string, label: string) => void;
  openNav: () => void;
  closeNav: () => void;
  isOpen: () => boolean;
  /** 卸载监听；退出登录、重建外壳时必须调用 */
  dispose: () => void;
}

/** 抽屉打开态：挂在 `.shell` 上驱动抽屉与遮罩，也挂在 `body` 上锁滚动 */
const kNavOpenClass = 'shell--nav-open';

/**
 * 从事件目标往上找「导航项」。
 *
 * 不用 `closest()`：点击可能落在按钮里的 `<svg>` / `<path>` 上，而抽屉需要在**任何**
 * 子节点上都能识别出「用户点了某一项」。手写向上走一圈既不用依赖选择器引擎，也让
 * 测试桩（没有 `closest`）能跑同一份代码。
 */
function isNavItem(node: unknown): boolean {
  let current = node as { parentNode?: unknown; className?: unknown } | null | undefined;
  while (current) {
    if (
      typeof current.className === 'string' &&
      current.className.split(' ').includes('nav__item')
    ) {
      return true;
    }
    current = current.parentNode as typeof current;
  }
  return false;
}

export function createShell(options: ShellOptions = {}): Shell {
  let open = false;

  const navItems = h('div', { class: 'nav__items' });
  const settingsItem = h('div', { class: 'nav__fixed' });

  const title = h('span', { class: 'topbar__title' }, 'MiGPT 控制台');
  /** 顶栏初始文案：路由还没对上任何页面时回落到它，而不是留一个空标题 */
  const defaultTitle = title.textContent ?? 'MiGPT 控制台';

  const burger = h(
    'button',
    {
      class: 'topbar__burger',
      type: 'button',
      'aria-label': '打开导航',
      'aria-expanded': 'false',
      // 抽屉是 `.nav` 本身：`aria-controls` 指过去，读屏才知道按钮控制的是哪个区域
      'aria-controls': 'console-nav',
      onclick: () => toggleNav(),
    },
    // 图标必须用 `createElementNS` 造（见 icons.ts 的 menuIcon）：
    // `h('svg', …)` 得到的是 HTML 命名空间的元素，浏览器不渲染，真机上就是一片空白
    menuIcon(),
  );

  const closeButton = h(
    'button',
    {
      class: 'nav__close',
      type: 'button',
      'aria-label': '关闭导航',
      onclick: () => closeNav(),
    },
    closeIcon(),
  );

  const topbar = h(
    'header',
    { class: 'topbar' },
    burger,
    title,
    options.onExit
      ? h(
          'button',
          {
            class: 'btn btn--ghost btn--sm topbar__exit',
            type: 'button',
            onclick: options.onExit,
          },
          '退出登录',
        )
      : null,
  );

  const nav = h(
    'nav',
    { class: 'nav', id: 'console-nav', 'aria-label': '主导航' },
    h(
      'div',
      { class: 'nav__head' },
      options.brand ? h('div', { class: 'nav__brand' }, ...options.brand) : null,
      // 关闭按钮只在窄屏出现：宽屏的抽屉是常驻侧栏，没有「关掉导航」这个概念
      closeButton,
    ),
    navItems,
    h('div', { class: 'nav__footer' }, settingsItem, ...(options.footer ?? [])),
  );

  // 遮罩与抽屉同层：点击遮罩关闭，且遮罩本身不参与 Tab（它是纯鼠标/触摸快捷方式，
  // 键盘用户有 Esc 与关闭按钮两条路，把遮罩也做成一站会白白多按一次 Tab）
  const overlay = h('div', {
    class: 'nav-overlay',
    'aria-hidden': 'true',
    onclick: () => closeNav(),
  });

  const content = h('div', { class: 'main' });

  const root = h('div', { class: 'shell' }, topbar, nav, overlay, content);

  /** 打开时记住焦点从哪来；关闭后还给它。没有触发者时（例如首次渲染）回落到汉堡按钮 */
  let previousFocus: HTMLElement | undefined;

  const setBackgroundInert = (on: boolean) => {
    if (on) {
      content.setAttribute('inert', '');
      topbar.setAttribute('inert', '');
    } else {
      content.removeAttribute('inert');
      topbar.removeAttribute('inert');
    }
  };

  const setBodyLocked = (on: boolean) => {
    // 抽屉打开时背景不能再滚：否则手指在遮罩上滑动会把页面滚走，关闭后位置已经变了。
    // 用类而不是 inline style，样式优先级与其它布局规则在同一处看得到。
    const body = document.body;
    if (!body) return;
    body.classList.toggle(kNavOpenClass, on);
  };

  const focusSafely = (target: HTMLElement | undefined) => {
    if (target && typeof target.focus === 'function') target.focus();
  };

  /**
   * Esc 只在打开时监听。
   *
   * 常驻监听会在每个页面都拦一次 Esc——某些页面把 Esc 用于关闭自己的抽屉或取消编辑，
   * 外壳不该在它们之前先吃掉按键。打开时挂、关闭时摘，作用域就只限于抽屉自身。
   */
  const onKeydown = (event: Event) => {
    const key = (event as KeyboardEvent).key;
    if (key === 'Escape') closeNav();
  };

  const watchKeydown = (on: boolean) => {
    const target = document as Document & {
      addEventListener?: (type: string, handler: (event: Event) => void) => void;
      removeEventListener?: (type: string, handler: (event: Event) => void) => void;
    };
    if (!target.addEventListener) return;
    if (on) target.addEventListener('keydown', onKeydown);
    else target.removeEventListener?.('keydown', onKeydown);
  };

  function openNav() {
    if (open) return;
    open = true;
    previousFocus = document.activeElement as HTMLElement | undefined;
    root.classList.add(kNavOpenClass);
    burger.setAttribute('aria-expanded', 'true');
    setBackgroundInert(true);
    setBodyLocked(true);
    watchKeydown(true);
    focusSafely(closeButton);
  }

  function closeNav() {
    if (!open) return;
    open = false;
    watchKeydown(false);
    root.classList.remove(kNavOpenClass);
    burger.setAttribute('aria-expanded', 'false');
    setBackgroundInert(false);
    setBodyLocked(false);
    // 焦点还给触发者；没有记录时回到汉堡按钮，避免焦点掉到 body 上
    focusSafely(previousFocus ?? burger);
    previousFocus = undefined;
  }

  const toggleNav = () => {
    if (open) closeNav();
    else openNav();
  };

  // 点导航项即关闭：手机上选完页面还要手动关抽屉是多余的一步
  nav.addEventListener('click', (event: Event) => {
    if (isNavItem((event as MouseEvent).target)) closeNav();
  });

  /**
   * 更新顶栏标题。
   *
   * `label` 为空时回落初始文案：未匹配到路由时（例如 hash 指向一个已删除的页面）
   * 顶栏留一个空白，比显示品牌名更像「页面坏了」。
   */
  const setActive = (_id: string, label: string) => {
    title.textContent = label || defaultTitle;
  };

  return {
    root,
    navItems,
    settingsItem,
    content,
    setActive,
    openNav,
    closeNav,
    isOpen: () => open,
    dispose: () => {
      watchKeydown(false);
      setBodyLocked(false);
    },
  };
}
