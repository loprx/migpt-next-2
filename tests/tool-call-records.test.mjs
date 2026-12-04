import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import { createToolCallStore } from '../packages/server/dist/memory/toolcalls.js';

/**
 * 工具调用记录（tasks 1.2 / 4.3）。
 *
 * 这里盯的都不是「表格好不好看」，而是几条**边界**：
 *
 * - 存储坏了绝不能影响工具本身：`record()` 永不抛错，库打不开时只是不留痕；
 * - 查询永远有上限：`limit` 被钳到 200，响应里如实回报实际条数——静默截断
 *   会让人以为「就这么多记录」；
 * - 保留上限真的生效：超出后淘汰最旧的，持久卷占用有界；
 * - 摘要有长度上限：入参与错误都只留开头，正文与凭据不进库。
 */

const kNow = 1_767_000_000_000;

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-calls-'));
  try {
    return run(dir);
  } finally {
    // 连接按目录缓存在模块里：不关掉会让下一个用例看到上一个的库
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 造一条记录，ts 递增以保证「最新」是确定的那条 */
const entry = (index, overrides = {}) => ({
  ts: kNow + index * 1000,
  tool: 'search_weather',
  trigger: '规则命中',
  ok: true,
  cached: false,
  durationMs: 120 + index,
  argsDigest: `{"city":"杭州","i":${index}}`,
  ...overrides,
});

test('往返：写进去的记录能按时间倒序读回来，字段一一对应', () => {
  withTempDir((dir) => {
    const store = createToolCallStore({ dir, maxRows: 100 });
    assert.equal(store.available, true, '正常目录下存储应可用');

    store.record(entry(0));
    store.record(entry(1, { tool: 'home_device', trigger: '模型判定需要', ok: false, error: '设备休眠' }));
    store.record(entry(2, { cached: true, durationMs: 1 }));

    const page = store.list();
    assert.equal(page.error, undefined);
    assert.equal(page.total, 3, 'total 不受分页影响');
    assert.equal(page.limit, 50, '默认 50 条');
    assert.equal(page.offset, 0);

    // 时间倒序：最后写的排最前
    assert.deepEqual(
      page.calls.map((item) => item.tool),
      ['search_weather', 'home_device', 'search_weather'],
    );
    assert.deepEqual(page.calls[0], {
      ts: kNow + 2000,
      tool: 'search_weather',
      trigger: '规则命中',
      ok: true,
      cached: true,
      durationMs: 1,
      argsDigest: '{"city":"杭州","i":2}',
    });
    // 失败记录带原因，成功的记录不带 error 字段
    assert.equal(page.calls[1].ok, false);
    assert.equal(page.calls[1].error, '设备休眠');
    assert.equal(page.calls[1].trigger, '模型判定需要');
    assert.ok(!('error' in page.calls[0]), '成功记录不该凭空多一个 error 字段');
  });
});

test('查询上限：limit=500 被钳到 200，响应如实回报 200', () => {
  withTempDir((dir) => {
    const store = createToolCallStore({ dir, maxRows: 1000 });
    for (let i = 0; i < 230; i += 1) store.record(entry(i));

    const page = store.list({ limit: 500 });
    assert.equal(page.limit, 200, '超过上限要钳住，而不是照单全收');
    assert.equal(page.calls.length, 200, '一次实际返回不超过上限');
    assert.equal(page.total, 230, 'total 仍是真实总数，翻页靠它');

    // 翻到第二页：剩下的 30 条
    const second = store.list({ limit: 500, offset: 200 });
    assert.equal(second.calls.length, 30);
    assert.equal(second.offset, 200);

    // 非法 limit 回落默认值而不是返回 0 条
    assert.equal(store.list({ limit: -1 }).limit, 50);
    assert.equal(store.list({ limit: 'abc' }).limit, 50);
  });
});

test('按工具筛选：只返回该工具的记录，total 跟着筛选走', () => {
  withTempDir((dir) => {
    const store = createToolCallStore({ dir, maxRows: 100 });
    store.record(entry(0));
    store.record(entry(1, { tool: 'home_device' }));
    store.record(entry(2));
    store.record(entry(3, { tool: 'search_quote' }));

    const weather = store.list({ tool: 'search_weather' });
    assert.equal(weather.total, 2);
    assert.deepEqual(
      weather.calls.map((item) => item.tool),
      ['search_weather', 'search_weather'],
    );

    // 不存在的工具名返回空页而不是全部
    const none = store.list({ tool: 'nope' });
    assert.equal(none.total, 0);
    assert.deepEqual(none.calls, []);
  });
});

test('保留上限：maxRows=5 时写 8 条只剩最新 5 条', () => {
  withTempDir((dir) => {
    const store = createToolCallStore({ dir, maxRows: 5 });
    for (let i = 0; i < 8; i += 1) store.record(entry(i));

    assert.equal(store.size(), 5, '总量必须有界');
    const page = store.list({ limit: 50 });
    assert.equal(page.total, 5);
    // 淘汰的是最旧的：i=0/1/2 没了，留下 3..7
    assert.deepEqual(
      page.calls.map((item) => item.argsDigest),
      [7, 6, 5, 4, 3].map((i) => `{"city":"杭州","i":${i}}`),
    );
  });
});

test('保留上限：库里已有上一进程留下的行时，新实例启动也会收敛到上限', () => {
  withTempDir((dir) => {
    const first = createToolCallStore({ dir, maxRows: 50 });
    for (let i = 0; i < 20; i += 1) first.record(entry(i));
    assert.equal(first.size(), 20);

    // 模拟重启：上限被调到更小，剩下的行必须立刻被收敛
    closeAllMemoryDbs();
    const second = createToolCallStore({ dir, maxRows: 5 });
    assert.equal(second.size(), 5, '启动时就要收敛，不能等到攒够写入次数');
  });
});

test('摘要与错误都有长度上限，超长不整段落库', () => {
  withTempDir((dir) => {
    const store = createToolCallStore({ dir, maxRows: 10 });
    const long = 'x'.repeat(5000);
    store.record(entry(0, { argsDigest: long, error: long }));

    const [item] = store.list().calls;
    assert.equal(item.argsDigest.length, 201, '200 字符 + 一个省略号');
    assert.ok(item.argsDigest.startsWith('x'.repeat(200)));
    assert.equal(item.error.length, 201);
  });
});

test('存储不可用时保持静默：record 不抛错，list 说明原因而不是装作没有记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-calls-bad-'));
  const notADir = join(dir, 'file');
  writeFileSync(notADir, 'occupied');
  try {
    // 让「记忆目录」指向一个普通文件：mkdir 必然失败
    const store = createToolCallStore({ dir: notADir, maxRows: 10 });
    assert.equal(store.available, false);

    assert.doesNotThrow(() => store.record(entry(0)), '记录失败绝不能冒泡给调用方');

    const page = store.list();
    assert.deepEqual(page.calls, []);
    assert.ok(page.error, '要给出原因，页面才能区分「记不了」与「没有记录」');
    assert.equal(store.size(), 0);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
});
