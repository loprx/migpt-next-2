import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  closeAllSettingsDbs,
  closeSettingsDb,
  openSettingsDb,
  openSettingsDbCount,
  settingsDbPathIn,
} from '../packages/server/dist/settings/db.js';

/**
 * 设置库（密钥存储）的落盘行为。
 *
 * 盯的是几条**失败模式**，不是「功能多强」：密钥存储是增强项，它坏掉的时候必须
 * 退化成「只认环境变量」，绝不能让服务起不来。
 *
 * - 首次打开要自己建表；
 * - 重复打开不重建（同一进程内复用连接）；
 * - 文件权限必须是 0600——一个装模型 Key 的文件不能对同机其他用户可读；
 * - 目录不可写时返回 undefined 而不是抛错；
 * - 文件被写坏时同样只返回 undefined。
 */

/** 每个用例一个临时目录，收尾时整体删掉 */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-settings-db-'));
  test.after(() => {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('首次打开会建出文件与 secrets 表', () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);

  assert.equal(existsSync(file), false);
  const handle = openSettingsDb({ file });
  assert.ok(handle, '应当能打开');
  assert.equal(handle.file, file);
  assert.ok(existsSync(file), '文件应当被创建');

  // 建表成功的判据：插一条再读回来
  handle.db
    .prepare('INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?)')
    .run('OPENAI_API_KEY', 'sk-test', 1);
  // node:sqlite 的行是 null 原型对象，摊平一下才好与字面量比较
  const rows = handle.db.prepare('SELECT key, value FROM secrets').all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [{ key: 'OPENAI_API_KEY', value: 'sk-test' }]);
});

test('重复打开复用同一个连接，不重建库', () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);

  const first = openSettingsDb({ file });
  assert.ok(first);
  first.db
    .prepare('INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?)')
    .run('AMAP_API_KEY', 'amap-1', 1);

  const second = openSettingsDb({ file });
  assert.ok(second);
  assert.equal(second, first, '同一路径应当拿到同一个 handle');
  assert.equal(openSettingsDbCount(), 1);

  // 数据还在，说明没有被重建
  const rows = second.db.prepare('SELECT COUNT(*) AS n FROM secrets').all();
  assert.equal(Number(rows[0]?.n), 1);
});

test('库文件权限是 0600', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);
  const handle = openSettingsDb({ file });
  assert.ok(handle);

  const mode = statSync(file).mode & 0o777;
  assert.equal(mode, 0o600, `期望 0600，实际 ${mode.toString(8)}`);
});

test('已有文件被放宽权限时也补回 0600', { skip: process.platform === 'win32' }, () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);
  // 先造一个 0644 的文件（模拟从别处拷来一份）
  writeFileSync(file, '', { mode: 0o644 });
  assert.equal(statSync(file).mode & 0o777, 0o644);

  const handle = openSettingsDb({ file });
  assert.ok(handle);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('目录不可写时返回 undefined 且不抛', () => {
  const dir = tempDir();
  // 用一个**文件**当父目录：mkdirSync 必然失败，且不会污染系统目录权限
  const blocker = join(dir, 'blocker');
  writeFileSync(blocker, 'x');
  const file = join(blocker, 'settings.db');

  const handle = openSettingsDb({ file });
  assert.equal(handle, undefined, '目录建不出来应当退化而不是抛错');
  assert.equal(openSettingsDbCount(), 0);
});

test('文件坏到打不开时返回 undefined 且不抛', () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);
  // 不是 SQLite 文件的内容：SQLite 打开时会报 "file is not a database"
  writeFileSync(file, '这不是一个数据库文件'.repeat(50));

  const handle = openSettingsDb({ file });
  assert.equal(handle, undefined, '坏文件应当退化而不是抛错');
});

test('关闭之后可以重新打开', () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);

  const first = openSettingsDb({ file });
  assert.ok(first);
  closeSettingsDb(file);
  assert.equal(openSettingsDbCount(), 0);

  const second = openSettingsDb({ file });
  assert.ok(second);
  assert.notEqual(second, first, '关闭后应当拿到新连接');
});

test('建库不会留下多余文件', () => {
  const dir = tempDir();
  const handle = openSettingsDb({ file: settingsDbPathIn(dir) });
  assert.ok(handle);
  closeSettingsDb(handle.file);

  // WAL 模式下可能有 -wal / -shm，但不应出现别的命名
  const names = readdirSync(dir).sort();
  for (const name of names) {
    assert.match(name, /^settings\.db(-wal|-shm)?$/, `意外文件：${name}`);
  }
});
