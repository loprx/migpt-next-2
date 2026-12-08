import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import { createRequestCapture, createContextStore } from '../packages/server/dist/requests-context.js';
import { handleRequestsContext } from '../packages/server/dist/requests-context-route.js';

/**
 * 上下文接口（tasks 4.1 / 4.2 / 4.4）。
 *
 * 四条边界，每条对应用户会撞上的一种困惑：
 *
 * 1. 采集关着却返回空数组 → 用户以为「这次没记」，其实要去开开关；
 * 2. 存储坏了被说成「没有上下文」 → 用户去改保留次数，而真正要查的是目录权限；
 * 3. 已清理与从来没有给同一个答复 → 用户以为标识拼错了；
 * 4. 清空回报段数而不是次数 → 页面上的「清掉 N 条」与用户心智（几次请求）对不上。
 */

const kLog = { info: () => {}, warn: () => {} };

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-ctx-route-'));
  try {
    return run(dir);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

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

function call(rel, options = {}) {
  const res = fakeRes();
  const handled = handleRequestsContext(
    { method: options.method ?? 'GET', headers: {} },
    res,
    new URL(`http://localhost${rel}`),
    rel,
    { enabled: options.enabled ?? true, contexts: options.contexts },
  );
  return {
    handled,
    status: res.state.status,
    body: res.state.body ? JSON.parse(res.state.body) : undefined,
  };
}

function makeStore(dir, overrides = {}) {
  const { maxTraces = 20, maxChars = 20000 } = overrides;
  return createContextStore({
    dir,
    resolve: () => ({ maxTraces, maxChars }),
    log: kLog,
  });
}

/** 一条最短的链路：一段原话、一段回答 */
function writeTrace(store, traceId) {
  const capture = createRequestCapture(store, traceId);
  capture.question('合肥今天堵车吗');
  capture.answer('不堵。', 'model');
}

test('读一条存在的链路：按 seq 返回全部段落', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeTrace(store, 't-001');

    const result = call('/requests/t-001/context', { contexts: () => store });
    assert.equal(result.handled, true);
    assert.equal(result.status, 200);
    assert.equal(result.body.kind, 'ok');
    assert.equal(result.body.traceId, 't-001');
    assert.deepEqual(
      result.body.segments.map((segment) => segment.kind),
      ['question', 'answer'],
    );
  }));

test('采集关闭：返回 disabled 与开关名，不碰存储', () => {
  let touched = false;
  const result = call('/requests/t-001/context', {
    enabled: false,
    contexts: () => {
      touched = true;
      return { available: true };
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.disabled, true);
  assert.match(result.body.reason, /REQUESTS_CONTEXT_ENABLED=0/);
  assert.equal(touched, false, '关着的时候不该打开库');
});

test('存储不可用：disabled 且说明原因，不能说成「没有上下文」', () => {
  const result = call('/requests/t-001/context', {
    contexts: () => ({ available: false }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.disabled, true);
  assert.match(result.body.reason, /存储不可用/);
  assert.equal(result.body.segments, undefined);
});

test('不存在的标识：说「没有上下文」而不是「已清理」', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeTrace(store, 't-101');

    const result = call('/requests/never-seen/context', { contexts: () => store });
    assert.equal(result.status, 200);
    assert.equal(result.body.kind, 'none');
    assert.match(result.body.reason, /没有上下文|上线之前/);
  }));

test('已被保留上限挤掉：410 且与「不存在」文案不同', () =>
  withTempDir((dir) => {
    const store = makeStore(dir, { maxTraces: 1 });
    const first = `t${(Date.now() - 1000).toString(36)}-first`;
    const second = `t${Date.now().toString(36)}-second`;
    writeTrace(store, first);
    writeTrace(store, second);

    const evicted = call(`/requests/${first}/context`, { contexts: () => store });
    assert.equal(evicted.status, 410);
    assert.equal(evicted.body.kind, 'evicted');

    const missing = call('/requests/never-seen/context', { contexts: () => store });
    assert.notEqual(missing.status, 410);
    assert.match(evicted.body.error, /已超出保留范围/);
  }));

test('删除单条：回报段数，删完再读是「没有」', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeTrace(store, 't-201');

    const removed = call('/requests/t-201/context', {
      method: 'DELETE',
      contexts: () => store,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, 2);

    const after = call('/requests/t-201/context', { contexts: () => store });
    assert.equal(after.body.kind, 'none');
    assert.equal(after.body.segments.length, 0);
  }));

test('删除一条本来就没有的：成功但如实说没删到', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    const result = call('/requests/never-seen/context', {
      method: 'DELETE',
      contexts: () => store,
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.removed, 0);
    assert.equal(result.body.kind, 'none');
  }));

test('清空全部：回报的是链路数', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeTrace(store, 't-301');
    writeTrace(store, 't-302');

    const result = call('/requests/contexts', { method: 'DELETE', contexts: () => store });
    assert.equal(result.status, 200);
    assert.equal(result.body.removed, 2);
    assert.match(result.body.note, /已清空 2 条链路/);
    assert.equal(store.size(), 0);
  }));

test('写请求被拒绝，读请求放行', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeTrace(store, 't-401');

    const post = call('/requests/t-401/context', { method: 'POST', contexts: () => store });
    assert.equal(post.status, 405);
    assert.match(post.body.error, /不能手工写入/);

    const get = call('/requests/t-401/context', { contexts: () => store });
    assert.equal(get.status, 200);
  }));

test('不命中的路径交回给既有路由', () => {
  const result = call('/requests/t-1', { contexts: () => ({ available: true }) });
  assert.equal(result.handled, false);
});

test('清空前的预检：GET /requests/contexts 回报当前链路数，不删除任何东西', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeTrace(store, 't-501');
    writeTrace(store, 't-502');

    const result = call('/requests/contexts', { contexts: () => store });
    assert.equal(result.status, 200);
    assert.equal(result.body.traces, 2, '页面要靠它说「将清空 N 条」');
    assert.equal(store.size(), 2, '预检不能顺手删掉');
    assert.equal(result.body.removed, undefined, '没删就不该有 removed');
  }));
