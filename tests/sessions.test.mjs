import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs, openMemoryDb } from '../packages/server/dist/memory/db.js';
import { createSessions, decodeSessionId, encodeSessionId } from '../packages/server/dist/sessions.js';

/**
 * 会话派生（tasks 4.1 / 4.2）。
 *
 * 会话不是一张表，而是从 `turns` 的时间戳**算**出来的（design D2）。所以测的不是
 * 「有没有写进库」，而是四条容易算错的规则：
 *
 * 1. 静默阈值内连续问的几句属于同一段，跨过阈值切成两段且时间不重叠；
 * 2. 多作用域（两台音箱）各自切段、互不掺入；
 * 3. 工具集合来自该时段真实的 `tool_calls`，不是从文本推断；没有调用时是空集；
 * 4. 「标识不对」与「已超出保留范围」是两种不同的找不到。
 *
 * 全部走真实的 SQLite（临时目录），不走桩：分段与 SQL 的边界正是容易出错的地方。
 */

const kLog = { info: () => {}, warn: () => {} };
const kMinute = 60 * 1000;

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-sessions-'));
  try {
    return run(dir);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 往 `turns` 里写一行 */
function addTurn(dir, { scope = 'did-a', ts, role = 'u', text = '你好', failed = false }) {
  const memory = openMemoryDb({ dir, log: kLog });
  assert.ok(memory, '记忆库要能打开');
  memory.db
    .prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, ?)')
    .run(scope, ts, role, text, failed ? 1 : 0);
}

/** 往 `tool_calls` 里写一行 */
function addCall(dir, { ts, tool = 'weather', ok = true }) {
  const memory = openMemoryDb({ dir, log: kLog });
  memory.db
    .prepare(
      `INSERT INTO tool_calls (ts, tool, trigger, ok, cached, duration_ms, args_digest, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ts, tool, '规则命中', ok ? 1 : 0, 0, 120, '', null);
}

/** 造一个查询器；时间基准可注入，避免用例受真实时钟影响 */
function makeSessions(dir, over = {}) {
  return createSessions({
    dir,
    scope: over.scope ?? 'did-a',
    silenceMs: over.silenceMs ?? kMinute,
    ttlMs: over.ttlMs ?? 600 * kMinute,
    log: kLog,
    now: over.now,
  });
}

/* ---------- 切段 ---------- */

test('静默间隔内连续几轮属于同一会话', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '今天天气怎么样' });
    addTurn(dir, { ts: base + 10_000, role: 'a', text: '晴，18 度' });
    addTurn(dir, { ts: base + 20_000, text: '那明天呢' });

    const sessions = makeSessions(dir, { now: () => base + 30_000 });
    const result = sessions.list();

    assert.equal(result.kind, 'ok');
    assert.equal(result.sessions.length, 1, '阈值内的三轮是一段');
    assert.equal(result.sessions[0].turns, 3);
    assert.equal(result.sessions[0].start, base);
    assert.equal(result.sessions[0].end, base + 20_000, '结束时间覆盖最后一轮');
  });
});

test('超过静默时长切成两段，且时间范围不重叠', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '第一段' });
    addTurn(dir, { ts: base + 5_000, role: 'a', text: '好' });
    // 间隔 5 分钟 > 阈值 1 分钟
    addTurn(dir, { ts: base + 5 * kMinute, text: '第二段' });

    const sessions = makeSessions(dir, { now: () => base + 6 * kMinute });
    const result = sessions.list();

    assert.equal(result.sessions.length, 2);
    // 倒序：最新的在前
    const [latest, earlier] = result.sessions;
    assert.ok(latest.start > earlier.end, `两段不能重叠：${JSON.stringify(result.sessions)}`);
    assert.equal(earlier.turns, 2);
    assert.equal(latest.turns, 1);
  });
});

test('恰好等于阈值的两轮仍属同一段（边界不提前切）', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '一' });
    addTurn(dir, { ts: base + kMinute, text: '二' });

    const sessions = makeSessions(dir, { now: () => base + 2 * kMinute });
    // 用 `>` 而不是 `>=`：与蒸馏的判定保持一致，差一毫秒不该改变分段结果
    assert.equal(sessions.list().sessions.length, 1);
  });
});

test('跨作用域不混：两台音箱各自切段', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { scope: 'did-a', ts: base, text: 'A 的第一句' });
    addTurn(dir, { scope: 'did-b', ts: base + 1_000, text: 'B 的第一句' });

    // 只看 did-a
    const onlyA = makeSessions(dir, { scope: 'did-a', now: () => base + kMinute });
    const resultA = onlyA.list();
    assert.equal(resultA.sessions.length, 1);
    assert.equal(resultA.sessions[0].scope, 'did-a');
    assert.equal(resultA.sessions[0].turns, 1, 'A 的会话不该把 B 的轮次算进来');

    // 不指定作用域：两台各一段
    const all = makeSessions(dir, { scope: '', now: () => base + kMinute });
    const resultAll = all.list();
    assert.equal(resultAll.sessions.length, 2);
    assert.deepEqual(
      resultAll.sessions.map((item) => item.scope).sort(),
      ['did-a', 'did-b'],
    );
  });
});

test('重启后边界不变：分段只取决于库里的时间戳', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '重启前' });

    // 模拟重启：关掉连接再重开，新的查询器算出的会话应与之前完全一致
    const before = makeSessions(dir, { now: () => base + 10_000 }).list();
    closeAllMemoryDbs();
    addTurn(dir, { ts: base + 20_000, text: '重启后' });
    const after = makeSessions(dir, { now: () => base + 30_000 }).list();

    assert.equal(before.sessions.length, 1);
    // 重启后继续的两轮仍在阈值内，所以还是同一段，边界没有因为重启而拆开
    assert.equal(after.sessions.length, 1);
    assert.equal(after.sessions[0].start, before.sessions[0].start);
  });
});

/* ---------- 摘要 ---------- */

test('失败轮次单独计数：空白标记是失败，正文里的失败位也算', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '正常一问' });
    addTurn(dir, { ts: base + 1_000, role: 'a', text: '正常一答' });
    // 空白文本 = 失败标记（模型没答上）
    addTurn(dir, { ts: base + 2_000, text: '' });
    addTurn(dir, { ts: base + 3_000, text: '问了个没答上的', failed: true });

    const result = makeSessions(dir, { now: () => base + 10_000 }).list();
    const session = result.sessions[0];

    // 正文三行（空白标记不占正文名额），失败 2 条
    assert.equal(session.turns, 3, `正文条数要排除空白标记：${JSON.stringify(session)}`);
    assert.equal(session.failed, 2, '两种失败都要计入，否则这段对话看起来全都正常');
  });
});

test('工具集合来自真实调用记录，而不是回答文本', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '帮我查下杭州天气' });
    // 模型可能说「我查一下」但实际没调工具；这里只有一条真实调用
    addTurn(dir, { ts: base + 1_000, role: 'a', text: '我查一下，晴' });
    addCall(dir, { ts: base + 500, tool: 'weather' });
    addCall(dir, { ts: base + 600, tool: 'weather' });
    addCall(dir, { ts: base + 700, tool: 'amap' });

    const session = makeSessions(dir, { now: () => base + 10_000 }).list().sessions[0];

    assert.deepEqual(session.tools, ['weather', 'amap'], '同名去重，按首次出现排序');
  });
});

test('会话内没有工具调用：返回空集而不是缺字段', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '随便聊聊' });
    addTurn(dir, { ts: base + 1_000, role: 'a', text: '嗯' });

    const session = makeSessions(dir, { now: () => base + 10_000 }).list().sessions[0];
    assert.deepEqual(session.tools, [], '空集要显式给出，页面才能说「未使用工具」');
  });
});

test('工具只在时段内算：相邻会话的调用不串', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    // 真实链路里工具调用夹在「用户问」与「助手答」之间，所以这里也按这个形状造数据：
    // 会话窗口是 [段首, 段尾]，落在最后一轮之后的调用不属于这一段。
    addTurn(dir, { ts: base, text: '第一段' });
    addCall(dir, { ts: base + 100, tool: 'weather' });
    addTurn(dir, { ts: base + 1_000, role: 'a', text: '杭州晴' });

    addTurn(dir, { ts: base + 10 * kMinute, text: '第二段' });
    addCall(dir, { ts: base + 10 * kMinute + 100, tool: 'market' });
    addTurn(dir, { ts: base + 10 * kMinute + 1_000, role: 'a', text: '金价 500' });

    const result = makeSessions(dir, { now: () => base + 11 * kMinute }).list();
    const [latest, earlier] = result.sessions;

    assert.deepEqual(earlier.tools, ['weather']);
    assert.deepEqual(latest.tools, ['market']);
  });
});

test('时段之外的调用不算进任何会话：调试页的独立提问不该污染会话', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '一段对话' });
    addTurn(dir, { ts: base + 1_000, role: 'a', text: '好的' });
    // 3 秒后调试页单独提了一次问：它不在 [base, base+1000] 里
    addCall(dir, { ts: base + 3_000, tool: 'weather' });

    const session = makeSessions(dir, { now: () => base + 10_000 }).list().sessions[0];
    assert.deepEqual(session.tools, [], '没有对话承载的调用不归任何会话');
  });
});

/* ---------- 分页 ---------- */

test('列表按开始时间倒序，分页不重复', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    // 造 5 段，每段间隔 10 分钟
    for (let i = 0; i < 5; i += 1) {
      addTurn(dir, { ts: base + i * 10 * kMinute, text: `第 ${i} 段` });
    }

    const sessions = makeSessions(dir, { now: () => base + 60 * kMinute });
    const first = sessions.list({ limit: 2, offset: 0 });
    const second = sessions.list({ limit: 2, offset: 2 });

    assert.equal(first.total, 5);
    assert.equal(first.sessions.length, 2);
    assert.equal(second.sessions.length, 2);
    assert.ok(first.sessions[0].start > first.sessions[1].start, '倒序');
    // 翻页不能重复显示已看过的
    const ids = new Set([...first.sessions, ...second.sessions].map((item) => item.id));
    assert.equal(ids.size, 4, '两页之间不能有重复会话');
  });
});

test('请求条数超上限：被钳到上限并如实回报实际条数', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '一' });

    const result = makeSessions(dir, { now: () => base + kMinute }).list({ limit: 9999 });
    // kLimitMax = 100
    assert.equal(result.limit, 100, '要在响应里回报实际采用的条数');
  });
});

/* ---------- 详情与两种「找不到」 ---------- */

test('详情：轮次按时间正序，失败位逐条标出', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '第一句' });
    addTurn(dir, { ts: base + 1_000, role: 'a', text: '第一答' });
    addTurn(dir, { ts: base + 2_000, text: '第二句', failed: true });
    addCall(dir, { ts: base + 1_500, tool: 'weather' });

    const sessions = makeSessions(dir, { now: () => base + 10_000 });
    const id = sessions.list().sessions[0].id;
    const detail = sessions.read(id);

    assert.equal(detail.kind, 'ok');
    assert.equal(detail.turns.length, 3);
    assert.deepEqual(
      detail.turns.map((turn) => turn.role),
      ['user', 'assistant', 'user'],
      '正序：用户先开口',
    );
    assert.equal(detail.turns[2].failed, true);
    assert.equal(detail.calls.length, 1, '工具调用要带出来');
    assert.equal(detail.calls[0].tool, 'weather');
  });
});

test('标识形状不对：报「不存在」，不谎称已清理', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '一' });

    const sessions = makeSessions(dir, { now: () => base + kMinute });
    const bogus = sessions.read('not-a-valid-id');
    assert.equal(bogus.kind, 'not-found');

    // 形状合法但时间点在窗口内却没这段：也是「不存在」
    const missing = sessions.read(encodeSessionId('did-a', base + 5_000));
    assert.equal(missing.kind, 'not-found');
  });
});

test('已超出保留范围：报「已清理」，与「不存在」分开', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, { ts: base, text: '很旧的一句' });

    // 保留窗口 1 分钟：现在已是 base + 10 分钟，那一段落在窗口外
    const sessions = makeSessions(dir, { silenceMs: kMinute, ttlMs: kMinute, now: () => base + 10 * kMinute });
    const result = sessions.read(encodeSessionId('did-a', base));

    assert.equal(result.kind, 'evicted', `${JSON.stringify(result)}`);
    assert.match(result.reason, /保留范围/);
  });
});

/* ---------- 标识编码 ---------- */

test('会话标识可往返，且不含斜杠（能放进路径）', () => {
  const id = encodeSessionId('did-a', 1_700_000_000_000);
  assert.doesNotMatch(id, /\//, '标识要能直接放进 URL 路径');
  assert.deepEqual(decodeSessionId(id), { scope: 'did-a', start: 1_700_000_000_000 });

  // 作用域里带特殊字符也要能还原
  const tricky = encodeSessionId('音箱 1/主卧', 123);
  assert.deepEqual(decodeSessionId(tricky), { scope: '音箱 1/主卧', start: 123 });
});

test('存储不可用：给出原因而不是空列表', () => {
  // 目录指向一个不可能存在的路径（父路径是文件）
  const sessions = createSessions({
    dir: '/dev/null/not-a-dir',
    scope: 'did-a',
    silenceMs: kMinute,
    ttlMs: 600 * kMinute,
    log: kLog,
  });
  const result = sessions.list();

  assert.equal(result.kind, 'unavailable');
  assert.match(result.reason, /记忆库/);
});
