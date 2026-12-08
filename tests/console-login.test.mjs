import assert from 'node:assert/strict';
import test from 'node:test';

import { findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 登录页。
 *
 * 凭据由服务端在 `POST /auth/login` 里比对并种 Cookie，页面只负责提交候选值与按
 * 结果分支。三条契约：
 *
 * 1. `authDisabled`（服务端没设 `API_TOKEN`）**不放行**：交给 `onNeedsSetup` 并带上
 *    用户刚输入的值——放行等于给首次设置页留了一条后门；
 * 2. 成功：只写一个「已登录」标记（`migpt.loggedIn`），**不存凭据值**；
 * 3. 401：停在原地，不标记已登录。
 */

installDom();

const { renderLogin } = await import('../packages/console/dist/test/pages.js');

function freshStorage() {
  const map = new Map();
  globalThis.sessionStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
  return map;
}

/** 按顺序返回响应：登录页每次提交只发一个请求（`POST /auth/login`） */
function stubFetch(responses) {
  let index = 0;
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), init });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      text: async () => next.body,
      headers: { get: () => 'application/json' },
    };
  };
  return calls;
}

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function loginInputForm(container) {
  return {
    input: findElement(container, (el) => el.tagName === 'INPUT'),
    form: findElement(container, (el) => el.tagName === 'FORM'),
  };
}

test('authDisabled：不放行，转首次设置页并带上刚输入的值', async () => {
  const store = freshStorage();
  stubFetch([{ status: 200, body: '{"ok":true,"authDisabled":true}' }]);

  const container = makeContainer();
  let success = 0;
  let handed = undefined;
  renderLogin(container, {
    onSuccess: () => { success += 1; },
    onNeedsSetup: (typed) => { handed = typed; },
  });

  const { input, form } = loginInputForm(container);
  input.value = 'typed-by-user';
  form.fire('submit', { preventDefault: () => {} });
  await flush();

  assert.equal(success, 0, 'authDisabled 不应进入控制台');
  assert.equal(store.get('migpt.loggedIn'), undefined, '不应标记已登录');
  assert.equal(handed, 'typed-by-user', '要把输入的值带进设置页');
});

test('凭据有效：标记已登录并进入控制台，浏览器里不存凭据值', async () => {
  const store = freshStorage();
  stubFetch([{ status: 200, body: '{"ok":true,"enabled":true,"days":7}' }]);

  const container = makeContainer();
  let success = 0;
  renderLogin(container, {
    onSuccess: () => { success += 1; },
    onNeedsSetup: () => assert.fail('凭据有效时不该转设置页'),
  });

  const { input, form } = loginInputForm(container);
  input.value = 'real-token';
  form.fire('submit', { preventDefault: () => {} });
  await flush();

  assert.equal(success, 1);
  assert.equal(store.get('migpt.loggedIn'), '1', '只留一个「已登录」标记');
  // 凭据值由 HttpOnly Cookie 承载，任何浏览器存储里都不该出现它
  for (const value of store.values()) {
    assert.notEqual(value, 'real-token', '凭据值不能落到 sessionStorage');
  }
});

test('凭据错误：停在登录页，不进入控制台也不转设置页', async () => {
  const store = freshStorage();
  stubFetch([{ status: 401, body: '{"ok":false,"error":"未授权"}' }]);

  const container = makeContainer();
  let success = 0;
  renderLogin(container, {
    onSuccess: () => { success += 1; },
    onNeedsSetup: () => assert.fail('401 不该转设置页'),
  });

  const { input, form } = loginInputForm(container);
  input.value = 'wrong';
  form.fire('submit', { preventDefault: () => {} });
  await flush();

  assert.equal(success, 0);
  assert.equal(store.get('migpt.loggedIn'), undefined, '401 不能标记已登录');
  // 只说结论，不解释凭据是什么、存在哪、多久过期
  assert.match(textOf(container), /密码错误/);
});

test('提示语保持克制：不写凭据来源、Cookie 有效期与 /health 出口', () => {
  freshStorage();
  const container = makeContainer();
  renderLogin(container, { onSuccess: () => {}, onNeedsSetup: () => {} });

  const text = textOf(container);
  for (const noise of ['访问凭据', 'Cookie', '免重登', '免鉴权', '/health']) {
    assert.equal(text.includes(noise), false, `登录页不该出现「${noise}」`);
  }
});

test('提交走 POST /auth/login，不再带 Authorization 头', async () => {
  freshStorage();
  const calls = stubFetch([{ status: 200, body: '{"ok":true,"enabled":true}' }]);

  const container = makeContainer();
  renderLogin(container, { onSuccess: () => {}, onNeedsSetup: () => {} });

  const { input, form } = loginInputForm(container);
  input.value = 'real-token';
  form.fire('submit', { preventDefault: () => {} });
  await flush();

  assert.equal(calls.length, 1, '一次请求完成比对与种 Cookie');
  assert.equal(calls[0].path, '/api/auth/login');
  assert.deepEqual(JSON.parse(calls[0].init.body), { token: 'real-token' });
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('登录页用「密码」称呼输入项，不暴露 API_TOKEN 字样', () => {
  freshStorage();
  const container = makeContainer();
  renderLogin(container, { onSuccess: () => {}, onNeedsSetup: () => {} });

  const text = textOf(container);
  assert.match(text, /密码/, '字段标签要写「密码」');
  assert.equal(text.includes('API_TOKEN'), false, '登录页不该出现 API_TOKEN');
  const { input } = loginInputForm(container);
  assert.equal(input.getAttribute('placeholder'), '输入密码');
});
