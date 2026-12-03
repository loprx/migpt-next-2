/**
 * 记忆端口的组合层：把「工作记忆」与「情节检索」拼成一个 `IMemoryPort`。
 *
 * 为什么单独一层而不塞进 `turns.ts`：`turns.ts` 的职责是「一个作用域的工作记忆
 * 怎么读写」，它不该知道「还有一层按天保留的检索」。分开之后各自能被单测直接
 * 覆盖，组合结果仍然只是一个 `IMemoryPort`，`ChatBot` 那边看不到区别。
 *
 * 与重构前的区别只有一处：两边现在共用**同一个库连接**（`db.ts` 按目录复用），
 * 不再各开一个文件。所以这里不再需要「一个建不出来另一个照常」的补偿逻辑——
 * 库打不开时两者一起不启用，这是合成一份库的已知取舍。
 */
import type { IMemoryPort, MemoryFlags, MemoryRecord } from '@mi-gpt/chat/memory';

import { type MemoryLogger, normalizeScope } from './db.js';
import { type EpisodeIndex, createEpisodeIndex } from './retrieval.js';
import { type MemoryStore, createMemoryStore } from './turns.js';

export type { MemoryLogger } from './db.js';

export interface MemoryPortOptions {
  enabled: boolean;
  /** 记忆根目录，库文件是其中的 `memory.db` */
  dir: string;
  /** 作用域，通常是 `MI_DID` */
  scope: string;
  ttlSeconds: number;
  maxTurns: number;
  /** 情节检索（P3）：留给「隔天追问上次提到的事」 */
  episode: {
    enabled: boolean;
    days: number;
    maxEntries: number;
    budgetChars: number;
  };
  log?: MemoryLogger;
}

export interface ComposedMemoryPort extends IMemoryPort {
  /** 恢复时实际读回的条数，供启动日志 */
  readonly restored: number;
  /** 已索引的情节条数，供启动日志 */
  readonly episodes: number;
  /** 停止写入（连接由 `db.ts` 持有，这里不关它） */
  release(): void;
}

/**
 * 每个作用域只留一个实例。
 *
 * 关键在于**复用**：`createConfig` 会被配置热加载反复调用，而 `ChatBot.init()`
 * 每次都重新取端口。若每次新建，旧实例的内存历史会与调用方脱钩。
 * 按「目录 + 作用域」做键，参数变了才重建。
 */
const kPorts = new Map<string, { signature: string; port: ComposedMemoryPort }>();

function portKey(dir: string, scope: string) {
  return `${dir}\u0000${normalizeScope(scope)}`;
}

/**
 * 按配置取出记忆端口。
 *
 * 返回 `undefined` 表示本次不启用（显式关闭、库打不开、检测到另一个副本），
 * 调用方按「没有记忆」继续跑——记忆坏了绝不能变成启动失败。
 *
 * 收显式选项而不是整个 `AppSettings`：避免
 * `config.ts -> memory/port.ts -> config.ts` 的循环依赖，记忆层不该知道配置的形状。
 */
export function createMemoryPort(options: MemoryPortOptions): ComposedMemoryPort | undefined {
  if (!options.enabled) return undefined;

  const { dir, ttlSeconds, log, episode } = options;
  const scope = normalizeScope(options.scope);
  const maxTurns = Math.max(2, options.maxTurns);
  const key = portKey(dir, scope);
  const signature = [
    ttlSeconds,
    maxTurns,
    episode.enabled ? 1 : 0,
    episode.days,
    episode.maxEntries,
    episode.budgetChars,
  ].join('/');

  const cached = kPorts.get(key);
  if (cached && cached.signature === signature) return cached.port;
  // 参数变了才换实例：旧实例只停止写入，库连接继续给新实例用
  cached?.port.release();

  const store: MemoryStore | undefined = createMemoryStore({
    dir,
    scope,
    ttlSeconds,
    maxTurns,
    log,
  });
  if (!store) return undefined;

  const index: EpisodeIndex | undefined = episode.enabled
    ? createEpisodeIndex({
        dir,
        scope,
        retentionDays: episode.days,
        maxEntries: episode.maxEntries,
        log,
      })
    : undefined;

  const port: ComposedMemoryPort = {
    get restored() {
      return store.restored;
    },

    get episodes() {
      return index?.size() ?? 0;
    },

    load() {
      return store.load();
    },

    append(msg: MemoryRecord, flags?: MemoryFlags) {
      store.append(msg, flags);
      // 情节只收「说过的内容」：失败标记（文本为空）索引了也没有意义
      if (index && msg.text) index.remember(msg.text, msg.timestamp);
    },

    appendPending(msg: MemoryRecord, flags: MemoryFlags) {
      store.appendPending(msg, flags);
    },

    /**
     * 取相关往事（P3）。
     *
     * 纯本地查询，不发外部请求；任何异常都退化成空串，调用方按「没有记忆」处理。
     */
    fragment(query: string) {
      if (!index || !query) return '';
      try {
        return index.recall(query, episode.budgetChars);
      } catch {
        return '';
      }
    },

    flush() {
      store.flush?.();
    },

    release() {
      // 必须从缓存里摘掉：`release()` 之后这个端口不再写库，留着它会让下一次
      // `createMemoryPort()`（同参数）拿到一个「已停写」的端口——症状是对话
      // 正常但磁盘上什么都没有，看起来像「记忆没落盘」。
      if (kPorts.get(key)?.port === port) kPorts.delete(key);
      store.release();
    },
  };

  kPorts.set(key, { signature, port });
  log?.info('工作记忆已启用', {
    dir,
    scope,
    restored: store.restored,
    episodes: index?.size() ?? 0,
    ttlSeconds: Math.max(1, ttlSeconds),
    maxTurns,
    episode: episode.enabled,
  });
  return port;
}

/** 清空所有端口缓存（测试收尾用） */
export function releaseAllMemoryPorts() {
  for (const { port } of [...kPorts.values()]) port.release();
  kPorts.clear();
}
