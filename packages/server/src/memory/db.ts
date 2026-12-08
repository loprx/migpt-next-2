/**
 * 记忆层的唯一落盘：一个 SQLite 文件装三样东西（工作记忆、情节索引、工具缓存）。
 *
 * # 为什么从三份文件合成一份
 *
 * 之前是三份：`turns.jsonl`（工作记忆）、`episodes.db`（情节检索）、
 * `tool-cache.json`（工具缓存）。分开的理由是「失败互不牵连」，代价是每份各写
 * 一套「目录建不出来怎么办」「写坏了怎么办」「原子写怎么做」，而且想看一眼
 * 「这台音箱记得什么」要写三个读取器。
 *
 * 合成一份之后那些重复只剩一套。**这是明确的取舍**：记忆从此整体依赖
 * `node:sqlite`，它不可用时不再退化成「只剩工作记忆」，而是整个记忆层不启用
 * （行为等于引入记忆层之前）。库里三张表仍各有各的保留期，互不影响。
 *
 * # 一个库、多个作用域
 *
 * 库文件是 `<dir>/memory.db`，**不分作用域目录**：`turns` 与 `episodes` 带
 * `scope` 列；`tool_cache` 是全局的（缓存的是「杭州天气」这类外部结果，
 * 与哪台音箱问的无关）。
 *
 * # 多副本仍然要拦
 *
 * 两个进程写同一个 SQLite 文件比两个进程追加同一个 JSONL **更糟**：不是顺序
 * 交错，而是可能直接把库写坏。所以 design D7 的心跳检测原样保留，判据挂在
 * 库文件同级的 `.lock` 上（三条分支见 `detectPeer`）。
 *
 * # 连接生命周期
 *
 * 每个目录一个连接，进程内复用、不随「谁用完」而关闭：重建记忆端口是热加载的
 * 常态，用引用计数管理会让「谁把连接关了」变成难查的隐性问题。关闭只发生在
 * 显式调用 `closeMemoryDb()`（测试收尾、优雅退出）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export interface MemoryLogger {
  info: (msg: string, detail?: Record<string, unknown>) => void;
  warn: (msg: string, detail?: Record<string, unknown>) => void;
}

/**
 * `node:sqlite` 的最小形状。
 *
 * 只声明用到的几个方法，不依赖这个实验性模块的类型定义：Node 22 上它的类型
 * 还在变，跟着变会让本包每次升级 Node 都要改代码。
 */
export interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}
export interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDb;
}

/**
 * 取 `node:sqlite`。
 *
 * 用 `process.getBuiltinModule` 而不是静态 `import`：一来不影响打包（tsup 不必
 * 认识这个实验性内建模块），二来老一点的 Node 上拿不到时能干净地退化成
 * 「不启用记忆」，而不是启动即崩。
 */
export function loadSqlite(): SqliteModule | undefined {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown })
      .getBuiltinModule;
    if (typeof getBuiltin !== 'function') return undefined;
    const mod = getBuiltin.call(process, 'node:sqlite') as SqliteModule | undefined;
    return mod && typeof mod.DatabaseSync === 'function' ? mod : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 表结构。
 *
 * 三张表 + 一张 FTS5 虚表。`episodes_fts` 的 `rowid` 就是 `episodes.id`：正文与
 * 分词结果分开存，删旧条目就是两条普通语句，不必处理 FTS5 的删除语义。
 *
 * 全部 `IF NOT EXISTS`：这是「首次启动建库」的路径，不是迁移脚本。本变更此前
 * 从未部署过（云端零变更），没有旧库要迁；真要迁移时再加 `schema_meta` 版本表。
 */
const kSchema = `
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  ts INTEGER NOT NULL,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  flags INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS turns_scope_ts ON turns(scope, ts);

CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  ts INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS episodes_scope_ts ON episodes(scope, ts);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(tokens);

CREATE TABLE IF NOT EXISTS tool_cache (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_cache_expires ON tool_cache(expires_at);

CREATE TABLE IF NOT EXISTS tool_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,
  trigger TEXT NOT NULL,
  ok INTEGER NOT NULL,
  cached INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  args_digest TEXT NOT NULL DEFAULT '',
  error TEXT
);
CREATE INDEX IF NOT EXISTS tool_calls_tool_ts ON tool_calls(tool, ts);

CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  tools TEXT NOT NULL DEFAULT '',
  steps TEXT NOT NULL DEFAULT '[]',
  -- 入口：'http'（对话接口与调试页）或 'voice'（音箱直接说话）。
  -- 语音那一声以前在记录里与接口提问长得一模一样，分不出「刚才那声」是哪一条。
  source TEXT NOT NULL DEFAULT 'http',
  -- 用户原话与最终回答的**摘要**（截断到 200 字符）。
  -- 列表要让用户一眼认出「这一条是哪次提问、答了什么」；逐字正文在 request_contexts，
  -- 两个开关互不影响，所以摘要这一层必须自带一点内容。
  question TEXT,
  answer TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS requests_trace ON requests(trace_id);

-- 请求上下文：一行一段，按 trace_id + seq 归到一次请求下（design D3）。
-- 不并进 requests 的大 JSON 列：详情页按段折叠，改一段不该重写整条链路；
-- 且列表查询不该背着一个可能 20k 字符的正文。
CREATE TABLE IF NOT EXISTS request_contexts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trace_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '{}',
  chars INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS request_contexts_trace ON request_contexts(trace_id, seq);
CREATE INDEX IF NOT EXISTS request_contexts_ts ON request_contexts(ts);
`;

/**
 * 心跳有效期（毫秒）。
 *
 * 另一个**不同 Pod** 在这个窗口内更新过 `.lock`，就认为它可能还活着，于是禁用
 * 记忆（D7）。同一 Pod 名的残留不算——见 `detectPeer`。
 */
const kLockWarnWindowMs = 30 * 1000;
/** 心跳间隔：远小于有效期，保证对端存活期间始终被看见 */
const kHeartbeatMs = 10 * 1000;

interface LockInfo {
  pid: number;
  host: string;
  ts: number;
}

/** StatefulSet 的 Pod 名跨重启不变，正好是「上一次的自己」这个判据 */
function selfHost(): string {
  return process.env.HOSTNAME || hostname();
}

/**
 * 判断这个目录里是否还有另一个活跃写者。
 *
 * 三种情况必须分清，判错任一边都会让用户白白失忆：
 *
 * 1. 没有锁文件 → 没人写过；
 * 2. 锁里的 host 与本进程相同 → **这就是上一个自己**。Pod 被 SIGKILL 时锁会残留，
 *    若按「有锁即禁用」处理，每次崩溃后的第一个进程都会失忆——而失忆正是本变更
 *    要修的问题；
 * 3. host 不同且心跳新鲜 → 极可能真有两个副本在写同一个库，禁用（D7）。SQLite 被
 *    两个进程同时写会损坏，比「没有记忆」糟得多。
 *
 * 情况 3 会自愈：本进程禁用后不再写锁，那个锁很快变旧，下次重启就恢复。
 */
function detectPeer(lock: string): LockInfo | undefined {
  if (!existsSync(lock)) return undefined;
  let info: LockInfo;
  try {
    info = JSON.parse(readFileSync(lock, 'utf8')) as LockInfo;
  } catch {
    return undefined; // 读不出来就当没有：锁是诊断件，不是正确性依赖
  }
  if (!info || typeof info.ts !== 'number') return undefined;
  if (info.host === selfHost()) return undefined;
  return Date.now() - info.ts < kLockWarnWindowMs ? info : undefined;
}

/**
 * 归一化作用域。
 *
 * 现在是**列值**而不是目录名，所以不需要「路径安全化」；但仍要兜住两种输入：
 * `MI_DID` 没配时的 `undefined`，以及带控制字符的异常值（会原样进库、进日志）。
 * 之前的安全化函数在 `undefined` 上会直接抛错——那是 `createConfig` 里的一颗
 * 地雷：缺 `MI_DID` 时不是「没有记忆」，而是整个配置构造炸掉。
 */
export function normalizeScope(scope?: string): string {
  const cleaned = String(scope ?? '')
    .trim()
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 目的就是清掉控制字符
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 128);
  return cleaned || 'default';
}

export interface MemoryDb {
  /** 库文件绝对路径 */
  readonly file: string;
  /** 共享连接；调用方不应 `close()` 它 */
  readonly db: SqliteDb;
}

interface DbEntry {
  handle: MemoryDb;
  timer: ReturnType<typeof setInterval>;
  lock: string;
}

/** 按目录复用：同一目录只有一个连接，热加载反复取也不会反复开库 */
const kDbs = new Map<string, DbEntry>();

function beat(lock: string) {
  try {
    writeFileSync(
      lock,
      JSON.stringify({ pid: process.pid, host: selfHost(), ts: Date.now() }),
      'utf8',
    );
  } catch {
    // 锁只是诊断信息，写不出来不影响主流程
  }
}

/**
 * 把损坏的库移出活动路径。
 *
 * 只在**打不开或初始化失败**时调用（`database disk image is malformed`、
 * `file is not a database`）。宁可失忆，也不能让一个坏文件把服务卡进
 * CrashLoopBackOff。WAL 的两个附属文件一并挪走，否则下次打开会拿旧 wal
 * 去「修复」新库。
 */
function quarantineDb(dir: string, log?: MemoryLogger) {
  const stamp = Date.now();
  let moved = 0;
  for (const [name, suffix] of [
    ['memory.db', '.db'],
    ['memory.db-wal', '.db-wal'],
    ['memory.db-shm', '.db-shm'],
  ] as const) {
    const from = join(dir, name);
    if (!existsSync(from)) continue;
    try {
      renameSync(from, join(dir, `memory.corrupt-${stamp}${suffix}`));
      moved += 1;
    } catch (error) {
      log?.warn('隔离记忆库失败，尝试直接删除', { file: from, error: (error as Error).message });
      try {
        rmSync(from, { force: true });
        moved += 1;
      } catch {
        // 删不掉就继续用空库，不影响服务
      }
    }
  }
  if (moved > 0) log?.warn('记忆库已隔离并从空库开始', { dir, stamp });
}

/**
 * 给已存在的表补一列。
 *
 * SQLite 没有 `ADD COLUMN IF NOT EXISTS`，所以先读 `PRAGMA table_info` 判断。
 * 只用于「新增的可选诊断列」，不用于改类型或删列——那种迁移要单独的步骤。
 */
function ensureColumn(
  db: SqliteDb,
  table: string,
  column: string,
  ddl: string,
  log?: MemoryLogger,
) {
  try {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name?: unknown;
    }>;
    if (columns.some((item) => String(item?.name ?? '') === column)) return;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  } catch (error) {
    log?.warn('记忆库补列失败，本次跳过', {
      table,
      column,
      error: (error as Error).message,
    });
  }
}

/** 打开并初始化一次；失败返回 undefined，不抛错 */
function openDb(dir: string, log?: MemoryLogger): SqliteDb | undefined {
  const sqlite = loadSqlite();
  if (!sqlite) {
    log?.warn('当前运行时没有 node:sqlite，记忆层不启用（不影响对话）');
    return undefined;
  }

  const file = join(dir, 'memory.db');
  const attempt = (): SqliteDb => {
    const db = new sqlite.DatabaseSync(file);
    // NORMAL：崩溃最多丢最后一个事务（一轮对话），换来每次写入不等 fsync。
    // 记忆本来就允许丢最后一句，不需要 FULL。
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    // 看板或第二个读者可能短暂持有锁；等 5 秒比立刻抛 SQLITE_BUSY 合适
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(kSchema);
    /**
     * 老库补列：`CREATE TABLE IF NOT EXISTS` 只对新库生效，已经存在的
     * `requests` 不会有新列，而插入语句带着它——不补的话每次写记录都会失败。
     *
     * 失败只记录不抛：最坏是这一层没有来源字段（记录写入自己会降级并告警），
     * 不能让一个可选的诊断列把库打开流程弄挂。
     */
    ensureColumn(db, 'requests', 'source', "source TEXT NOT NULL DEFAULT 'http'", log);
    // 原话与回答摘要：与 source 同一条路。缺了它们，老库上的每次写入都会
    // 因为「没有 question 列」失败——记录功能会整体静默失效。
    ensureColumn(db, 'requests', 'question', 'question TEXT', log);
    ensureColumn(db, 'requests', 'answer', 'answer TEXT', log);
    return db;
  };

  try {
    const db = attempt();
    // WAL 在部分网络文件系统上会被拒绝并退回 delete 模式，读回来记日志才算数
    const mode = (() => {
      try {
        const row = db.prepare('PRAGMA journal_mode').all()[0] as { journal_mode?: string };
        return row?.journal_mode ?? 'unknown';
      } catch {
        return 'unknown';
      }
    })();
    log?.info('记忆库已打开', { file, journalMode: mode });
    return db;
  } catch (error) {
    log?.warn('记忆库打不开，尝试隔离后重建', { file, error: (error as Error).message });
    quarantineDb(dir, log);
    try {
      return attempt();
    } catch (retryError) {
      // 隔离后还建不出来（目录只读、磁盘满）：本次不启用记忆，绝不抛给调用方
      log?.warn('记忆库重建失败，本次不启用记忆', {
        file,
        error: (retryError as Error).message,
      });
      return undefined;
    }
  }
}

/**
 * 按目录取出（必要时创建）库连接。
 *
 * 返回 `undefined` 表示本次不启用记忆：目录建不出来、运行时缺 `node:sqlite`、
 * 或者检测到另一个副本正在写同一个库。调用方按「没有记忆」继续跑——记忆坏了
 * 绝不能变成启动失败。
 */
export function openMemoryDb(options: {
  dir: string;
  log?: MemoryLogger;
}): MemoryDb | undefined {
  const { dir, log } = options;

  const cached = kDbs.get(dir);
  if (cached) return cached.handle;

  const lock = join(dir, '.lock');
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    log?.warn('记忆目录不可用，本次不启用记忆', { dir, error: (error as Error).message });
    return undefined;
  }

  // D7：宁可禁用，不可写坏。命中对端就整体退出记忆，但不抛错。
  const peer = detectPeer(lock);
  if (peer) {
    log?.warn('检测到另一个实例正在写同一记忆库，本次禁用记忆（请确认副本数是否为 1）', {
      dir,
      peerHost: peer.host,
      peerPid: peer.pid,
    });
    return undefined;
  }

  const db = openDb(dir, log);
  if (!db) return undefined;

  beat(lock);
  // unref：心跳绝不能拖住进程退出
  const timer = setInterval(() => beat(lock), kHeartbeatMs);
  timer.unref?.();

  const handle: MemoryDb = { file: join(dir, 'memory.db'), db };
  kDbs.set(dir, { handle, timer, lock });
  return handle;
}

/**
 * 关闭某个目录的连接（测试收尾、优雅退出）。
 *
 * 生产路径不需要调用：连接随进程存活，这是刻意的——记忆端口会在配置热加载时
 * 反复重建，让「谁关连接」取决于调用顺序只会制造难查的问题。
 */
export function closeMemoryDb(dir: string) {
  const entry = kDbs.get(dir);
  if (!entry) return;
  kDbs.delete(dir);
  clearInterval(entry.timer);
  try {
    entry.handle.db.close();
  } catch {
    // 关不掉不影响退出流程
  }
  try {
    rmSync(entry.lock, { force: true });
  } catch {
    // 删不掉也无所谓，下次启动最多多一条告警
  }
}

/** 关闭全部连接（测试收尾用） */
export function closeAllMemoryDbs() {
  for (const dir of [...kDbs.keys()]) closeMemoryDb(dir);
}

/** 当前有几个打开的库连接（测试与排障用） */
export function openDbCount(): number {
  return kDbs.size;
}

/**
 * 把行数转成数字。
 *
 * `lastInsertRowid` 与 `COUNT(*)` 都可能回 bigint（取决于 Node 版本与列大小），
 * 而本层的 id 与计数永远在安全整数范围内，统一在这里收敛。
 */
export function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
