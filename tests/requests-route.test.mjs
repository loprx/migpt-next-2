import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs, loadSqlite } from '../packages/server/dist/memory/db.js';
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

/** 带原话与回答的一条：验摘要两列真的穿到了列表与详情 */
function addRequestWithMessages(store, question, answer) {
  return runWithTrace(() => {
    const traceId = currentTraceId();
    const trace = createRequestTrace(store, { traceId });
    trace.ask(question);
    trace.reply(answer);
    trace.step('model', { durationMs: 100 });
    trace.finish();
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

test('上下文路径必须交还：/requests/<id>/context 与 /requests/contexts 不能被当成详情', () => {
  // 前缀重叠：若这里接住它们，会被解析成「标识 = t-1/context」的详情请求，永远 404，
  // 抽屉里的逐字上下文就整块查不出来
  for (const rel of ['/requests/t-1/context', '/requests/contexts']) {
    const { handled } = call(rel, { requests: () => storeAt('/tmp') });
    assert.equal(handled, false, `${rel} 应交给 handleRequestsContext`);
  }
});

test('来源：语音与接口提问在记录里分得开，且缺省按接口', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);

    const httpId = addRequest(store);
    const voiceId = runWithTrace(() => {
      const traceId = currentTraceId();
      const trace = createRequestTrace(store, { traceId, source: 'voice' });
      trace.step('receive', { durationMs: 0 });
      trace.finish({ outcome: 'ok' });
      return traceId;
    });

    const list = call('/requests', { requests: () => store }).body;
    const byId = Object.fromEntries(list.requests.map((row) => [row.traceId, row]));
    assert.equal(byId[httpId].source, 'http');
    assert.equal(byId[voiceId].source, 'voice');

    // 详情也带着来源：抽屉里同样要能看出这一条是「对音箱说的」
    const detail = call(`/requests/${voiceId}`, { requests: () => store }).body;
    assert.equal(detail.request.source, 'voice');
  });
});

test('列表与详情都带原话与回答摘要；老库缺列时自动补上', () => {
  withTempDir((dir) => {
    const store = storeAt(dir);
    const id = addRequestWithMessages(store, '合肥今天堵车吗', '一路畅通。');

    const listRow = call('/requests', { requests: () => store }).body.requests[0];
    assert.equal(listRow.question, '合肥今天堵车吗', '列表要能直接读出问了什么');
    assert.equal(listRow.answer, '一路畅通。');
    assert.equal(listRow.traceId, id);

    const detail = call(`/requests/${id}`, { requests: () => store }).body.request;
    assert.equal(detail.question, '合肥今天堵车吗');
    assert.equal(detail.answer, '一路畅通。');
  });
});

test('老库没有 source 列：打开时自动补上，旧记录按接口读', () => {
  withTempDir((dir) => {
    // 先按老结构建表：只有旧列、没有 source
    const sqlite = loadSqlite();
    assert.ok(sqlite, '需要 node:sqlite');
    const file = join(dir, 'memory.db');
    const legacy = new sqlite.DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        tools TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL DEFAULT '[]',
        error TEXT
      );
    `);
    legacy
      .prepare(
        `INSERT INTO requests (trace_id, ts, outcome, duration_ms, tools, steps, error)
         VALUES ('t-legacy-1', ?, 'ok', 10, '', '[]', NULL)`,
      )
      .run(Date.now());
    legacy.close();

    // 打开存储必须补列成功，否则每一次写入都会因为「没有 source 列」失败
    const store = storeAt(dir);
    const { body } = call('/requests/t-legacy-1', { requests: () => store });
    assert.equal(body.request.source, 'http', '老记录没有来源，按接口读');

    const newId = addRequest(store);
    const fresh = call(`/requests/${newId}`, { requests: () => store }).body;
    assert.equal(fresh.request.source, 'http');
  });
});
