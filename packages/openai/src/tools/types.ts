import type { OpenAIConfig } from '../config.js';

/**
 * 米家设备会话的最小接口。
 *
 * 只声明设备问答真正要用的两件事，不暴露账号、签名和 token：工具层不该知道
 * 米家会话是怎么建立的，`@mi-gpt/openai` 也刻意不依赖 `@mi-gpt/miot`。
 */
export interface MiDeviceSession {
  /** 账号下的设备清单；失败时返回 undefined */
  getDevices(): Promise<any[] | undefined>;
  /**
   * 批量读取一台设备的属性。
   *
   * 返回值是网关的原始结果数组（每项带 `code`），不是纯值数组：`code != 0`
   * 表示该项读不到，必须能和「读到了 0」区分开。
   */
  readProperties(
    did: string,
    props: Array<{ siid: number; piid: number }>,
    datasource?: number,
  ): Promise<any[] | undefined>;
}

/**
 * 工具执行时的运行时上下文。
 *
 * 工具不该自己去翻全局配置：它只拿到这一份已经按优先级合并好的设置，
 * 这样加一个工具不需要知道配置是怎么加载的。
 */
/**
 * 工具结果的短期缓存。
 *
 * 为什么放在上下文而不是每个工具自己实现：缓存是横切关注点，四个工具各写一遍
 * 必然在「键怎么拼、失败要不要写、过期怎么算」上分叉。挂在唯一的执行入口
 * （`runTool`）上，加新工具只需声明一个秒数。
 *
 * 刻意只存字符串、不存对象：实现可以是内存、文件或远端，全部细节留在实现里，
 * `@mi-gpt/openai` 因此不需要任何存储依赖。
 */
export interface ToolCache {
  /** 取缓存；未命中或已过期返回 undefined */
  get(key: string): string | undefined;
  /** 写缓存；实现自己决定淘汰策略，**不得抛错** */
  set(key: string, value: string, ttlSeconds: number): void;
}

export interface ToolContext {
  /** `webSearch` 配置段（可能与默认值合并过，字段仍可能为空） */
  webSearch?: OpenAIConfig['webSearch'];
  /**
   * `amap` 配置段：高德地点搜索。
   *
   * 和 `webSearch` 分开，是因为它有自己的开关和凭据——关掉联网搜索不该连带
   * 关掉地点查询，这也是它独立存在的理由。
   */
  amap?: OpenAIConfig['amap'];
  /**
   * `market` 配置段：实时行情。
   *
   * 与 `webSearch`、`amap` 都独立：它不需要任何凭据，也不走搜索服务，
   * 所以关掉联网搜索不该连带关掉行情。
   */
  market?: OpenAIConfig['market'];
  /**
   * `homeDevice` 配置段：米家设备问答。
   *
   * 不需要任何凭据——它复用已有的米家登录态。所以默认开启，与需要 Key 的
   * `amap` 不同。
   */
  homeDevice?: OpenAIConfig['homeDevice'];
  /**
   * **惰性**取得米家设备会话。
   *
   * 必须是函数而不是实例：`ChatBot.init()` 在 `BaseEngine.start()` 里执行，
   * 而 `MiService.init()` 在它**之后**才跑。初始化时取实例只会永远拿到
   * `undefined`，所以每次调用都现取。
   */
  miDevice?: () => MiDeviceSession | undefined;
  /**
   * 工具结果的短期缓存。
   *
   * 未注入表示不缓存——行为与引入缓存之前完全一致，工具照常每次真实请求。
   */
  cache?: ToolCache;
  /** 用户所在地区，例如「合肥」；空串表示没配 */
  location: string;
  /**
   * 真正发起外部请求前的回调，用来先播一句提示语。
   *
   * 第二个参数是工具名：联网搜索和查地图的等待时长、用户预期都不一样，
   * 播报方据此选不同的提示语（「我去搜索一下」/「我查一下地图」）。
   *
   * 播报失败不能影响工具本身，实现方要自己吞掉异常。
   */
  onStart?: (text: string, tool?: string) => void | Promise<void>;
}

/**
 * 工具把资料交回给模型：拼进提示词，由模型组织语言。
 *
 * 这是默认结局，联网搜索走的就是这条。
 */
export interface ToolContextOutcome {
  /**
   * 拼好、可直接注入提示词的参考资料。
   *
   * 空串表示「调了但没拿到可用内容」——这和「没调」是两件事：
   * 前者可以沿用它第一轮的回答，后者要换一条路。
   */
  context: string;
  /** 便于日志核对的摘要，不参与提示词 */
  summary?: Record<string, unknown>;
}

/**
 * 工具直接给出答复：不注入资料、不再请求模型，把 `text` 原样交给播报链路。
 *
 * 用于「这一轮根本没法查」的情况——缺位置要追问、没有匹配、地图服务挂了。
 * 这类话不能让模型自己编：它会把「没找到」说成「附近有三家药店」。
 */
export interface ToolReplyOutcome {
  kind: 'reply';
  /**
   * 为什么直接答复：
   * - `clarify` 要用户补信息
   * - `no_matches` 查无结果
   * - `unavailable` 服务或数据源不可用
   * - `result` 查到了，且结果必须逐字播报（数值类读数走这条）
   */
  reason: 'clarify' | 'no_matches' | 'unavailable' | 'result';
  /** 播报文本 */
  text: string;
  /** 便于日志核对的摘要，不参与播报 */
  summary?: Record<string, unknown>;
}

/** 一次工具调用的结果；两种结局互斥 */
export type ToolOutcome = ToolContextOutcome | ToolReplyOutcome;

/** 判断是不是「直接答复」的那种结局 */
export function isToolReply(outcome: ToolOutcome | undefined): outcome is ToolReplyOutcome {
  return !!outcome && 'kind' in outcome && outcome.kind === 'reply';
}

/**
 * 一个可供模型调用的工具。
 *
 * 规则层（`matchRule`）和模型层（`describe` + `parseArgs`）刻意分开：
 * 有些问法模型会判错、有些问法词表永远枚举不完，两边互为兜底。
 */
export interface AgentTool {
  /** 工具名，必须与 `function.name` 完全一致 */
  name: string;
  /**
   * 本请求是否可用。
   *
   * 规则匹配、挂给模型的工具列表和按名执行都必须读它——三处共用一份判断，
   * 才不会出现「规则还命中着、但配置已经关掉」这种半开状态。
   * 不实现就等于「恒定可用」。
   */
  enabled?: (ctx: ToolContext) => boolean;
  /**
   * 规则层：这次提问是否**一定**要用这个工具。
   *
   * 返回 true 时不给模型否决的机会。没实现就等于「只能由模型决定」。
   */
  matchRule?: (messages: any[], ctx: ToolContext) => boolean;
  /**
   * 规则命中就由工具**直接执行**，流式下也不交给模型复议。
   *
   * 默认的流式路径是「同轮把工具挂给模型，由它决定调不调」——这对判断类的
   * 工具（要不要搜）是必要的，但对**读数类**是致命的：数值事实一旦让模型
   * 自己决定要不要查，它就可能直接编一个数。这类工具把它设成 true。
   */
  forceOnRule?: boolean;
  /**
   * 规则命中时的参数。
   *
   * 也用于模型给了空参数时的回落——那时通常用用户原话。
   */
  ruleArgs?: (messages: any[], ctx: ToolContext) => Record<string, unknown>;
  /** 给模型看的工具定义（OpenAI `tools` 数组里的一项） */
  describe: (ctx: ToolContext) => unknown;
  /** 解析模型返回的 `arguments` JSON；无法解析时返回 undefined，由调用方回落 */
  parseArgs?: (raw: string) => Record<string, unknown> | undefined;
  /** 执行并返回可注入的参考资料 */
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutcome | undefined>;
  /**
   * 结果可缓存多久（秒）。不声明表示不缓存。
   *
   * 只对**成功拿到可用资料**的结果生效：工具直接答复（追问位置、查无结果、
   * 数据源不可用）一律不写缓存，否则一次数据源抖动会让错误答案留半小时。
   *
   * 取值按内容的变化速度定，不是按接口成本定——行情 60 秒、天气 600 秒、
   * 地点与路线 1800 秒。
   */
  cacheSeconds?: number;
}
