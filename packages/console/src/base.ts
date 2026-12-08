/**
 * 页面挂载前缀。
 *
 * 页面不再写死挂在 `/console`：同一份镜像可能挂在站点根上，也可能被反向代理塞到
 * `/migpt` 这类子路径下。前缀由服务端在发出 `index.html` 时写进 `<meta>`，前端读它
 * 拼出接口地址——这样换前缀不需要重新构建前端产物。
 *
 * 读不到时回落到空串（也就是挂在根上）：单测里没有 DOM，`dist/test/api.js` 必须
 * 能在纯 Node 环境里跑；真实页面一定有这个 meta。
 */
const kMetaName = 'migpt-base';

export function pageBasePath(): string {
  if (typeof document === 'undefined') return '';
  const meta = document.querySelector(`meta[name="${kMetaName}"]`);
  const value = meta?.getAttribute('content')?.trim() ?? '';
  // 前缀是路径片段：去掉尾部 `/`，避免拼出 `//api`
  return value === '/' ? '' : value.replace(/\/+$/, '');
}

/** 接口前缀：`/api`（挂在根上）或 `/migpt/api` */
export function apiPrefix(): string {
  return `${pageBasePath()}/api`;
}
