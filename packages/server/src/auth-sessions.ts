/**
 * 登录会话的颁发、校验与作废。
 *
 * # 为什么 Cookie 里不能放 `API_TOKEN` 原文
 *
 * 以前登录成功就是把 `API_TOKEN` 原样写进 Cookie。只要这条 Cookie 被拿走一次
 * （浏览器扩展、共用电脑、代理日志），拿到的人就能**永久**用它——轮换 token 之前
 * 没有任何止损手段，而轮换又要手动改配置。会话把「凭据」和「凭据的使用」分开：
 *
 * - Cookie 里是一条**服务端随机生成**的不透明串，与 `API_TOKEN` 没有可推导关系；
 * - 服务端只存它的 SHA-256（库被拷走也拿不到能用的 Cookie）；
 * - 每条会话自带到期时间，最多活 `AUTH_COOKIE_DAYS` 天；
 * - 退出登录即删除该行，别的会话不受影响；
 * - `API_TOKEN` 一换，所有按旧凭据签发的会话立即失效（会话行里记着签发时的凭据指纹）。
 *
 * `Authorization: Bearer <API_TOKEN>` 仍然直接可用——脚本、curl、别的服务不该被迫
 * 先登录再拿 Cookie。
 *
 * # 为什么存在 `settings.db`
 *
 * 纯内存会话会让**每次重启把所有浏览器踢下线**：容器重启是常态，而用户会把它读成
 * 「登录又坏了」。`settings.db` 已经在持久卷上、0600、随密钥一起备份，多一张只存
 * 哈希的表不增加新的存储面。它也确实属于「运行期状态」而不是业务数据。
 *
 * # 库不可用时的降级
 *
 * 设置库打不开（只读目录、缺 `node:sqlite`）时退化为进程内 `Map`：会话照样是随机、
 * 到期、可作废的，只是重启即全失效。这比「库坏了就退回 Cookie 存原文」好——后者
 * 会在最需要防护的时候把防护整个拿掉。
 */
import { createHash, randomBytes } from 'node:crypto';

import type { SettingsDb, SettingsLogger } from './settings/db.js';

const kMsPerDay = 24 * 60 * 60 * 1000;

/**
 * 单条会话的最长寿命上限不设：`AUTH_COOKIE_DAYS` 已由配置校验保证 ≥ 1 天。
 * 会话总数设上限，避免「每次登录留一行」在多年后变成一张大表：超过时删最旧的。
 */
const kMaxSessions = 200;

/** `last_seen_at` 的写入节流：每个请求都写一次会把库变成高频写点 */
const kTouchIntervalMs = 60 * 60 * 1000;

/** 令牌与凭据都只以哈希形式落库 */
function hashOf(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface AuthSessionStore {
  /** 是否落在设置库上；`false` 表示本次进程内内存会话（重启即失效） */
  readonly available: boolean;
  /**
   * 以当前登录凭据签发一条会话，返回应当写进 Cookie 的不透明令牌。
   *
   * @param credential 当前的 `API_TOKEN`；只取它的哈希作为「凭据代际」标记
   * @param days 有效期（天），与会话 Cookie 的 `Max-Age` 同源
   */
  issue(credential: string, days: number): string;
  /** 令牌是否仍然有效：存在、未过期、且是当前凭据签发的 */
  verify(token: string, credential: string): boolean;
  /** 作废单条会话（退出登录） */
  revoke(token: string): void;
  /** 作废全部会话（排障或「全都下线」时用） */
  revokeAll(): void;
  /** 未过期的会话条数（测试与排障用） */
  activeCount(): number;
}

interface MemoryRow {
  credentialHash: string;
  expiresAt: number;
  lastSeenAt: number;
}

export interface AuthSessionsOptions {
  /** 设置库；不传或传 `undefined` 时使用进程内内存 */
  db?: SettingsDb;
  log?: SettingsLogger;
  /** 时钟注入（测试用） */
  now?: () => number;
}

/**
 * 建一个会话存储。
 *
 * 所有 SQL 失败都退到内存而不是抛错：登录是入口动作，一次磁盘抖动不该表现为
 * 「登录页永远 500」。降级后的行为（重启失效）与库不可用时的整体语义一致。
 */
export function createAuthSessions(options: AuthSessionsOptions = {}): AuthSessionStore {
  const db = options.db;
  const log = options.log;
  const now = options.now ?? Date.now;
  /** 库不可用、或某次写入失败时的落点 */
  const memory = new Map<string, MemoryRow>();
  let warned = false;

  const warnOnce = (msg: string, error: unknown) => {
    if (warned) return;
    warned = true;
    log?.warn(msg, { error: (error as Error)?.message ?? String(error) });
  };

  const memoryRows = (): Array<[string, MemoryRow]> => [...memory.entries()];

  function prune(credentialHash: string) {
    if (!db) return;
    const at = now();
    try {
      // 过期的、以及旧凭据签发的（token 轮换后它们必然无效，不必等下一次校验）
      db.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(at);
      db.db.prepare('DELETE FROM sessions WHERE credential_hash <> ?').run(credentialHash);
      // 上限：按创建时间保留最新的若干条
      db.db
        .prepare(
          `DELETE FROM sessions WHERE token_hash NOT IN (
             SELECT token_hash FROM sessions ORDER BY created_at DESC LIMIT ?
           )`,
        )
        .run(kMaxSessions);
    } catch (error) {
      warnOnce('清理登录会话失败，已保留现有会话', error);
    }
  }

  function memoryPrune(credentialHash: string) {
    const at = now();
    for (const [hash, row] of memoryRows()) {
      if (row.expiresAt <= at || row.credentialHash !== credentialHash) memory.delete(hash);
    }
    // Map 保持插入序：超过上限时从最旧的开始删
    while (memory.size > kMaxSessions) {
      const first = memory.keys().next();
      if (first.done) break;
      memory.delete(first.value);
    }
  }

  function lookupFromDb(tokenHash: string): MemoryRow | undefined {
    if (!db) return undefined;
    try {
      const rows = db.db
        .prepare(
          'SELECT credential_hash, expires_at, last_seen_at FROM sessions WHERE token_hash = ?',
        )
        .all(tokenHash) as Array<{
        credential_hash?: unknown;
        expires_at?: unknown;
        last_seen_at?: unknown;
      }>;
      const row = rows[0];
      if (!row || typeof row.credential_hash !== 'string') return undefined;
      return {
        credentialHash: row.credential_hash,
        expiresAt: typeof row.expires_at === 'number' ? row.expires_at : 0,
        lastSeenAt: typeof row.last_seen_at === 'number' ? row.last_seen_at : 0,
      };
    } catch (error) {
      warnOnce('读取登录会话失败，本次按未登录处理', error);
      return undefined;
    }
  }

  function touchInDb(tokenHash: string, at: number) {
    if (!db) return;
    try {
      db.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(at, tokenHash);
    } catch {
      // 只影响「最近使用」这一列，不影响合法性
    }
  }

  function deleteFromDb(tokenHash: string) {
    if (!db) return;
    try {
      db.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    } catch (error) {
      warnOnce('作废登录会话失败，会话到期后会自然失效', error);
    }
  }

  return {
    available: !!db,

    issue(credential, days) {
      const token = randomBytes(32).toString('base64url');
      const tokenHash = hashOf(token);
      const credentialHash = hashOf(credential);
      const at = now();
      // 与会话 Cookie 的 Max-Age 用同一条取整规则，两者不出现「Cookie 还在、会话先到期」
      const expiresAt = at + Math.max(1, Math.round(days)) * kMsPerDay;

      prune(credentialHash);
      memoryPrune(credentialHash);

      if (db) {
        try {
          db.db
            .prepare(
              `INSERT INTO sessions (token_hash, credential_hash, created_at, expires_at, last_seen_at)
               VALUES (?, ?, ?, ?, ?)`,
            )
            .run(tokenHash, credentialHash, at, expiresAt, at);
          return token;
        } catch (error) {
          warnOnce('写入登录会话失败，本次改为进程内会话', error);
        }
      }

      memory.set(tokenHash, { credentialHash, expiresAt, lastSeenAt: at });
      return token;
    },

    verify(token, credential) {
      if (!token) return false;
      const tokenHash = hashOf(token);
      const credentialHash = hashOf(credential);
      const at = now();

      const local = memory.get(tokenHash);
      if (local) {
        if (local.expiresAt <= at || local.credentialHash !== credentialHash) {
          memory.delete(tokenHash);
          return false;
        }
        local.lastSeenAt = at;
        return true;
      }

      const row = lookupFromDb(tokenHash);
      if (!row) return false;
      if (row.expiresAt <= at || row.credentialHash !== credentialHash) {
        // 过期或凭据已轮换：顺手删掉这一行，不让无效会话长期占位
        deleteFromDb(tokenHash);
        return false;
      }
      if (at - row.lastSeenAt >= kTouchIntervalMs) touchInDb(tokenHash, at);
      return true;
    },

    revoke(token) {
      if (!token) return;
      const tokenHash = hashOf(token);
      memory.delete(tokenHash);
      deleteFromDb(tokenHash);
    },

    revokeAll() {
      memory.clear();
      if (!db) return;
      try {
        db.db.prepare('DELETE FROM sessions').run();
      } catch (error) {
        warnOnce('清空登录会话失败', error);
      }
    },

    activeCount() {
      const at = now();
      let count = 0;
      for (const row of memory.values()) if (row.expiresAt > at) count += 1;
      if (!db) return count;
      try {
        const rows = db.db
          .prepare('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?')
          .all(at) as Array<{ n?: unknown }>;
        const n = rows[0]?.n;
        return count + (typeof n === 'number' ? n : 0);
      } catch {
        return count;
      }
    },
  };
}
