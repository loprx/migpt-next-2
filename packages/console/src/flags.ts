/**
 * 会话级标记。
 *
 * 与凭据分开存放：凭据是「我是谁」，这些标记描述「服务当前处于什么状态」。
 * 都只活在 `sessionStorage` 里，关标签即失效——它们只是提示，不是事实来源，
 * 真正的判据始终是服务端响应。
 */

const kAuthDisabled = 'migpt.authDisabled';

/**
 * 服务未设置 `API_TOKEN`。
 *
 * 登录时通过「故意错误的凭据也被放行」探测到（见 api.ts 的 checkToken）。
 * 这件事必须在概览页持续可见，而不是登录时提示一次就消失——否则用户会以为
 * 自己在一个受保护的界面里操作。
 */
export function authDisabled(): boolean {
  try {
    return sessionStorage.getItem(kAuthDisabled) === '1';
  } catch {
    return false;
  }
}

export function setAuthDisabled(value: boolean) {
  try {
    if (value) sessionStorage.setItem(kAuthDisabled, '1');
    else sessionStorage.removeItem(kAuthDisabled);
  } catch {
    // 存储不可用时丢掉这条提示，不影响任何功能
  }
}
