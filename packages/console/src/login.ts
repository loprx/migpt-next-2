/**
 * 登录页。
 *
 * 凭据即服务端已有的 `API_TOKEN`（design D4）。这里不做任何本地格式校验——
 * token 是任意字符串，长度和字符集由部署者决定，前端猜规则只会产生假的失败。
 * 唯一的判据是服务端：`POST /auth/login` 比对凭据并签发一条登录会话
 * （Cookie 里是会话令牌，不是凭据原文）。
 *
 * 三种结局要分清，它们对用户的含义完全不同：
 * - 校验通过且服务确实启用了鉴权 → 进控制台（Cookie 已由服务端种好）；
 * - 校验通过但**任何凭据**都通过 → 服务没设 `API_TOKEN`，此时不放行，转首次设置页；
 * - 401 → 凭据错，停在原地。
 *
 * 凭据值不进任何浏览器存储：登录成功后页面只知道「已登录」这个事实。
 */

import { ApiError, UnauthorizedError, login } from './api.js';
import { h, render } from './dom.js';
import { markLoggedIn } from './token.js';
import { notice } from './ui.js';

export interface LoginCallbacks {
  /** 校验通过后进入控制台 */
  onSuccess: () => void;
  /**
   * 校验时发现服务端**根本没有**登录凭据（任何凭据都放行）。
   *
   * 正常路径下这不会发生：启动分支已经用 `/health` 判断过，没凭据的实例直接进
   * 首次设置页。这里处理的是两者短暂不一致的窄场景（换了实例、库没挂上就重启）。
   * 旧行为是放行并挂一条警告；现在改交回给调用方，由它渲染首次设置页——放行等于
   * 在首次设置页之外留了一条后门。
   *
   * @param typed 用户刚输入的值，作为设置页的初值
   */
  onNeedsSetup: (typed: string) => void;
}

/**
 * @param reason 来到登录页的原因（例如「凭据已失效」）。有值时在表单上方常驻显示，
 *   因为「为什么我又被登出了」是用户此刻唯一的疑问，不能只在跳转时一闪而过。
 */
export function renderLogin(container: HTMLElement, callbacks: LoginCallbacks, reason?: string) {
  const input = h('input', {
    class: 'input',
    type: 'password',
    name: 'api-token',
    autocomplete: 'current-password',
    placeholder: '输入密码',
    spellcheck: 'false',
  }) as HTMLInputElement;

  const submit = h(
    'button',
    { class: 'btn btn--primary btn--block', type: 'submit' },
    '登录',
  ) as HTMLButtonElement;

  const message = h('div', { class: 'stack', style: 'gap:10px' });

  // 原因先落在提示区里，用户一进来就看得见；提交后它会被新消息替换
  if (reason) render(message, notice('warn', h('div', null, reason)));

  const setBusy = (busy: boolean) => {
    submit.disabled = busy;
    input.disabled = busy;
    submit.textContent = busy ? '正在校验…' : '登录';
  };

  const showMessage = (...nodes: Array<Node | string>) => {
    render(message, ...nodes);
  };

  const form = h(
    'form',
    {
      class: 'login__form',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        const candidate = input.value.trim();
        if (!candidate) {
          showMessage(notice('bad', '请输入密码。'));
          input.focus();
          return;
        }

        setBusy(true);
        try {
          const result = await login(candidate);

          // 服务端没设 API_TOKEN，任何输入都能「登录成功」。
          // 不能放行——那等于给首次设置页留了一条绕过入口。把用户交给首次设置
          // 表单，并把他刚输入的值带过去，省掉一次重复输入。
          if (result.authDisabled) {
            callbacks.onNeedsSetup(candidate);
            return;
          }

          markLoggedIn();
          callbacks.onSuccess();
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            showMessage(notice('bad', '密码错误。'));
            input.select();
            return;
          }
          const hint =
            error instanceof ApiError && error.status === 0
              ? '服务没有响应：请确认它正在运行，且你打开的是同一个服务地址。'
              : ((error as Error)?.message ?? '未知错误');
          showMessage(
            notice('bad', h('div', null, '无法完成校验。'), h('div', { class: 'small' }, hint)),
          );
        } finally {
          setBusy(false);
        }
      },
    },
    h(
      'div',
      { class: 'field' },
      h('label', { class: 'field__label', for: 'api-token' }, '密码'),
      input,
    ),
    submit,
    message,
  );

  const view = h(
    'div',
    { class: 'login' },
    h(
      'div',
      { class: 'login__box' },
      h(
        'div',
        { class: 'login__brand' },
        h('div', { class: 'nav__logo' }, 'Mi'),
        h(
          'div',
          null,
          h('h1', { class: 'login__title' }, 'MiGPT 控制台'),
          h('p', { class: 'login__sub' }, '登录后可查看服务状态并驱动音箱'),
        ),
      ),
      form,
    ),
  );

  render(container, view);
  input.focus();
}
