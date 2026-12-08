/**
 * 导航清单。
 *
 * 单独成模块而不是留在 `main.ts` 里：`main.ts` 在导入时就要取 `#app` 并构造整个壳，
 * 测试里没有 DOM，导不进来。但「设置页有没有接进导航」是一件必须能被断言的事——
 * 靠人工点一遍不算验证，下次有人改 `navEntries` 时也没人拦。
 *
 * 这里只描述**有哪些页、什么顺序、怎么渲染**，不碰 DOM 与路由注册：注册留在
 * `main.ts`，因为这个模块要能在纯 Node 里被导入。
 */

import { renderDebug } from './pages/debug.js';
import { renderDevices } from './pages/devices.js';
import { renderMemory } from './pages/memory.js';
import { renderOverview } from './pages/overview.js';
import { renderRequests } from './pages/requests.js';
import { renderSessions } from './pages/sessions.js';
import { renderSettings } from './pages/settings.js';
import { renderTools } from './pages/tools.js';
import { navigate } from './router.js';

export interface NavEntry {
  id: string;
  label: string;
  /** 页面的渲染函数：每一项都已接入，因此是必填 */
  handler: (container: HTMLElement) => void | Promise<void>;
}

/**
 * 顺序即导航顺序。
 *
 * 一份清单而不是「已接入数组 + 未接入数组」：分成两个数组时，导航顺序等于「先排完
 * 已接入、再排完未接入」，于是某一页接入之后会被顶到前面去，而它们的相对位置本来就
 * 该固定，接入与否只是样式和内容的差别。
 *
 * @param onUnauthorized 任意请求 401 时的统一处置（清凭据 + 回登录页）。作为参数传入
 *   而不是在这里直接引用 `main.ts` 的私有函数，是为了让本模块不依赖外壳。
 */
export function navPlan(onUnauthorized: () => void): NavEntry[] {
  /**
   * 「去补配置 / 去设置页」的统一入口。
   *
   * 由导航层注入而不是页面自己 `import navigate`：概览页与工具页都要跳设置页的某个
   * 分组，而它们不该各自知道路由怎么拼——两处拼法一分叉，就会出现一个能跳、一个
   * 跳到别处的怪现象。
   */
  const goto = (id: string, sub?: string) => navigate(id, false, sub);

  return [
    {
      id: 'overview',
      label: '概览',
      handler: (container) => renderOverview(container, { onUnauthorized, goto }),
    },
    {
      id: 'debug',
      label: '调试',
      handler: (container) => renderDebug(container, { onUnauthorized }),
    },
    {
      id: 'requests',
      label: '请求记录',
      handler: (container) => renderRequests(container, { onUnauthorized }),
    },
    {
      id: 'tools',
      label: '工具',
      handler: (container) => renderTools(container, { onUnauthorized }),
    },
    {
      id: 'devices',
      label: '设备',
      handler: (container) => renderDevices(container, { onUnauthorized }),
    },
    {
      id: 'sessions',
      label: '会话',
      handler: (container) => renderSessions(container, { onUnauthorized }),
    },
    {
      id: 'memory',
      label: '记忆',
      handler: (container) => renderMemory(container, { onUnauthorized }),
    },
    {
      id: 'settings',
      label: '设置',
      handler: (container) => renderSettings(container, { onUnauthorized }),
    },
  ];
}
