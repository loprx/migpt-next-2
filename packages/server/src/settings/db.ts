/**
 * 运行期可变设置的落盘：单独一个 SQLite 文件，装密钥、行为配置与工具变量。
 *
 * 三张表各有各的编码（见 `kSchema`），共用同一个文件与同一条「库不可用就降级」
 * 的路径——它们都要求「页面写入立刻对读方可见」，也都要一起备份。
 *
 * # 为什么不并进 `memory.db`
 *
 * 1. **损坏半径**。`memory.db` 里有工作记忆、情节、事实、工具缓存，还有一张每次
 *    提问都写的 `requests` 表。它被写坏的概率远高于一个只在保存设置时才写的库——
 *    记忆层甚至带「库损坏就改名重建」的逻辑。让密钥跟着它重建，等于换个 Key 就
 *    丢一次记忆，或者丢记忆顺带丢密钥。
 * 2. **重置语义不同**。记忆可以整体清空（控制台已有「清除记忆」），密钥不能。
 * 3. **备份与迁移**。这个文件含密钥，要单独说明「别提交、别外传」，记忆库没这个顾虑。
 *    行为配置与密钥同库，因此备份一个文件就够，代价是配置也要按密钥对待。
 *
 * # 为什么不做静态加密
 *
 * 加密需要一个密钥，而那个密钥只能放在同一台机器的环境变量或同一块盘上。停下
 * 「加密了」这一步，防护等同于文件权限；真要防「磁盘被拿走」，那得上外部 KMS，
 * 超出本变更范围。于是选择诚实：权限 0600 + 依赖控制台登录凭据，并在页面上直说
 * 它没有加密，不让用户误以为有。
 *
 * # 失败一律退化
 *
 * 库打不开（目录只读、运行时缺 `node:sqlite`、文件被写坏）时返回 `undefined`，
 * 由解析器回落到「只认环境变量」——那正是引入本库之前的行为。**绝不抛给调用方**：
 * 密钥存储坏了最多是「页面改不了 Key」，不能变成服务起不来。
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { type SqliteDb, loadSqlite } from '../memory/db.js';

export interface SettingsLogger {
  info: (msg: string, detail?: Record<string, unknown>) => void;
  warn: (msg: string, detail?: Record<string, unknown>) => void;
}

/** 默认位置：与 `/data/memory/memory.db` 同一块持久卷 */
export const kDefaultSettingsDb = '/data/settings.db';

/**
 * 表结构。
 *
 * 四张表，编码各不相同：
 *
 * - `secrets` / `tool_env`：`key` 是变量名（与 `process.env` 里的名字逐字一致，
 *   环境变量因此能直接压过它，不需要任何映射表），`value` 是原样字符串；
 * - `config`：`key` 是点分路径，`value` 是 JSON（数组与布尔无法由字符串无损还原）；
 * - `tool_registry`：整份工具清单 YAML，只有一行，`value` 是原文；
 * - `sessions`：登录会话，只存令牌与凭据的哈希（列说明见建表处）。
 *
 * 全部 `IF NOT EXISTS`：这是「首次启动建库」的路径，不是迁移脚本。真要迁移时
 * 再加一张版本表。
 */
const kSchema = `
CREATE TABLE IF NOT EXISTS secrets (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_env (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 行为配置：键是点分路径（与 settings/schema.ts 的 path 逐字一致），值是 JSON。
-- 与 secrets 分表的理由见文件头：这里要存数组与布尔，靠 JSON 还原类型；
-- 而 secrets 的 value 是原样字符串，两种编码混在一张表里迟早要靠 key 猜解码方式。
CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 工具清单：整份 YAML 原文，只有一行（key = 'content'）。
-- 单独一张表而不是塞进 config：config 的 updated_at 是设置页的并发版本号，
-- 工具页每改一次顺序都会把那个版本推高，用户在另一个页签保存设置就会莫名其妙 409。
CREATE TABLE IF NOT EXISTS tool_registry (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 登录会话：Cookie 里的不透明令牌只以 SHA-256 落库，库里读到的值不能再拿去登录。
-- credential_hash 是签发时的 API_TOKEN 指纹：轮换凭据后，旧会话在一次查询里全部失效，
-- 不需要另外记「哪一版凭据」。清理与上限见 auth-sessions.ts。
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  credential_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions (expires_at);
`;

export interface SettingsDb {
  /** 库文件绝对路径 */
  readonly file: string;
  /** 共享连接；调用方不应 `close()` 它 */
  readonly db: SqliteDb;
}

interface DbEntry {
  handle: SettingsDb;
}

/** 按路径复用：同一路径只有一个连接，热加载反复取也不会反复开库 */
const kDbs = new Map<string, DbEntry>();

/**
 * 先以 0600 建出空文件，再交给 SQLite 打开。
 *
 * 不能等 SQLite 自己建：它按 umask 走（常见 0644），于是一个装着模型 Key 的文件
 * 对同机其他用户可读。已有文件也补一次 `chmod`——用户可能从别处拷来一份。
 */
function ensurePrivateFile(file: string) {
  try {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      // 空文件对 SQLite 是合法输入（等同于一个空库）
      writeFileSync(file, '', { mode: 0o600 });
    }
    chmodSync(file, 0o600);
  } catch {
    // 权限设不上不算失败：后面 SQLite 自己会报真正的错（目录只读之类）
  }
}

/** 打开并初始化一次；失败返回 undefined，不抛错 */
function openDb(file: string, log?: SettingsLogger): SqliteDb | undefined {
  const sqlite = loadSqlite();
  if (!sqlite) {
    log?.warn('当前运行时没有 node:sqlite，密钥只能来自环境变量');
    return undefined;
  }

  try {
    ensurePrivateFile(file);
    const db = new sqlite.DatabaseSync(file);
    // 只在保存设置时才写，用 WAL 换「读写不互相堵」；崩溃最多丢最后一次保存
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(kSchema);
    log?.info('设置库已打开', { file });
    return db;
  } catch (error) {
    log?.warn('设置库打不开，本次只认环境变量', {
      file,
      error: (error as Error)?.message ?? String(error),
    });
    return undefined;
  }
}

/**
 * 按路径取出（必要时创建）设置库连接。
 *
 * 返回 `undefined` 表示本次没有库可用：目录建不出来、运行时缺 `node:sqlite`、
 * 或文件坏到打不开。调用方按「只认环境变量」继续跑。
 */
export function openSettingsDb(
  options: { file?: string; log?: SettingsLogger } = {},
): SettingsDb | undefined {
  const file = options.file ?? kDefaultSettingsDb;

  const cached = kDbs.get(file);
  if (cached) return cached.handle;

  // 基目录可能不存在（全新持久卷、本地临时目录）
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch (error) {
    options.log?.warn('设置库目录不可用，本次只认环境变量', {
      file,
      error: (error as Error)?.message ?? String(error),
    });
    return undefined;
  }

  const db = openDb(file, options.log);
  if (!db) return undefined;

  const handle: SettingsDb = { file, db };
  kDbs.set(file, { handle });
  return handle;
}

/**
 * 关闭某个路径的连接（测试收尾用）。
 *
 * 生产路径不需要调用：连接随进程存活。热加载会反复取解析器，让「谁关连接」
 * 取决于调用顺序只会制造难查的问题。
 */
export function closeSettingsDb(file: string = kDefaultSettingsDb) {
  const entry = kDbs.get(file);
  if (!entry) return;
  kDbs.delete(file);
  try {
    entry.handle.db.close();
  } catch {
    // 关不掉不影响退出流程
  }
}

/** 关闭全部连接（测试收尾用） */
export function closeAllSettingsDbs() {
  for (const file of [...kDbs.keys()]) closeSettingsDb(file);
}

/** 当前有几个打开的设置库连接（测试与排障用） */
export function openSettingsDbCount(): number {
  return kDbs.size;
}

/* ---------- 工具清单（tool_registry 表） ---------- */

/** 工具清单那一行的键；只有一份清单，所以键是常量 */
const kToolRegistryKey = 'content';

/**
 * 读出设置库里的工具清单原文。
 *
 * 返回 `undefined` 的三种情况都表示「库里没有这份清单」：库不可用、表还空着
 * （全新安装或还没迁移过）、读失败。调用方据此决定用内置清单还是迁移旧文件——
 * 把「读失败」与「没有」混在一起是可以接受的，因为两者对工具可用性的结论相同
 * （回落内置），区别只在于日志里说什么。
 */
export function readToolRegistry(
  db: SettingsDb | undefined,
  log?: SettingsLogger,
): string | undefined {
  if (!db) return undefined;
  try {
    const rows = db.db
      .prepare('SELECT value FROM tool_registry WHERE key = ?')
      .all(kToolRegistryKey) as Array<{ value?: unknown }>;
    const value = rows[0]?.value;
    return typeof value === 'string' ? value : undefined;
  } catch (error) {
    log?.warn('读取工具清单失败，本次按内置清单提供工具', {
      error: (error as Error)?.message ?? String(error),
    });
    return undefined;
  }
}

/**
 * 写入工具清单原文。
 *
 * 只写不校验：调用方（`ToolsStore`）的责任顺序是「先编译校验 → 才写」，
 * 存储层再校验一次只会让两处的错误文案分叉。
 */
export function writeToolRegistry(
  db: SettingsDb | undefined,
  content: string,
  log?: SettingsLogger,
): boolean {
  if (!db) return false;
  try {
    db.db
      .prepare(
        'INSERT INTO tool_registry (key, value, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run(kToolRegistryKey, content, Date.now());
    return true;
  } catch (error) {
    log?.warn('写入工具清单失败', { error: (error as Error)?.message ?? String(error) });
    return false;
  }
}

/** 删掉库里的工具清单（「重置为内置清单」用它：回归「没配过」的状态） */
export function deleteToolRegistry(db: SettingsDb | undefined, log?: SettingsLogger): boolean {
  if (!db) return false;
  try {
    db.db.prepare('DELETE FROM tool_registry WHERE key = ?').run(kToolRegistryKey);
    return true;
  } catch (error) {
    log?.warn('删除工具清单失败', { error: (error as Error)?.message ?? String(error) });
    return false;
  }
}

/** 库里的工具清单版本（`updated_at`）；没有那一行时返回 0 */
export function toolRegistryRevision(db: SettingsDb | undefined): number {
  if (!db) return 0;
  try {
    const rows = db.db
      .prepare('SELECT updated_at FROM tool_registry WHERE key = ?')
      .all(kToolRegistryKey) as Array<{ updated_at?: unknown }>;
    const value = rows[0]?.updated_at;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

/** 本地开发与测试的便利默认值：一个目录下的文件名，不依赖 `/data` */
export function settingsDbPathIn(dir: string): string {
  return join(dir, 'settings.db');
}

/* ---------- 行为配置（config 表） ---------- */

/**
 * 读全部配置覆盖。
 *
 * 返回 `Map<点分路径, 反序列化后的值>`。库不可用或某一行坏掉时**跳过那一行**而不是
 * 整份失败：一行写坏只该让那一项回落默认值，不该把用户的其它设置一起作废。
 */
export function readConfigRows(
  db: SettingsDb | undefined,
  log?: SettingsLogger,
): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!db) return out;
  let rows: Array<{ key?: unknown; value?: unknown }>;
  try {
    rows = db.db.prepare('SELECT key, value FROM config').all() as Array<{
      key?: unknown;
      value?: unknown;
    }>;
  } catch (error) {
    log?.warn('读取行为配置失败，本次按默认值运行', {
      error: (error as Error)?.message ?? String(error),
    });
    return out;
  }

  for (const row of rows) {
    const key = typeof row.key === 'string' ? row.key : '';
    const raw = typeof row.value === 'string' ? row.value : '';
    if (!key) continue;
    try {
      out.set(key, JSON.parse(raw) as unknown);
    } catch {
      // 值不是合法 JSON：视为该项没配过。`undefined` 与「没这个键」在读取侧等价，
      // 所以不必往 Map 里塞一个会让 `has()` 为真的占位。
      log?.warn('行为配置项无法解码，按默认值处理', { key });
    }
  }
  return out;
}

export interface ConfigWriteEntry {
  path: string;
  /** `undefined` 表示删除该键（回到代码默认值） */
  value: unknown;
}

/**
 * 写入若干配置项；`value === undefined` 的行会被删除。
 *
 * 走一个事务：要么全部落盘、要么一条都不落。设置页一次提交里既有成功又有失败时，
 * 「成功的那几项」必须整体可见——半截写入会让页面回显与库里的实际内容对不上。
 *
 * 返回是否成功。失败只返回 false，不抛错：调用方据此给出「保存失败」的响应。
 */
export function writeConfigValues(
  db: SettingsDb | undefined,
  entries: ConfigWriteEntry[],
  log?: SettingsLogger,
): boolean {
  if (!db) return false;
  if (entries.length === 0) return true;

  const upsert = db.db.prepare(
    'INSERT INTO config (key, value, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  );
  const remove = db.db.prepare('DELETE FROM config WHERE key = ?');
  const now = Date.now();

  try {
    db.db.exec('BEGIN');
    for (const entry of entries) {
      if (entry.value === undefined) remove.run(entry.path);
      else upsert.run(entry.path, JSON.stringify(entry.value), now);
    }
    db.db.exec('COMMIT');
    return true;
  } catch (error) {
    try {
      db.db.exec('ROLLBACK');
    } catch {
      // 回滚失败时事务本身已坏；原来的错误更有信息量
    }
    log?.warn('写入行为配置失败', { error: (error as Error)?.message ?? String(error) });
    return false;
  }
}

/**
 * 当前配置版本：`config` 表里最大的 `updated_at`。
 *
 * 用作并发判据（替代文件时代的 `mtime`）：客户端带着读到的版本保存，不一致就说明
 * 期间有别人写过。空表返回 `0`，与「从未保存」等价。
 *
 * 同一毫秒内的两次写入会得到同一个版本——此时两边的改动都在库里，不存在覆盖，
 * 所以漏判的后果只是少提示一次，而不是丢数据。
 */
export function configRevision(db: SettingsDb | undefined): number {
  if (!db) return 0;
  try {
    const rows = db.db.prepare('SELECT MAX(updated_at) AS rev FROM config').all() as Array<{
      rev?: unknown;
    }>;
    const rev = rows[0]?.rev;
    return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0;
  } catch {
    return 0;
  }
}
