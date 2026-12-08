import assert from 'node:assert/strict';
import test from 'node:test';

import { kTraceHeader, sendJson, withTrace } from '../packages/server/dist/trace-response.js';
import { runWithTrace } from '../packages/server/dist/trace.js';

/**
 * 链路标识跟到响应上（tasks 3.5）。
 *
 * 这一层要保证三件事：
 *
 * 1. 成功的响应带标识——调试页据此渲染「查看本次调用」；
 * 2. **失败**的响应也带——恰好是最需要排查的那一次；
 * 3. 不是对象的正文原样返回——探活、纯文本不该被改成 `{traceId}`。
 */

test('对象正文加上 traceId，不改原有字段', () => {
  const body = { ok: true, answer: '不堵。' };
  assert.deepEqual(withTrace(body, 't-abc'), { ok: true, answer: '不堵。', traceId: 't-abc' });
  // 原对象不被改动：同一个对象可能还要被日志或另一次序列化使用
  assert.equal('traceId' in body, false);
});

test('失败响应同样带标识', () => {
  assert.deepEqual(withTrace({ ok: false, error: '模型没有返回内容' }, 't-fail'), {
    ok: false,
    error: '模型没有返回内容',
    traceId: 't-fail',
  });
});

test('已有 traceId 的不覆盖', () => {
  const body = { ok: true, traceId: 'mine' };
  assert.equal(withTrace(body, 't-other'), body);
});

test('非对象正文原样返回', () => {
  assert.equal(withTrace('pong', 't-1'), 'pong');
  assert.equal(withTrace(undefined, 't-1'), undefined);
  assert.deepEqual(withTrace([1, 2], 't-1'), [1, 2]);
});

test('没有标识时原样返回', () => {
  const body = { ok: true };
  assert.equal(withTrace(body, undefined), body);
});

test('响应头名与入口读取的一致', () => {
  // 入口用 `req.headers['x-trace-id']` 读取；Node 会把头名小写化
  assert.equal(kTraceHeader.toLowerCase(), 'x-trace-id');
});

/** 够用的 `ServerResponse` 替身：只需记下头与正文 */
function fakeResponse() {
  const headers = {};
  return {
    headers,
    headersSent: false,
    status: 0,
    body: '',
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(status) {
      this.status = status;
      this.headersSent = true;
    },
    end(chunk) {
      this.body = String(chunk ?? '');
    },
  };
}

test('同一条链路里的 200 与 502 带同一个 traceId，头与正文各一份', () => {
  const ok = fakeResponse();
  const failed = fakeResponse();
  const traceId = 't-8f3a-link';

  runWithTrace(() => {
    sendJson(ok, 200, { ok: true, answer: '不堵。' });
    // 失败那次也要带：这正是「502 查不到链路」要修的点
    sendJson(failed, 502, { ok: false, error: '模型没有返回内容' });
  }, traceId);

  for (const res of [ok, failed]) {
    assert.equal(res.headers['x-trace-id'], traceId);
    assert.equal(JSON.parse(res.body).traceId, traceId);
  }
  assert.equal(ok.status, 200);
  assert.equal(failed.status, 502);
  assert.equal(JSON.parse(failed.body).error, '模型没有返回内容');
});

test('不在链路里时不加头也不改正文', () => {
  const res = fakeResponse();
  sendJson(res, 200, { ok: true });
  assert.equal('x-trace-id' in res.headers, false);
  assert.deepEqual(JSON.parse(res.body), { ok: true });
});
