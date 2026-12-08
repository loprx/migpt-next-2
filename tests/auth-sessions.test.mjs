import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAuthSessions } from '../packages/server/dist/auth-sessions.js';
import { closeAllSettingsDbs, openSettingsDb, settingsDbPathIn } from '../packages/server/dist/settings/db.js';

/**
 * 会话落在 `settings.db`，而不是内存里。
 *
 * 纯内存会话会让**每次容器重启把所有浏览器踢下线**，而容器重启是常态，用户会把它
 * 读成「登录又坏了」。这一组用例盯三件事：
 *
 * 1. 库里的令牌列是哈希，不是能直接拿去登录的原文；
 * 2. 重启进程（新开一个存储实例，同一个文件）后会话仍在；
 * 3. 换凭据后，库里的旧会话在所有读方眼里都失效——不依赖进程内缓存。
 */

function withTempDb(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-auth-sessions-'));
  const file = settingsDbPathIn(dir);
  try {
    return run(file);
  } finally {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

const kLog = { info() {}, warn() {} };

test('会话落在设置库：令牌只存哈希，库里找不到能直接用的原文', () => {
  withTempDb((file) => {
    const db = openSettingsDb({ file, log: kLog });
    assert.ok(db, '设置库要能打开');
    const sessions = createAuthSessions({ db, log: kLog });
    assert.equal(sessions.available, true);

    const token = sessions.issue('api-token-1', 7);
    assert.ok(token);

    const raw = readFileSync(file);
    assert.equal(
      raw.includes(Buffer.from(token)),
      false,
      '库文件里不能出现会话令牌原文（包括 WAL 里）',
    );

    const rows = db.db.prepare('SELECT token_hash, credential_hash FROM sessions').all();
    assert.equal(rows.length, 1);
    assert.match(String(rows[0].token_hash), /^[0-9a-f]{64}$/, '只存 SHA-256');
    assert.equal(rows[0].token_hash === token, false);
    assert.equal(rows[0].credential_hash === 'api-token-1', false, '凭据也只存哈希');
  });
});

test('重启后会话仍有效：持久化在库里，不靠进程内 Map', () => {
  withTempDb((file) => {
    const token = (() => {
      const db = openSettingsDb({ file, log: kLog });
      const sessions = createAuthSessions({ db, log: kLog });
      return sessions.issue('api-token-1', 7);
    })();

    // 模拟重启：关掉连接，重新打开同一个文件，建一个全新的存储实例
    closeAllSettingsDbs();
    const db = openSettingsDb({ file, log: kLog });
    const restarted = createAuthSessions({ db, log: kLog });

    assert.equal(restarted.verify(token, 'api-token-1'), true, '重启不该把所有浏览器踢下线');
    assert.equal(restarted.activeCount(), 1);
  });
});

test('换凭据：库里旧会话失效，新实例读到的也是「不存在」', () => {
  withTempDb((file) => {
    const db = openSettingsDb({ file, log: kLog });
    const sessions = createAuthSessions({ db, log: kLog });
    const token = sessions.issue('api-token-1', 7);

    // 页面把凭据换成新值：校验侧拿到的是新凭据
    assert.equal(sessions.verify(token, 'api-token-2'), false);

    closeAllSettingsDbs();
    const reopened = createAuthSessions({ db: openSettingsDb({ file, log: kLog }), log: kLog });
    assert.equal(reopened.verify(token, 'api-token-2'), false);
    assert.equal(reopened.verify(token, 'api-token-1'), false, '旧凭据签发的过期行不该保留');
    assert.equal(reopened.activeCount(), 0);
  });
});

test('退出登录后库里那一行被删掉', () => {
  withTempDb((file) => {
    const db = openSettingsDb({ file, log: kLog });
    const sessions = createAuthSessions({ db, log: kLog });
    const token = sessions.issue('api-token-1', 7);
    sessions.revoke(token);

    const rows = db.db.prepare('SELECT COUNT(*) AS n FROM sessions').all();
    assert.equal(rows[0].n, 0);
  });
});

test('到期：库里的会话行按 expires_at 判定，过期的查不到', () => {
  withTempDb((file) => {
    let now = 1_000_000;
    const db = openSettingsDb({ file, log: kLog });
    const sessions = createAuthSessions({ db, log: kLog, now: () => now });
    const token = sessions.issue('api-token-1', 1);

    assert.equal(sessions.verify(token, 'api-token-1'), true);
    now += 24 * 60 * 60 * 1000 + 1;
    assert.equal(sessions.verify(token, 'api-token-1'), false);
  });
});

test('库不可用：退化为进程内会话，仍是随机、可校验、可作废', () => {
  const sessions = createAuthSessions();
  assert.equal(sessions.available, false);

  const token = sessions.issue('api-token-1', 7);
  assert.equal(sessions.verify(token, 'api-token-1'), true);
  assert.equal(sessions.verify(token, 'api-token-2'), false);
  sessions.revoke(token);
  assert.equal(sessions.verify(token, 'api-token-1'), false);
});
