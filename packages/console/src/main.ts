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
import { renderLogin } from './login.js';
import { renderDebug } from './pages/debug.js';
import { hasMissingPage, renderMissing } from './pages/missing.js';
import { renderOverview } from './pages/overview.js';
import { renderTools } from './pages/tools.js';
import { type RouterHandle, defineRoute, navigate, routes, startRouter } from './router.js';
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

  // 导航项按注册顺序渲染；未就绪的入口弱化显示，但**照样可点**——
  // 点进去能看到缺哪个接口，比藏起来有用（design D6）
  const paintNav = (activeId: string) => {
    render(
      navItems,
      ...routes().map((route) =>
        h(
          'button',
          {
            class: route.ready ? 'nav__item' : 'nav__item nav__item--pending',
            type: 'button',
            'aria-current': route.id === activeId ? 'page' : null,
            onclick: () => navigate(route.id),
          },
          route.label,
          route.ready ? null : h('span', { class: 'spacer' }),
          route.ready ? null : h('span', { class: 'small muted' }, '未接入'),
        ),
      ),
    );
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
 * 导航清单，**一份**而不是「已接入数组 + 未接入数组」。
 *
 * 两个数组分开放时，导航顺序等于「先排完已接入、再排完未接入」，于是「工具」接入
 * 之后会被顶到「请求记录」前面——而这两项的相对位置本来就该固定，接入与否只是
 * 样式和内容的差别。合成一份之后，顺序只由这里决定，某一页接入时只需改 `ready`
 * 与 `handler`，不必再挪动位置。
 */
type NavEntry =
  | {
      id: string;
      label: string;
      ready: true;
      handler: (container: HTMLElement) => void | Promise<void>;
    }
  | { id: string; label: string; ready: false };

/**
 * 顺序即导航顺序。未接入的页面照样注册：它们出现在导航里的理由（design D6）是
 * 「这些正是本版希望最终看到的东西」，完全隐藏会让监控端无从对应；在场并写明缺口，
 * 本身就是后续变更的可见进度。
 */
const navEntries: NavEntry[] = [
  {
    id: 'overview',
    label: '概览',
    ready: true,
    handler: (container) => renderOverview(container, { onUnauthorized: handleUnauthorized }),
  },
  {
    id: 'debug',
    label: '调试',
    ready: true,
    handler: (container) => renderDebug(container, { onUnauthorized: handleUnauthorized }),
  },
  { id: 'requests', label: '请求记录', ready: false },
  {
    id: 'tools',
    label: '工具',
    ready: true,
    handler: (container) => renderTools(container, { onUnauthorized: handleUnauthorized }),
  },
  { id: 'devices', label: '设备', ready: false },
  { id: 'sessions', label: '会话', ready: false },
  { id: 'memory', label: '记忆', ready: false },
];

for (const entry of navEntries) {
  if (entry.ready) {
    defineRoute({ id: entry.id, label: entry.label, ready: true }, entry.handler);
    continue;
  }
  // 没有说明卡片可渲染的入口直接跳过，避免点进去是一片空白
  if (!hasMissingPage(entry.id)) continue;
  const id = entry.id;
  defineRoute({ id, label: entry.label, ready: false }, (container) =>
    renderMissing(container, id),
  );
}

/* ---------- 启动 ---------- */

// 顶层兜底：任何没被页面捕获的 401 也要送回登录页，而不是留在控制台里
window.addEventListener('unhandledrejection', (event) => {
  if (event.reason instanceof UnauthorizedError) {
    event.preventDefault();
    handleUnauthorized();
  }
});

if (getToken()) showConsole();
else showLogin();
