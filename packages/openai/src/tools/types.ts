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

/**
 * 一次工具调用的记录。
 *
 * 字段名与 `tool_calls` 表的列一一对应（见 `packages/server/src/memory/toolcalls.ts`）。
 * 刻意只放**摘要**：`argsDigest` 是入参 JSON 的前若干字符，`error` 是错误消息的前
 * 若干字符。凭据不会出现在这两处——凭据在请求头里，且只能是环境变量引用。
 */
export interface ToolCallRecord {
  /** 工具名 */
  tool: string;
  /**
   * 触发方式：`规则命中` 或 `模型判定需要`。
   *
   * 直接用 `runTool` 已有的那个 `reason` 参数，不为记录单独采集一次。
   */
  trigger: string;
  /** 是否拿到了可用结果 */
  ok: boolean;
  /** 是否命中缓存（命中时没有发出外部请求） */
  cached: boolean;
  /** 从进入 `runTool` 到这一次出结果的总耗时（毫秒） */
  durationMs: number;
  /** 入参摘要 */
  argsDigest: string;
  /** 失败原因摘要；成功时不传 */
  error?: string;
  /**
   * 完整入参（未序列化）。
   *
   * 只给上下文采集用：`tool_calls` 表只认上面那份摘要，这里多给的字段它不看。
   * 「模型把哪个地名当成了起点」这类问题只有完整入参答得了，摘要 200 字符
   * 常常刚好把关键字段切掉。
   */
  args?: Record<string, unknown>;
  /**
   * 工具交回给上层的内容。
   *
   * - `context`：要注入提示词的资料（模型组织语言用）；
   * - `reply`：必须逐字播报的确定性答复（追问地点、抄回读数）；
   * - `empty`：既没资料也没答复。
   *
   * 与 `ok` 分开：`empty` 也是「工具正常跑了」，只是这一轮没拿到可用内容。
   */
  result?: { kind: 'context' | 'reply' | 'empty'; text?: string };
}

/**
 * 一次模型调用的输入或输出，供上下文采集。
 *
 * 与 `ToolCallRecord` 同一条依赖倒置的路：`@mi-gpt/openai` 只认这个形状，
 * 落盘（SQLite、文件、远端）留在实现里。未注入就意味着「不采集」，
 * 行为与引入采集之前完全一致。
 *
 * **为什么在包里上报而不是在调用方**：只有真正发起 `create()` 的那一行知道
 * 最终发出去的是什么——工具注入、供应商搜索分支、非流式回退都会改写
 * `messages`，调用方记到的是组装过程。
 */
export interface PromptRecord {
  /**
   * `input` 是发给模型的，`output` 是模型返回的；
   * `rule` 是规则判定本身——它不产生正文，但决定了「这次为什么走这条工具」，
   * 缺了它，页面上「规则判定」那一段永远是「未发生」。
   */
  kind: 'input' | 'output' | 'rule';
  /**
   * 本次调用的阶段，用于在页面上区分同一请求里的多次调用：
   * `stream-first`（流式首轮）/ `stream-after-tool`（工具后的次轮）/
   * `probe`（非流式工具探测）/ `final`（非流式正式请求）/
   * `responses`（供应商侧搜索）。
   */
  stage: string;
  model?: string;
  stream: boolean;
  /** 本次挂给模型的工具名清单；空数组表示没挂工具 */
  tools?: string[];
  /** `input` 时逐字发给模型的 messages，原样数组（不做字符串化） */
  messages?: unknown[];
  /**
   * `input` 时**真正传给 SDK 的完整请求体**（含 model、messages、tools、temperature、
   * stream 等一切字段）。
   *
   * 与 `messages` 不是重复：`messages` 只回答「提示词里有什么」，这个回答「发出去的
   * JSON 长什么样」——排查供应商报错、参数写错、工具定义形状时，只能看它。
   */
  request?: Record<string, unknown>;
  /** `output` 时模型返回的文本；`rule` 时命中的工具名（未命中为空串） */
  content?: string;
  /**
   * `output` 时模型要求调用的工具（名字 + 原始 arguments 字符串）。
   *
   * 单独给出来而不是只塞进 `content` 的一句摘要：入参是分片拼出来的原文，
   * 「模型到底怎么调的」只有这一份能回答。
   */
  toolCalls?: Array<{ name: string; arguments: string }>;
  /** `output` 时结束原因（`stop` / `tool_calls` / `length`），供应商给了才有 */
  finishReason?: string;
  /** 发生时间；省略由采集侧补 */
  ts?: number;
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
  /**
   * 调用记录的写入回调。
   *
   * 与 `cache` 同一条路：存储细节（SQLite、文件、远端）留在实现里，
   * `@mi-gpt/openai` 不依赖任何存储，未注入就等于「不记录」。
   *
   * **实现不得抛错**：记录是增强项，它坏了最多是「这次没留痕」。调用方
   * （`runTool`）也会再包一层 try/catch，双保险——因为一次记录失败绝不能让
   * 一轮正常问答变成 502。
   */
  recordToolCall?: (record: ToolCallRecord) => void;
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
   * 不可用的**具体原因**，给控制台直接显示。
   *
   * 为什么单独立一个方法而不是让界面自己猜：一个工具「不可用」有两种完全不同的
   * 处境——清单里关掉了，或者开着但缺凭据。这两件事的修法完全不同（去改清单 /
   * 去补环境变量），混成一句「不可用」就等于让人从头排查。所以由实现自己说出
   * 缺的是哪个变量名、哪个开关名，且**只说名字，不说取值**。
   *
   * 返回 undefined 表示可用；未实现时上层按「已在清单中关闭」兜底。
   */
  unavailableReason?: (ctx: ToolContext) => string | undefined;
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
