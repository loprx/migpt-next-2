/**
 * 控制台入口。
 *
 * 启动顺序有意为「先判定凭据、再决定渲染什么」：
 * 有凭据就直接进控制台；没有则问服务端是否已配置登录凭据——已配置渲染登录表单，
 * 未配置渲染首次设置页。两者都只渲染一个表单，不渲染导航与任何页面内容：spec 要求
 * 未登录时不渲染导航，所以「壳」的创建本身就在登录成功之后。
 *
 * 401 的处置集中在这一层（design D4）：任意页面里的请求抛出 `UnauthorizedError`
 * 都由 `handleUnauthorized()` 清凭据、卸载路由、回到登录页并说明原因。页面自己不
 * 处理 401——散在各页里处理，迟早有一页会漏掉，表现就是「卡在一个空页面」。
 */

import './theme.css';
import './components.css';

import { UnauthorizedError, fetchAuthSession, logout } from './api.js';
import { h, render } from './dom.js';
import { navIcon } from './icons.js';
import { renderLogin } from './login.js';
import { navPlan } from './nav.js';
import { type RouterHandle, defineRoute, navigate, routes, startRouter } from './router.js';
import { renderTokenSetup } from './setup.js';
import { createShell } from './shell.js';
import { applyTheme, readThemeMode, watchSystemTheme } from './theme.js';
import { clearSession, hasSession, markLoggedIn } from './token.js';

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
  clearSession();
  renderLogin(
    app as HTMLElement,
    {
      onSuccess: () => showConsole(),
      // 登录校验时发现服务端其实没有凭据：不留后门，转首次设置页并保留刚输入的值
      onNeedsSetup: (typed) => showTokenSetup(typed),
    },
    reason,
  );
}

/**
 * 首次设置登录凭据。
 *
 * 只在服务端确实没有凭据时出现（启动分支用 `/health` 判定）。设置成功即进入控制台
 * ——值是我们刚提交的、服务端已确认写入，再走一次登录只是重复同一次校验。
 */
function showTokenSetup(initialValue = '') {
  router?.dispose();
  router = undefined;
  clearSession();
  renderTokenSetup(app as HTMLElement, { onDone: () => showConsole() }, initialValue);
}

/** 任意请求 401：统一清状态并回登录页 */
function handleUnauthorized() {
  // 已经在登录页时不再重复跳转，避免把用户刚输入的表单刷掉
  if (!hasSession()) return;
  showLogin('登录已失效，请重新登录。');
}

/** 页面布局：宽屏左侧导航常驻，窄屏顶栏 + 抽屉（形态完全由 components.css 决定） */
function showConsole() {
  /**
   * 退出登录。
   *
   * 先请服务端清 Cookie（`Max-Age=0`），再回登录页——只清本地标记的话，Cookie
   * 还在有效期内，下次刷新又会被当成已登录。服务端调用失败也照常退出：宁可多输
   * 一次凭据，也不要让「点了退出却退不出去」。凭据本身从不进浏览器存储，所以
   * 这里没有「清本地凭据」这一步。
   */
  const exit = () => {
    void logout().catch(() => undefined);
    showLogin('已退出登录。');
  };

  /**
   * 外壳只负责结构与开关，导航里画哪几项仍由这里决定。
   *
   * `createShell` 把「顶栏 + 抽屉」的行为隔离出去，是为了让它能被 `node --test`
   * 直接导入断言（`main.ts` 一导入就要取 `#app`，Node 里导不进来）。
   */
  const shell = createShell({
    brand: [h('div', { class: 'nav__logo' }, 'Mi'), h('div', null, 'MiGPT 控制台')],
    onExit: exit,
    // 底栏只放「退出登录」。凭据怎么存、存多久是部署与安全细节，控制台里不解释。
    footer: [
      h('button', { class: 'btn btn--ghost btn--sm', type: 'button', onclick: exit }, '退出登录'),
    ],
  });

  const { navItems, settingsItem, content, setActive } = shell;

  /**
   * 「设置」单独固定在底栏上方，不跟其余七项一起滚。
   *
   * 它不是一页业务数据，而是会**改变其它所有页**的入口（前缀、凭据、模型地址）。
   * 跟着列表滚到末尾会带来两个具体后果：窄屏上一屏放不下八项时，它会被折叠到视口外，
   * 用户找不到「改配置」的入口；而它自己常被打开，滚下去再滚回来是最烦的一种日常操作。
   * 放到「退出登录」正上方，这一栏就成为稳定的「元操作区」：上面是八页内容，下面是
   * 设置与退登。窄屏下抽屉沿用同一套结构，所以这条保证在两种形态下都成立。
   */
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

    // 顶栏标题与侧栏标签同源：两处各写一份文案迟早会漂开
    const active = all.find((route) => route.id === activeId);
    setActive(activeId, active?.label ?? 'MiGPT 控制台');
  };

  render(app, shell.root);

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

/**
 * 启动分支。
 *
 * 先问服务端「我现在是什么状态」（`GET /auth/session`，不鉴权）：
 *
 * - `authenticated: true` → 进控制台（Cookie 还在有效期内）；
 * - `enabled: false` → 服务端没设密码，渲染首次设置页；此时除「设置密码」之外的
 *   请求全部 401，所以绝不能进控制台（旧行为是渲染一个任何输入都能通过的登录框
 *   再挂警告，那等于让人在一个对公网开放的实例里继续操作）；
 * - 其余（没登录 / Cookie 过期 / 凭据被换掉）→ 登录页。
 *
 * 不再看本地是否存过凭据：唯一有资格回答「登录着吗」的是服务端。`/auth/session`
 * 本身失败（断网、服务没起）时回落登录页并说明原因。
 */
async function start() {
  try {
    const session = await fetchAuthSession();
    if (session.enabled === false) {
      showTokenSetup();
      return;
    }
    if (session.authenticated) {
      markLoggedIn();
      showConsole();
      return;
    }
    showLogin();
  } catch {
    showLogin('无法读取服务状态：请确认服务正在运行，然后再登录。');
  }
}

void start();
