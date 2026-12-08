/**
 * 鉴权判断与会话 Cookie。
 *
 * # 两种凭据载体，判定方式不同
 *
 * 1. `Authorization: Bearer <API_TOKEN>`——curl、脚本、别的服务用它，**逐字**比对
 *    `settings.apiToken`；
 * 2. `Cookie: migpt_token=<不透明令牌>`——控制台页面用它，登录成功后由服务端种下。
 *    令牌不是 `API_TOKEN`，而是一条**服务端签发的会话**：随机、只存哈希、自带到期
 *    时间、可单独作废（见 `auth-sessions.ts`）。
 *
 * 两者是「或」：任一通过即放行。不做时间恒定比较：Bearer 的 token 是用户自己填的
 * 长随机串，比较耗时的差异不足以从网络侧观测；会话令牌走哈希索引查询，与输入内容
 * 也无关。
 *
 * # 为什么会话要单独颁发，而不是把 API_TOKEN 写进 Cookie
 *
 * 原文 Cookie 一旦泄漏就永久可用：没有到期时间（除 Cookie 自身的）、服务端无从
 * 作废某一条、也无法「退出这台设备」。会话把这几件事都变成一次数据库操作。
 *
 * # Cookie 为什么由服务端种，而不是前端写
 *
 * - `HttpOnly`：页面脚本读不到值，XSS 拿不走凭据；
 * - 前端无从设置 `HttpOnly`，只能写 `document.cookie`（可被脚本读取）；
 * - 有效期（`Max-Age`）也只在服务端这一处定义，前端不必知道「几天」。
 *
 * `SameSite=Lax` 是这层 Cookie 的 CSRF 防线：跨站发起的 POST（含表单）不会带上它，
 * 而本站页面发出的请求照常携带。`Secure` 只在请求本身是 HTTPS 时加——本地 http
 * 部署若带 `Secure`，浏览器根本不会保存这条 Cookie。
 */

import type { IncomingMessage } from 'node:http';

/** Cookie 名。带 `migpt_` 前缀，同域下与其它应用的 Cookie 区分开 */
export const kAuthCookie = 'migpt_token';

const kSecondsPerDay = 24 * 60 * 60;

/**
 * 请求是否已通过鉴权。
 *
 * **没有设置登录密码时一律拒绝**。早期实现是「空值放行」——认为自建实例第一次
 * 打不开是硬伤；但那条放行把「还没设置」变成了「对公网完全开放」：能打开页面的人
 * 就能读记忆、看设备、改提示词。现在的做法是把未设置的实例锁成「只能完成首次设置」：
 * 页面照常发出（否则没有入口），`/auth/*` 与探活接口照常可答，**只有**写入登录密码
 * 那一条接口放行（`index.ts` 对 `POST /settings` 的定向豁免），其余全部 401。
 *
 * @param verifySession 校验 Cookie 里的会话令牌。不传时**只认** Bearer 头——
 *   Cookie 值等于 `API_TOKEN` 的旧形态不再被接受（那正是本改造要消灭的东西）。
 */
export function authorized(
  req: Pick<IncomingMessage, 'headers'>,
  settings: { apiToken?: string },
  verifySession?: (token: string) => boolean,
): boolean {
  if (!settings.apiToken) return false;
  const header = req.headers.authorization ?? '';
  const fromHeader = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (fromHeader === settings.apiToken) return true;
  const cookie = readCookie(req.headers.cookie, kAuthCookie);
  return cookie ? (verifySession?.(cookie) ?? false) : false;
}

/**
 * 从 `Cookie` 头里取一个值。
 *
 * 值可能是 URL 编码过的（`cookieFor` 就是这么写的），这里对应解码；解不开就按原样用，
 * 不把一个格式问题升级成 500。
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== name) continue;
    const raw = part.slice(at + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return undefined;
}

/**
 * 请求是否经由 HTTPS 到达。
 *
 * 反向代理后面 `req.socket.encrypted` 恒为 false，真正的事实写在 `X-Forwarded-Proto`；
 * 两者都要看，否则线上必须带 `Secure` 的 Cookie 会缺它。
 */
export function isSecureRequest(req: {
  headers: IncomingMessage['headers'];
  socket?: unknown;
}): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true;
  const proto = req.headers['x-forwarded-proto'];
  const value = Array.isArray(proto) ? proto[0] : proto;
  return typeof value === 'string' && value.split(',')[0]?.trim() === 'https';
}

export interface CookieOptions {
  /** 挂载前缀：Cookie 只该发给这个前缀下的接口 */
  basePath: string;
  /** 有效期（天）。默认 7 天，可由 `AUTH_COOKIE_DAYS` 改 */
  days: number;
  secure: boolean;
}

/**
 * 登录成功后要写回的 `Set-Cookie`。
 *
 * 值是一条**会话令牌**（`auth-sessions.ts` 签发的不透明串），不是 `API_TOKEN`。
 * `Path` 取挂载前缀而不是恒为 `/`：挂在 `/migpt` 时，Cookie 不该出现在同域其它应用的
 * 请求里。`HttpOnly` 挡住脚本读取，`SameSite=Lax` 挡住跨站 POST。
 *
 * `days` 必须与签发会话时用的有效期同源，否则会出现「Cookie 还在、会话已到期」
 * ——用户看到登录框反复弹出却说不清为什么。
 */
export function cookieFor(token: string, options: CookieOptions): string {
  const maxAge = Math.max(1, Math.round(options.days)) * kSecondsPerDay;
  return [
    `${kAuthCookie}=${encodeURIComponent(token)}`,
    `Path=${options.basePath}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Lax',
    options.secure ? 'Secure' : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/** 退出登录：让浏览器立刻删掉这条 Cookie。路径必须与写入时一致，否则删不掉 */
export function clearCookie(basePath: string): string {
  return [`${kAuthCookie}=`, `Path=${basePath}`, 'Max-Age=0', 'HttpOnly', 'SameSite=Lax'].join(
    '; ',
  );
}
