/**
 * 首次设置登录凭据。
 *
 * # 什么时候出现
 *
 * 服务端没有配置 `API_TOKEN` 时，`authorized()` **拒绝**所有请求（`auth.ts`），
 * 只留「写入密码」这一发在 `index.ts` 里放行。旧版本是「空值放行」并在概览页挂一条
 * 警告——那等于把一个还没设密码的实例完整交给公网。现在改成：未设置时控制台只渲染
 * 这一页，其余接口一律 401，设完密码才进入。
 *
 * # 为什么不是登录页的一个「模式」
 *
 * 两页的成功路径不同：登录页是「校验已有的值，通过就进」，这里是「写入一个新的值，
 * 写完才进」。合成一页后每个分支都要先问「现在是哪种模式」，而这正是最容易写出
 * 「设了却没生效」的地方。分开之后，首次设置页只有一条成功路径。
 *
 * # 校验只两条
 *
 * 长度 ≥ 8、两次输入一致。**不设字符集规则**：凭据是任意字符串，中文、符号都合法，
 * 前端猜规则只会产生假失败。长度下限的理由也很直接——4 位凭据在公网上几分钟就能
 * 撞开，「设了」等于没设。
 *
 * # 写入走既有接口
 *
 * `POST /settings` 的 `apiToken` 项本来就在服务端的鉴权门豁免名单里（`kGateExempt`），
 * 否则「设凭据」这个动作自己就会被门挡住。所以这里不新增任何接口，也不带 `revision`
 * ——没有写行为配置，不参与并发保护。
 */

import { ApiError, login, saveSettings } from './api.js';
import { h, render } from './dom.js';
import { markLoggedIn } from './token.js';
import { notice } from './ui.js';

/** 凭据最短长度：低于它的值在公网等于没设 */
export const kMinTokenLength = 8;

export interface TokenSetupCallbacks {
  /** 保存成功且会话凭据已更新；调用方负责进入控制台 */
  onDone: () => void;
}

/**
 * @param initialValue 从登录页转过来时，用户刚输入的值作为初值。
 *   这种情况下服务端其实没有凭据（登录探测发现的），用户已经表达过「想用这串」，
 *   让他再输一遍是最没必要的一次重复。
 */
export function renderTokenSetup(
  container: HTMLElement,
  callbacks: TokenSetupCallbacks,
  initialValue = '',
) {
  const first = h('input', {
    class: 'input',
    id: 'setup-api-token',
    type: 'password',
    name: 'api-token',
    autocomplete: 'new-password',
    placeholder: `至少 ${kMinTokenLength} 个字符`,
    spellcheck: 'false',
  }) as HTMLInputElement;

  const second = h('input', {
    class: 'input',
    id: 'setup-api-token-confirm',
    type: 'password',
    name: 'api-token-confirm',
    autocomplete: 'new-password',
    placeholder: '再输入一次',
    spellcheck: 'false',
  }) as HTMLInputElement;

  first.value = initialValue;

  const submit = h(
    'button',
    { class: 'btn btn--primary btn--block', type: 'submit' },
    '保存并进入控制台',
  ) as HTMLButtonElement;

  const message = h('div', { class: 'stack', style: 'gap:10px' });

  const setBusy = (busy: boolean) => {
    submit.disabled = busy;
    first.disabled = busy;
    second.disabled = busy;
    submit.textContent = busy ? '正在保存…' : '保存并进入控制台';
  };

  const showMessage = (...nodes: Array<Node | string>) => {
    render(message, ...nodes);
  };

  /** 本地校验；返回不合格时的说明，合格返回 undefined */
  const validate = (value: string): string | undefined => {
    if (value.length < kMinTokenLength) {
      return `密码至少需要 ${kMinTokenLength} 个字符。`;
    }
    if (second.value !== value) {
      return '两次输入不一致。如果用了密码管理器自动填充，请清空后重新输入。';
    }
    return undefined;
  };

  const form = h(
    'form',
    {
      class: 'login__form',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        const value = first.value;

        const problem = validate(value);
        if (problem) {
          showMessage(notice('bad', problem));
          (value.length < kMinTokenLength ? first : second).focus();
          return;
        }

        setBusy(true);
        try {
          const response = await saveSettings({ set: { apiToken: value } });
          const failed = response.results.find((item) => !item.ok);
          if (failed) {
            // 207：只有这一项，所以它的失败就是整次提交的失败
            showMessage(
              notice(
                'bad',
                h('div', null, '保存失败。'),
                h('div', { class: 'small' }, failed.error ?? '服务端未给出原因。'),
              ),
            );
            return;
          }

          /**
           * 凭据取**响应回显**而不是输入框里的值。
           *
           * `secrets.set` 会 trim 后存库（见 `settings/secrets.ts`）；输入框里若带着
           * 首尾空格，拿它去登录就会与服务端的值比对不上——症状是「刚设完就 401」，
           * 几乎查不出原因。
           */
          const echoed = response.fields.find((field) => field.path === 'apiToken')?.value;
          const chosen = typeof echoed === 'string' && echoed ? echoed : value.trim();

          /**
           * 设置成功后再换一条登录会话（重新登录一次）。
           *
           * `POST /settings` 是「写库」，不种 Cookie；随后调 `/auth/login` 才算真正
           * 登录上。两步都成功才进控制台——只写库就跳过去的话，第一次刷新立刻 401，
           * 用户会以为刚设的凭据没生效。
           */
          await login(chosen);
          markLoggedIn();
          callbacks.onDone();
        } catch (error) {
          const hint =
            error instanceof ApiError
              ? error.status === 0
                ? '服务没有响应：请确认它正在运行，且你打开的是同一个服务地址。'
                : error.message
              : ((error as Error)?.message ?? '未知错误');

          /**
           * 设置库不可用（409）时，凭据写不进库，而实例又对任何请求放行。
           * 这一步只能靠部署侧解决，所以直接给出口，不让用户在表单里反复试。
           */
          const storageBroken = error instanceof ApiError && error.status === 409;
          showMessage(
            notice(
              'bad',
              h('div', null, storageBroken ? '无法保存：设置库不可用。' : '无法完成保存。'),
              h('div', { class: 'small' }, hint),
              storageBroken
                ? h(
                    'div',
                    { class: 'small' },
                    '此时服务没有任何可用密码，除这一页外的请求都会被拒绝。请改用环境变量 API_TOKEN 部署并重启，或处理设置库的写入权限后刷新本页。',
                  )
                : null,
            ),
          );
        } finally {
          setBusy(false);
        }
      },
    },
    h(
      'div',
      { class: 'field' },
      h('label', { class: 'field__label', for: 'setup-api-token' }, '密码'),
      first,
    ),
    h(
      'div',
      { class: 'field' },
      h('label', { class: 'field__label', for: 'setup-api-token-confirm' }, '确认密码'),
      second,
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
          h('h1', { class: 'login__title' }, '设置登录密码'),
          h('p', { class: 'login__sub' }, '这个实例还没有登录密码，先设一个再开始使用'),
        ),
      ),
      notice(
        'warn',
        h('div', null, '设置完成之前，除了这一页，其它接口一律拒绝访问——不会向任何访客开放数据。'),
      ),
      form,
    ),
  );

  render(container, view);
  first.focus();
}
