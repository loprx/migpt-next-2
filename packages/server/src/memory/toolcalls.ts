/**
 * 工具调用记录：每一次工具被调用的可查证据。
 *
 * # 为什么和记忆共用一个库
 *
 * `memory.db` 已经解决了三件很难做对的事：目录不可写怎么办、库损坏怎么隔离重建、
 * 检测到第二个副本在写同一份文件怎么办（`db.ts` 的 `.lock` 心跳）。单开一个
 * `tools.db` 要把这三件事重做一遍，而换来的是「记忆层被禁用时记录还能用」——
 * 这个收益不值得。代价是记忆不可用时记录一起关闭，功能降级、不影响工具本身。
 *
 * # 为什么不加缓存层、不加应用级写锁（design D5）
 *
 * 1. `node:sqlite` 的 `DatabaseSync` 是同步 API：一条语句执行期间整个事件循环停住。
 *    所以读的瓶颈不是「并发多少」，而是「这条语句本身多慢」。本层的读全是
 *    `tool_calls_tool_ts` 上的索引扫描或按 `ts` 倒序取一页，微秒级。
 * 2. 加内存缓存换来的是脏读：刚写入的记录读不到、刚删除的记录还在。排障时最怕的
 *    就是「看起来对但不对」，一个显示着旧数据的监控表格比没有更糟。
 * 3. WAL 已经给了「多读一写」，`busy_timeout=5000` 已经给了「等锁而不是立刻失败」。
 *    在这个量级上再叠一层应用级锁，只会自己跟自己抢。
 *
 * 于是真正要做的是三件事，按收益排序：查询一律带 `LIMIT`；写入是单条语句（不需要
 * 事务边界）；保留上限靠一条 `DELETE ... WHERE id NOT IN (SELECT ... LIMIT n)`
 * 定期收。
 *
 * # 失败一律退化
 *
 * 与 `toolcache.ts` 同一条原则：记录是增强项，它坏了最多是「这次没留痕」，
 * 绝不能让一次工具调用因此失败。所以写入包在 try/catch 里、告警只打第一次，
 * 库打不开时本对象仍然存在，只是所有方法都变成安全空操作——调用方不必判空。
 */
import { type MemoryLogger, openMemoryDb, toNumber } from './db.js';

/** 一条记录。字段名与 `tool_calls` 表的列一一对应。 */
export interface ToolCallEntry {
  /** 工具名 */
  tool: string;
  /**
   * 触发方式：`规则命中` 或 `模型判定需要`。
   *
   * 直接沿用 `runTool` 现有那个 `reason` 参数——它本来就在区分这两条路径，
   * 不需要为记录新采集一次。
   */
  trigger: string;
  /** 是否成功拿到可用结果 */
  ok: boolean;
  /** 是否命中缓存（命中时没有发出外部请求） */
  cached?: boolean;
  /** 耗时（毫秒） */
  durationMs: number;
  /** 入参摘要：JSON 前 200 字符 */
  argsDigest?: string;
  /** 失败原因摘要：消息前 200 字符 */
  error?: string;
  /** 发生时间，毫秒；省略取当前时间（测试会显式给） */
  ts?: number;
}

export interface ToolCallFilter {
  tool?: string;
  limit?: number;
  offset?: number;
}

export interface ToolCallItem {
  ts: number;
  tool: string;
  trigger: string;
  ok: boolean;
  cached: boolean;
  durationMs: number;
  argsDigest: string;
  error?: string;
}

export interface ToolCallPage {
  /** 实际采用的条数（被上限钳过之后的值，如实回报） */
  limit: number;
  offset: number;
  /** 匹配的总数（不受分页影响） */
  total: number;
  calls: ToolCallItem[];
  /** 存储不可用时给出原因（页面据此说明「记不了」而不是「没有记录」） */
  error?: string;
}

export interface ToolCallStore {
  /** 存储是否可用；false 时 record/list 都是安全空操作 */
  readonly available: boolean;
  /** 记一次调用；**永不抛错** */
  record(entry: ToolCallEntry): void;
  /** 按时间倒序取一页；存储不可用时返回空页并带 `error` */
  list(filter?: ToolCallFilter): ToolCallPage;
  /** 当前行数（日志与排障用） */
  size(): number;
}

export interface ToolCallStoreOptions {
  /** 记忆根目录，库文件是其中的 `memory.db` */
  dir: string;
  /** 保留上限；超出按时间淘汰最旧的 */
  maxRows: number;
  log?: MemoryLogger;
}

/** 分页默认条数与硬上限：一次拉太多既没人看，也会让同步查询变慢 */
const kDefaultLimit = 50;
const kLimitMax = 200;
/** 摘要长度上限：入参与错误都只留开头，正文不进库 */
const kDigestMax = 200;

function clip(value: unknown, max = kDigestMax): string {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function clampLimit(raw: unknown): number {
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed <= 0) return kDefaultLimit;
  return Math.min(parsed, kLimitMax);
}

function clampOffset(raw: unknown): number {
  const parsed = Math.floor(Number(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 建一个记录存储。
 *
 * **总是返回对象**：库打不开时 `available` 为 false，所有方法退化成空操作。
 * 这样服务端可以直接把 `record` 注入工具上下文，不必在每个调用点判空。
 */
export function createToolCallStore(options: ToolCallStoreOptions): ToolCallStore {
  const { dir, log } = options;
  const maxRows = Math.max(1, Math.floor(options.maxRows) || 1);

  const memory = openMemoryDb({ dir, log });
  const db = memory?.db;

  let writeFailing = false;
  /**
   * 当前行数。
   *
   * 保留上限**靠这个计数器判断要不要淘汰**，而不是每隔 N 次盲清一次：盲清意味着
   * 「刚写满上限的那几条会短暂超出」，而淘汰一行本来就只是一条走主键的 DELETE，
   * 按需清反而更简单、更有界。计数器与库里真实行数唯一的偏差来源是「外部有人往
   * 这张表里写」（本层是唯一写者），即使偏了也只会导致多清或少清一次。
   */
  let rows = 0;

  const countRows = (): number => {
    if (!db) return 0;
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM tool_calls').all()[0] as
        | { n?: unknown }
        | undefined;
      return toNumber(row?.n);
    } catch {
      return 0;
    }
  };

  /**
   * 只留最新 maxRows 行，返回清完之后的真实行数。
   *
   * 清完一定要回读一次 COUNT：靠「原行数 - changes」推算会在已有数据（比如上一
   * 个进程留下的行）时低估，低估就意味着接下来一段时间表会悄悄超出上限。
   * 这条 COUNT 只在上限被触发时执行，代价可以忽略。
   */
  const prune = (): number => {
    if (!db) return 0;
    try {
      db.prepare(
        `DELETE FROM tool_calls WHERE id NOT IN (
           SELECT id FROM tool_calls ORDER BY id DESC LIMIT ?
         )`,
      ).run(maxRows);
    } catch (error) {
      log?.warn('工具调用记录清理失败，本次跳过', { error: (error as Error).message });
    }
    return countRows();
  };

  if (!db) {
    log?.warn('工具调用记录不可用：记忆库打不开，记录功能关闭（工具照常执行）', { dir });
  } else {
    rows = prune();
  }

  return {
    available: !!db,

    record(entry) {
      if (!db) return;
      try {
        db.prepare(
          `INSERT INTO tool_calls (ts, tool, trigger, ok, cached, duration_ms, args_digest, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          Math.floor(entry.ts ?? Date.now()),
          clip(entry.tool, 120) || '(未命名)',
          clip(entry.trigger, 60) || '(未知)',
          entry.ok ? 1 : 0,
          entry.cached ? 1 : 0,
          Math.max(0, Math.round(entry.durationMs || 0)),
          clip(entry.argsDigest),
          entry.error ? clip(entry.error) : null,
        );
        writeFailing = false;
        rows += 1;
        if (rows > maxRows) rows = prune();
      } catch (error) {
        // 磁盘满时不要每轮刷屏：只告警第一次，成功一次后重置
        if (!writeFailing) {
          writeFailing = true;
          log?.warn('工具调用记录写入失败，本次不留痕（工具照常返回结果）', {
            error: (error as Error).message,
          });
        }
      }
    },

    list(filter = {}) {
      const limit = clampLimit(filter.limit);
      const offset = clampOffset(filter.offset);
      const tool = typeof filter.tool === 'string' ? filter.tool.trim() : '';

      if (!db) {
        return { limit, offset, total: 0, calls: [], error: '调用记录存储不可用' };
      }

      try {
        // 两条查询都带 LIMIT 或聚合，且 where 子句只有「有没有工具名」两态：
        // 不做动态条件拼接，避免把参数顺序搞错。
        const head =
          'SELECT ts, tool, trigger, ok, cached, duration_ms, args_digest, error FROM tool_calls';
        const items = tool
          ? (db
              .prepare(`${head} WHERE tool = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
              .all(tool, limit, offset) as Array<Record<string, unknown>>)
          : (db
              .prepare(`${head} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
              .all(limit, offset) as Array<Record<string, unknown>>);

        const countRow = (
          tool
            ? db.prepare('SELECT COUNT(*) AS n FROM tool_calls WHERE tool = ?').all(tool)
            : db.prepare('SELECT COUNT(*) AS n FROM tool_calls').all()
        )[0] as { n?: unknown } | undefined;

        return {
          limit,
          offset,
          total: toNumber(countRow?.n),
          calls: items.map((row) => {
            const error = row.error;
            return {
              ts: toNumber(row.ts),
              tool: String(row.tool ?? ''),
              trigger: String(row.trigger ?? ''),
              ok: toNumber(row.ok) === 1,
              cached: toNumber(row.cached) === 1,
              durationMs: toNumber(row.duration_ms),
              argsDigest: String(row.args_digest ?? ''),
              ...(typeof error === 'string' && error ? { error } : {}),
            };
          }),
        };
      } catch (error) {
        const message = (error as Error).message;
        log?.warn('工具调用记录读取失败', { error: message });
        return { limit, offset, total: 0, calls: [], error: message };
      }
    },

    size() {
      if (!db) return 0;
      try {
        const row = db.prepare('SELECT COUNT(*) AS n FROM tool_calls').all()[0] as
          | { n?: unknown }
          | undefined;
        return toNumber(row?.n);
      } catch {
        return 0;
      }
    },
  };
}
