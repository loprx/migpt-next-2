import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs, openMemoryDb } from '../packages/server/dist/memory/db.js';
import { createEpisodeIndex } from '../packages/server/dist/memory/retrieval.js';
import { createMemoryStore } from '../packages/server/dist/memory/turns.js';
import { createSessions, encodeSessionId } from '../packages/server/dist/sessions.js';

/**
 * 「历史对话保留」这一个数管三处：`turns` 清理、会话页可见范围、情节召回。
 *
 * 本文件盯的是这三处**真的用同一个数**，以及它与恢复窗口（`ttlSeconds`）的分工：
 *
 * - 保留 7 天时，半小时前的话**不该**在重启后被接回上下文（模型窗口仍是 600 秒）；
 * - 但它**必须**还在库里，并被会话页与情节索引查到——这正是本设置的用途；
 * - 选「永久」（0）时不按时间删任何行，只受条数上限约束。
 *
 * 以前 `prune()` 按模型窗口删正文，症状是「保留期设了 30 天，会话页却只剩最近十条」。
 */

const kScope = 'did-retention';
const kMinute = 60 * 1000;
const kHour = 60 * kMinute;
const kDay = 24 * kHour;
const kLog = { info: () => {}, warn: () => {} };

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-retention-'));
  try {
    return run(dir);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

function rows(dir) {
  const memory = openMemoryDb({ dir, log: kLog });
  assert.ok(memory, '测试要能打开库');
  return memory.db.prepare('SELECT ts, text FROM turns WHERE scope = ? ORDER BY ts').all(kScope);
}

test('保留期与恢复窗口分工：旧话留在库里，但不接回上下文', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const memory = openMemoryDb({ dir, log: kLog });
    assert.ok(memory);
    memory.db
      .prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, 0)')
      .run(kScope, now - 2 * kHour, 'u', '两小时前说过的话');

    const store = createMemoryStore({
      dir,
      scope: kScope,
      ttlSeconds: 600,
      retentionDays: 7,
      maxTurns: 10,
      log: kLog,
    });
    assert.ok(store);

    assert.deepEqual(store.load(), [], '600 秒的恢复窗口之外不进模型上下文');
    assert.equal(rows(dir).length, 1, '但它仍在库里：保留期是 7 天，不是 10 分钟');
    store.release();
  });
});

test('保留期之外的行被清理；永久（0）时不按时间删', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const memory = openMemoryDb({ dir, log: kLog });
    assert.ok(memory);
    const insert = memory.db.prepare(
      'INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, 0)',
    );
    insert.run(kScope, now - 10 * kDay, 'u', '十天前');
    insert.run(kScope, now - 2 * kDay, 'u', '两天前');

    const sevenDays = createMemoryStore({
      dir,
      scope: kScope,
      ttlSeconds: 600,
      retentionDays: 7,
      maxTurns: 10,
      log: kLog,
    });
    assert.ok(sevenDays);
    sevenDays.release();
    assert.deepEqual(
      rows(dir).map((row) => row.text),
      ['两天前'],
      '超过 7 天的行在启动清理时删除',
    );

    const forever = createMemoryStore({
      dir,
      scope: kScope,
      ttlSeconds: 600,
      retentionDays: 0,
      maxTurns: 10,
      log: kLog,
    });
    assert.ok(forever);
    forever.release();
    assert.equal(rows(dir).length, 1, '选永久之后，剩下的行不会再被时间裁剪');
  });
});

test('会话页可见范围跟随保留期，而不是恢复窗口', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const memory = openMemoryDb({ dir, log: kLog });
    assert.ok(memory);
    memory.db
      .prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, 0)')
      .run(kScope, now - 2 * kHour, 'u', '两小时前说过的话');

    const sessions = createSessions({
      dir,
      scope: kScope,
      silenceMs: kMinute,
      // 7 天：与 `memory.historyRetention` 的换算一致
      ttlMs: 7 * kDay,
      log: kLog,
    });

    const list = sessions.list();
    assert.equal(list.kind, 'ok');
    assert.equal(list.total, 1, '两小时前的会话要在页面里看得见');
    const detail = sessions.read(encodeSessionId(kScope, now - 2 * kHour));
    assert.equal(detail.kind, 'ok');
  });
});

test('永久保留时不存在「已超出保留范围」', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const sessions = createSessions({
      dir,
      scope: kScope,
      silenceMs: kMinute,
      ttlMs: 0,
      log: kLog,
    });
    const result = sessions.read(encodeSessionId(kScope, now - 5 * 365 * kDay));
    assert.equal(result.kind, 'not-found', '永久保留时老会话只能报「不存在」');
  });
});

test('情节召回与 turns 用同一个保留期', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const index = createEpisodeIndex({
      dir,
      scope: kScope,
      retentionDays: 7,
      maxEntries: 2000,
      log: kLog,
    });
    assert.ok(index);

    index.remember('用户说望江路那家药店晚上九点关门', now - 3 * kDay);
    index.remember('用户说他上周在城西找到一家药店', now - 30 * kDay);

    const fragment = index.recall('药店几点关门', 400);
    assert.match(fragment, /望江路/, '3 天前的内容在 7 天保留期内要能召回');
    assert.doesNotMatch(fragment, /城西/, '30 天前的内容不该被召回');
  });
});
