/**
 * 凭据保管。
 *
 * 只用 `sessionStorage`（键 `migpt.apiToken`）：
 * - 关标签即失效，符合「凭据不该长期留在共享电脑上」；
 * - 不写 `localStorage`：跨浏览器重启残留；
 * - 不写 Cookie：服务端没有会话机制，只会多一条不必要的攻击面。
 *
 * 凭据本身是服务端已有的 `API_TOKEN`，不引入第二套账号体系（design D4）。
 */

const kKey = 'migpt.apiToken';

/**
 * 内存副本。
 *
 * `sessionStorage` 在隐私模式或存储被禁用时会抛错，因此所有访问都包在 try 里；
 * 内存副本保证即使存储不可用，当前这一次会话仍能正常工作（只是关标签后必然重登）。
 */
let cached: string | undefined;

export function getToken(): string | undefined {
  if (cached !== undefined) return cached;
  try {
    const value = sessionStorage.getItem(kKey);
    cached = value ?? undefined;
    return cached;
  } catch {
    return undefined;
  }
}

export function setToken(token: string) {
  cached = token;
  try {
    sessionStorage.setItem(kKey, token);
  } catch {
    // 存储不可用时只留内存副本，不影响本次会话
  }
}

export function clearToken() {
  cached = undefined;
  try {
    sessionStorage.removeItem(kKey);
  } catch {
    // 同上：清不掉内存外的副本也不影响使用
  }
}

/** 凭据的不可读呈现：固定长度掩码，不泄露长度信息 */
export const kMaskedToken = '••••••••';
