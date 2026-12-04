/**
 * 挂载前缀：页面、静态资源与接口的路径都由它派生。
 *
 * 为什么要它：同一份镜像可能挂在站点根上，也可能被反向代理塞到 `/migpt` 这类
 * 子路径下。前缀一旦写死在代码里（原来是 `/console`），后者就只能改代码重发版。
 * 现在只认配置 `BASE_PATH`（默认 `/`）：
 *
 * - 页面在 `<base>/`（原来那层多余的 `/console` 去掉）
 * - 接口在 `<base>/api/…`
 *
 * 抽成独立模块而不是塞进 `config.ts`：`console.ts` 与 `index.ts` 都要用它，
 * 而 `config.ts` 会连带引入引擎、模型客户端那一大坨——只做路径计算的地方不该
 * 为了几个字符串函数把那些都拖进来。
 */

/**
 * 归一化一个挂载前缀。
 *
 * 三件事：补前导 `/`（`migpt` 与 `/migpt` 是同一个意思）、去掉尾部 `/`（匹配时
 * 统一按无尾斜杠比较）、折叠重复斜杠（`//a` 与 `/a` 等价，否则 `//assets/x.js`
 * 会绕过前缀判断）。空串与 `/` 都表示挂在站点根上。
 *
 * 含空白、`?`、`#` 的返回 `undefined`：它们会让「前缀 + 子路径」的拼接产生歧义，
 * 属于配置错误，调用方应当报出来而不是猜一个。
 */
export function normalizeBasePath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  if (/[\s?#]/.test(trimmed)) return undefined;

  const collapsed = `/${trimmed}`.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return collapsed || '/';
}

/** 把子路径接到前缀下：`joinBase('/', 'assets/x')` → `/assets/x`，前缀为根时不会多出 `//` */
export function joinBase(basePath: string, sub: string): string {
  const base = basePath === '/' ? '' : basePath;
  const suffix = sub.replace(/^\/+/, '').replace(/\/+$/, '');
  return suffix ? `${base}/${suffix}` : base || '/';
}

/** 接口前缀：`/api`（挂在根上）或 `/migpt/api` */
export function apiBase(basePath: string): string {
  return joinBase(basePath, 'api');
}

/**
 * 旧版根路径接口（过渡兼容）。
 *
 * 线上已有部署脚本、监控探活和播报客户端在按 `/health`、`/ask` 这类根路径调；
 * 换前缀不能把它们一起改坏。正式地址是 `<base>/api/…`，这份兼容只为升级不中断，
 * 将来可以在确认没有外部调用后整段删掉。
 */
const kLegacyApiPaths = [
  '/health',
  '/livez',
  '/config',
  '/tools',
  '/tools/calls',
  '/say',
  '/ask',
  '/memory',
] as const;

/** 是否旧版根路径接口；按段匹配，避免 `/healthy` 这种前缀巧合被当成接口 */
export function isLegacyApiPath(path: string): boolean {
  return kLegacyApiPaths.some((item) => path === item || path.startsWith(`${item}/`));
}

/**
 * 把请求路径换算成「相对接口前缀」的路径，例如 `/api/health` → `/health`。
 *
 * 不在接口前缀下、也不是旧版根路径接口时返回 `undefined`——调用方据此把它当页面
 * 处理。这个区分很关键：一个打错的接口地址（`/api/helth`）必须拿到 404 JSON，
 * 而不是一份 HTML，否则排障时看不出自己拼错了。
 *
 * 挂在根上时额外认旧版根路径（见 `isLegacyApiPath`）；挂在子路径下不认，
 * 因为那时根路径属于别人（同一个域名下的其他应用）。
 */
export function apiRelativePath(path: string, basePath: string): string | undefined {
  const prefix = apiBase(basePath);
  if (path === prefix) return '/';
  if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);

  if (basePath === '/' && isLegacyApiPath(path)) return path;
  return undefined;
}
