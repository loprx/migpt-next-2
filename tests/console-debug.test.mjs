import assert from 'node:assert/strict';
import test from 'node:test';

import { findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 调试页（tasks 7.1 的实测暴露点）。
 *
 * 这一页要在**本地起真服务**时才看得出的问题：`/api/say` 与 `/api/ask` 在音箱通道
 * 未就绪时返回 503，而 `assertConfigured()` 缺环境变量时**也是** 503。页面原来把
 * 两者都说成「配置不完整」，于是小米账号没登录的用户会照着去补一个本来就不缺的
 * 环境变量。这类「提示指错方向」的缺陷单元测试抓不到，只能靠实跑发现，所以要把它
 * 钉死在用例里。
 *
 * 另一条硬要求：`speak` 必须严格取自开关（关闭时不占用音箱），不能靠服务端默认值。
 */

installDom();

const { renderDebug } = await import('../packages/console/dist/test/pages.js');

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), init, body: init.body });
    const { status = 200, body = '{}' } = await handler(String(path), init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      headers: { get: () => 'application/json' },
    };
  };
  return calls;
}

/** 页面用 `void fn()` 触发异步链，没有可 await 的句柄 */
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function submitWith(root, text) {
  const textarea = findElement(root, (el) => el.tagName === 'TEXTAREA');
  assert.ok(textarea, '要有提问输入框');
  textarea.value = text;
  const form = findElement(root, (el) => el.tagName === 'FORM');
  assert.ok(form, '要有提问表单');
  form.fire('submit', { preventDefault() {} });
}

/** 点开关把「用音箱朗读」切到关闭 */
function turnSpeakOff(root) {
  // `type` 走 setAttribute（DOM shim 的属性表），不是直属性
  const checkbox = findElement(
    root,
    (el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'checkbox',
  );
  assert.ok(checkbox, '要有朗读开关');
  checkbox.checked = false;
  checkbox.fire('change', { target: checkbox });
}

test('音箱通道未就绪的 503 不能被说成「配置不完整」', async () => {
  stubFetch((path) => {
    if (path.endsWith('/api/ask')) {
      return { status: 503, body: JSON.stringify({ ok: false, error: '音箱通道尚未就绪（MiNA / MIoT 均未初始化）' }) };
    }
    return { status: 200, body: '{}' };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();

  submitWith(container, '今天天气怎么样');
  await flush();

  const text = textOf(container);
  assert.match(text, /音箱通道还没就绪/, '要指向真正的下一步');
  assert.ok(!/配置不完整/.test(text), '配置其实是齐的，不能说成配置问题');
  assert.match(text, /小米账号/, '要说明多半是登录没成功');
  assert.match(text, /关掉/, '要给出「只想看文字」的绕行办法');
});

test('缺环境变量时的 503 仍然指向「配置不完整」', async () => {
  stubFetch((path) => {
    if (path.endsWith('/api/ask')) {
      return {
        status: 503,
        body: JSON.stringify({ ok: false, error: '配置不完整，缺少：MI_USER_ID（请在应用设置里补齐）' }),
      };
    }
    return { status: 200, body: '{}' };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();

  submitWith(container, '你好');
  await flush();

  const text = textOf(container);
  assert.match(text, /配置不完整/, '这一条本来就要说配置');
  assert.match(text, /MI_USER_ID/, '要带着缺哪个变量');
  assert.ok(!/音箱通道还没就绪/.test(text), '不能反过来误报音箱问题');
});

test('关掉朗读开关后，请求体里的 speak 必须是 false', async () => {
  const calls = stubFetch((path) => {
    if (path.endsWith('/api/ask')) {
      return {
        status: 200,
        body: JSON.stringify({ ok: true, question: '你好', answer: '你好呀', spoke: false }),
      };
    }
    return { status: 200, body: '{}' };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();

  turnSpeakOff(container);
  submitWith(container, '你好');
  await flush();

  const askCall = calls.find((call) => call.path.endsWith('/api/ask'));
  assert.ok(askCall, '要真的发出提问请求');
  const payload = JSON.parse(askCall.body);
  assert.equal(payload.speak, false, '关掉就不能让服务端按默认值 true 去占用音箱');
  assert.match(textOf(container), /仅文字/, '界面要明说这次没占音箱');
});
