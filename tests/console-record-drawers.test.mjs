import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findButton, findByTag, installDom, isDrawerRoot, textOf } from './fixtures/dom-shim.mjs';

/**
 * 记录抽屉（`console-record-drawers`）。
 *
 * 两种「看某一条记录」——工具页的调用记录、会话页的会话详情——都在右侧抽屉里。
 * 这里断言的是抽屉契约本身：
 *
 * 1. 四种「没有」互不相同（关闭 / 按工具为空 / 整体为空 / 读取失败）；
 * 2. 切筛选就换请求路径，不在前端过滤一页；
 * 3. 关闭后抽屉从 `body` 上摘掉；
 * 4. 同一时刻只开一只。
 */

installDom();

const { openToolRecordsDrawer, openDrawer } = await import('../packages/console/dist/test/pages.js');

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

async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function resetBody() {
  document.body.replaceChildren();
  document.body.classList.remove('trace-drawer-open');
}

const kNames = ['get_weather', 'my_room_sensor'];

/* ---------- 四种「没有」 ---------- */

test('记录关闭：写「关了」+ 开关名，不显示空表', async () => {
  resetBody();
  stubFetch(async () => ({
    body: JSON.stringify({ ok: true, disabled: true, reason: 'TOOLS_RECORDS_ENABLED=0' }),
  }));
  openToolRecordsDrawer({ tool: 'my_room_sensor', toolNames: kNames, onUnauthorized: () => {} });
  await flush();

  const text = textOf(document.body);
  assert.match(text, /调用记录已关闭/);
  assert.match(text, /TOOLS_RECORDS_ENABLED=0/);
  assert.match(text, /设置页「记录与缓存」/, '要说清去哪打开，而不是只说关了');
  assert.doesNotMatch(text, /还没有调用记录/, '关闭态不能显示成「没人调用过」');
  resetBody();
});

test('按工具为空：说「这条没有」，不说「从来没有过调用」', async () => {
  resetBody();
  stubFetch(async () => ({ body: JSON.stringify({ ok: true, limit: 50, total: 0, calls: [] }) }));
  openToolRecordsDrawer({ tool: 'my_room_sensor', toolNames: kNames, onUnauthorized: () => {} });
  await flush();

  const text = textOf(document.body);
  assert.match(text, /「my_room_sensor」还没有调用记录/);
  assert.match(text, /切回「全部工具」/, '要给别的工具记录的出路');
  assert.doesNotMatch(text, /还没有调用记录。下一次工具被调用后/);
  resetBody();
});

test('整体为空：说「还没有」+「下一次调用后会出现」', async () => {
  resetBody();
  stubFetch(async () => ({ body: JSON.stringify({ ok: true, limit: 50, total: 0, calls: [] }) }));
  openToolRecordsDrawer({ toolNames: kNames, onUnauthorized: () => {} });
  await flush();

  const text = textOf(document.body);
  assert.match(text, /还没有调用记录/);
  assert.match(text, /下一次工具被调用后/);
  assert.doesNotMatch(text, /「」/, '未筛选时不出现空的工具名');
  resetBody();
});

test('读取失败：给出原因与重试，重试再发一次请求', async () => {
  resetBody();
  let round = 0;
  const calls = stubFetch(async () => {
    round += 1;
    if (round === 1) return { status: 500, body: JSON.stringify({ error: '存储打不开' }) };
    return { body: JSON.stringify({ ok: true, limit: 50, total: 0, calls: [] }) };
  });
  openToolRecordsDrawer({ tool: 'my_room_sensor', toolNames: kNames, onUnauthorized: () => {} });
  await flush();

  assert.match(textOf(document.body), /读取调用记录失败/);
  assert.match(textOf(document.body), /存储打不开/);
  const before = calls.length;
  findButton(document.body, '重试').click();
  await flush();
  assert.equal(calls.length, before + 1, '重试要真的再请求一次');
  assert.match(textOf(document.body), /还没有调用记录/, '第二次成功后显示真实状态');
  resetBody();
});

/* ---------- 切换筛选换请求路径 ---------- */

test('切到「全部工具」走整表接口，切回某一条走按工具接口', async () => {
  resetBody();
  const calls = stubFetch(async () => ({
    body: JSON.stringify({ ok: true, limit: 50, total: 0, calls: [] }),
  }));
  openToolRecordsDrawer({ tool: 'my_room_sensor', toolNames: kNames, onUnauthorized: () => {} });
  await flush();
  assert.ok(
    calls.some((call) => call.path.includes('/tools/my_room_sensor/calls')),
    '初始按工具查',
  );

  const select = findByTag(document.body, 'select')[0];
  select.value = '';
  select.fire('change');
  await flush();
  assert.ok(
    calls.some((call) => /\/tools\/calls(\?|$)/.test(call.path)),
    '切「全部工具」要走整表接口，而不是在已取的一页里过滤',
  );

  select.value = 'get_weather';
  select.fire('change');
  await flush();
  assert.ok(
    calls.some((call) => call.path.includes('/tools/get_weather/calls')),
    '切到另一条工具就换成那条的接口',
  );
  resetBody();
});

test('有数据：表格列与结局标记齐全', async () => {
  resetBody();
  stubFetch(async () => ({
    body: JSON.stringify({
      ok: true,
      limit: 50,
      offset: 0,
      total: 1,
      calls: [
        {
          ts: 1_700_000_000_000,
          tool: 'my_room_sensor',
          trigger: '模型判定需要',
          ok: false,
          cached: false,
          durationMs: 40,
          argsDigest: '{}',
          error: '缺变量',
        },
      ],
    }),
  }));
  openToolRecordsDrawer({ tool: 'my_room_sensor', toolNames: kNames, onUnauthorized: () => {} });
  await flush();

  const text = textOf(document.body);
  assert.match(text, /最近 1 条 \/ 共 1 条/);
  assert.match(text, /未取到/);
  assert.match(text, /缺变量/, '失败原因要跟着结局一起显示');
  resetBody();
});

/* ---------- 抽屉本身 ---------- */

test('关闭：从 body 摘掉、滚动锁解除', async () => {
  resetBody();
  stubFetch(async () => ({ body: JSON.stringify({ ok: true, limit: 50, total: 0, calls: [] }) }));
  openToolRecordsDrawer({ tool: 'my_room_sensor', toolNames: kNames, onUnauthorized: () => {} });
  await flush();
  assert.equal(document.body.classList.contains('trace-drawer-open'), true);

  findButton(document.body, '关闭').click();
  await flush();
  assert.equal(document.body.classList.contains('trace-drawer-open'), false);
  assert.equal(findAll(document.body, (el) => isDrawerRoot(el)).length, 0);
});

test('同一时刻只开一只抽屉：连开两个只剩后一个', async () => {
  resetBody();
  stubFetch(async () => ({ body: JSON.stringify({ ok: true, limit: 50, total: 0, calls: [] }) }));
  openToolRecordsDrawer({ tool: 'get_weather', toolNames: kNames, onUnauthorized: () => {} });
  await flush();
  openDrawer({ title: '后开的', render: () => {} });
  await flush();

  const drawers = findAll(document.body, (el) => isDrawerRoot(el));
  assert.equal(drawers.length, 1, '叠两只抽屉会让人以为在看同一条');
  assert.match(textOf(document.body), /后开的/);
  resetBody();
});

test('Unauthorized：交回调用方处理，抽屉关掉', async () => {
  resetBody();
  stubFetch(async () => ({ status: 401, body: JSON.stringify({ error: '凭据无效' }) }));
  let unauthorized = 0;
  openToolRecordsDrawer({
    tool: 'my_room_sensor',
    toolNames: kNames,
    onUnauthorized: () => {
      unauthorized += 1;
    },
  });
  await flush();

  assert.equal(unauthorized, 1);
  assert.equal(findAll(document.body, (el) => isDrawerRoot(el)).length, 0);
});
