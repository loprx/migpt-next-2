/**
 * 极简 hash 路由。
 *
 * 用 hash 而不是 History API：服务端对页面前缀下的任意子路径已做 SPA 兜底，但 hash 路由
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
/**
 * 「已经在这个页面，只换子定位」时的回调。
 *
 * 页面注册时给一次；`navigate(id, false, sub)` 在页面已渲染的情况下直接调它，
 * 而不是整页重画——重画会丢掉用户正在填的草稿。
 */
let subHandler: ((sub: string | undefined) => void) | undefined;

export function defineRoute(route: Route, handler: RouteHandler) {
  entries.push({ route, handler });
}

export function routes(): Route[] {
  return entries.map((entry) => entry.route);
}

/**
 * 路由地址的支持范围。
 *
 * 除了 `#/tools` 这种纯路由键，也认 `#/settings/大模型` 这样的**子定位**：设置页有
 * 七个页签，概览的「去补配置」必须能直接落到对应那一组，否则用户点了还得自己
 * 再找一遍——那正是这句提示想省掉的事。
 *
 * 子定位放在 hash 里而不是查询参数里：hash 路由下刷新会保留它，页面一进入就能读到；
 * 查询参数在 `#` 之后的部分里同样不会发给服务端，但和路由键拆成两处后，
 * `currentRouteId` 与「默认页」两处判断容易分叉。
 */
export interface RouteTarget {
  /** 路由键，同时在地址栏里作为 `#/<id>` 的第一段 */
  id: string;
  /** 可选子定位，例如设置页要选中的分组 */
  sub?: string;
}

/** 当前路由目标；地址栏没有 hash 时回落到第一个已就绪的路由 */
export function currentTarget(): RouteTarget {
  const raw = location.hash.replace(/^#\/?/, '').trim();
  const [head = '', ...rest] = raw.split('/');
  // `decodeURIComponent(undefined)` 会变成字符串 "undefined"：先判长度再解码
  const sub = rest.length > 0 ? decodeURIComponent(rest.join('/')) : undefined;
  if (head && entries.some((entry) => entry.route.id === head)) {
    return sub ? { id: head, sub } : { id: head };
  }
  const fallback =
    entries.find((entry) => entry.route.ready)?.route.id ?? entries[0]?.route.id ?? '';
  return { id: fallback };
}

/** 当前路由 id（不含子定位）；保留这个形状，调用方不需要知道子定位 */
export function currentRouteId(): string {
  return currentTarget().id;
}

/**
 * 跳到某个页面，可带子定位。
 *
 * 子定位不触发重渲染：同一个页面已经在屏幕上时，只把 hash 换成新值再交给页面的
 * `applySub`（由页面自己决定「选中哪个分组」）。否则每次跳转都整页重画，用户
 * 刚输入的东西会丢。
 */
export function navigate(id: string, replace = false, sub?: string) {
  const target = sub ? `#/${id}/${encodeURIComponent(sub)}` : `#/${id}`;
  if (replace) {
    history.replaceState(null, '', target);
    // replaceState 不触发 hashchange，手动跑一次
    void renderCurrent();
    return;
  }
  // 已经在这个页面：只换 hash 并把子定位交给它，不重渲染
  if (currentRouteId() === id && mount && mount.dataset.rendered === '1') {
    location.hash = target;
    subHandler?.(sub);
    return;
  }
  location.hash = target;
}

/**
 * 注册「只换子定位」的回调；传 `undefined` 注销。
 *
 * 只有当前页会用到它，所以是后写覆盖：页面切换时由新页面的 `render` 重新注册即可。
 */
export function onSubLocation(handler: ((sub: string | undefined) => void) | undefined) {
  subHandler = handler;
}

async function renderCurrent() {
  // 换页就丢掉上一页注册的子定位回调：否则从设置页切走后，别处再跳设置页会打到
  // 已经不在 DOM 上的那份旧闭包，页签看着没反应
  subHandler = undefined;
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

/**
 * 只把子定位写进地址栏，不重渲染、也不触发页面的子定位回调。
 *
 * 页面内部的页签点击用它：页签的选中态是页面自己的状态，地址栏只是把它记下来
 * （复制链接、刷新后回到同一个页签）。不能走 `navigate()`——那条路会调页面的
 * 子定位回调，而回调又会重画页签，形成一次无意义的往返。
 */
export function replaceSub(id: string, sub?: string) {
  const target = sub ? `#/${id}/${encodeURIComponent(sub)}` : `#/${id}`;
  history.replaceState(null, '', target);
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
      subHandler = undefined;
    },
  };
}
