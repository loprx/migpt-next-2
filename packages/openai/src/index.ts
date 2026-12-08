import { deepMerge } from '@mi-gpt/utils';
import { createLogger } from '@mi-gpt/utils/log';
import type { Prettify } from '@mi-gpt/utils/typing';
import OpenAIClient from 'openai';
import type { RequestOptions } from 'openai/core';
import type { ChatCompletionCreateParamsBase } from 'openai/resources/chat/completions';
import { ProxyAgent } from 'proxy-agent';
import { type OpenAIConfig, kDefaultOpenAIConfig } from './config.js';
import { injectContextText } from './search.js';
import {
  type AgentTool,
  type MiDeviceSession,
  type ToolCache,
  type ToolContext,
  describeRegistry,
  describeTools,
  findTool,
  getAvailableTools,
  isToolReply,
  matchToolByRule,
} from './tools/index.js';
import { parseWebSearchResponse } from './web-search.js';
import { describeWordlists } from './wordlists.js';

export {
  compileWebSearchRules,
  createWebSearchTool,
  getWebSearchRules,
  kDefaultIntentRules,
  kMaxWordlistItemLength,
  kMaxWordlistItems,
  kWebSearchTool,
  needsLocationContext,
  normalizeIntentRules,
  parseIntentRules,
  parseToolQuery,
  parseWebSearchResponse,
  sanitizeWebSearchText,
  setWebSearchRules,
  shouldUseWebSearch,
  withLocationQuery,
} from './web-search.js';
export type {
  WebSearchResult,
  WebSearchRules,
  WebSearchSource,
} from './web-search.js';
export {
  applyWordlistOverrides,
  builtinWordlist,
  describeWordlists,
  effectiveWordlist,
  kWordlistLabels,
  normalizeWordlist,
  resetWordlists,
} from './wordlists.js';
export type {
  WordlistClass,
  WordlistOverrides,
  WordlistReport,
  WordlistSource,
  WordlistsDescription,
} from './wordlists.js';
export {
  decodeHtmlEntities,
  formatSearchContext,
  injectContextText,
  injectSearchContext,
  latestUserText,
  parseBingHtml,
  parseExaResponse,
  searchExa,
  searchWeb,
  stripHtml,
} from './search.js';
export type { ExaSearchConfig, LocalSearchConfig, SearchHit } from './search.js';
export { extractModelIds, listModels } from './models.js';
export type { ModelListReason, ModelListResult, ModelListTarget } from './models.js';
export {
  detectDeviceQuery,
  homeDeviceTool,
  kBuiltinDeviceSpecs,
  peekDeviceSpec,
  readDevice,
  resolveDeviceSpec,
} from './tools/index.js';
export type {
  AgentTool,
  DeviceEntry,
  DeviceSpec,
  DeviceSpecPeek,
  MiDeviceSession,
  Reading,
  ToolContext,
  ToolOutcome,
} from './tools/index.js';
export {
  applyToolRegistry,
  describeRegistry,
  describeToolStates,
  findRegisteredTool,
  envRefsOf,
  getAgentTools,
  getAvailableTools,
  getFacilityWords,
  isToolDisabled,
  kDefaultFacilityWords,
  kRegistryYaml,
  kToolImplementations,
  parseHttpDeclaration,
  parseToolRegistry,
  parseToolRegistryFull,
  resetToolRegistry,
  setToolEnvView,
  setFacilityWords,
  ToolRegistryError,
} from './tools/index.js';

const log = createLogger('openai');

/**
 * 内置规则的词表大小，启动日志用。
 *
 * 打出来是为了让「规则到底生效了没有」一眼可查：没在页面改过任何词表时，
 * 日志里这几个数字就是镜像里那份 `intent.yaml` 的真实内容量。
 */
function builtInRuleCounts() {
  const described = describeWordlists();
  return {
    source: described.source === 'settings' ? 'settings.db（页面配置）' : 'intent.yaml（内置）',
    freshKeywords: described.fresh.count,
    localKeywords: described.local.count,
    locationKeywords: described.location.count,
    facilityKeywords: described.facilities.count,
  };
}

/**
 * 工具结果缓存条目的编码。
 *
 * 缓存的接口约定是「只存字符串」，所以结局类型得自己打包进去。`k` 用单字母
 * 是为了让落盘的 JSON 小一点——一条条积累下来差一个数量级。
 */
function encodeCacheEntry(kind: 'context' | 'reply', text: string) {
  return JSON.stringify({ k: kind, t: text });
}

/**
 * 解回结局类型。
 *
 * 解析不出来就按「参考资料」处理并原样返回：这个位置最不该做的事是抛错——
 * 缓存是增强项，一条读不懂的旧条目只该退化成「这次没有缓存」，让工具重新请求。
 */
function decodeCacheEntry(raw: string): { kind: 'context' | 'reply'; text: string } {
  try {
    const parsed = JSON.parse(raw) as { k?: unknown; t?: unknown };
    if (
      parsed &&
      typeof parsed.t === 'string' &&
      (parsed.k === 'reply' || parsed.k === 'context')
    ) {
      return { kind: parsed.k, text: parsed.t };
    }
  } catch {
    // 非 JSON：旧格式或人工写坏的值，走下面的兜底
  }
  return { kind: 'context', text: raw };
}

/** 把发给模型的 messages 原样展开，用于核对注入的搜索资料到底是什么 */
function formatMessagesForLog(messages: any[]): string {
  return messages
    .map((message) => {
      const role = String(message?.role ?? 'unknown');
      const content =
        typeof message?.content === 'string'
          ? message.content
          : JSON.stringify(message?.content ?? null);
      return `  ── [${role}] ──\n${content}`;
    })
    .join('\n');
}

class _OpenAI {
  private _client?: OpenAIClient;
  private _abortCallbacks: Record<string, VoidFunction> = {};
  /**
   * 设备会话的取法，由上层注入。
   *
   * 存函数而不是实例：米家登录在 `OpenAI.init` 之后才完成，这里若存实例，
   * 生命周期一开始就固定成 undefined 了。
   */
  private _miDevice?: () => MiDeviceSession | undefined;
  /**
   * 工具结果的短期缓存，由上层注入。
   *
   * 与 `_miDevice` 同一条路：存储细节（内存、文件、远端）留在实现里，
   * `@mi-gpt/openai` 不依赖任何存储，未注入就等于「不缓存」。
   */
  private _toolCache?: ToolCache;
  /**
   * 调用记录的写入回调，由上层注入。
   *
   * 与 `_toolCache` 同一条路：`@mi-gpt/openai` 不依赖任何存储，未注入就等于
   * 「不记录」。区别在于这一项是**可选**的增强：它坏了不影响任何调用结果。
   */
  private _recordToolCall?: (record: import('./tools/types.js').ToolCallRecord) => void;
  /**
   * 模型输入输出的采集回调，由上层注入。
   *
   * 与 `_recordToolCall` 完全同构：未注入等于「不采集」，注入后每次真正发出的
   * `create()` 各报一次输入、一次输出。**为什么必须在包里**：工具注入、
   * 供应商搜索分支、非流式回退都会改写 `messages`，只有这一行知道最终发出去
   * 的是什么（design D1）。
   */
  private _recordPrompt?: (record: import('./tools/types.js').PromptRecord) => void;

  config: OpenAIConfig = {};

  /**
   * 注入（或清除）设备会话的取法。
   *
   * 单独一个方法而不是塞进 `init(config)`：它不属于 `OpenAIConfig`——那是
   * 可序列化、能落进设置库的配置；这是一个运行时依赖。
   */
  setMiDevice(getter?: () => MiDeviceSession | undefined) {
    this._miDevice = getter;
  }

  /** 注入（或清除）工具结果缓存 */
  setToolCache(cache?: ToolCache) {
    this._toolCache = cache;
  }

  /** 注入（或清除）工具调用记录的写入回调 */
  setRecordToolCall(record?: (entry: import('./tools/types.js').ToolCallRecord) => void) {
    this._recordToolCall = record;
  }

  /**
   * 注入（或清除）模型输入输出的采集回调。
   *
   * 未注入等于「不采集」；**实现不得抛错**——采集是增强项，它失败最多是这次
   * 没留痕，绝不能让一轮问答变成 502。上报点内部也会再包一层 try/catch。
   */
  setRecordPrompt(record?: (entry: import('./tools/types.js').PromptRecord) => void) {
    this._recordPrompt = record;
  }

  /**
   * 上报一次模型调用；采集未注入或实现抛错都静默跳过。
   *
   * 单独一个私有方法而不是在每个调用点写 try/catch：一共五处上报点，
   * 逐处包一遍既啰嗦又容易漏一处——漏掉那一处就是「这一轮没有记录」，
   * 而它恰好可能是用户要查的那一轮。
   */
  private _emitPrompt(entry: import('./tools/types.js').PromptRecord) {
    const sink = this._recordPrompt;
    if (!sink) return;
    try {
      sink({ ...entry, ts: entry.ts ?? Date.now() });
    } catch (error) {
      log.warn('写入模型输入输出记录失败，本次不留痕（回答不受影响）', {
        kind: entry.kind,
        stage: entry.stage,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * 一次性纯文本补全：不挂工具、不走联网搜索、不做规则判定。
   *
   * 给记忆层的「蒸馏」用：它要的是「把这段对话压成 JSON」，与语音链路那套
   * 工具分发完全无关。刻意**不复用** `chat()`：那条路上有任何工具被规则命中，
   * 蒸馏请求就会先去查天气或股价，既慢又可能把外部资料写进长期事实。
   *
   * 失败按抛错返回（与 `chat()` 的「转成空串」不同）：蒸馏的调用方需要区分
   * 「模型说没有值得记的」和「模型根本没答上」，前者该清空这段、后者该保留重试机会。
   */
  async complete(
    prompt: string,
    options?: { model?: string; timeoutMs?: number },
  ): Promise<string> {
    // 客户端在 init() 里按配置建一次；这里没有就等于配置没完成，直接说不
    if (!this._client) throw new Error('模型客户端尚未初始化');
    const res = await this._client.chat.completions.create(
      {
        model: options?.model || this.config.model || 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        stream: false,
      },
      options?.timeoutMs ? { timeout: options.timeoutMs } : undefined,
    );
    // `choices[0].message.content` 在少数供应商上会是 null，统一收敛成空串
    return res.choices?.[0]?.message?.content?.trim() ?? '';
  }

  init(config?: OpenAIConfig) {
    this.config = deepMerge(kDefaultOpenAIConfig, config);
    this._initWebSearchRules();
    // 启动时把生效的工具清单打出来：线上「某个工具到底注册上了没有」一眼可查，
    // 不用去翻镜像里的 YAML。
    log.info('内置工具清单', describeRegistry());
    this._client ??= new OpenAIClient({
      baseURL: this.config.baseURL,
      apiKey: this.config.apiKey,
      /**
       * 代理不设开关：`ProxyAgent` 每次连接都现读 `HTTP_PROXY` / `HTTPS_PROXY` 等
       * 环境变量，没设时退化为直连（`proxy-agent` 的 `getProxyForUrl` 返回空即用
       * 内置 agent）。所以「有没有代理」由部署环境回答，页面不需要多一个勾选框，
       * 也就不存在「设了代理却没打开开关」这种保存成功但不生效的状态。
       */
      httpAgent: new ProxyAgent(),
      ...(this.config.extra?.clientOptions as any),
    });
  }

  /**
   * 记录当前生效的意图词表。
   *
   * 本方法**不改词表**：四类词表由服务端在配置装配时经 `applyWordlistOverrides`
   * 统一注入（见 `wordlists.ts`），这里若顺手复位，会把页面刚保存的覆盖值又抹回
   * 内置——而这个顺序恰好是「保存 → 热加载 → `init`」，抹掉之后表现就是「保存
   * 成功但没生效」。
   *
   * 之所以仍留在 `init` 里：启动日志要让人一眼看到这份镜像的词表规模。
   */
  private _initWebSearchRules() {
    log.info('意图判定词表已就绪', builtInRuleCounts());
  }

  dispose() {
    this._client = null as any;
    this._abortCallbacks = {};
  }

  /**
   * 只扔掉模型客户端，下一次 `init()` 会按当时的配置重建一个。
   *
   * 为什么需要它：`init()` 里是 `this._client ??= new OpenAIClient({...})`——
   * 客户端一旦存在，传进来的新 `apiKey` 就被**完全忽略**。所以在运行期换了
   * Key 之后，光把新配置送进 `init()` 不会生效，请求仍带着旧 Key，而症状
   * （401，或计费落在旧账号）几乎无法从外部察觉。
   *
   * 为什么不直接用 `dispose()`：那是「整体退出」的语义，它还会清空
   * `_abortCallbacks`（在途请求的中断回调）。换 Key 时清掉它们，等于让正在
   * 生成的那一段无法被取消，只会留下悬挂的控制器。这里刻意**只**动客户端。
   *
   * 更不能借 `ChatBot.dispose()`：它还会 `history = []` 并清掉记忆端口，
   * 于是每换一次 Key 就丢一次当前对话上下文——用户会发现自己刚说过的指代
   * 突然接不上了。
   */
  resetClient() {
    this._client = undefined;
  }

  cancel(requestId?: string) {
    if (requestId && this._abortCallbacks[requestId]) {
      this._abortCallbacks[requestId]();
      delete this._abortCallbacks[requestId];
    }
  }

  async chat(options: {
    requestId?: string;
    onStream?: (text: string) => void;
    onError?: (error: Error) => Promise<void>;
    /** 真正发起联网搜索前的回调：先播一句提示语，再去取资料 */
    onSearchStart?: (query: string) => void | Promise<void>;
    requestOptions?: Prettify<RequestOptions>;
    createParams: Prettify<Partial<ChatCompletionCreateParamsBase>>;
  }) {
    const { requestId, onStream, requestOptions, createParams, onError, onSearchStart } = options;

    let signal: AbortSignal | undefined;
    if (requestId) {
      const controller = new AbortController();
      this._abortCallbacks[requestId] = () => controller.abort();
      signal = controller.signal;
    }

    const params = deepMerge(
      {
        model: this.config.model,
        ...(this.config.extra?.createParams as any),
      },
      createParams,
    );

    const mergedRequestOptions = deepMerge(
      {
        ...(this.config.extra?.requestOptions as any),
      },
      { ...requestOptions, signal },
    );

    let fallbackNotice = '';
    const webSearch = this.config.webSearch;
    const strategy = webSearch?.strategy ?? 'hybrid';
    const provider = webSearch?.provider ?? 'local';

    /**
     * 工具的运行时上下文：配置和地区在这里汇总，工具自己不碰全局状态。
     *
     * 地区同时喂给两个工具，但**不依赖联网搜索开关**：关掉搜索后高德照样要知道
     * 用户在哪个城市（`profile.location` 由配置层传进来）。
     */
    const toolCtx: ToolContext = {
      webSearch,
      amap: this.config.amap,
      market: this.config.market,
      homeDevice: this.config.homeDevice,
      miDevice: this._miDevice,
      location: webSearch?.location ?? '',
      onStart: onSearchStart,
      // 未注入就等于「不记录」：行为与引入记录之前完全一致
      ...(this._recordToolCall ? { recordToolCall: this._recordToolCall } : {}),
    };

    /**
     * 本次请求可用的工具（按 `registry.yaml` 的顺序）。
     *
     * 规则匹配、挂给模型的工具列表、按名执行都从这一份集合取——三处共用同一个
     * 判断，才不会出现「规则还命中着但配置已经关掉」或者「模型选得到、执行时
     * 找不到」这种半开状态。
     *
     * 流式**也要**挂工具：以前这里写 `params.stream ? [] : ...`，等于语音链路
     * （永远走流式）完全拿不到工具，只能靠规则层命中——而规则层正是那个「补到
     * 猴年马月也补不完」的东西。实测（pod 内直连供应商）流式与 tool_calls 同轮
     * 可用：不需要工具时首字 168ms 就是答案，需要工具时流里先出现 tool_calls。
     */
    const availableTools = getAvailableTools(toolCtx);
    const hasTools = availableTools.length > 0;
    /** 供应商自带的联网搜索只在 `web_search` 本次可用时才走 */
    const webSearchAvailable = availableTools.some((tool) => tool.name === 'web_search');

    /**
     * 规则层：本地正则命中就一定用这个工具。
     *
     * 实测模型会把「今天天气怎么样」判成不用搜，所以凡是关键词能覆盖的，不给
     * 模型否决的机会。例外是 `tools` 模式——那是「全交给模型」的语义，规则不参与。
     * `auto` 是「每次都要搜」，但**先看有没有明确的地点请求**：那类问法交给高德
     * 才有意义，多余地搜一遍网页既慢又答不对。
     */
    const ruleTool = (() => {
      if (!hasTools || strategy === 'tools') return undefined;
      const messages = params.messages as any[];

      if (strategy === 'auto') {
        // 清单顺序本来就保证更具体的工具先命中（地点查询排在搜索前面）
        const matched = matchToolByRule(messages, toolCtx);
        if (matched && matched.name !== 'web_search') return matched;
        // 其余情况沿用原语义：强制用可用的联网搜索
        return availableTools.find((tool) => tool.name === 'web_search') ?? matched;
      }

      return matchToolByRule(messages, toolCtx);
    })();
    const ruleHit = !!ruleTool;
    /**
     * 规则判定本身也是一段证据：它决定这次「是不是根本不用问模型」。
     *
     * 记的是**结论**而不是推理过程：命中了哪个工具（或「未命中，交给模型」）。
     * 未注入采集时这一句在 `_emitPrompt` 的出口就返回，没有额外开销。
     */
    this._emitPrompt({
      kind: 'rule',
      stage: 'rule',
      stream: Boolean(params.stream),
      content: ruleTool?.name ?? '',
      tools: ruleTool ? [ruleTool.name] : [],
    });

    // 规则没命中时才把决定权交给模型；`rule` 模式下不给模型这个机会。
    // `responses` 由服务商自己判断，不再叠一层工具探测——但那条只对**联网搜索可用**
    // 的部署成立：只开了高德时，没有供应商搜索可依赖，模型仍要能选高德。
    const modelDecides =
      hasTools &&
      !ruleHit &&
      !(webSearchAvailable && provider === 'responses') &&
      (strategy === 'tools' || strategy === 'hybrid');

    let requestParams: any = params;

    /**
     * 工具结局有三种，调用方必须分开处理：
     * - `injected`：拿到资料并拼进了提示词，继续走模型回答；
     * - `empty`：调了但没拿到可用内容，按原逻辑回退；
     * - `reply`：工具直接给出播报文本，**不再请求模型**。
     *
     * `text` 只在 `reply` 时有值。
     */
    type ToolRunResult =
      | { status: 'injected' }
      | { status: 'empty' }
      | { status: 'reply'; text: string };

    /**
     * 缓存读写的防御包装。
     *
     * `ToolCache` 的契约写着「实现不得抛错」，但那是别人写的实现（文件、远端）：
     * 磁盘满、序列化失败、网络抖一下都可能把异常漏到这里。缓存是**增强项**，
     * 它坏了最多是这次多请求一遍接口，绝不能让一轮正常问答变成 502。
     */
    const readCache = (key: string) => {
      try {
        return this._toolCache?.get(key);
      } catch (error) {
        log.warn('工具缓存读取失败，本次按未命中处理', {
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    };
    const writeCache = (key: string, value: string, ttlSeconds: number) => {
      try {
        this._toolCache?.set(key, value, ttlSeconds);
      } catch (error) {
        log.warn('工具缓存写入失败，本轮不缓存', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    const runTool = async (
      tool: AgentTool,
      args: Record<string, unknown>,
      reason: string,
    ): Promise<ToolRunResult> => {
      /**
       * 计时从进入这里开始：缓存命中、直接答复、注入资料、空结果、抛异常
       * 这五条出口都要记一次，耗时才可比。
       */
      const startedAt = Date.now();
      /**
       * 记一次调用。**永不抛错**：记录是增强项，写入方（SQLite）自己会吞异常，
       * 这里再包一层是因为实现是别人写的，而一次记录失败绝不能让一轮问答变成 502。
       *
       * `argsDigest` 取入参 JSON 的前 200 字符：留摘要，不留正文。凭据不会出现在
       * 这里——凭据在请求头里，且只能是环境变量引用。
       */
      const recordCall = (entry: {
        ok: boolean;
        cached?: boolean;
        error?: string;
        result?: { kind: 'context' | 'reply' | 'empty'; text?: string };
      }) => {
        const sink = toolCtx.recordToolCall;
        if (!sink) return;
        try {
          const digest = (() => {
            try {
              return JSON.stringify(args ?? {}).slice(0, 200);
            } catch {
              return '';
            }
          })();
          sink({
            tool: tool.name,
            trigger: reason,
            ok: entry.ok,
            cached: entry.cached === true,
            durationMs: Date.now() - startedAt,
            argsDigest: digest,
            // 完整入参与结果只给上下文采集用；`tool_calls` 表只认上面那份摘要，
            // 多给的字段它不看（design D3：归属由上下文表承担）。
            args,
            ...(entry.result ? { result: entry.result } : {}),
            ...(entry.error ? { error: entry.error.slice(0, 200) } : {}),
          });
        } catch (error) {
          log.warn('写入工具调用记录失败，本次不留痕（工具结果不受影响）', {
            tool: tool.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      };

      /**
       * 缓存键 = 工具名 + 归一化后的参数。
       *
       * 参数按键名排序再序列化：`{a:1,b:2}` 与 `{b:2,a:1}` 是同一次调用，
       * 不排序会各存一份、把命中率砍一半。
       */
      const cacheKey = (() => {
        if (!tool.cacheSeconds || !this._toolCache) return '';
        const normalized = Object.keys(args)
          .sort()
          .map((key) => [key, args[key]]);
        return `${tool.name}:${JSON.stringify(normalized)}`;
      })();

      if (cacheKey) {
        const hit = readCache(cacheKey);
        if (hit) {
          log.info('工具结果命中缓存，跳过外部请求', { tool: tool.name, reason });
          /**
           * 命中后要还原**结局类型**，不能一律当成参考资料。
           *
           * 「直接答复」那类是必须逐字播报的读数（行情、设备功率）：把它当资料
           * 注入提示词，模型就会用自己的话复述一遍数字——缓存反而制造了这条
           * 本该被禁止的路径。所以写缓存时带上 `k`，读回来按原结局返回。
           *
           * 早于本次改动写下的条目没有这个包装（纯文本），按参考资料处理：
           * 那是旧行为，不会让已有缓存变成错误答案。
           */
          const decoded = decodeCacheEntry(hit);
          if (decoded.kind === 'reply') {
            recordCall({ ok: true, cached: true, result: { kind: 'reply', text: decoded.text } });
            return { status: 'reply', text: decoded.text };
          }
          requestParams = {
            ...params,
            messages: injectContextText(params.messages as any[], decoded.text) as any,
          };
          recordCall({
            ok: true,
            cached: true,
            result: { kind: 'context', text: decoded.text },
          });
          return { status: 'injected' };
        }
      }

      /**
       * 工具抛异常也要留痕，然后把原错误重新抛出去——行为与改动前完全一致，
       * 上层那条 catch 继续负责回落普通回答。
       */
      let outcome: Awaited<ReturnType<AgentTool['run']>>;
      try {
        outcome = await tool.run(args, toolCtx);
      } catch (error) {
        recordCall({
          ok: false,
          result: { kind: 'empty' },
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }

      // 直接答复：缺位置、查无结果、服务不可用。这类话不能交给模型，
      // 它会把「没找到」说成「附近有三家药店」。
      if (isToolReply(outcome)) {
        log.info('工具直接给出答复，跳过模型', {
          tool: tool.name,
          reason,
          replyReason: outcome.reason,
          ...outcome.summary,
        });
        // 只缓存「查到了」的直接答复。`unavailable`（数据源挂了）与 `no_matches`
        // （这次没匹配上）都不写：一次抖动会让错误答案留满整个 TTL，
        // 而 `clarify` 是追问用户，缓存它只会让追问重复出现。
        if (cacheKey && outcome.reason === 'result') {
          writeCache(cacheKey, encodeCacheEntry('reply', outcome.text), tool.cacheSeconds!);
        }
        /**
         * 直接答复的成败要看 `reason`：`result` 是查到了并逐字播报（成功）；
         * `unavailable` / `no_matches` / `clarify` 都是「这一轮没拿到可用资料」，
         * 记成失败才能让人在记录里一眼看出「为什么这句话没被工具答上来」。
         */
        const delivered = outcome.reason === 'result';
        recordCall({
          ok: delivered,
          result: { kind: 'reply', text: outcome.text },
          ...(delivered ? {} : { error: `直接答复：${outcome.reason}` }),
        });
        return { status: 'reply', text: outcome.text };
      }

      if (!outcome?.context) {
        log.info('工具没有返回可用结果，改用普通回答', { tool: tool.name, reason, provider });
        recordCall({ ok: false, error: '没有返回可用内容', result: { kind: 'empty' } });
        return { status: 'empty' };
      }

      if (cacheKey) {
        writeCache(cacheKey, encodeCacheEntry('context', outcome.context), tool.cacheSeconds!);
      }
      log.info('已注入工具结果', { tool: tool.name, reason, ...outcome.summary });
      recordCall({ ok: true, result: { kind: 'context', text: outcome.context } });
      requestParams = {
        ...params,
        messages: injectContextText(params.messages as any[], outcome.context) as any,
      };
      return { status: 'injected' };
    };

    /** 直接答复的分支共用收尾：清理请求状态，原样返回播报文本 */
    const finishWithReply = (text: string) => {
      log.llm('LLM 输出', { content: text, stage: '工具直接答复' });
      if (requestId) delete this._abortCallbacks[requestId];
      return text;
    };

    /**
     * 同轮流式请求：一次往返里既拿正文也拿工具调用。
     *
     * 为什么能同轮（而不是「先探测一轮、再正式一轮」）：pod 内直连线上供应商实测，
     * 流式响应里 `tool_calls` 与正文可以同轮出现——不需要工具时首个 delta 就是正文
     * （首字 168ms），需要工具时先吐 `tool_calls` 且正文为空。所以判定成本等于首字
     * 延迟本身，不必为「要不要搜」单跑一次往返。
     *
     * 逐字放行（`options.emit`）是有前提的：一旦已经播出去半句，就不能再改走工具
     * 路径，否则同一句话会说两遍。实测工具路径的正文恒为空，所以这条前提成立；
     * 万一确实出现了「先说后调」，调用方按已播报内容收尾并告警。
     */
    const streamOnce = async (
      payload: any,
      options: { tools?: boolean; emit?: boolean; forceTool?: string; stage?: string },
    ) => {
      // `forceTool` 用来保住 `strategy: auto` 的语义（「每次都搜」）：流式下不再由
      // 规则代劳，就显式点名要哪个工具，否则这条策略会被悄悄降级成「模型自己看着办」。
      const toolChoice = options.forceTool
        ? { type: 'function', function: { name: options.forceTool } }
        : 'auto';
      const sent = options.tools
        ? { ...payload, tools: describeTools(toolCtx), tool_choice: toolChoice }
        : payload;
      /**
       * 采集点就在 `create()` 这一行：`sent` 是逐字发出去的请求体，
       * 工具注入与 system 提示词都在里面（design D1）。
       */
      this._emitPrompt({
        kind: 'input',
        stage: options.stage ?? 'stream-first',
        model: sent?.model,
        stream: true,
        tools: availableTools.map((tool) => tool.name),
        messages: sent?.messages as unknown[],
        request: sent as Record<string, unknown>,
      });
      const res = await this._client!.chat.completions.create(sent, mergedRequestOptions);

      let text = '';
      let emitted = false;
      let finishReason = '';
      const toolCalls: any[] = [];

      for await (const chunk of (res ?? []) as any) {
        if (signal?.aborted) break;
        // 绝大多数供应商把增量放在 `delta` 里；少数在流模式下仍回 `message`，
        // 那种把整段当一段增量处理即可，不必分叉成第二条解析路径。
        const choice = chunk?.choices?.[0];
        // 结束原因只在最后一个 chunk 上出现一次：边读边记，不要覆盖成后来的空串
        if (choice?.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice?.delta ?? choice?.message;
        if (!delta) continue;

        // 工具调用是分片到达的：id 只来一次，name 和 arguments 靠拼接。
        if (Array.isArray(delta.tool_calls)) {
          for (const partial of delta.tool_calls) {
            const index = typeof partial?.index === 'number' ? partial.index : 0;
            toolCalls[index] ??= {
              id: '',
              type: 'function',
              function: { name: '', arguments: '' },
            };
            const slot = toolCalls[index];
            if (partial?.id) slot.id = partial.id;
            if (partial?.function?.name) slot.function.name += partial.function.name;
            if (partial?.function?.arguments) {
              slot.function.arguments += partial.function.arguments;
            }
          }
        }

        const piece = typeof delta.content === 'string' ? delta.content : '';
        // 已经确定这一轮是工具调用：正文不可信（模型在没资料的情况下编），丢掉。
        if (!piece || toolCalls.length > 0) continue;

        text += piece;
        if (options.emit && onStream) {
          emitted = true;
          onStream(piece);
        }
      }

      const calls = toolCalls.filter(Boolean);
      /**
       * 工具轮没有正文（模型只吐 `tool_calls`），把它记成一句话。
       *
       * 留空的话页面上「模型输出」会是一段空白，读起来像「模型没答」——
       * 而真相是它选择了调工具。直接由函数名拼一句，不伪造任何正文。
       */
      this._emitPrompt({
        kind: 'output',
        stage: options.stage ?? 'stream-first',
        stream: true,
        content:
          text ||
          (calls.length
            ? `（要求调用工具：${calls.map((item) => item.function.name).join('、')}）`
            : ''),
        ...(calls.length
          ? {
              toolCalls: calls.map((item) => ({
                name: String(item.function.name ?? ''),
                arguments: String(item.function.arguments ?? ''),
              })),
            }
          : {}),
        ...(finishReason ? { finishReason } : {}),
      });

      return { text, toolCalls: calls, emitted };
    };

    // `responses` 由服务商自己做判断和搜索，一次调用就够。
    // 只在规则命中、或显式要求模型主导（`tools`）时使用：`hybrid` 未命中时
    // 保持「稳定知识直接回答」的语义，不为了联网多付一次调用。
    //
    // 流式不走这条：它返回的是一整段文本，没法边生成边播；流式交给下面的
    // 同轮工具调用处理，供应商侧搜索对语音链路没有额外价值。
    const useResponses =
      !params.stream &&
      webSearchAvailable &&
      provider === 'responses' &&
      // 读数为数值事实的工具不受供应商搜索接管：它自己就能给出确切答案
      !ruleTool?.forceOnRule &&
      (ruleHit || strategy === 'tools');

    if (useResponses) {
      try {
        // 供应商侧搜索：请求体是 `input` 而不是 `messages`，但形状同为消息数组，
        // 采集侧按同一种结构存，页面上读起来与本地调用一致。
        const responsesBody = {
          model: params.model,
          input: params.messages,
          tools: [{ type: 'web_search' }],
          tool_choice: 'auto',
        };
        this._emitPrompt({
          kind: 'input',
          stage: 'responses',
          model: params.model,
          stream: false,
          tools: ['web_search'],
          messages: params.messages as unknown[],
          request: responsesBody as Record<string, unknown>,
        });
        const response = await this._client!.responses.create(
          {
            model: params.model!,
            input: params.messages as any,
            tools: [{ type: 'web_search' }],
            tool_choice: 'auto',
          } as any,
          mergedRequestOptions,
        );
        const result = parseWebSearchResponse(response);
        if (!result.text) {
          throw new Error('Responses API 未返回可播放的文字');
        }
        this._emitPrompt({
          kind: 'output',
          stage: 'responses',
          stream: false,
          content: result.text,
        });
        if (result.searched) {
          if (result.sources.length > 0) {
            log.info('联网来源', {
              provider,
              sources: result.sources.map((source) => `${source.title}: ${source.url}`),
            });
          } else {
            log.info('已使用联网搜索', { provider });
          }
        }
        if (requestId) {
          delete this._abortCallbacks[requestId];
        }
        return result.text;
      } catch (error) {
        if (signal?.aborted) {
          if (requestId) {
            delete this._abortCallbacks[requestId];
          }
          return '';
        }
        const message = error instanceof Error ? error.message : String(error);
        log.error('联网搜索异常，将使用普通模型回答', { error: message });
        fallbackNotice = webSearch?.fallbackNotice ?? '';
      }
    } else if (
      provider !== 'responses' &&
      ruleTool &&
      (!params.stream || strategy === 'rule' || ruleTool.forceOnRule)
    ) {
      /**
       * 规则强制：先拿到资料，注入提示词再回答，任何 chat-only 模型都能联网。
       *
       * 流式默认**不走**这条：规则命中就强制取数，正是「帮我翻译，明天天气怎么样」
       * 被劫持成天气搜索的原因——关键词只看到「天气」，看不到这是个翻译任务。
       * 语音链路交给下面的同轮流式判定，由模型结合整句语义决定；规则退到非流式
       * 路径和显式 `strategy: rule` 上做兜底。
       *
       * 例外是声明了 `forceOnRule` 的工具（设备读数）：它的答案是一个**数值**，
       * 交给模型决定「这次查不查」等于允许它凭常识编一个功率出来。这类工具在
       * 流式下也要直接执行，代价是绕过了上面那条语义兜底——但它本就只接管
       * 「问家里设备读数」这一种明确问法。
       */
      try {
        const args = ruleTool.ruleArgs?.(params.messages as any[], toolCtx) ?? {};
        const result = await runTool(ruleTool, args, '规则命中');
        // 工具要用户补位置、或地图服务这次不可用：直接播报，不再问模型。
        if (result.status === 'reply') return finishWithReply(result.text);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error('工具执行异常，将使用普通模型回答', { tool: ruleTool.name, error: message });
        fallbackNotice = webSearch?.fallbackNotice ?? '';
      }
    } else if (params.stream && hasTools && strategy !== 'rule') {
      /**
       * 流式同轮工具调用：语音链路走的就是这条。
       *
       * 一次请求里让模型自己决定调不调工具——
       * - 不调：流里的正文边到边播，判定成本等于首字延迟（实测 168ms）；
       * - 调：流里先出 `tool_calls`、正文为空，执行工具拿到资料后**第二轮**再流式生成。
       *
       * 这条分支替代了原来的「先非流式探测一轮、再正式一轮」：旧写法在流式下
       * 甚至会读不到 `choices`（返回的是异步迭代器），所以以前流式干脆不挂工具。
       */
      try {
        // `auto` 的语义是「每次都要搜」，流式下没有规则代劳，就点名要联网搜索；
        // 其余策略一律 `auto`，由模型判断。
        const forceTool = strategy === 'auto' && webSearchAvailable ? 'web_search' : undefined;
        const first = await streamOnce(params, {
          tools: true,
          emit: true,
          forceTool,
          stage: 'stream-first',
        });

        if (first.toolCalls.length === 0) {
          log.info('模型判定无需工具，首轮流式内容即答案', { provider });
          log.llm('LLM 输出', { content: first.text || '(空)', stage: '同轮流式' });
          // 有正文就直接收工；空正文（供应商偶发）往下走一次普通生成，
          // 不要把一个空回答交给播报链路。
          if (first.text) {
            if (requestId) delete this._abortCallbacks[requestId];
            return first.text;
          }
        }

        // 已经播出去半句就不能再改走工具，否则同一句话会念两遍。
        // 实测工具路径的正文恒为空，所以这条只是保险。
        if (first.toolCalls.length > 0 && first.emitted) {
          log.warn('模型先输出正文又要求调用工具，按已播内容收尾', {
            tool: first.toolCalls[0]?.function?.name,
            provider,
          });
          if (requestId) delete this._abortCallbacks[requestId];
          return first.text;
        }

        const call = first.toolCalls[0];
        if (call) {
          const calledName = String(call?.function?.name ?? '');
          // 和探测路径同一条规矩：只执行**本次可用**集合里的工具
          const tool = findTool(calledName, toolCtx);
          if (!tool) {
            log.info('模型返回的工具不在本次可用清单内，改为直接生成回答', {
              calledName,
              available: availableTools.map((item) => item.name),
              provider,
            });
          } else {
            const parsedArgs = tool.parseArgs?.(String(call?.function?.arguments ?? ''));
            const args = parsedArgs ?? tool.ruleArgs?.(params.messages as any[], toolCtx) ?? {};
            const result = await runTool(tool, args, '模型判定需要');
            // 追问位置、查无结果这类确定性答复优先，不问模型
            if (result.status === 'reply') return finishWithReply(result.text);
          }
        }
      } catch (error) {
        if (signal?.aborted) {
          if (requestId) delete this._abortCallbacks[requestId];
          return '';
        }
        // 这一层只是「问模型要不要工具」。它失败说明不了工具不可用，
        // 安静回落到普通流式回答。
        const message = error instanceof Error ? error.message : String(error);
        log.error('流式工具判定失败，改为直接生成回答', { error: message });
      }
    } else if (modelDecides) {
      // 模型兜底：同轮挂工具由模型自己决定。实测不搜索的请求几乎不增加延迟
      // （平均 1011ms vs 997ms），只有确实要搜的才多跑一轮。
      try {
        const probeBody = { ...params, tools: describeTools(toolCtx), tool_choice: 'auto' } as any;
        this._emitPrompt({
          kind: 'input',
          stage: 'probe',
          model: probeBody?.model,
          stream: false,
          tools: availableTools.map((item) => item.name),
          messages: probeBody?.messages as unknown[],
          request: probeBody as Record<string, unknown>,
        });
        const probe = await this._client!.chat.completions.create(probeBody, mergedRequestOptions);
        const probeChoice = (probe as any)?.choices?.[0];
        const probeMessage = probeChoice?.message;
        const toolCalls: any[] = probeMessage?.tool_calls ?? [];
        this._emitPrompt({
          kind: 'output',
          stage: 'probe',
          stream: false,
          content:
            String(probeMessage?.content ?? '') ||
            (toolCalls.length
              ? `（要求调用工具：${toolCalls.map((item) => item?.function?.name).join('、')}）`
              : ''),
          ...(toolCalls.length
            ? {
                toolCalls: toolCalls.map((item) => ({
                  name: String(item?.function?.name ?? ''),
                  arguments: String(item?.function?.arguments ?? ''),
                })),
              }
            : {}),
          // `finish_reason` 在 choice 上，不在 message 上：读错位置就永远记不到结束原因
          ...(probeChoice?.finish_reason
            ? { finishReason: String(probeChoice.finish_reason) }
            : {}),
        });

        if (toolCalls.length === 0) {
          // 模型判断不需要搜索，这一轮的回答就是最终结果，不再发起第二次调用。
          log.llm('LLM 输入', {
            model: params?.model,
            stage: '首轮工具探测',
            messages: formatMessagesForLog(params?.messages ?? []),
          });
          log.info('模型判定无需联网，直接采用首轮回答', { provider });
          log.llm('LLM 输出', { content: probeMessage?.content || '(空)' });
          if (requestId) delete this._abortCallbacks[requestId];
          return probeMessage?.content ?? '';
        }

        // 模型自己选了工具：按名字反查实现，参数用它的；解析不出来就回落到用户原话。
        const call = toolCalls[0];
        const calledName = String(call?.function?.name ?? '');
        // 只在**本次可用**的集合里反查：模型返回一个不在清单里（或已被配置关掉）的名字时，
        // 不执行任何工具，直接走普通回答。以前这里默认回落到 web_search，
        // 结果「关掉搜索」也能被模型绕过去。
        const tool = findTool(calledName, toolCtx);
        if (!tool) {
          log.info('模型返回的工具不在本次可用清单内，改用普通回答', {
            calledName,
            available: availableTools.map((item) => item.name),
            provider,
          });
          const fallbackText = String(probeMessage?.content ?? '').trim();
          if (fallbackText) {
            log.llm('LLM 输出', { content: fallbackText });
            if (requestId) delete this._abortCallbacks[requestId];
            return fallbackText;
          }
        } else {
          const parsedArgs = tool.parseArgs?.(String(call?.function?.arguments ?? ''));
          const args = parsedArgs ?? tool.ruleArgs?.(params.messages as any[], toolCtx) ?? {};
          const result = await runTool(tool, args, '模型判定需要');
          // 直接答复优先于首轮回答：模型那一轮说的话（可能已经在编地点）不能用。
          if (result.status === 'reply') return finishWithReply(result.text);
          if (result.status === 'empty') {
            // 没搜到东西时，第一轮模型已经给过回答就直接用它，别再跑一次一模一样的调用。
            const fallbackText = String(probeMessage?.content ?? '').trim();
            if (fallbackText) {
              log.info('工具没有返回结果，沿用模型第一轮回答', { tool: tool.name, provider });
              log.llm('LLM 输出', { content: fallbackText });
              if (requestId) delete this._abortCallbacks[requestId];
              return fallbackText;
            }
            log.info('模型判定需要调用工具，但工具没有返回结果，改用普通回答', { provider });
          }
        }
      } catch (error) {
        if (signal?.aborted) {
          if (requestId) delete this._abortCallbacks[requestId];
          return '';
        }
        // 这一层只是「问模型要不要搜」。它失败说明不了联网不可用，
        // 所以不加「内容可能不是最新」的提示，安静回落到普通回答。
        const message = error instanceof Error ? error.message : String(error);
        log.error('工具判定失败，直接使用普通回答', { error: message });
      }
    }

    // 把真正发给模型的完整输入打印出来：这是核对「搜索结果有没有进到提示词」
    // 以及「模型看到了什么」的唯一可靠依据，日志里必须有。
    log.llm('LLM 输入', {
      model: requestParams?.model,
      stream: Boolean(params.stream),
      messages: formatMessagesForLog(requestParams?.messages ?? []),
    });
    // 与上面那行日志同一次调用：日志给排障的人看，这里给控制台看。
    this._emitPrompt({
      kind: 'input',
      stage: 'final',
      model: requestParams?.model,
      stream: Boolean(params.stream),
      tools: availableTools.map((item) => item.name),
      messages: requestParams?.messages as unknown[],
      request: requestParams as Record<string, unknown>,
    });

    const res = await this._client!.chat.completions.create(
      requestParams,
      mergedRequestOptions,
    ).catch(async (e) => {
      const message = e instanceof Error ? e.message : String(e);
      log.error('LLM 响应异常', { error: message });
      await onError?.(e);
      return null;
    });

    let result = '';
    // 流式下 `finish_reason` 只出现在最后一个 chunk 上；非流式直接在 choice 上
    let finalFinishReason = '';

    if (params.stream) {
      for await (const chunk of (res ?? []) as any) {
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason) finalFinishReason = String(choice.finish_reason);
        const text = choice?.delta?.content || '';
        const aborted = requestId && !Object.keys(this._abortCallbacks).includes(requestId);
        if (aborted) {
          result = '';
          break;
        }
        if (text) {
          result += text;
          onStream?.(text);
        }
      }
    } else {
      result = res?.choices?.[0]?.message?.content ?? '';
      if (fallbackNotice && result) {
        result = `${fallbackNotice}${result}`;
      }
    }

    if (requestId) {
      delete this._abortCallbacks[requestId];
    }

    log.llm('LLM 输出', { content: result || '(空)' });
    const finalMessage = (res as any)?.choices?.[0]?.message;
    const finalCalls: any[] = finalMessage?.tool_calls ?? [];
    this._emitPrompt({
      kind: 'output',
      stage: 'final',
      stream: Boolean(params.stream),
      content: result,
      ...(finalCalls.length
        ? {
            toolCalls: finalCalls.map((item) => ({
              name: String(item?.function?.name ?? ''),
              arguments: String(item?.function?.arguments ?? ''),
            })),
          }
        : {}),
      ...(() => {
        const reason = finalFinishReason || (res as any)?.choices?.[0]?.finish_reason;
        return reason ? { finishReason: String(reason) } : {};
      })(),
    });

    return result;
  }
}

export const OpenAI = new _OpenAI();
