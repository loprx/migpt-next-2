/**
 * 运行期可变设置的落盘：单独一个 SQLite 文件，只装密钥。
 *
 * # 为什么不并进 `memory.db`
 *
 * 1. **损坏半径**。`memory.db` 里有工作记忆、情节、事实、工具缓存，还有一张每次
 *    提问都写的 `requests` 表。它被写坏的概率远高于一个只在保存设置时才写的库——
 *    记忆层甚至带「库损坏就改名重建」的逻辑。让密钥跟着它重建，等于换个 Key 就
 *    丢一次记忆，或者丢记忆顺带丢密钥。
 * 2. **重置语义不同**。记忆可以整体清空（控制台已有「清除记忆」），密钥不能。
 * 3. **备份与迁移**。密钥要单独说明「这个文件别提交、别外传」，记忆库没这个顾虑。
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

import { loadSqlite, type SqliteDb } from '../memory/db.js';

export interface SettingsLogger {
  info: (msg: string, detail?: Record<string, unknown>) => void;
  warn: (msg: string, detail?: Record<string, unknown>) => void;
}

/** 默认位置：与 `/data/app.yaml`、`/data/memory/memory.db` 同一块持久卷 */
export const kDefaultSettingsDb = '/data/settings.db';

/**
 * 表结构。
 *
 * 只有一张表：`key` 是变量名（与 `process.env` 里的名字逐字一致，环境变量因此
 * 能直接压过它，不需要任何映射表），`value` 是明文。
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

/** 本地开发与测试的便利默认值：一个目录下的文件名，不依赖 `/data` */
export function settingsDbPathIn(dir: string): string {
  return join(dir, 'settings.db');
}
