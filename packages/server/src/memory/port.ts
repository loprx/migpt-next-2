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

import { type MemoryBudget, composeMemoryFragment } from './compose.js';
import { type MemoryLogger, normalizeScope } from './db.js';
import { type Distiller, createDistiller } from './distill.js';
import { type FactStore, createFactStore, detectNegations } from './facts.js';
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
  /** 历史对话保留天数；0 表示永久（不按时间删任何行） */
  retentionDays: number;
  /** 情节检索（P3）：留给「隔天追问上次提到的事」 */
  episode: {
    enabled: boolean;
    maxEntries: number;
    budgetChars: number;
  };
  /** 长期事实与注入预算（P1） */
  facts: {
    enabled: boolean;
    maxEntries: number;
    /** 低于该置信度的事实不注入 */
    minConfidence: number;
    /**
     * 注入预算：事实层配额 + 两层合计的硬上限。
     *
     * 情节层的配额**不在这里**，就是上面 `episode.budgetChars`——同一个数配两处，
     * 迟早一处改了另一处没改，症状是「召回没用满额度」或「提示词比预算长」。
     * 置信度门槛同理走上面的 `minConfidence`。拼装时在这里合起来。
     */
    budget: Omit<MemoryBudget, 'episodeChars'>;
  };
  /**
   * 蒸馏（P1）。
   *
   * 不给就完全不启用蒸馏：没有模型调用、没有定时器，行为与引入 P1 之前一致。
   */
  distill?: {
    enabled: boolean;
    silenceSeconds: number;
    dailyBudget: number;
    maxTurns: number;
    minConfidence: number;
    /** 模型调用入口，由 `config.ts` 从既有 OpenAI 配置里接出来 */
    complete: (prompt: string) => Promise<string>;
  };
  log?: MemoryLogger;
}

export interface ComposedMemoryPort extends IMemoryPort {
  /** 恢复时实际读回的条数，供启动日志 */
  readonly restored: number;
  /** 已索引的情节条数，供启动日志 */
  readonly episodes: number;
  /** 当前作用域的事实条数，供 `/memory/stats` */
  readonly facts: number;
  /** 长期事实存储（`/memory/*` 接口与蒸馏共用） */
  readonly factStore: FactStore;
  /** 蒸馏器；未启用时为 undefined */
  readonly distiller?: Distiller;
  /** 摘要与事实的全量视图，供控制台记忆页 */
  stats(): {
    turns: number;
    episodes: number;
    facts: number;
    negatives: number;
    distill: { enabled: boolean; usedToday: number; dailyBudget: number };
    /**
     * 各层是否启用。
     *
     * 条数为 0 有两种完全不同的原因：这一类没开，或者开着但还没有内容。前者要去
     * 改配置，后者只需要多用几次——合成一个「0 条」会让人去翻库文件找一个并不
     * 存在的 bug（spec: 类别被配置关闭时不得显示为 0 条）。
     */
    layers: { episode: boolean; facts: boolean; turns: boolean };
  };
  /** 按作用域清除摘要与事实（spec: 记忆可清除） */
  clear(options?: { keepTurns?: boolean }): void;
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

  const { dir, ttlSeconds, log, episode, facts, distill } = options;
  const scope = normalizeScope(options.scope);
  const maxTurns = Math.max(2, options.maxTurns);
  const retentionDays = Math.max(0, options.retentionDays);
  const key = portKey(dir, scope);
  const signature = [
    ttlSeconds,
    maxTurns,
    retentionDays,
    episode.enabled ? 1 : 0,
    episode.maxEntries,
    episode.budgetChars,
    facts.enabled ? 1 : 0,
    facts.maxEntries,
    facts.minConfidence,
    facts.budget.factsChars,
    episode.budgetChars,
    facts.budget.totalChars,
    distill?.enabled ? 1 : 0,
    distill?.silenceSeconds ?? 0,
    distill?.dailyBudget ?? 0,
  ].join('/');

  const cached = kPorts.get(key);
  if (cached && cached.signature === signature) return cached.port;
  // 参数变了才换实例：旧实例只停止写入，库连接继续给新实例用
  cached?.port.release();

  const store: MemoryStore | undefined = createMemoryStore({
    dir,
    scope,
    ttlSeconds,
    retentionDays,
    maxTurns,
    log,
  });
  if (!store) return undefined;

  const index: EpisodeIndex | undefined = episode.enabled
    ? createEpisodeIndex({
        dir,
        scope,
        // 情节跟着同一个保留期走：两套保留期会让「会话页看得见、召回却查不到」
        retentionDays,
        maxEntries: episode.maxEntries,
        log,
      })
    : undefined;

  /**
   * 长期事实。
   *
   * 与情节索引不同，它不依赖 `node:sqlite`（落 JSON），所以库被隔离重建时已经
   * 记下的事实还在——「记得你是谁」比「记得上周说过什么」更值得保住。
   */
  const factStore: FactStore = createFactStore({
    dir,
    scope,
    maxFacts: facts.maxEntries,
    log,
  });

  /**
   * 蒸馏器。
   *
   * 每段对话结束（静默阈值）后跑一次，产出摘要与事实。它有自己的每日预算与
   * 定时器，失败只告警——与请求链路完全解耦。
   */
  const distiller: Distiller | undefined =
    distill?.enabled && distill.complete
      ? createDistiller({
          dir,
          scope,
          facts: factStore,
          silenceMs: distill.silenceSeconds * 1000,
          dailyBudget: distill.dailyBudget,
          maxTurns: distill.maxTurns,
          minConfidence: distill.minConfidence,
          complete: distill.complete,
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

    get facts() {
      return facts.enabled ? factStore.size() : 0;
    },

    factStore,

    distiller,

    load() {
      return store.load();
    },

    append(msg: MemoryRecord, flags?: MemoryFlags) {
      store.append(msg, flags);
      // 情节只收「说过的内容」：失败标记（文本为空）索引了也没有意义
      if (index && msg.text) index.remember(msg.text, msg.timestamp);
      // 记一次活动：蒸馏靠它判断「这段对话结束了没有」
      if (msg.text) distiller?.noteTurn(msg.text, msg.timestamp);
      /**
       * 用户否定就当场兑现（tasks 2.4）。
       *
       * 放在写入路径而不是等蒸馏：用户说「不对，我不叫张三」之后，下一轮问答就
       * 不该再被注入「张三」——等 60 秒静默后再改，中间这段时间它会一直错下去。
       *
       * 只认**用户自己**说的话：助手复述「您叫张三吗」里也带着那个值，照它删就是
       * 把一次确认当成纠正。
       */
      if (facts.enabled && msg.sender === 'user' && msg.text) {
        try {
          for (const fact of detectNegations(msg.text, factStore.list())) {
            if (!factStore.remove(fact.key, fact.value)) continue;
            // 删掉不够：不写负样本，下一次蒸馏会把同一个值再抽回来（「删了又出现」）
            factStore.addNegative(fact.key, fact.value);
            log?.info('用户否定了已记下的信息，已删除并阻止再次写入', {
              key: fact.key,
            });
          }
        } catch (error) {
          // 否定处理失败只是「这次没纠正」，对话不受影响
          log?.warn('处理用户否定失败，本次不删除', { error: (error as Error).message });
        }
      }
    },

    appendPending(msg: MemoryRecord, flags: MemoryFlags) {
      store.appendPending(msg, flags);
    },

    /**
     * 取要注入提示词的记忆片段（P1 + P3）。
     *
     * 纯本地查询，不发外部请求；任何异常都退化成空串，调用方按「没有记忆」处理。
     *
     * 两层的顺序与配额由 `compose.ts` 决定：事实在前、情节在后，各自不超配额，
     * 合计不超总预算；超预算时先砍事实再砍情节。
     */
    fragment(query: string) {
      if (!query) return '';
      let episodes = '';
      try {
        if (index) episodes = index.recall(query, episode.budgetChars);
      } catch {
        episodes = '';
      }
      try {
        const composed = composeMemoryFragment(
          { facts: facts.enabled ? factStore.list() : [], episodes },
          // 预算（字符数）与置信度门槛（事实规则）在配置里是两段，在这里才合成
          // 一个 `ComposeOptions`。两层都过一遍：预案超了先砍事实，见 compose.ts。
          // 情节配额取自 `episode.budgetChars`：召回与拼装必须用同一个数，
          // 否则召回按 400 取、拼装按 300 砍，白查一遍还看不出来。
          {
            ...facts.budget,
            episodeChars: episode.budgetChars,
            minConfidence: facts.minConfidence,
          },
        );
        return composed.text;
      } catch {
        return '';
      }
    },

    stats() {
      return {
        turns: store.restored,
        episodes: index?.size() ?? 0,
        facts: facts.enabled ? factStore.size() : 0,
        negatives: facts.enabled ? factStore.negatives().length : 0,
        distill: {
          enabled: !!distiller,
          usedToday: distiller?.usedToday() ?? 0,
          dailyBudget: distill?.dailyBudget ?? 0,
        },
        layers: {
          // 工作记忆随端口一起存在，走到这里就是开着的
          turns: true,
          // `createEpisodeIndex` 只在 episode.enabled 时才被调用，所以有实例即启用
          episode: !!index,
          facts: facts.enabled,
        },
      };
    },

    /**
     * 按作用域清除记忆（spec: 记忆可清除）。
     *
     * 默认连工作记忆一起清——「清除记忆」在用户眼里就是「让它忘掉」，只清一半
     * 会让人以为没生效。需要保留最近对话时传 `keepTurns: true`。
     */
    clear(options) {
      try {
        factStore.clear();
        index?.clear();
        if (!options?.keepTurns) store.clear();
      } catch (error) {
        log?.warn('清除记忆失败', { error: (error as Error).message });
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
      // 定时器不随端口一起留下：热加载会重建端口，旧的一直在后台跑就是泄漏
      distiller?.stop();
      store.release();
    },
  };

  kPorts.set(key, { signature, port });
  log?.info('工作记忆已启用', {
    dir,
    scope,
    restored: store.restored,
    episodes: index?.size() ?? 0,
    facts: facts.enabled ? factStore.size() : 0,
    distill: !!distiller,
    ttlSeconds: Math.max(1, ttlSeconds),
    maxTurns,
    retentionDays,
    episode: episode.enabled,
  });
  return port;
}

/** 清空所有端口缓存（测试收尾用） */
export function releaseAllMemoryPorts() {
  for (const { port } of [...kPorts.values()]) port.release();
  kPorts.clear();
}
