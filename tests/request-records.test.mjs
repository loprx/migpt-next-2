import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs, openMemoryDb } from '../packages/server/dist/memory/db.js';
import { createRequestStore, createRequestTrace } from '../packages/server/dist/requests.js';
import { currentTraceId, decodeTraceTs, runWithTrace } from '../packages/server/dist/trace.js';

/**
 * 请求链路记录（tasks 5.4）。
 *
 * 这一层盯的是「收尾时到底存了什么」以及**存不了的时候会怎样**：
 *
 * 1. 一次请求收尾写一行，结局、总耗时、各环节摘要都对得上；
 * 2. 工具集合来自该时段的 `tool_calls`（真实调用），不是从文本或参数猜的；
 * 3. 失败请求标注了出错的环节，成功的环节仍保留；
 * 4. 存储不可用 / 库已坏时，请求本身照常返回——采集是增强项，不是前置条件；
 * 5. 「已淘汰」与「从未存在」是两种不同的找不到。
 *
 * 全部走真实 SQLite（临时目录）：`steps` JSON 列与时间窗回查正是容易出错的地方。
 */

const kLog = { info: () => {}, warn: () => {} };
const kNow = 1_767_000_000_000;

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-requests-'));
  try {
    return run(dir);
  } finally {
    // 连接按目录缓存在模块里：不关掉会让下一个用例看到上一个的库
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 往 `tool_calls` 里写一行真实调用，供收尾时的时间窗回查命中 */
function addCall(dir, { ts, tool = 'search_weather' }) {
  const memory = openMemoryDb({ dir, log: kLog });
  assert.ok(memory, '记忆库要能打开');
  memory.db
    .prepare(
      `INSERT INTO tool_calls (ts, tool, trigger, ok, cached, duration_ms, args_digest, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ts, tool, '规则命中', 1, 0, 120, '', null);
}

test('往返：收尾写一行，结局/耗时/分段都能读回来', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 100, log: kLog });
    assert.equal(store.available, true, '正常目录下存储应可用');

    const trace = createRequestTrace(store, { traceId: 't-test-1', ts: kNow });
    trace.step('receive', { durationMs: 2 });
    trace.step('rule', { durationMs: 8, detail: '命中 weather' });
    trace.step('model', { durationMs: 900 });
    trace.step('speak', { durationMs: 40 });
    trace.finish();

    assert.equal(store.size(), 1, '一次请求只留一行');

    const page = store.list();
    assert.equal(page.total, 1);
    assert.equal(page.limit, 30, '默认 30 条');
    assert.equal(page.requests[0].traceId, 't-test-1');
    assert.equal(page.requests[0].outcome, 'ok', '没有 error 就是成功');
    assert.ok(page.requests[0].durationMs >= 0);
    assert.ok(!('error' in page.requests[0]), '成功记录不该凭空多一个 error 字段');

    const detail = store.read('t-test-1');
    assert.equal(detail.kind, 'ok');
    assert.deepEqual(
      detail.request.steps.map((step) => step.step),
      ['receive', 'rule', 'model', 'speak'],
      '分段要按发生顺序保留',
    );
    assert.equal(detail.request.steps[1].detail, '命中 weather');
    assert.equal(detail.request.steps[1].ok, true);
  });
});

test('原话与回答摘要随记录落库：列表不必点开抽屉就知道问了什么、答了什么', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 100, log: kLog });

    const trace = createRequestTrace(store, { traceId: 't-msg-1', ts: kNow });
    trace.ask('合肥今天天气怎么样');
    trace.reply('今天晴，最高 18 度。');
    trace.step('model', { durationMs: 300 });
    trace.finish();

    const [item] = store.list().requests;
    assert.equal(item.question, '合肥今天天气怎么样', '列表要带原话摘要');
    assert.equal(item.answer, '今天晴，最高 18 度。', '列表要带回答摘要');
    // 详情同源：列表与详情各查各的 SQL，漏一列就会出现「列表有、抽屉没有」
    const detail = store.read('t-msg-1').request;
    assert.equal(detail.question, '合肥今天天气怎么样');
    assert.equal(detail.answer, '今天晴，最高 18 度。');

    // 没有原话/回答时不凭空多出空字段：页面据此区分「没记录」与「记录为空」
    const quiet = createRequestTrace(store, { traceId: 't-msg-2', ts: kNow + 1000 });
    quiet.finish();
    const quietItem = store.list().requests.find((row) => row.traceId === 't-msg-2');
    assert.equal('question' in quietItem, false);
    assert.equal('answer' in quietItem, false);

    // 摘要列有上限：一段两千字的回答不能把列表行撑成整页宽度
    const long = createRequestTrace(store, { traceId: 't-msg-3', ts: kNow + 2000 });
    long.ask('q'.repeat(5000));
    long.finish();
    const longItem = store.list().requests.find((row) => row.traceId === 't-msg-3');
    assert.equal(longItem.question.length, 201, '200 字符 + 一个省略号');
  });
});

test('收尾只落一行：摘要与上下文都调 finish 时也不重复', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 100, log: kLog });

    // 真实调用点曾同时调 trace.finish() 与 capture.finish()（后者内部转发一次）
    const trace = createRequestTrace(store, { traceId: 't-once-1', ts: kNow });
    trace.ask('问一句');
    trace.reply('答一句');
    trace.finish({ outcome: 'ok' });
    trace.finish({ outcome: 'ok' });

    assert.equal(store.size(), 1, '一次请求只能留一行；重复会让列表里出现两条一样的记录');
    const [item] = store.list().requests;
    assert.equal(item.question, '问一句');
    assert.equal(item.answer, '答一句');
  });
});

test('工具集合来自 tool_calls 的真实调用，而不是回答文本', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 100, log: kLog });

    const trace = createRequestTrace(store, { traceId: 't-tools-1', ts: kNow });
    // 工具在请求进行中执行，时间落在这个窗口里
    addCall(dir, { ts: kNow + 50, tool: 'search_weather' });
    addCall(dir, { ts: kNow + 60, tool: 'search_quote' });
    // 窗口之外：上一次请求的调用，不能算到这一次头上
    addCall(dir, { ts: kNow - 10_000, tool: 'home_device' });
    trace.step('model', { durationMs: 500 });
    trace.finish();

    const [item] = store.list().requests;
    assert.deepEqual(item.tools, ['search_weather', 'search_quote']);
    assert.ok(!item.tools.includes('home_device'), '窗口外的调用不能混进来');

    // 没有调用时是空集，而不是缺字段
    const quiet = createRequestTrace(store, { traceId: 't-tools-2', ts: kNow + 100_000 });
    quiet.finish();
    const read = store.read('t-tools-2');
    assert.deepEqual(read.request.tools, []);
  });
});

test('失败请求：标注出错的环节，成功的环节仍然保留', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 100, log: kLog });

    const trace = createRequestTrace(store, { traceId: 't-fail-1', ts: kNow });
    trace.step('receive', { durationMs: 2 });
    trace.step('rule', { durationMs: 5 });
    trace.step('tool', { ok: false, durationMs: 3000, detail: '天气接口超时' });
    trace.finish({ error: '天气接口超时' });

    const page = store.list({ outcome: 'failed' });
    assert.equal(page.total, 1, '结局可以被筛选');
    assert.equal(page.requests[0].outcome, 'failed');
    assert.equal(page.requests[0].error, '天气接口超时');

    const detail = store.read('t-fail-1');
    const tool = detail.request.steps.find((step) => step.step === 'tool');
    assert.equal(tool.ok, false, '出错的那一段要标出来');
    const rule = detail.request.steps.find((step) => step.step === 'rule');
    assert.equal(rule.ok, true, '没出错的前序环节不能一起变红');

    // 结局筛选：ok 的记录不会被 failed 筛出来
    assert.equal(store.list({ outcome: 'ok' }).total, 0);
  });
});

test('库不可用：请求照常返回，记录退化成空操作且不抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-requests-bad-'));
  const notADir = join(dir, 'file');
  writeFileSync(notADir, 'occupied');
  try {
    // 让「记忆目录」指向一个普通文件：mkdir 必然失败
    const store = createRequestStore({ dir: notADir, maxRows: 10, log: kLog });
    assert.equal(store.available, false);

    let answer;
    // 真实调用点就是这样：采集在里面，提问在外面，采集坏掉不该让提问失败
    assert.doesNotThrow(() => {
      answer = runWithTrace(() => {
        const trace = createRequestTrace(store, { traceId: 't-bad-1' });
        trace.step('model', { durationMs: 100 });
        trace.finish();
        return '模型回答';
      });
    });
    assert.equal(answer, '模型回答', '采集坏掉时对话必须照常返回');

    assert.deepEqual(store.list().requests, []);
    assert.equal(store.size(), 0);
    // 读详情要说明「存不了」，不能装成「没有这条」
    const read = store.read('t-bad-1');
    assert.equal(read.kind, 'unavailable');
    assert.match(read.reason, /不可用|打不开/);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('写入时库坏掉也不抛错：只告警一次', () => {
  withTempDir((dir) => {
    const warnings = [];
    const store = createRequestStore({
      dir,
      maxRows: 10,
      log: { info: () => {}, warn: (msg) => warnings.push(msg) },
    });
    assert.equal(store.available, true);

    // 把表删掉，模拟「库在、表坏了」——真实里是迁移失败或文件被替换
    const memory = openMemoryDb({ dir, log: kLog });
    memory.db.exec('DROP TABLE requests');

    const trace = createRequestTrace(store, { traceId: 't-broken-1', ts: kNow });
    assert.doesNotThrow(() => trace.finish());
    assert.doesNotThrow(() => createRequestTrace(store, { traceId: 't-broken-2' }).finish());
    assert.equal(
      warnings.filter((msg) => msg.includes('写入失败')).length,
      1,
      '连续失败只告警第一次，不刷屏',
    );
  });
});

test('淘汰：超出保留上限删最旧的，「已淘汰」与「从未存在」分开报告', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 3, log: kLog });

    /**
     * 标识里带生成时间（真实链路的形状），淘汰水位才有判据。
     *
     * 这里**不注入 ts**，让两条时钟同源：标识里的时间由 `runWithTrace` 取 `Date.now()`，
     * 行的 ts 由 `createRequestTrace` 取 `Date.now()`。注入一个假时间会让「标识里的时间
     * 早于淘汰水位」这个判断失去意义——而它正是本用例要验的东西。
     */
    const ids = [];
    for (let i = 0; i < 6; i += 1) {
      // 真实调用点就是这样取标识的：不自己造，从当前链路里拿
      const id = runWithTrace(() => {
        const traceId = currentTraceId();
        assert.ok(traceId, '链路里必须取得到标识');
        const seen = createRequestTrace(store, { traceId });
        seen.step('model', { durationMs: 10 });
        seen.finish();
        return traceId;
      });
      ids.push(id);
      assert.ok(decodeTraceTs(id) !== undefined, '真实标识必须能解出生成时间');
    }

    assert.equal(store.size(), 3, '总量必须有界');
    const page = store.list();
    assert.deepEqual(
      page.requests.map((item) => item.traceId),
      [ids[5], ids[4], ids[3]],
      '留下最新的三条',
    );

    // 旧的那条：被淘汰了，要说「已超出保留范围」
    const evicted = store.read(ids[0]);
    assert.equal(evicted.kind, 'evicted');
    assert.match(evicted.reason, /保留范围|清理/);

    // 一个格式合法但根本没写过的标识：要说「没有这条」
    const miss = store.read('t-zzzzzzzzzzzz-deadbeefdeadbeef');
    assert.equal(miss.kind, 'not-found');
    assert.notEqual(miss.reason, evicted.reason, '两种找不到给用户的下一步相反，文案必须不同');
  });
});

test('分段有上限：同名环节合并，超长摘要被截断', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 10, log: kLog });

    const trace = createRequestTrace(store, { traceId: 't-shape-1', ts: kNow });
    // 长循环里反复播报：只留一段，取最后一次
    for (let i = 0; i < 5; i += 1) trace.step('speak', { durationMs: i });
    // 超过 20 种环节：多出来的丢掉，行不能无限变宽
    for (let i = 0; i < 30; i += 1) trace.step(`step-${i}`, { durationMs: 1 });
    trace.step('model', { durationMs: 1, detail: 'x'.repeat(5000) });
    trace.finish();

    const detail = store.read('t-shape-1').request;
    assert.equal(detail.steps.length, 20, '单条记录的分段数必须有上限');
    assert.equal(
      detail.steps.filter((step) => step.step === 'speak').length,
      1,
      '同名环节合并成一段',
    );
    const model = detail.steps.find((step) => step.step === 'model');
    assert.ok(model, '后面的环节不能被前面的刷掉');
    assert.equal(model.detail.length, 201, '200 字符 + 一个省略号');
  });
});

test('并发链路各写各的：标识不同，记录不串台', () => {
  withTempDir((dir) => {
    const store = createRequestStore({ dir, maxRows: 100, log: kLog });

    const ids = [0, 1, 2].map((i) =>
      runWithTrace(() => {
        const traceId = currentTraceId();
        const trace = createRequestTrace(store, { traceId, ts: kNow + i * 1000 });
        trace.step('model', { durationMs: 10 * (i + 1) });
        trace.finish();
        return trace.traceId;
      }),
    );

    assert.equal(new Set(ids).size, 3, '三条链路必须是三个标识');
    for (const id of ids) {
      assert.equal(store.read(id).kind, 'ok', `链路 ${id} 应各自取得到`);
    }
    assert.equal(store.size(), 3);
  });
});
