/**
 * 工具结果的短期缓存（P3 / design D10）。
 *
 * 为什么落在磁盘而不是纯内存：Pod 每次滚动更新都会重启，纯内存缓存等于「每次
 * 发版后第一次问天气都必然真实请求」——这不是缓存的主要价值所在。放库里的另一个
 * 好处是重启后仍在（缓存是为跨重启服务的）。
 *
 * 与重构前那个 JSON 文件相比，语义不变（只存字符串、按 key + TTL、坏数据退化），
 * 但实现从「每次写入都重写整个文件」变成一条 UPSERT：以前 500 条上限时每次 set
 * 都要序列化并落盘全部条目，现在只动一行。
 *
 * 失败一律退化（D5 的同一原则）：缓存不可读、不可写时，工具照常真实请求，
 * 回答不受任何影响，只留一条告警。
 */
import { type MemoryLogger, openMemoryDb, toNumber } from './db.js';

export interface ToolResultCache {
  get(key: string): string | undefined;
  set(key: string, value: string, ttlSeconds: number): void;
  /** 当前有效条目数（日志、看板与测试用） */
  size(): number;
  /** 清空：清除后相同请求立即重新发起（3.8） */
  clear(): void;
  /** 列出当前有效条目（看板用）：key、剩余秒数、值的前 120 字 */
  inspect(): Array<{ key: string; ttlSeconds: number; preview: string }>;
}

/** 单条值上限：工具资料是拼给人看/模型读的短文本，超长只说明实现有问题 */
const kMaxValueLength = 8000;
/**
 * 条目总数上限。
 *
 * 工具种类少、参数组合也有限（城市名、股票代码），500 条足够覆盖几天；
 * 超出后按过期时间从近到远淘汰，避免无限增长。
 */
const kMaxEntries = 500;
/** 每 N 次写入清理一次过期条目：每次都清太贵，从不清理会一直堆积 */
const kPruneEvery = 16;

export interface ToolResultCacheOptions {
  /** 记忆根目录，库文件是其中的 `memory.db` */
  dir: string;
  log?: MemoryLogger;
}

/**
 * 建一个工具结果缓存。
 *
 * 返回 `undefined` 表示本次不启用（库打不开）：调用方按「没有缓存」继续跑，
 * 工具照常工作。
 */
export function createToolResultCache(
  options: ToolResultCacheOptions,
): ToolResultCache | undefined {
  const { dir, log } = options;

  const memory = openMemoryDb({ dir, log });
  if (!memory) return undefined;
  const { db } = memory;

  let writeFailing = false;
  let written = 0;

  /** 过期条目与超量条目一起清：一条语句抓不到两种条件，分开写更清楚 */
  const prune = () => {
    const now = Date.now();
    try {
      db.prepare('DELETE FROM tool_cache WHERE expires_at <= ?').run(now);
      db.prepare(
        `DELETE FROM tool_cache WHERE key NOT IN (
           SELECT key FROM tool_cache ORDER BY expires_at DESC LIMIT ?
         )`,
      ).run(kMaxEntries);
    } catch (error) {
      log?.warn('工具缓存清理失败，本次跳过', { error: (error as Error).message });
    }
  };

  prune();

  return {
    get(key) {
      try {
        const row = db
          .prepare('SELECT value, expires_at FROM tool_cache WHERE key = ?')
          .all(key)[0] as { value?: string; expires_at?: unknown } | undefined;
        if (!row || typeof row.value !== 'string') return undefined;
        if (toNumber(row.expires_at) <= Date.now()) {
          // 顺手删掉：过期的行没有任何用处，留着只会让 size 虚高
          try {
            db.prepare('DELETE FROM tool_cache WHERE key = ?').run(key);
          } catch {
            // 删不掉不影响「这次未命中」
          }
          return undefined;
        }
        return row.value;
      } catch (error) {
        log?.warn('工具缓存读取失败，本次按未命中处理', { error: (error as Error).message });
        return undefined;
      }
    },

    set(key, value, ttlSeconds) {
      if (typeof value !== 'string' || !value) return;
      const ttl = Math.max(1, Math.floor(ttlSeconds));
      try {
        db.prepare(
          `INSERT INTO tool_cache (key, value, expires_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
        ).run(key, value.slice(0, kMaxValueLength), Date.now() + ttl * 1000);
        writeFailing = false;
        written += 1;
        if (written % kPruneEvery === 0) prune();
      } catch (error) {
        // 磁盘满时不要每轮刷屏：只告警第一次
        if (!writeFailing) {
          writeFailing = true;
          log?.warn('工具缓存写入失败，本轮不落盘（工具仍照常请求）', {
            error: (error as Error).message,
          });
        }
      }
    },

    size() {
      try {
        const row = db
          .prepare('SELECT COUNT(*) AS n FROM tool_cache WHERE expires_at > ?')
          .all(Date.now())[0] as { n?: unknown } | undefined;
        return toNumber(row?.n);
      } catch {
        return 0;
      }
    },

    clear() {
      try {
        db.prepare('DELETE FROM tool_cache').run();
      } catch (error) {
        log?.warn('工具缓存清空失败', { error: (error as Error).message });
      }
    },

    inspect() {
      try {
        const now = Date.now();
        const rows = db
          .prepare(
            'SELECT key, value, expires_at FROM tool_cache WHERE expires_at > ? ORDER BY expires_at DESC LIMIT 200',
          )
          .all(now) as Array<{ key: string; value: string; expires_at: unknown }>;
        return rows.map((row) => ({
          key: row.key,
          ttlSeconds: Math.max(0, Math.round((toNumber(row.expires_at) - now) / 1000)),
          preview: String(row.value).slice(0, 120),
        }));
      } catch (error) {
        log?.warn('工具缓存列举失败', { error: (error as Error).message });
        return [];
      }
    },
  };
}
