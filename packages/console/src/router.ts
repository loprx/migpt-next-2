/**
 * 极简 hash 路由。
 *
 * 用 hash 而不是 History API：服务端对 `/console/*` 已做 SPA 兜底，但 hash 路由
 * 能让「刷新后停在当前页」在不依赖任何服务端约定的前提下成立，也让静态预览
 * （直接打开 dist/index.html）可以工作。
 */

export interface Route {
  /** 路由键，同时写进地址栏 hash */
  id: string;
  /** 侧栏显示名 */
  label: string;
  /** 该路由是否已有真实数据来源；未接入的在侧栏里弱化显示 */
  ready: boolean;
}

export type RouteHandler = (container: HTMLElement) => void | Promise<void>;

interface Entry {
  route: Route;
  handler: RouteHandler;
  /** 只订阅一次的渲染函数；null 表示每次进入都重新渲染 */
}

const entries: Entry[] = [];
let current: string | undefined;
let mount: HTMLElement | undefined;
let onChange: ((id: string) => void) | undefined;

export function defineRoute(route: Route, handler: RouteHandler) {
  entries.push({ route, handler });
}

export function routes(): Route[] {
  return entries.map((entry) => entry.route);
}

/** 当前路由 id；地址栏没有 hash 时回落到第一个已就绪的路由 */
export function currentRouteId(): string {
  const raw = location.hash.replace(/^#\/?/, '').trim();
  if (raw && entries.some((entry) => entry.route.id === raw)) return raw;
  return entries.find((entry) => entry.route.ready)?.route.id ?? entries[0]?.route.id ?? '';
}

export function navigate(id: string, replace = false) {
  const target = `#/${id}`;
  if (replace) history.replaceState(null, '', target);
  else location.hash = target;
  // replaceState 不触发 hashchange，手动跑一次
  if (replace) void renderCurrent();
}

async function renderCurrent() {
  const id = currentRouteId();
  if (!mount) return;

  // 同一个路由重复触发（例如 replace 后手动调用）不重渲染，避免丢输入框内容
  if (id === current && mount.dataset.rendered === '1') {
    onChange?.(id);
    return;
  }

  current = id;
  const entry = entries.find((item) => item.route.id === id);
  if (!entry) return;

  mount.dataset.rendered = '1';
  onChange?.(id);
  await entry.handler(mount);
}

export interface RouterHandle {
  /** 强制重渲染当前路由（登录成功后用） */
  refresh: () => void;
  /** 卸载：退出登录回到登录页时必须调用，否则每次登录都会多留一个 hashchange 监听 */
  dispose: () => void;
}

/** 挂载路由容器；返回刷新与卸载两个动作 */
export function startRouter(container: HTMLElement, listener: (id: string) => void): RouterHandle {
  mount = container;
  onChange = listener;

  const onHashChange = () => void renderCurrent();
  window.addEventListener('hashchange', onHashChange);
  void renderCurrent();

  return {
    refresh: () => {
      // 清掉标记再渲染一次
      if (mount) delete mount.dataset.rendered;
      current = undefined;
      void renderCurrent();
    },
    dispose: () => {
      window.removeEventListener('hashchange', onHashChange);
      mount = undefined;
      onChange = undefined;
      current = undefined;
    },
  };
}
