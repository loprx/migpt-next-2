import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs, openMemoryDb } from '../packages/server/dist/memory/db.js';
import { createSessions, encodeSessionId } from '../packages/server/dist/sessions.js';
import { handleSessions } from '../packages/server/dist/sessions-route.js';

/**
 * `/sessions` 接口（tasks 4.3）。
 *
 * 四条边界各自对应用户会撞上的一种困惑：
 *
 * 1. 记忆关着却返回空列表 → 用户以为「从没聊过」，其实要去开开关；
 * 2. 标识不对与已超出保留范围给同一个 404 → 用户以为是自己拼错了地址；
 * 3. 条数被钳却报原来的数 → 页面的翻页按钮永远点不完；
 * 4. 写请求被当成读请求处理 → 会话本该由对话产生，不该有第二个写者。
 */

const kLog = { info: () => {}, warn: () => {} };
const kMinute = 60 * 1000;

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-sessions-route-'));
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
  const handled = handleSessions(
    { method: options.method ?? 'GET', headers: {} },
    res,
    new URL(`http://localhost${options.query ?? rel}`),
    rel,
    {
      enabled: options.enabled ?? true,
      sessions: options.sessions,
      silenceSeconds: options.silenceSeconds ?? 60,
    },
  );
  return {
    handled,
    status: res.state.status,
    body: res.state.body ? JSON.parse(res.state.body) : undefined,
  };
}

/** 造一个接了真实临时库的查询器 */
function sessionsAt(dir, over = {}) {
  return createSessions({
    dir,
    scope: over.scope ?? 'did-a',
    silenceMs: kMinute,
    ttlMs: over.ttlMs ?? 600 * kMinute,
    log: kLog,
    now: over.now,
  });
}

/** 直接写一行轮次：接口层测试不关心分段，只要能查到 */
function addTurn(dir, scope, ts, text, role = 'u') {
  openMemoryDb({ dir, log: kLog })
    .db.prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, ?)')
    .run(scope, ts, role, text, 0);
}

/** 直接写一条工具调用 */
function addCall(dir, ts, tool) {
  openMemoryDb({ dir, log: kLog })
    .db.prepare(
      `INSERT INTO tool_calls (ts, tool, trigger, ok, cached, duration_ms, args_digest, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(ts, tool, '规则命中', 1, 0, 90, '', null);
}

/* ---------- 接管范围 ---------- */

test('只接管 /sessions 与 /sessions/:id，其他路径交还', () => {
  for (const rel of ['/health', '/config', '/session', '/sessionsfoo']) {
    const { handled, status } = call(rel, { sessions: () => sessionsAt('/tmp') });
    assert.equal(handled, false, `${rel} 不该被会话接口接管`);
    assert.equal(status, 0, '未接管就不该写响应，否则后面的路由会写第二次');
  }
});

test('非 GET：405，说明会话不接受外部写入', () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const { status, body } = call('/sessions', { method, sessions: () => sessionsAt('/tmp') });
    assert.equal(status, 405);
    assert.match(body.error, /只读/);
  }
});

/* ---------- 记忆未启用 ---------- */

test('记忆关闭：返回 disabled 与开关名，不是空列表', () => {
  const { status, body } = call('/sessions', {
    enabled: false,
    // 关闭时不该去建查询器：建了就会打开库，而记忆本来就不该启用
    sessions: () => {
      throw new Error('记忆关闭时不应创建查询器');
    },
  });

  assert.equal(status, 200);
  assert.equal(body.disabled, true);
  assert.match(body.reason, /MEMORY_ENABLED=0/);
  assert.equal(body.sessions, undefined, '空列表会被读成「还没聊过」');
});

test('存储不可用：disabled + 原因，也不给空列表', () => {
  const { body } = call('/sessions', {
    sessions: () => sessionsAt('/dev/null/not-a-dir'),
  });

  assert.equal(body.disabled, true);
  assert.match(body.reason, /记忆库/);
  assert.equal(body.sessions, undefined);
});

/* ---------- 列表 ---------- */

test('列表：倒序返回并带分页信息', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) addTurn(dir, 'did-a', base + i * 10 * kMinute, `第 ${i} 段`);

    const { status, body } = call('/sessions', {
      sessions: () => sessionsAt(dir, { now: () => base + 60 * kMinute }),
    });

    assert.equal(status, 200);
    assert.equal(body.total, 3);
    assert.equal(body.sessions.length, 3);
    assert.ok(body.sessions[0].start > body.sessions[2].start, '最新的在最前');
  });
});

test('列表回报生效的静默阈值：页面按它写「多久算一段」，不写死 60 秒', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, 'did-a', base, '一');

    const { body } = call('/sessions', {
      silenceSeconds: 90,
      sessions: () => sessionsAt(dir, { now: () => base + kMinute }),
    });

    assert.equal(body.silenceSeconds, 90, '它要跟着设置走，不能是路由里写死的数');
  });
});

test('条数超上限：钳到上限并在响应里回报实际条数', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, 'did-a', base, '一');

    const { body } = call('/sessions', {
      query: '/sessions?limit=9999',
      sessions: () => sessionsAt(dir, { now: () => base + kMinute }),
    });

    assert.equal(body.limit, 100, '页面要靠这个值算翻页，报原值就永远翻不完');
  });
});

/* ---------- 详情 ---------- */

test('详情：正序轮次与真实工具调用', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, 'did-a', base, '查天气');
    addTurn(dir, 'did-a', base + 1000, '晴', 'a');
    addCall(dir, base + 500, 'weather');

    const { status, body } = call(`/sessions/${encodeSessionId('did-a', base)}`, {
      sessions: () => sessionsAt(dir, { now: () => base + kMinute }),
    });

    assert.equal(status, 200);
    assert.equal(body.turns.length, 2);
    assert.equal(body.turns[0].role, 'user', '正序：用户先开口');
    assert.equal(body.calls.length, 1);
    assert.equal(body.calls[0].tool, 'weather');
  });
});

test('标识不存在：404，且说明是标识的问题', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, 'did-a', base, '一');

    const { status, body } = call(`/sessions/${encodeSessionId('did-a', base + 5000)}`, {
      sessions: () => sessionsAt(dir, { now: () => base + kMinute }),
    });

    assert.equal(status, 404);
    assert.equal(body.kind, 'not-found');
  });
});

test('已超出保留范围：410，与 404 分开', () => {
  withTempDir((dir) => {
    const base = 1_700_000_000_000;
    addTurn(dir, 'did-a', base, '很旧的一句');

    const { status, body } = call(`/sessions/${encodeSessionId('did-a', base)}`, {
      sessions: () => sessionsAt(dir, { ttlMs: kMinute, now: () => base + 10 * kMinute }),
    });

    // 410：曾经存在、现在不在保留范围内。与「从来没有」是两件事
    assert.equal(status, 410);
    assert.equal(body.kind, 'evicted');
    assert.match(body.error, /保留范围/);
  });
});

test('空标识：400，不落到「找不到」', () => {
  // `/sessions/` 这种尾部为空的形式：缺标识是请求本身的问题
  const { status, body } = call('/sessions/', { sessions: () => sessionsAt('/tmp') });
  assert.equal(status, 400);
  assert.match(body.error, /缺少会话标识/);
});
