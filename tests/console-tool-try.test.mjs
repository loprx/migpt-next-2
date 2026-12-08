import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findButton, findByTag, installDom, isDrawerRoot, textOf } from './fixtures/dom-shim.mjs';

/**
 * 试调用抽屉（`console-tool-try`）。
 *
 * 这一块的风险不是「没画出来」，而是**发了一条注定只会回「请补充信息」的请求**，
 * 以及**页面自己编了一份参数**。所以断言盯三件事：
 *
 * 1. 参数定义只从 `params` 来，预填只来自 `default`；
 * 2. 必填没填就不发请求；
 * 3. 发出去的是 `{ args: {…} }`，且只含声明过的键。
 *
 * 纯逻辑（`normalizeArgs` / `missingRequired`）直接断言；抽屉行为读 `document.body`
 * 与桩住的 `fetch`。
 */

installDom();

const { missingRequired, normalizeArgs, openToolTryDrawer } = await import(
  '../packages/console/dist/test/pages.js'
);

/** `search_places` 形状的声明：一个必填 string + 两个可选 */
const kParams = {
  type: 'object',
  properties: {
    keyword: { type: 'string', description: '要找的对象，尽量用短名词，例如「药店」' },
    city: { type: 'string', description: '城市名，例如「合肥」' },
    landmark: { type: 'string', description: '周边查询的中心地标' },
  },
  required: ['keyword'],
};

/** 把 fetch 换成给定实现；返回调用记录 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), init });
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

/** 页面里的异步链靠 `void fn()` 触发，没有可 await 的句柄 */
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function resetBody() {
  document.body.replaceChildren();
  document.body.classList.remove('trace-drawer-open');
}

/* ---------- 纯逻辑 ---------- */

test('normalizeArgs：未声明的键被丢掉并点名', () => {
  const result = normalizeArgs(kParams, { keyword: '药店', bogus: 1 });
  assert.deepEqual(result.args, { keyword: '药店' });
  assert.deepEqual(result.dropped, ['bogus'], '被丢掉的键必须能说出来，否则用户以为发了');
  assert.deepEqual(result.problems, []);
});

test('normalizeArgs：数字字符串转数字，非数字报问题', () => {
  const params = {
    type: 'object',
    properties: { count: { type: 'integer' }, ratio: { type: 'number' } },
  };
  const ok = normalizeArgs(params, { count: '3', ratio: '1.5' });
  assert.deepEqual(ok.args, { count: 3, ratio: 1.5 });
  assert.deepEqual(ok.problems, []);

  const bad = normalizeArgs(params, { count: '三' });
  assert.deepEqual(bad.problems.map((item) => item.name), ['count']);
  assert.equal(bad.args.count, undefined, '类型不符的值不能进请求');
});

test('normalizeArgs：布尔与 enum 字符串原样保留，对象类型不在这里收窄', () => {
  const params = {
    type: 'object',
    properties: {
      scope: { type: 'boolean' },
      mode: { type: 'string', enum: ['a', 'b'] },
      nested: { type: 'object' },
    },
  };
  const result = normalizeArgs(params, { scope: 'true', mode: 'b', nested: { x: 1 } });
  assert.deepEqual(result.args, { scope: true, mode: 'b', nested: { x: 1 } });
});

test('missingRequired：按声明顺序给出空缺的必填项', () => {
  assert.deepEqual(missingRequired(kParams, { city: '合肥' }), ['keyword']);
  assert.deepEqual(missingRequired(kParams, { keyword: '   ' }), ['keyword'], '空白不算填了');
  assert.deepEqual(missingRequired(kParams, { keyword: '药店' }), []);
});

test('normalizeArgs：没有声明时什么键都不发送，全部报成多余', () => {
  const result = normalizeArgs(undefined, { a: 1 });
  assert.deepEqual(result.args, {});
  assert.deepEqual(result.dropped, ['a']);
});

/* ---------- 抽屉行为 ---------- */

test('预填只来自声明里的 default，其余留空', async () => {
  resetBody();
  const params = {
    type: 'object',
    properties: {
      room: { type: 'string', default: '客厅' },
      count: { type: 'integer' },
    },
    required: ['room'],
  };
  openToolTryDrawer({ name: 'my_sensor', params, onUnauthorized: () => {} });
  await flush();

  const room = findByTag(document.body, 'input').find((el) => el.dataset.param === 'room');
  const count = findByTag(document.body, 'input').find((el) => el.dataset.param === 'count');
  assert.equal(room.value, '客厅', '有默认值的参数才预填');
  assert.equal(count.value, '', '没有默认值的不能凭空填一个示例值');
  assert.match(textOf(document.body), /默认值 "客厅"/, '要标明这是默认值而不是用户输入');
  resetBody();
});

test('必填没填：不发出请求，并就地写明缺哪个参数', async () => {
  resetBody();
  const calls = stubFetch(async () => ({ body: JSON.stringify({ ok: true }) }));
  openToolTryDrawer({ name: 'search_places', params: kParams, onUnauthorized: () => {} });
  await flush();

  findButton(document.body, '发起试调用').click();
  await flush();

  assert.equal(calls.length, 0, '缺必填时不能发请求——那只会得到「请补充信息」');
  assert.match(textOf(document.body), /还需要填写：keyword/);
  resetBody();
});

test('填齐之后：调用体是 {args:{…}}，结果原样呈现', async () => {
  resetBody();
  const calls = stubFetch(async () => ({
    body: JSON.stringify({
      ok: true,
      name: 'search_places',
      reason: 'ok',
      message: '拿到了结果（作为参考资料注入提示词，由模型组织成回答）。',
      text: '合肥的药店有 3 家',
      outcome: 'context',
      durationMs: 42,
    }),
  }));
  openToolTryDrawer({ name: 'search_places', params: kParams, onUnauthorized: () => {} });
  await flush();

  const keyword = findByTag(document.body, 'input').find((el) => el.dataset.param === 'keyword');
  keyword.value = '药店';
  keyword.fire('input');
  await flush();

  // 预览随输入实时更新
  assert.match(textOf(document.body), /"keyword": "药店"/, '提交前就要看到将要发送的参数');

  findButton(document.body, '发起试调用').click();
  await flush();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/tools/search_places/try');
  assert.deepEqual(JSON.parse(calls[0].init.body), { args: { keyword: '药店' } });

  const text = textOf(document.body);
  assert.match(text, /拿到了结果/);
  assert.match(text, /原因 ok/);
  assert.match(text, /合肥的药店有 3 家/);
  assert.match(text, /不写调用记录/, '底部常驻说明：试调用不是真实使用');
  resetBody();
});

test('没拿到结果：四种文案沿用服务端的下一步，原文照显示', async () => {
  resetBody();
  stubFetch(async () => ({
    body: JSON.stringify({
      ok: false,
      name: 'search_places',
      reason: 'missing-env',
      message: '缺变量 AMAP_API_KEY：在「工具变量」里填入取值。',
      durationMs: 3,
    }),
  }));
  openToolTryDrawer({ name: 'search_places', params: kParams, onUnauthorized: () => {} });
  await flush();

  const keyword = findByTag(document.body, 'input').find((el) => el.dataset.param === 'keyword');
  keyword.value = '药店';
  keyword.fire('input');
  findButton(document.body, '发起试调用').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /没有拿到结果/);
  assert.match(text, /缺变量 AMAP_API_KEY/, '服务端按原因写好的下一步要原样显示');
  assert.match(text, /原因 missing-env/);
  resetBody();
});

test('JSON 模式：多出的键被点名、不进入请求', async () => {
  resetBody();
  const calls = stubFetch(async () => ({
    body: JSON.stringify({ ok: true, name: 'search_places', reason: 'ok', message: 'ok', durationMs: 1 }),
  }));
  openToolTryDrawer({ name: 'search_places', params: kParams, onUnauthorized: () => {} });
  await flush();

  findButton(document.body, 'JSON').click();
  await flush();

  const textarea = findByTag(document.body, 'textarea')[0];
  textarea.value = '{"keyword":"药店","bogus":1}';
  textarea.fire('input');
  await flush();

  assert.match(textOf(document.body), /这些键不会发送：bogus/);
  assert.doesNotMatch(textOf(document.body), /"bogus"/, '预览里不能出现不会被发送的键');

  findButton(document.body, '发起试调用').click();
  await flush();
  assert.deepEqual(JSON.parse(calls[0].init.body), { args: { keyword: '药店' } });
  resetBody();
});

test('JSON 模式：解析不了就禁止提交', async () => {
  resetBody();
  const calls = stubFetch(async () => ({ body: JSON.stringify({ ok: true, name: 'x', reason: 'ok', message: 'ok', durationMs: 1 }) }));
  openToolTryDrawer({ name: 'search_places', params: kParams, onUnauthorized: () => {} });
  await flush();

  findButton(document.body, 'JSON').click();
  await flush();
  const textarea = findByTag(document.body, 'textarea')[0];
  textarea.value = '{ 不是 JSON';
  textarea.fire('input');
  await flush();

  assert.match(textOf(document.body), /这段 JSON 解析不了/);
  const button = findButton(document.body, '发起试调用');
  assert.equal(button.disabled, true, '解析不了的 JSON 不该能点提交');
  button.click();
  await flush();
  assert.equal(calls.length, 0);
  resetBody();
});

test('没有参数的工具：说明不需要参数，提交即空参数', async () => {
  resetBody();
  const calls = stubFetch(async () => ({
    body: JSON.stringify({ ok: true, name: 'noop', reason: 'ok', message: 'ok', durationMs: 1 }),
  }));
  openToolTryDrawer({ name: 'noop', params: { type: 'object', properties: {} }, onUnauthorized: () => {} });
  await flush();

  assert.match(textOf(document.body), /这条工具不需要参数/);
  findButton(document.body, '发起试调用').click();
  await flush();
  assert.deepEqual(JSON.parse(calls[0].init.body), { args: {} });
  resetBody();
});

test('服务端没给参数定义：说清只有空参数可发，不冒充「不需要参数」', async () => {
  resetBody();
  openToolTryDrawer({ name: 'broken', params: undefined, onUnauthorized: () => {} });
  await flush();

  const text = textOf(document.body);
  assert.match(text, /没有给出这条工具的参数定义/);
  assert.doesNotMatch(text, /不需要参数/, '「拿不到声明」与「确实不需要参数」是两件事');
  resetBody();
});

test('关闭：抽屉从 body 上摘掉、滚动锁解除', async () => {
  resetBody();
  openToolTryDrawer({ name: 'search_places', params: kParams, onUnauthorized: () => {} });
  await flush();
  assert.equal(document.body.classList.contains('trace-drawer-open'), true);

  findButton(document.body, '关闭').click();
  await flush();
  assert.equal(document.body.classList.contains('trace-drawer-open'), false);
  assert.equal(findAll(document.body, (el) => isDrawerRoot(el)).length, 0);
});
