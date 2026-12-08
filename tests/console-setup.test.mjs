import assert from 'node:assert/strict';
import test from 'node:test';

import { findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 首次设置登录凭据页。
 *
 * 这一页的价值在于「在服务端还没有凭据时，不让人一路裸奔着用」：本地校验不合格就
 * 一个请求都不发；保存成功后要**再换一次登录 Cookie**（`POST /auth/login`）才进入
 * 控制台——只写库不登录，第一次刷新立刻 401。断言全部落在这些外部行为上：
 *
 * 1. 不合格（过短 / 两次不一致）→ 不发请求、停在原地、给出可执行的说明；
 * 2. 合格 → `POST /settings`（只有 `set.apiToken`）+ `POST /auth/login`；
 * 3. 成功 → 标记已登录（不存凭据值），并调 `onDone`；
 * 4. 失败 → 不标记、不进入控制台，并区分「库不可用」。
 */

installDom();

const { renderTokenSetup, kMinTokenLength } = await import('../packages/console/dist/test/pages.js');

/** 「已登录」标记的值：凭据本身不在浏览器存储里 */
function loggedIn() {
  return globalThis.sessionStorage.getItem('migpt.loggedIn') ?? undefined;
}

function clearSession() {
  globalThis.sessionStorage.removeItem('migpt.loggedIn');
}

/** 一张干净的会话存储；每个用例都要从「没登录」开始 */
function freshStorage() {
  const map = new Map();
  globalThis.sessionStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
  return map;
}

/** 打桩 fetch；`/settings` 与 `/auth/login` 的响应分别可配 */
function stubFetch(
  settingsHandler = () => ({ status: 200, body: '{}' }),
  loginHandler = () => ({ status: 200, body: '{"ok":true,"enabled":true}' }),
) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    const url = String(path);
    calls.push({ path: url, init });
    const handler = url.endsWith('/auth/login') ? loginHandler : settingsHandler;
    const { status = 200, body = '{}' } = await handler(url, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      headers: { get: () => 'application/json' },
    };
  };
  return calls;
}

/** 服务端成功响应的最小形状：本页只读 `results` 与 `fields.apiToken` */
function settingsResponse({ token, results = [{ path: 'apiToken', ok: true }] } = {}) {
  return {
    ok: results.every((item) => item.ok),
    results,
    groups: [],
    fields: [
      {
        path: 'apiToken',
        group: 'services',
        label: '控制台登录密码',
        type: 'secret',
        level: 'instant-interrupts',
        editable: true,
        storage: 'store',
        tools: [],
        value: token ?? null,
        source: token ? 'store' : 'missing',
        fromEnv: false,
        editableNow: true,
        invalid: false,
      },
    ],
    invalid: [],
    config: { storage: 'settings.db', available: true, revision: 1, loaded: true, error: null },
    secrets: { available: true, file: '/tmp/settings.db' },
    auth: { gateOpen: Boolean(token) },
    changed: { config: false, secrets: token ? ['apiToken'] : [] },
  };
}

async function flush(rounds = 10) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function setupForm(container) {
  const inputs = [];
  const walk = (node) => {
    if (node.tagName === 'INPUT') inputs.push(node);
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(container);
  const form = findElement(container, (el) => el.tagName === 'FORM');
  return { inputs, form };
}

/** 填两个框并提交；提交是异步的，统一 flush */
async function fillAndSubmit(container, first, second) {
  const { inputs, form } = setupForm(container);
  assert.equal(inputs.length, 2, '要有两个密码框');
  inputs[0].value = first;
  inputs[1].value = second;
  form.fire('submit', { preventDefault: () => {} });
  await flush();
}

test('过短：不发出任何请求，并说明最少几位', async () => {
  freshStorage();
  const calls = stubFetch();
  const container = makeContainer();
  let done = false;
  renderTokenSetup(container, { onDone: () => { done = true; } });

  const short = 'a'.repeat(kMinTokenLength - 1);
  await fillAndSubmit(container, short, short);

  assert.equal(calls.length, 0, '不合格的值不该发请求');
  assert.equal(done, false);
  assert.match(textOf(container), new RegExp(`至少需要 ${kMinTokenLength}`));
});

test('两次不一致：不发出任何请求，并提示可能是自动填充', async () => {
  freshStorage();
  const calls = stubFetch();
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} });

  await fillAndSubmit(container, 'abcdefgh', 'abcdefgi');

  assert.equal(calls.length, 0);
  assert.match(textOf(container), /两次输入不一致/);
});

test('合格：提交 apiToken 后用回显值登录，凭据值不落浏览器存储', async () => {
  const store = freshStorage();
  const calls = stubFetch((path) =>
    path.endsWith('/settings')
      ? { status: 200, body: JSON.stringify(settingsResponse({ token: 'chosen-token-123' })) }
      : { status: 404, body: '{}' },
  );
  const container = makeContainer();
  let done = 0;
  renderTokenSetup(container, { onDone: () => { done += 1; } });

  // 首尾带空格：服务端 `secrets.set` 会 trim，回显是 trim 后的值，登录要跟它一致
  await fillAndSubmit(container, '  chosen-token-123  ', '  chosen-token-123  ');

  assert.equal(calls.length, 2, '先写库，再换登录 Cookie');
  assert.match(calls[0].path, /\/api\/settings$/);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { set: { apiToken: '  chosen-token-123  ' } });
  assert.match(calls[1].path, /\/api\/auth\/login$/);
  // 登录用的是回显值（已 trim），不是输入框原值
  assert.deepEqual(JSON.parse(calls[1].init.body), { token: 'chosen-token-123' });

  assert.equal(done, 1, '保存并登录成功应进入控制台');
  assert.equal(loggedIn(), '1', '标记已登录');
  for (const value of store.values()) {
    assert.notEqual(value, 'chosen-token-123', '凭据值不能落到 sessionStorage');
  }
});

test('回显缺失时退回输入值（trim 后）去登录', async () => {
  freshStorage();
  const calls = stubFetch(() =>
    ({ status: 200, body: JSON.stringify(settingsResponse({ token: undefined })) }),
  );
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} });

  await fillAndSubmit(container, ' fallback-token ', ' fallback-token ');

  assert.deepEqual(JSON.parse(calls[1].init.body), { token: 'fallback-token' });
});

test('单项失败（207）：不发登录请求、不标记已登录，显示服务端原因', async () => {
  const store = freshStorage();
  clearSession();
  const body = settingsResponse({
    token: undefined,
    results: [{ path: 'apiToken', ok: false, error: '设置库不可用' }],
  });
  stubFetch(() => ({ status: 207, body: JSON.stringify(body) }));
  const container = makeContainer();
  let done = false;
  renderTokenSetup(container, { onDone: () => { done = true; } });

  await fillAndSubmit(container, 'valid-token-1', 'valid-token-1');

  assert.equal(done, false);
  assert.equal(store.get('migpt.loggedIn'), undefined);
  assert.match(textOf(container), /设置库不可用/);
});

test('409（存储不可用）：指出改用环境变量，且不标记已登录', async () => {
  const store = freshStorage();
  clearSession();
  stubFetch(() => ({
    status: 409,
    body: JSON.stringify({ ok: false, error: '设置库不可用（目录不可写）' }),
  }));
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} });

  await fillAndSubmit(container, 'valid-token-1', 'valid-token-1');

  assert.equal(store.get('migpt.loggedIn'), undefined);
  assert.match(textOf(container), /设置库不可用/);
  assert.match(textOf(container), /API_TOKEN/);
});

test('网络失败：保留输入，提示服务未响应', async () => {
  freshStorage();
  globalThis.fetch = async () => {
    throw new TypeError('connection refused');
  };
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} });

  await fillAndSubmit(container, 'valid-token-1', 'valid-token-1');

  assert.match(textOf(container), /无法完成保存/);
  const { inputs } = setupForm(container);
  assert.equal(inputs[0].value, 'valid-token-1', '失败后输入不应被清空');
});

test('从登录页转来：初值预填进第一个框', () => {
  freshStorage();
  stubFetch();
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} }, 'typed-earlier');

  const { inputs } = setupForm(container);
  assert.equal(inputs[0].value, 'typed-earlier');
  assert.equal(inputs[1].value, '');
});

test('提示语保持克制：只说明「除这一页外都拒绝」，不解释会话与恢复手段', () => {
  freshStorage();
  stubFetch();
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} });

  const text = textOf(container);
  assert.match(text, /设置完成之前.*其它接口一律拒绝访问/, '未设置的实例是锁着的，不是公开的');
  assert.equal(text.includes('任何知道这个地址的人都能进入'), false, '不能再暗示实例对外开放');
  for (const noise of ['Cookie', '免重登', '环境变量 API_TOKEN 并重启', '之后可在']) {
    assert.equal(text.includes(noise), false, `首次设置页不该出现「${noise}」`);
  }
});

test('首次设置页用「密码 / 确认密码」，不暴露 API_TOKEN 字样', () => {
  freshStorage();
  stubFetch();
  const container = makeContainer();
  renderTokenSetup(container, { onDone: () => {} });

  const text = textOf(container);
  assert.match(text, /设置登录密码/);
  assert.match(text, /确认密码/);
  assert.equal(text.includes('API_TOKEN'), false, '设置页不该出现 API_TOKEN');
});
