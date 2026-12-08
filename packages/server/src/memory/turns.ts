/**
 * 工作记忆：最近若干轮对话，落在共享库的 `turns` 表。
 *
 * 与重构前的 `turns.jsonl` 相比，语义完全一致（TTL 裁剪、条数上限、失败标记
 * 不进入模型可见历史），变的只是落盘方式：
 *
 * - **不再"启动时压缩一次"**：以前要把整个文件读进来、过滤、再用 tmp+rename
 *   写回去，因为 JSONL 只能整份重写。现在按 `scope` 直接查 TTL 内的行，裁剪就是
 *   两条 DELETE，不需要重写任何东西。
 * - **不再有"坏行"这个概念**：一个写坏的库文件由 `db.ts` 整体隔离重建；单行
 *   不会"半坏"（事务要么提交要么不提交）。
 * - **标记与正文同表**：`text = ''` 就是失败/中断标记。以前它们混在同一个文件里
 *   要靠 flags 位区分，现在多一个条件即可，也顺带让「标记不占模型可见名额」
 *   变成一个天然的 `WHERE text <> ''`。
 *
 * 单写者前提由 `db.ts` 的心跳检测保证（design D7）：两个进程写同一个 SQLite
 * 文件不是顺序交错，而是可能直接写坏，所以那里的检测比 JSONL 时代更要紧。
 */
import type { IMemoryPort, MemoryFlags, MemoryRecord } from '@mi-gpt/chat/memory';

import { type MemoryLogger, normalizeScope, openMemoryDb, toNumber } from './db.js';

const kFlagFailed = 1;

/** 单条文本上限：TTS 回复本来就按 ≤100 字切句，超长只可能是异常内容 */
const kMaxTextLength = 2000;
/**
 * 失败标记的保留上限（条）。
 *
 * 标记不带文本，只占一行；但它是「这轮问了没答上」的唯一证据，P1 蒸馏要拿它挑
 * 样本，所以**不能**跟着正文一起裁掉，只限制条数防止无限堆积。
 */
const kMaxMarks = 200;
/** 每 N 次追加做一次清理：每次都清太贵，从不清理会无限增长 */
const kPruneEvery = 16;

interface TurnRow {
  ts: number;
  role: string;
  text: string;
  flags: number;
}

export interface MemoryStore extends IMemoryPort {
  /** 恢复时实际读回的条数（不含本次进程新增），供启动日志使用 */
  readonly restored: number;
  /** 清空本作用域的正文与标记（「清除记忆」用） */
  clear(): void;
  /** 停止写入（连接由 `db.ts` 持有，这里不关它） */
  release(): void;
}

export interface MemoryStoreOptions {
  /** 记忆根目录，库文件是其中的 `memory.db` */
  dir: string;
  /** 作用域，通常是 `MI_DID` */
  scope: string;
  /**
   * 静默时长（秒）：恢复时只把这么久以内的历史接回上下文。
   *
   * 它**不删库里的行**——删除由 `retentionDays` 决定。两者分开是「历史对话保留」
   * 这个设置的全部意义：保留 90 天，但重启后仍只接回最近 10 分钟的那几句。
   */
  ttlSeconds: number;
  /**
   * 历史保留天数：超过它的行被清理；0 表示永久保留（不按时间删）。
   *
   * 缺省取 `ttlSeconds`（旧调用方的语义：清理窗口与恢复窗口一致），新调用方
   * 一律显式传入统一保留期。
   */
  retentionDays?: number;
  /** 恢复的历史条数上限（含 user 与 assistant） */
  maxTurns: number;
  log?: MemoryLogger;
}

function encodeFlags(flags?: MemoryFlags): number {
  let bits = 0;
  if (flags?.failed) bits |= kFlagFailed;
  if (flags?.truncated) bits |= 2;
  return bits;
}

/**
 * 建一个工作记忆存储。
 *
 * 返回 `undefined` 表示本次不该启用记忆（目录不可写、运行时缺 `node:sqlite`、
 * 检测到另一个副本）。调用方按「没有记忆」继续跑，绝不能因此启动失败。
 */
export function createMemoryStore(options: MemoryStoreOptions): MemoryStore | undefined {
  const { dir, ttlSeconds, log } = options;
  const scope = normalizeScope(options.scope);
  const limit = Math.max(2, options.maxTurns);

  const memory = openMemoryDb({ dir, log });
  if (!memory) return undefined;
  const { db } = memory;

  const ttlMs = Math.max(1, ttlSeconds) * 1000;
  /**
   * 清理窗口。未给 `retentionDays` 时退回旧语义（与恢复窗口同一个数）——那是
   * 本设置引入之前的行为，老调用方与测试不必跟着改。
   */
  const retentionMs =
    options.retentionDays === undefined
      ? ttlMs
      : options.retentionDays > 0
        ? options.retentionDays * 24 * 60 * 60 * 1000
        : 0;

  /**
   * 清掉过期与超量的行。
   *
   * 正文只按**保留期**裁，不再按模型窗口裁：窗口上限由 `restore()` / 内存里那份
   * 历史负责。以前这里按 `limit` 删行，那会让「保留 30 天」在第十一轮对话时
   * 就只剩十行——会话页与情节索引随即查不到本该还在的内容。标记仍按条数封顶
   * （`kMaxMarks`）：它只是「这轮没答上」的证据，不需要跟正文一样留很久。
   *
   * 两者都按 `scope` 限定，换音箱不会互相影响。
   *
   * 时间裁剪用 `retentionMs` 而不是 `ttlMs`：后者只是恢复窗口，拿它删行会让
   * 「保留 30 天」在第一次写入第 17 行时就悄悄失效。
   */
  const prune = () => {
    try {
      if (retentionMs > 0) {
        const cutoff = Date.now() - retentionMs;
        db.prepare('DELETE FROM turns WHERE scope = ? AND ts < ?').run(scope, cutoff);
      }
      db.prepare(
        `DELETE FROM turns
          WHERE scope = ? AND text = ''
            AND id NOT IN (
              SELECT id FROM turns WHERE scope = ? AND text = '' ORDER BY ts DESC LIMIT ?
            )`,
      ).run(scope, scope, kMaxMarks);
    } catch (error) {
      // 清理失败不影响读写：下一次追加会再试一遍
      log?.warn('工作记忆清理失败，本次跳过', { error: (error as Error).message });
    }
  };

  const restore = (): MemoryRecord[] => {
    try {
      const cutoff = Date.now() - ttlMs;
      // 取最近 `limit` 条再翻回正序：直接 ASC + LIMIT 会拿到最旧的若干条，
      // 那正是「重启后接不住上一句」的原因
      const rows = db
        .prepare(
          `SELECT ts, role, text, flags FROM turns
            WHERE scope = ? AND ts >= ? AND text <> ''
            ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(scope, cutoff, limit) as TurnRow[];
      return rows.reverse().map((row) => ({
        id: `${row.ts}-${row.role}`,
        text: row.text,
        timestamp: row.ts,
        sender: row.role === 'u' ? 'user' : 'assistant',
      }));
    } catch (error) {
      // 读不出来等价于「没有记忆」，绝不能把启动搞挂
      log?.warn('工作记忆恢复失败，本次按无记忆启动', { error: (error as Error).message });
      return [];
    }
  };

  const restoredHistory = restore();
  prune();

  /**
   * 内存里那份既是「模型可见的历史」，也是后续 `load()` 的唯一来源。
   *
   * 必须与落盘同步增长：`ChatBot.init()` 在配置热加载时会被再调一次，那时它会
   * 重新 `load()`——这里不跟踪新增，热加载一次就把本轮之前的对话全弄丢了。
   */
  const history: MemoryRecord[] = [...restoredHistory];

  let released = false;
  let writeFailing = false;
  let appended = 0;

  /** 写一行；失败只告警一次，之后静默（避免磁盘满时刷屏） */
  const insert = (row: TurnRow) => {
    if (released) return;
    try {
      db.prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, ?)').run(
        scope,
        row.ts,
        row.role,
        row.text,
        row.flags,
      );
      writeFailing = false;
      appended += 1;
      if (appended % kPruneEvery === 0) prune();
    } catch (error) {
      if (!writeFailing) {
        writeFailing = true;
        log?.warn('工作记忆写入失败，本轮不落盘', { error: (error as Error).message });
      }
    }
  };

  /** 内存里只保留最近 `limit` 条，与查询口径一致 */
  const remember = (record: MemoryRecord) => {
    history.push(record);
    if (history.length > limit) history.splice(0, history.length - limit);
  };

  log?.info('工作记忆已启用', {
    dir,
    scope,
    restored: restoredHistory.length,
    ttlSeconds: Math.max(1, ttlSeconds),
    maxTurns: limit,
  });

  return {
    get restored() {
      return restoredHistory.length;
    },

    load() {
      return [...history];
    },

    append(msg: MemoryRecord, flags?: MemoryFlags) {
      const text = msg.text.slice(0, kMaxTextLength);
      insert({
        ts: msg.timestamp,
        role: msg.sender === 'user' ? 'u' : 'a',
        text,
        flags: encodeFlags(flags),
      });
      remember({ ...msg, text });
    },

    appendPending(msg: MemoryRecord, flags: MemoryFlags) {
      // 只落盘标记（`text` 留空），不进 `history`：兜底话术一旦被当成 assistant
      // 的真实回答喂回模型，下一轮就会沿着那句错话往下编。
      // 用户原话本身已经由 `_addMessage` 正常写入，这里不重复记一遍文本。
      insert({
        ts: msg.timestamp,
        role: 'u',
        text: '',
        flags: encodeFlags({ ...flags, failed: flags.failed ?? true }),
      });
    },

    flush() {
      // SQLite 的写入在 INSERT 返回时已提交，无需额外动作。
      // 接口留着是为了 `IMemoryPort` 的形状稳定。
    },

    /**
     * 清空本作用域的正文与标记（「清除记忆」用）。
     *
     * 内存里那份一起清：只删库不清内存，就会出现「接口说清了、下一轮还在用」
     * ——`load()` 读的是内存那份，它才是 `ChatBot` 真正的历史来源。
     */
    clear() {
      try {
        db.prepare('DELETE FROM turns WHERE scope = ?').run(scope);
      } catch (error) {
        log?.warn('清空工作记忆失败', { error: (error as Error).message });
      }
      history.length = 0;
    },

    release() {
      // 只停写入，不关连接：连接由 `db.ts` 按目录持有，记忆端口会在配置热加载时
      // 反复重建，让「谁关连接」取决于调用顺序只会制造难查的隐性问题。
      released = true;
    },
  };
}

/** 统计某个作用域当前的正文条数（日志、看板与测试用） */
export function countTurns(dir: string, scope: string, log?: MemoryLogger): number {
  const memory = openMemoryDb({ dir, log });
  if (!memory) return 0;
  try {
    const row = memory.db
      .prepare("SELECT COUNT(*) AS n FROM turns WHERE scope = ? AND text <> ''")
      .all(normalizeScope(scope))[0] as { n?: unknown } | undefined;
    return toNumber(row?.n);
  } catch {
    return 0;
  }
}
