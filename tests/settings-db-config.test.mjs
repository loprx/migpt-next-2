import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  closeAllSettingsDbs,
  configRevision,
  openSettingsDb,
  readConfigRows,
  settingsDbPathIn,
  writeConfigValues,
} from '../packages/server/dist/settings/db.js';

/**
 * `config` 表与 `secrets` 表的边界。
 *
 * 两张表在同一个文件里，靠的是「编码不同、卡片不同」而不是任何约束。这里钉住三条：
 * 1. 写配置不动密钥表，反过来也不动；
 * 2. 同一个文件的第二个连接能看到第一个连接刚写的配置（共享连接的前提）；
 * 3. 版本号只看 `config` 表——密钥的写入不该让配置页误报「别人改过」。
 */

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-settings-db-config-'));
  test.after(() => {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function rowsOf(handle, table) {
  return handle.db
    .prepare(`SELECT key, value FROM ${table}`)
    .all()
    .map((row) => ({ ...row }));
}

test('写配置不改变密钥表，写密钥不改变配置表', () => {
  const dir = tempDir();
  const handle = openSettingsDb({ file: settingsDbPathIn(dir) });
  assert.ok(handle);

  handle.db
    .prepare('INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?)')
    .run('OPENAI_API_KEY', 'sk-test', 1);
  writeConfigValues(handle, [{ path: 'log.level', value: 'debug' }]);

  assert.deepEqual(rowsOf(handle, 'secrets'), [{ key: 'OPENAI_API_KEY', value: 'sk-test' }]);
  assert.deepEqual(rowsOf(handle, 'config'), [{ key: 'log.level', value: '"debug"' }]);

  handle.db
    .prepare('INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?)')
    .run('EXA_API_KEY', 'exa-test', 2);
  assert.equal(readConfigRows(handle).size, 1, '写密钥不该让配置多出一项');
});

test('同一个文件的重复打开读到彼此刚写的配置', () => {
  const dir = tempDir();
  const file = settingsDbPathIn(dir);
  const first = openSettingsDb({ file });
  assert.ok(first);
  writeConfigValues(first, [{ path: 'profile.location', value: '合肥' }]);

  const second = openSettingsDb({ file });
  assert.ok(second);
  assert.equal(second, first, '同一路径复用连接——这正是「保存即生效」的前提');
  assert.equal(readConfigRows(second).get('profile.location'), '合肥');
});
test('配置版本只看 config 表，密钥写入不影响它', () => {
  const dir = tempDir();
  const handle = openSettingsDb({ file: settingsDbPathIn(dir) });
  assert.ok(handle);

  handle.db
    .prepare('INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?)')
    .run('OPENAI_API_KEY', 'sk-test', Date.now());
  assert.equal(configRevision(handle), 0, '只写密钥时配置版本仍是 0');

  writeConfigValues(handle, [{ path: 'log.level', value: 'debug' }]);
  assert.ok(configRevision(handle) > 0, '写配置后版本才变');
});
