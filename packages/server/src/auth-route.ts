/**
 * `/auth/session`、`/auth/login`、`/auth/logout`：登录状态的读写。
 *
 * # 为什么不复用 `GET /settings` 做登录校验
 *
 * 旧实现用「带候选凭据请求 `/settings`」来验证 token，为此还得再发一次故意错误的
 * 凭据判断服务端有没有开鉴权。现在凭据由 Cookie 承载，验证与「种 Cookie」必须是
 * **同一个动作**：分成两步时，第一步成功、第二步失败会出现「校验通过了但没登录上」。
 * 所以这里用 `POST /auth/login` 一并完成「比对 + 写 Cookie」。
 *
 * # 三个接口的鉴权位置
 *
 * - `session`：**不鉴权**，它本来就是在问「我登录了吗」；
 * - `login`：**不鉴权**，它就是拿凭据来换会话的；
 * - `logout`：**不鉴权**，作废一条会话不需要权限（令牌本身就是所有权证明）。
 *
 * 其余接口的鉴权仍由 `index.ts` 统一判断，这里不重复。
 *
 * # Cookie 里是会话令牌，不是 `API_TOKEN`
 *
 * 登录成功时服务端签发一条随机会话（`auth-sessions.ts`），Cookie 里放这条令牌的
 * 原文，库里只留它的哈希。于是：令牌泄漏最多活到 `AUTH_COOKIE_DAYS`、能单条作废、
 * 换 `API_TOKEN` 时全部旧会话立即失效。`session` 也只认会话，不再直接比对 Cookie
 * 与 `API_TOKEN`——后者会让「Cookie 里放原文」的旧形态继续被当成有效登录。
 *
 * # 凭据不在响应体里回显
 *
 * `session` 只说「登录与否 / 有效期几天 / 服务端有没有开鉴权」。把 token 写回正文等于
 * 让 `HttpOnly` 白设一次。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { AuthSessionStore } from './auth-sessions.js';
import { clearCookie, cookieFor, isSecureRequest, kAuthCookie, readCookie } from './auth.js';
import type { AppSettings } from './config.js';

export interface AuthRouteOptions {
  /** 现取设置：凭据与有效期都可能被页面热改 */
  settings: () => AppSettings;
  /** 会话存储：登录时签发，会话检查与退出时校验/作废 */
  sessions: AuthSessionStore;
}

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, limit = 4 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 处理 `/auth/*`。命中返回 `true`。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物）
 */
export async function handleAuth(
  req: IncomingMessage,
  res: ServerResponse,
  rel: string,
  options: AuthRouteOptions,
): Promise<boolean> {
  if (rel !== '/auth/session' && rel !== '/auth/login' && rel !== '/auth/logout') return false;

  const settings = options.settings();
  const apiToken = settings.apiToken;
  const enabled = !!apiToken;
  const sessions = options.sessions;

  if (rel === '/auth/session') {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, error: '会话状态只支持 GET。' });
      return true;
    }
    const cookie = readCookie(req.headers.cookie, kAuthCookie);
    json(res, 200, {
      ok: true,
      /**
       * 服务端是否在鉴权。`false` 时**任何业务请求都 401**，页面要转首次设置页
       * 而不是登录页——那里是未设置实例唯一的入口。
       */
      enabled,
      /**
       * 这次请求是否已通过鉴权：会话有效，或带了正确的 Bearer 头。
       *
       * 没设置密码时为 `false`：早期实现这里给 `true`（「反正都放行」），结果页面
       * 在未设置的实例上直接进控制台，一打开就是满屏 401。门关着就是没登录。
       */
      authenticated:
        enabled && apiToken
          ? sessions.verify(cookie ?? '', apiToken) || bearerMatches(req, apiToken)
          : false,
      /** 登录会话的有效期，供页脚写明「几天内免登录」 */
      days: settings.authCookieDays,
    });
    return true;
  }

  if (req.method !== 'POST') {
    json(res, 405, { ok: false, error: `${rel} 只支持 POST。` });
    return true;
  }

  if (rel === '/auth/logout') {
    /**
     * 先作废会话本身，再清 Cookie：只清 Cookie 的话，那个令牌在被拿走的情况下
     * 仍然有效到到期为止；只作废会话不清 Cookie 的话，浏览器会一直带着一条必然
     * 被拒的令牌发请求。两件事都要做。
     */
    const cookie = readCookie(req.headers.cookie, kAuthCookie);
    if (cookie) sessions.revoke(cookie);
    res.setHeader('Set-Cookie', clearCookie(settings.basePath));
    json(res, 200, { ok: true });
    return true;
  }

  // /auth/login
  let body: Record<string, unknown> = {};
  try {
    const raw = await readBody(req);
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    body = parsed as Record<string, unknown>;
  } catch (error) {
    json(res, 400, { ok: false, error: (error as Error)?.message ?? '请求体不是合法 JSON' });
    return true;
  }

  const candidate = typeof body.token === 'string' ? body.token.trim() : '';

  /**
   * 服务端没设凭据：任何输入都能「登录成功」，这等于给首次设置页留了后门。
   * 所以**不种 Cookie**，如实告诉页面「鉴权没开」。
   */
  if (!enabled) {
    json(res, 200, { ok: true, authDisabled: true, enabled: false });
    return true;
  }

  if (!candidate || candidate !== apiToken) {
    json(res, 401, { ok: false, error: '凭据无效：与服务端的 API_TOKEN 不一致。' });
    return true;
  }

  /**
   * 签发一条会话并把令牌写进 Cookie。
   *
   * 每次都新签一条，不复用请求里已有的——登录动作的语义就是「这一台设备开一段
   * 新会话」，复用在令牌已泄漏时把新登录也拖进旧范围。
   */
  const token = sessions.issue(apiToken, settings.authCookieDays);
  res.setHeader(
    'Set-Cookie',
    cookieFor(token, {
      basePath: settings.basePath,
      days: settings.authCookieDays,
      secure: isSecureRequest(req),
    }),
  );
  json(res, 200, { ok: true, enabled: true, days: settings.authCookieDays });
  return true;
}

/** 是否带着正确的 `Authorization: Bearer`（会话检查用；与会话令牌二选一） */
function bearerMatches(req: IncomingMessage, apiToken: string): boolean {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') && header.slice(7).trim() === apiToken;
}
