/**
 * 登录页。
 *
 * 凭据即服务端已有的 `API_TOKEN`（design D4）。这里不做任何本地格式校验——
 * token 是任意字符串，长度和字符集由部署者决定，前端猜规则只会产生假的失败。
 * 唯一的判据是服务端：以该凭据请求 `GET /config`。
 *
 * 三种结局要分清，它们对用户的含义完全不同：
 * - 校验通过且服务确实启用了鉴权 → 进控制台；
 * - 校验通过但**任何凭据**都通过 → 服务没设 `API_TOKEN`，登录门形同虚设，必须明说；
 * - 401 → 凭据错，停在原地。
 */

import { ApiError, checkToken } from './api.js';
import { h, render } from './dom.js';
import { setToken } from './token.js';
import { notice } from './ui.js';

export interface LoginCallbacks {
  /** 校验通过后进入控制台 */
  onSuccess: () => void;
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
    placeholder: '粘贴 API_TOKEN',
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
          showMessage(notice('bad', '请输入 API_TOKEN。它由部署时的环境变量 API_TOKEN 决定。'));
          input.focus();
          return;
        }

        setBusy(true);
        try {
          const result = await checkToken(candidate);

          if (result === 'invalid') {
            showMessage(
              notice(
                'bad',
                h('div', null, '凭据无效。'),
                h(
                  'div',
                  { class: 'small' },
                  '请确认它等于服务端环境变量 API_TOKEN 的值。若刚改过该变量，需要重启服务后才会生效。',
                ),
              ),
            );
            input.select();
            return;
          }

          // 'auth-disabled' 说明服务端没设 API_TOKEN——此时任何输入都能进来。
          // 仍然放行（否则用户在未启用鉴权的实例上会被永久挡在门外），
          // 但必须在概览页持续可见地提醒，而不是登录时说一句就消失。
          setToken(candidate);
          if (result === 'auth-disabled') {
            sessionStorage.setItem('migpt.authDisabled', '1');
          } else {
            sessionStorage.removeItem('migpt.authDisabled');
          }
          callbacks.onSuccess();
        } catch (error) {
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
      h('label', { class: 'field__label', for: 'api-token' }, 'API_TOKEN'),
      input,
      h(
        'span',
        { class: 'field__hint' },
        '这是服务端的访问凭据，与其它接口用的是同一个值。只保存在本标签页内，关闭后需重新登录。',
      ),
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
      h(
        'div',
        { class: 'login__foot' },
        '看不清通道状态或需要排查配置时，即使没有凭据也可以直接访问 /health 查看免鉴权的运行信息。',
      ),
    ),
  );

  render(container, view);
  input.focus();
}
