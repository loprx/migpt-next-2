import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import { createRequestStore, createRequestTrace } from '../packages/server/dist/requests.js';
import { handleRequests } from '../packages/server/dist/requests-route.js';
import { currentTraceId, runWithTrace } from '../packages/server/dist/trace.js';

/**
 * `/requests` 接口（tasks 5.6）。
 *
 * 四条边界各自对应用户会撞上的一种困惑：
 *
 * 1. 采集关着却返回空列表 → 用户以为「从没有过请求」，其实要去开开关；
 * 2. 标识不对与已超出保留范围给同一个 404 → 用户以为是自己拼错了地址；
 * 3. 条数被钳却报原来的数 → 页面的翻页按钮永远点不完；
 * 4. 写请求被当成读请求处理 → 记录本该由对话产生，不该有第二个写者。
 */

const kLog = { info: () => {}, warn: () => {} };

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-requests-route-'));
  try {
    return run(dir);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 造一个只够被测代码使用的响应对象，记录实际写出的状态与正文 */
function fakeRes() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

/** 走一次请求；`query` 用于带上查询串（`rel` 仍是归一化后的路径） */
function call(rel, options = {}) {
  const res = fakeRes();
  const handled = handleRequests(
    { method: options.method ?? 'GET', headers: {} },
    res,
    new URL(`http://localhost${options.query ?? rel}`),
    rel,
    {
      enabled: options.enabled ?? true,
      requests: options.requests,
    },
  );
  return {
    handled,
    status: res.state.status,
    body: res.state.body ? JSON.parse(res.state.body) : undefined,
  };
}

/** 造一个接了真实临时库的存储 */
function storeAt(dir, over = {}) {
  return createRequestStore({ dir, maxRows: over.maxRows ?? 100, log: kLog });
}

/** 走真实链路写一条记录：标识里的时间与行的 ts 同源，淘汰水位才有意义 */
function addRequest(store, over = {}) {
  return runWithTrace(() => {
    const traceId = currentTraceId();
    const trace = createRequestTrace(store, { traceId, ts: over.ts });
    trace.step('receive', { durationMs: 0 });
    trace.step('model', { durationMs: over.durationMs ?? 100 });
    trace.finish(over.outcome ? { outcome: over.outcome, error: over.error } : {});
    return traceId;
  });
}

/* ---------- 接管范围 ---------- */

test('只接管 /requests 与 /requests/:id，其他路径交还', () => {
  for (const rel of ['/health', '/config', '/request', '/requestsfoo']) {
    const { handled, status } = call(rel, { requests: () => storeAt('/tmp') });
    assert.equal(handled, false, `${rel} 不该被请求记录接口接管`);
    assert.equal(status, 0, '未接管就不该写响应，否则后面的路由会写第二次');
  }
});

test('非 GET：405，说明记录不接受外部写入', () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const { status, body } = call('/requests', { method, requests: () => storeAt('/tmp') });
    assert.equal(status, 405);
    assert.match(body.error, /只读/);
  }
});

/* ---------- 采集未启用 ---------- */

test('采集关闭：返回 disabled 与开关名，不是空列表', () => {
  const { status, body } = call('/requests', {
    enabled: false,
    // 关闭时不该去碰存储：碰了就会打开库
    requests: () => {
      throw new Error('采集关闭时不应创建存储');
    },
  });

  assert.equal(status, 200);
  assert.equal(body.disabled, true);
  assert.match(body.reason, /REQUESTS_RECORDS_ENABLED=0/);
  assert.equal(body.requests, undefined, '空列表会被读成「还没有请求」');
});

test('存储不可用：disabled + 原因，也不给空列表', () => {
  const { body } = call('/requests', { requests: () => storeAt('/dev/null/not-a-dir') });

  assert.equal(body.disabled, true);
  assert.match(body.reason, /不可用/);
  assert.equal(body.requests, undefined);
});

/* ---------- 列表 ---------- */

test('列表：倒序返回并带分页信息', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    const base = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) addRequest(store, { ts: base + i * 1000 });

    const { status, body } = call('/requests', { requests: () => store });

    assert.equal(status, 200);
    assert.equal(body.total, 3);
    assert.equal(body.requests.length, 3);
    assert.ok(body.requests[0].ts > body.requests[2].ts, '最新的在最前');
    assert.deepEqual(
      body.requests[0].steps,
      undefined,
      '列表不带分段：那是详情的活',
    );
  });
});

test('条数超上限：钳到上限并在响应里回报实际条数', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    addRequest(store);

    const { body } = call('/requests', { query: '/requests?limit=9999', requests: () => store });

    assert.equal(body.limit, 100, '页面要靠这个值算翻页，报原值就永远翻不完');
  });
});

test('按结局筛选：只返回该结局，并如实反映总数', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    addRequest(store, { outcome: 'ok' });
    addRequest(store, { outcome: 'failed', error: '模型超时' });
    addRequest(store, { outcome: 'ok' });

    const failed = call('/requests', { query: '/requests?outcome=failed', requests: () => store });
    assert.equal(failed.body.total, 1);
    assert.equal(failed.body.requests[0].outcome, 'failed');
    assert.match(failed.body.requests[0].error, /模型超时/);

    // 不认识的结局当没传，而不是返回空页——空页会被读成「没有失败的请求」
    const bogus = call('/requests', { query: '/requests?outcome=nope', requests: () => store });
    assert.equal(bogus.body.total, 3);
  });
});

test('翻页：第二页与第一页不重复', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    const base = 1_700_000_000_000;
    for (let i = 0; i < 5; i += 1) addRequest(store, { ts: base + i * 1000 });

    const first = call('/requests', { query: '/requests?limit=2', requests: () => store });
    const second = call('/requests', {
      query: '/requests?limit=2&offset=2',
      requests: () => store,
    });

    assert.equal(first.body.requests.length, 2);
    assert.equal(second.body.requests.length, 2);
    const ids = new Set(first.body.requests.map((item) => item.traceId));
    for (const item of second.body.requests) {
      assert.ok(!ids.has(item.traceId), '翻页出现重复会让用户以为记录错乱');
    }
  });
});

/* ---------- 详情 ---------- */

test('详情：按序返回各环节', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    const id = addRequest(store);

    const { status, body } = call(`/requests/${id}`, { requests: () => store });

    assert.equal(status, 200);
    assert.equal(body.request.traceId, id);
    assert.deepEqual(
      body.request.steps.map((step) => step.step),
      ['receive', 'model'],
    );
  });
});

test('标识不存在：404，且说明是标识的问题', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    addRequest(store);

    const { status, body } = call('/requests/t-zzzzzzzzzzzz-deadbeefdeadbeef', {
      requests: () => store,
    });

    assert.equal(status, 404);
    assert.equal(body.kind, 'not-found');
  });
});

test('已超出保留范围：410，与 404 分开', () => {
  withTempDir((dir) => {
    const store = storeAt(dir, { maxRows: 2 });
    const first = addRequest(store);
    addRequest(store);
    addRequest(store);
    // 拉到 3 条把第 1 条挤掉
    addRequest(store);

    const evicted = call(`/requests/${first}`, { requests: () => store });
    assert.equal(evicted.status, 410);
    assert.equal(evicted.body.kind, 'evicted');
    assert.match(evicted.body.error, /保留范围/);

    // 两种找不到的文案必须不同：给用户的下一步相反
    const miss = call('/requests/t-zzzzzzzzzzzz-deadbeefdeadbeef', { requests: () => store });
    assert.notEqual(miss.body.error, evicted.body.error);
  });
});

test('空标识：400，不落到「找不到」', () => {
  const { status, body } = call('/requests/', { requests: () => storeAt('/tmp') });
  assert.equal(status, 400);
  assert.match(body.error, /缺少链路标识/);
});
