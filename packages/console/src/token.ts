/**
 * 登录状态的本地判定。
 *
 * # 凭据不再存在浏览器里
 *
 * 登录成功后，服务端用 `Set-Cookie` 种下 `HttpOnly` 的 `migpt_token`（`server/src/auth.ts`），
 * 有效期默认 7 天。页面脚本读不到它，也不该读得到：XSS 拿到的只有「已登录」这个事实。
 *
 * 因此这个模块**没有 `getToken()`**——凭据值在页面里根本不存在。它只回答两件事：
 *
 * 1. 「这次打开页面时，看起来是否已登录」：Cookie 是否可读由 `document.cookie` 判断
 *    （`HttpOnly` 的 Cookie 在这里看不到，所以这条判断必然返回「未登录」）。
 * 2. 兜底：老版本浏览器/环境里 `document.cookie` 不可用时，回落 `sessionStorage`
 *    里的一个**标记**（不是凭据），保证「刚登录就刷新」不会又弹回登录页。
 *
 * 真正的有效性一律由服务端判定：任一受保护接口返回 401 即视为未登录（`main.ts` 统一
 * 处置）。本地只能给出「看起来」，不能给出「确实」。
 */

const kFlagKey = 'migpt.loggedIn';

/** 内存副本：存储不可用时，本次页面生命周期内仍然记得「刚登录过」 */
let loggedIn = false;

/**
 * 看起来是否已登录。
 *
 * 只看 `sessionStorage` 里的标记：`HttpOnly` Cookie 在 `document.cookie` 里不可见，
 * 用它判断只会永远得到 false。标记在登录成功时写入、退出登录或 401 时清除。
 */
export function hasSession(): boolean {
  if (loggedIn) return true;
  try {
    return sessionStorage.getItem(kFlagKey) === '1';
  } catch {
    return false;
  }
}

/** 登录成功（或首次设置凭据成功）后标记已登录；真凭据已由服务端种进 Cookie */
export function markLoggedIn() {
  loggedIn = true;
  try {
    // 只存一个布尔标记，不存凭据值——共享电脑上丢了它也不构成泄露
    sessionStorage.setItem(kFlagKey, '1');
  } catch {
    // 存储不可用：只留内存副本，刷新后回登录页，不影响本次使用
  }
}

/** 退出登录或 401：清标记（Cookie 由服务端的登出接口清除） */
export function clearSession() {
  loggedIn = false;
  try {
    sessionStorage.removeItem(kFlagKey);
  } catch {
    // 同上
  }
}
