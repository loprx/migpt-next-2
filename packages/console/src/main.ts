/**
 * 控制台入口。
 *
 * 启动顺序有意为「先判定凭据、再决定渲染什么」：
 * 有凭据就直接进控制台，没有就只渲染登录表单——spec 要求未登录时不渲染导航与任何
 * 页面内容，所以「壳」的创建本身就在登录成功之后。
 *
 * 401 的处置集中在这一层（design D4）：任意页面里的请求抛出 `UnauthorizedError`
 * 都由 `handleUnauthorized()` 清凭据、卸载路由、回到登录页并说明原因。页面自己不
 * 处理 401——散在各页里处理，迟早有一页会漏掉，表现就是「卡在一个空页面」。
 */

import './theme.css';
import './components.css';

import { UnauthorizedError } from './api.js';
import { h, render } from './dom.js';
import { navIcon } from './icons.js';
import { renderLogin } from './login.js';
import { navPlan } from './nav.js';
import { type RouterHandle, defineRoute, navigate, routes, startRouter } from './router.js';
import { applyTheme, readThemeMode, watchSystemTheme } from './theme.js';
import { clearToken, getToken, kMaskedToken } from './token.js';

const mount = document.getElementById('app');
if (!mount) throw new Error('缺少 #app 挂载点');
/** 收窄后的挂载点；闭包里直接用这个常量 */
const app: HTMLElement = mount;

/** 当前挂载的路由句柄；退出登录时用它卸载监听 */
let router: RouterHandle | undefined;

/**
 * 回到登录页。
 *
 * @param reason 显示给用户的原因。凭据失效时必须说明，否则「我明明登录过」会变成
 *   一个查不出原因的循环。
 */
function showLogin(reason?: string) {
  router?.dispose();
  router = undefined;
  clearToken();
  renderLogin(app as HTMLElement, { onSuccess: () => showConsole() }, reason);
}

/** 任意请求 401：统一清凭据并回登录页 */
function handleUnauthorized() {
  // 已经在登录页时不再重复跳转，避免把用户刚输入的表单刷掉
  if (!getToken()) return;
  showLogin('凭据已失效：服务端拒绝了上一次请求（可能更换了 API_TOKEN）。请重新登录。');
}

/** 页面布局：左侧导航 + 右侧内容区 */
function showConsole() {
  const content = h('div', { class: 'main' });
  const navItems = h('div', { class: 'nav__items' });
  /**
   * 「设置」单独固定在底栏上方，不跟其余七项一起滚。
   *
   * 它不是一页业务数据，而是会**改变其它所有页**的入口（前缀、凭据、模型地址）。
   * 跟着列表滚到末尾会带来两个具体后果：窄屏上一屏放不下八项时，它会被折叠到视口外，
   * 用户找不到「改配置」的入口；而它自己常被打开，滚下去再滚回来是最烦的一种日常操作。
   * 放到「退出登录」正上方，这一栏就成为稳定的「元操作区」：上面是八页内容，下面是
   * 设置与退登。
   */
  const settingsItem = h('div', { class: 'nav__fixed' });

  // 导航项按注册顺序渲染；未就绪的入口弱化显示，但**照样可点**——
  // 点进去能看到缺哪个接口，比藏起来有用（design D6）
  const paintNav = (activeId: string) => {
    const all = routes();
    const pinned = all.find((route) => route.id === 'settings');
    const scrollable = all.filter((route) => route.id !== 'settings');

    const item = (route: (typeof all)[number]) =>
      h(
        'button',
        {
          class: route.ready ? 'nav__item' : 'nav__item nav__item--pending',
          type: 'button',
          'aria-current': route.id === activeId ? 'page' : null,
          onclick: () => navigate(route.id),
        },
        // 图标是纯装饰：`aria-hidden` 在 icons.ts 里统一加，标签文字才是读屏听到的内容
        navIcon(route.id) ?? null,
        h('span', { class: 'nav__label' }, route.label),
        route.ready ? null : h('span', { class: 'spacer' }),
        route.ready ? null : h('span', { class: 'small muted' }, '未接入'),
      );

    render(navItems, ...scrollable.map(item));
    render(settingsItem, pinned ? item(pinned) : null);
  };

  const shell = h(
    'div',
    { class: 'shell' },
    h(
      'nav',
      { class: 'nav' },
      h(
        'div',
        { class: 'nav__brand' },
        h('div', { class: 'nav__logo' }, 'Mi'),
        h('div', null, 'MiGPT 控制台'),
      ),
      navItems,
      h(
        'div',
        { class: 'nav__footer' },
        settingsItem,
        // 凭据只以掩码呈现，且没有「显示原文」入口（spec 要求）
        h(
          'div',
          { class: 'row', style: 'gap:6px' },
          h('span', { class: 'small muted' }, '凭据'),
          h('span', { class: 'mono' }, kMaskedToken),
        ),
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            onclick: () => showLogin('已退出登录。凭据不会留在浏览器里，需要时重新输入即可。'),
          },
          '退出登录',
        ),
      ),
    ),
    content,
  );

  render(app as HTMLElement, shell);

  router = startRouter(content, paintNav);
}

/* ---------- 路由注册 ---------- */

/**
 * 导航清单来自 `nav.ts`：那份清单要能被测试直接导入并断言（`main.ts` 在导入时就要取
 * `#app`、构造整个壳，Node 里导不进来）。顺序与「某项有没有接入」都只在那里定义一处。
 *
 * 这里只做注册，不做别的：`ready` 恒为 true，因为八项全部有真实数据来源。
 */
for (const entry of navPlan(handleUnauthorized)) {
  defineRoute({ id: entry.id, label: entry.label, ready: true }, entry.handler);
}

/* ---------- 启动 ---------- */

// 顶层兜底：任何没被页面捕获的 401 也要送回登录页，而不是留在控制台里
window.addEventListener('unhandledrejection', (event) => {
  if (event.reason instanceof UnauthorizedError) {
    event.preventDefault();
    handleUnauthorized();
  }
});

/**
 * 主题：首屏已经由 `index.html` 的内联脚本落过一次，这里接管**之后的**变化。
 *
 * 两个动因：设置页切换档位（`setThemeMode` 已自行应用），以及系统明暗变化——
 * 后者只在「跟随系统」档生效。监听器注册一次即可，它在每个事件里现读档位，
 * 因此不需要在切换档位时重挂（重挂反而容易叠加多个来源，见 `theme.ts`）。
 */
applyTheme(readThemeMode());
watchSystemTheme(readThemeMode);

if (getToken()) showConsole();
else showLogin();
