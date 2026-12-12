import { createHash } from 'node:crypto';

import { playStream } from '@mi-gpt/engine/playback';
import { type MiGPTConfig, MiService } from '@mi-gpt/next';
import { OpenAI, detectDeviceQuery } from '@mi-gpt/openai';
import type { PromptRecord, ToolCallRecord } from '@mi-gpt/openai/tools/types';
import type { LogSettings } from '@mi-gpt/utils/log';

import { normalizeBasePath } from './base-path.js';
import { type ComposedMemoryPort, createMemoryPort } from './memory/port.js';
import {
  type HistoryRetention,
  historyRetentionDays,
  kDefaultHistoryRetention,
  normalizeHistoryRetention,
} from './memory/retention.js';
import { createToolResultCache } from './memory/toolcache.js';
import type { RequestCapture } from './requests-context.js';
import { type SecretSource, getSecretResolver } from './settings/secrets.js';
import { currentTraceId, runWithTrace } from './trace.js';

/**
 * 判断小爱这次的回答是不是「答不上来」的兜底话术。
 *
 * 命中说明小爱没答上，应该交给外接大模型接管；没命中说明小爱自己能答，
 * 保留原生回答，不打断、不浪费模型调用。
 */
export function isXiaoAIAnswerFailure(text: string) {
  return /(?:我(?:还|暂时|暂不|也)?(?:不知道|不知道咋说|不太清楚|不支持|不会|回答不上)|不太清楚|无法(?:回答|理解|获取|处理)|没法回答|回答不了|没听懂|不明白.{0,8}(?:说|意思)|换个问题|我还在学习|(?:你|我).{0,4}(?:问住|难住)了|被难住了(?:诶|呢|呀|哦)?|暂不支持(?:该|此)?功能|不知道咋说|还.{0,4}(?:支持.{0,6}功能|学习)|不如换.{0,6}(?:方式|问题|说)|超出.{0,6}(?:能力|范围)|(?:没有|无法)找到.{0,8}(?:答案|结果|内容)|(?:暂时|还)回答不)/i.test(
    text,
  );
}

/**
 * 配置来源，三层，优先级从高到低：
 *
 * 1. 环境变量 —— 仍然压过一切，是**逃生口**：库文件坏了、页面进不去时改环境变量
 *    重启就能把服务拉回来；
 * 2. 设置库 `/data/settings.db` 的 `config` 表（设置页写入）；
 * 3. 本文件的默认值。
 *
 * 运行期不再从任何文件读取：这一层在 `move-config-into-settings-store` 里整体删除。
 * 默认值仍然全部写在下面 `reader.*` 的第三个参数上，页面回退与降级取的是同一份。
 *
 * 密钥不在这三层里：它们走 `SecretResolver`（环境变量 > `settings.db` 的 `secrets`
 * 表）。与配置同库不同表，所以备份一个文件就够，代价是配置也要按密钥对待。
 */

/** 环境变量名（空字符串表示这一项不允许用环境变量覆盖） */
const kEnv = {
  port: 'PORT',
  apiToken: 'API_TOKEN',
  basePath: 'BASE_PATH',
  logLevel: 'LOG_LEVEL',
  logFormat: 'LOG_FORMAT',
  logMaxField: 'LOG_MAX_FIELD',
  logLlmDump: 'LOG_LLM_DUMP',
  openaiModel: 'OPENAI_MODEL',
  openaiTimeout: 'OPENAI_TIMEOUT_MS',
  location: 'LOCATION',
  webSearchEnabled: 'WEB_SEARCH_ENABLED',
  webSearchStrategy: 'WEB_SEARCH_STRATEGY',
  webSearchProvider: 'WEB_SEARCH_PROVIDER',
  webSearchNotice: 'WEB_SEARCH_NOTICE',
  webSearchEndpoint: 'WEB_SEARCH_ENDPOINT',
  webSearchLimit: 'WEB_SEARCH_LIMIT',
  webSearchTimeout: 'WEB_SEARCH_TIMEOUT_MS',
  exaLimit: 'EXA_LIMIT',
  exaTimeout: 'EXA_TIMEOUT_MS',
  exaMaxChars: 'EXA_MAX_CHARS',
  amapEnabled: 'AMAP_ENABLED',
  amapApiKey: 'AMAP_API_KEY',
  amapDeviceLocation: 'AMAP_DEVICE_LOCATION',
  amapTimeout: 'AMAP_TIMEOUT_MS',
  amapMaxResults: 'AMAP_MAX_RESULTS',
  amapRadius: 'AMAP_RADIUS',
  amapNotice: 'AMAP_NOTICE',
  amapWeatherNotice: 'AMAP_WEATHER_NOTICE',
  marketEnabled: 'MARKET_ENABLED',
  marketQuoteEndpoint: 'MARKET_QUOTE_ENDPOINT',
  marketSuggestEndpoint: 'MARKET_SUGGEST_ENDPOINT',
  marketReferer: 'MARKET_REFERER',
  marketTimeout: 'MARKET_TIMEOUT_MS',
  homeDeviceEnabled: 'HOME_DEVICE_ENABLED',
  homeDeviceMaxDevices: 'HOME_DEVICE_MAX_DEVICES',
  homeDeviceQueryTimeout: 'HOME_DEVICE_QUERY_TIMEOUT_MS',
  homeDeviceSpecTimeout: 'HOME_DEVICE_SPEC_TIMEOUT_MS',
  devicesEnabled: 'DEVICES_ENABLED',
  devicesMinInterval: 'DEVICES_MIN_INTERVAL_SECONDS',
  historyMaxLength: 'HISTORY_MAX_LENGTH',
  memoryEnabled: 'MEMORY_ENABLED',
  memoryDir: 'MEMORY_DIR',
  memoryTtl: 'MEMORY_TTL_SECONDS',
  memoryMaxTurns: 'MEMORY_MAX_TURNS',
  memoryEpisodeEnabled: 'MEMORY_EPISODE_ENABLED',
  memoryHistoryRetention: 'MEMORY_HISTORY_RETENTION_DAYS',
  memoryEpisodeMax: 'MEMORY_EPISODE_MAX',
  memoryEpisodeBudget: 'MEMORY_EPISODE_BUDGET',
  memoryFactsEnabled: 'MEMORY_FACTS_ENABLED',
  memoryFactsMax: 'MEMORY_FACTS_MAX',
  memoryFactsMinConfidence: 'MEMORY_FACTS_MIN_CONFIDENCE',
  memoryBudgetFacts: 'MEMORY_BUDGET_FACTS',
  memoryBudgetTotal: 'MEMORY_BUDGET_TOTAL',
  memoryDistillEnabled: 'MEMORY_DISTILL_ENABLED',
  memoryDistillSilence: 'MEMORY_DISTILL_SILENCE_SECONDS',
  memoryDistillBudget: 'MEMORY_DISTILL_DAILY_BUDGET',
  memoryDistillMaxTurns: 'MEMORY_DISTILL_MAX_TURNS',
  memoryDistillMinConfidence: 'MEMORY_DISTILL_MIN_CONFIDENCE',
  memoryDistillModel: 'MEMORY_DISTILL_MODEL',
  authCookieDays: 'AUTH_COOKIE_DAYS',
  memoryCacheEnabled: 'TOOL_CACHE_ENABLED',
  toolsRecordsEnabled: 'TOOLS_RECORDS_ENABLED',
  toolsRecordsMaxRows: 'TOOLS_RECORDS_MAX_ROWS',
  requestsRecordsEnabled: 'REQUESTS_RECORDS_ENABLED',
  requestsRecordsMaxRows: 'REQUESTS_MAX_ROWS',
  requestsContextEnabled: 'REQUESTS_CONTEXT_ENABLED',
  requestsContextMaxTraces: 'REQUESTS_CONTEXT_MAX_TRACES',
  requestsContextMaxChars: 'REQUESTS_CONTEXT_MAX_CHARS',
  maxReplyLength: 'MAX_REPLY_LENGTH',
  minReplyLength: 'MIN_REPLY_LENGTH',
  streamPlayback: 'STREAM_PLAYBACK',
  playbackTimeout: 'STREAM_PLAYBACK_TIMEOUT_MS',
  heartbeat: 'SPEAKER_HEARTBEAT_MS',
} as const;

function env(name: string): string | undefined {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

/** 环境变量里的布尔值认这些写法；其余取值算写错，回落到调用方给的默认值 */
const kEnvTrue = ['1', 'true', 'yes', 'on'];
const kEnvFalse = ['0', 'false', 'no', 'off'];

function envBool(name: string, fallback: boolean, invalid?: (message: string) => void) {
  const v = env(name);
  if (v === undefined) return fallback;
  const lower = v.toLowerCase();
  if (kEnvTrue.includes(lower)) return true;
  if (kEnvFalse.includes(lower)) return false;
  // 以前这里把任何非真值都当成 false：`STREAM_PLAYBACK=maybe` 会静默变成
  // 「关掉」，用户以为没生效却找不到原因。写错就该回落默认并留痕。
  invalid?.(`${name} 应为 true/false（或 1/0、yes/no、on/off），实际是 ${JSON.stringify(v)}`);
  return fallback;
}

/**
 * 配置的装载状态。
 *
 * `error` 只用来告诉用户「存储里有东西读不出来」，不阻止启动：服务照常用默认值
 * 跑起来、/health 里能看到问题，比反复崩重启好排查。
 */
export interface ConfigFileState {
  /** 配置存在哪；不再有文件路径，保留字段是为了页面与 `/health` 有统一的形状 */
  path?: string;
  loaded: boolean;
  error?: string;
  /**
   * 只用于提示：持久卷上还躺着旧版本的 `/data/app.yaml`。
   *
   * 本版本绝不读它；记下来只是为了让「升级后配置静默失效」变成一条看得见的告警
   * ——否则用户只会看到页面上一片默认值，不知道旧文件已经不起作用了。
   */
  legacyFile?: string;
}

/**
 * 请求记录的保留条数硬上限。
 *
 * 5000 条约 1.5 MB。上限存在的理由是**没有上限本身是个故障**：这个表每次提问写一行，
 * 量级随时间线性增长，写满持久卷时最先坏的是记忆库——而记忆库坏了是「失忆」，
 * 比「少了几条请求记录」严重得多。
 */
const kRequestsMaxRowsCap = 5000;

/**
 * 把保留条数钳到硬上限，并把钳制**如实记进 invalid**。
 *
 * 静默改小同样不可接受：用户写 1000000 是希望留得久，被悄悄改成 2000 之后他会以为
 * 记录丢了。所以钳制的行为是「按上限生效 + 在 `/health` 说明」。
 */
const kContextMaxTracesCap = 200;
const kContextMaxCharsCap = 100000;

function clampContextMaxTraces(value: number, reader: { invalid: string[] }): number {
  if (value <= kContextMaxTracesCap) return value;
  reader.invalid.push(
    `requests.context.maxTraces 不能超过 ${kContextMaxTracesCap}，实际是 ${value}，已按 ${kContextMaxTracesCap} 生效`,
  );
  return kContextMaxTracesCap;
}

function clampContextMaxChars(value: number, reader: { invalid: string[] }): number {
  if (value <= kContextMaxCharsCap) return value;
  reader.invalid.push(
    `requests.context.maxChars 不能超过 ${kContextMaxCharsCap}，实际是 ${value}，已按 ${kContextMaxCharsCap} 生效`,
  );
  return kContextMaxCharsCap;
}

function clampRequestsMaxRows(value: number, reader: { invalid: string[] }): number {
  if (value <= kRequestsMaxRowsCap) return value;
  reader.invalid.push(
    `requests.records.maxRows 不能超过 ${kRequestsMaxRowsCap}，实际是 ${value}，已按 ${kRequestsMaxRowsCap} 生效`,
  );
  return kRequestsMaxRowsCap;
}

/**
 * 按点分路径读设置库里的覆盖值，同时把类型/取值不对的项记进 `invalid`。
 *
 * 用显式读取而不是「深合并整个对象」，是为了每个字段都有类型校验和明确的环境
 * 变量覆盖点；库里没有的键就取默认值，未知键被忽略。
 */
function createReader(overrides: ReadonlyMap<string, unknown>) {
  const invalid: string[] = [];

  const at = (path: string): unknown => overrides.get(path);

  const fail = (label: string, expected: string, actual: unknown) => {
    invalid.push(`${label} 应为${expected}，实际是 ${JSON.stringify(actual)}`);
  };

  const reader = {
    invalid,

    /** 环境变量优先，其次设置库里的覆盖值，最后默认值 */
    string(envName: string, path: string, fallback: string): string {
      const fromEnv = envName ? env(envName) : undefined;
      if (fromEnv !== undefined) return fromEnv;
      const value = at(path);
      if (value === undefined) return fallback;
      if (typeof value !== 'string') {
        fail(path, '字符串', value);
        return fallback;
      }
      return value;
    },

    /**
     * 允许空字符串的字符串：提示语为空表示「不播报」，和「没配置」是两件事，
     * 所以不能像别的字段那样把空串当未设置。
     */
    stringAllowEmpty(envName: string, path: string, fallback: string): string {
      const raw = envName ? process.env[envName] : undefined;
      if (raw !== undefined) return raw.trim();
      const value = at(path);
      if (value === undefined) return fallback;
      if (typeof value !== 'string') {
        fail(path, '字符串', value);
        return fallback;
      }
      return value.trim();
    },

    number(envName: string, path: string, fallback: number, min?: number): number {
      const check = (value: number, label: string): number | undefined => {
        if (!Number.isFinite(value)) {
          fail(label, '数字', value);
          return undefined;
        }
        if (min !== undefined && value < min) {
          fail(label, `不小于 ${min} 的数字`, value);
          return undefined;
        }
        return value;
      };

      const fromEnv = envName ? env(envName) : undefined;
      if (fromEnv !== undefined) {
        const parsed = Number(fromEnv);
        const ok = check(parsed, envName);
        return ok ?? fallback;
      }
      const value = at(path);
      if (value === undefined) return fallback;
      if (typeof value !== 'number') {
        fail(path, '数字', value);
        return fallback;
      }
      const ok = check(value, path);
      return ok ?? fallback;
    },

    boolean(envName: string, path: string, fallback: boolean): boolean {
      if (envName && env(envName) !== undefined) {
        return envBool(envName, fallback, (message) => invalid.push(message));
      }
      const value = at(path);
      if (value === undefined) return fallback;
      if (typeof value !== 'boolean') {
        fail(path, '布尔值 true/false', value);
        return fallback;
      }
      return value;
    },

    stringArray(envName: string, path: string, fallback: string[]): string[] {
      const fromEnv = envName ? env(envName) : undefined;
      if (fromEnv !== undefined) return fromEnv.split(',').map((item) => item.trim());
      const value = at(path);
      if (value === undefined) return fallback;
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        fail(path, '字符串数组', value);
        return fallback;
      }
      return value as string[];
    },

    /** 只接受枚举里的值；写错时保留默认并记录下来 */
    oneOf<T extends string>(envName: string, path: string, allowed: readonly T[], fallback: T): T {
      const raw = reader.string(envName, path, fallback);
      const value = raw.toLowerCase();
      if ((allowed as readonly string[]).includes(value)) return value as T;
      fail(path, `以下之一 ${allowed.join(' / ')}`, raw);
      return fallback;
    },

    /**
     * 历史保留期：库里/环境变量里可写 `7d`、`30`、`forever`（见 `memory/retention.ts`）。
     *
     * 与 `oneOf` 分开是因为它要接受两种写法（token 与纯天数），而 `oneOf` 的
     * 比对是逐字相等。认不出来时回落默认并记入 `invalid`：选「永久」却静默
     * 按 7 天跑，是这里最不该发生的失败。
     */
    retention(envName: string, path: string, fallback: HistoryRetention): HistoryRetention {
      const fromEnv = envName ? env(envName) : undefined;
      const stored = at(path);
      // 库里手写成 `90`（数字）也认：YAML 里不加引号就是数字，不值得因此回落默认
      const raw =
        fromEnv ??
        (typeof stored === 'string'
          ? stored
          : typeof stored === 'number' && Number.isFinite(stored)
            ? String(stored)
            : undefined);
      if (raw === undefined) return fallback;
      const token = normalizeHistoryRetention(raw);
      if (token === undefined) {
        fail(path, '7d / 30d / 60d / 90d / 180d / 365d / 730d / forever（或天数 / 0）', raw);
        return fallback;
      }
      return token;
    },
  };

  return reader;
}

/** 解析后的非敏感配置 */
export interface AppSettings {
  port: number;
  apiToken?: string;
  /**
   * 登录会话（与会话 Cookie）的有效期（天），默认 7。
   *
   * 只在登录成功时写进 `Max-Age`：之后浏览器自己带着它来，服务端不再查表。改小会让
   * 下一次登录起生效；已经种下的 Cookie 仍按它当时拿到的那份有效期走。
   */
  authCookieDays: number;
  /**
   * 整站挂载前缀，默认 `/`。
   *
   * 页面在 `<basePath>/`，接口在 `<basePath>/api/…`。之所以是配置而不是常量：
   * 同一份镜像可能挂在站点根上，也可能被反向代理塞到 `/migpt` 这类子路径下，
   * 写死的话后者只能改代码重发版。
   */
  basePath: string;
  log: LogSettings;
  openai: {
    model?: string;
    timeoutMs: number;
    webSearch: {
      enabled: boolean;
      strategy: 'auto' | 'hybrid' | 'rule' | 'tools';
      provider: 'exa' | 'local' | 'responses';
      notice: string;
      exa: { limit: number; timeout: number; maxSnippetLength: number };
      localSearch: { endpoint: string; limit: number; timeout: number };
    };
    /**
     * 高德地点搜索：和 `webSearch` 完全独立的开关与凭据。
     *
     * Key 只能来自环境变量或设置库的密钥表——它不进任何随镜像或 ConfigMap
     * 公开的载体，页面只显示掩码。
     */
    amap: {
      enabled: boolean;
      apiKey: string;
      deviceLocation: string;
      timeout: number;
      maxResults: number;
      radius: number;
      notice: string;
      /** 查天气前先播的提示语；默认空串（不播） */
      weatherNotice: string;
    };
    /**
     * 实时行情：和 `webSearch`、`amap` 完全独立的开关，且**不需要任何 Key**。
     *
     * 全部字段都不敏感，所以都能落进设置库（不像 `amap.apiKey` 只走密钥表）。
     */
    market: {
      enabled: boolean;
      quoteEndpoint: string;
      suggestEndpoint: string;
      /** 防盗链要求的 Referer，不带直接 403 */
      referer: string;
      timeout: number;
    };
    /**
     * 米家设备问答：有哪些设备、开着吗、现在耗多少电。
     *
     * 和上面几段都独立，但**默认开启**——它不需要任何 Key，只复用已有的米家
     * 登录态。全部字段都不敏感，所以都能落进设置库。
     */
    homeDevice: {
      enabled: boolean;
      /** 清单播报上限：超过就说明还有几台没列出，不静默截断 */
      maxDevices: number;
      /** 单次设备读取超时（毫秒）。休眠设备直连会挂到超时，所以要短 */
      queryTimeout: number;
      /** 未知型号查规格库的超时（毫秒）。规格库是第三方站点，不能拖住问答 */
      specTimeout: number;
    };
  };
  /**
   * 用户所在地区。
   *
   * 放在顶层而不是 `openai` 下面：它同时喂给系统提示词（关掉联网也生效）
   * 和本地型问题的搜索词，不是搜索服务自己的参数。
   */
  profile: { location: string };
  prompt: { system: string };
  context: { historyMaxLength: number };
  /**
   * 小米账号与音箱绑定。
   *
   * 账号、密码、登录令牌是**凭据**，不进 `AppSettings`（在 `secrets` 表里，见
   * `settings/secrets.ts`）；只有音箱名称 `did` 在这里，因为它是普通配置项：
   * 记忆作用域、设备页、工具页都要显示它，不是秘密，改它也只是「下次启动换一台」。
   */
  mi: { did: string };
  /**
   * 工作记忆：把最近若干轮对话落盘，跨重启恢复。
   *
   * 默认**开启**且不改变任何对外行为——它只是让「进程重启后接不住上一句」
   * 这件事不再发生。要回到旧行为，`MEMORY_ENABLED=0` 一行即可。
   */
  memory: {
    enabled: boolean;
    /** 落盘根目录；默认在持久卷上 */
    dir: string;
    /**
     * 静默时长（秒）：重启后把多久以内的历史接回上下文。
     *
     * 它**不再**决定数据保留多久——那是 `historyRetention`。两个数分开是因为
     * 「留着」与「每次都喂给模型」是两件事：保留 90 天不代表每轮都塞进 90 天的
     * 对话，模型窗口仍由 `maxTurns` 与这个静默窗口决定。
     */
    ttlSeconds: number;
    /** 恢复的历史条数上限；为 0 表示跟随 `context.historyMaxLength` */
    maxTurns: number;
    /**
     * 历史对话保留期：会话页可见范围、`turns` 清理、情节召回共用这一个数。
     *
     * 取值见 `memory/retention.ts`（7d / 30d / … / forever）。`forever` 不按时间
     * 删任何行，条数上限仍然生效。
     */
    historyRetention: HistoryRetention;
    /**
     * 情节检索：隔天问「上次说的那家店」时把更早的对话召回进提示词。
     *
     * 保留期不再是它自己的配置：召回跟着 `historyRetention` 走，否则「会话页
     * 看得见 90 天、情节只召回 7 天」会变成一处查不出的不一致。
     */
    episode: {
      enabled: boolean;
      /** 总条数上限，超出淘汰最旧的 */
      maxEntries: number;
      /** 注入字符预算：与事实/摘要共享总预算时，这只是情节自己那一段的上限 */
      budgetChars: number;
    };
    /**
     * 长期事实（P1）：用户说过的、值得跨对话记住的属性与偏好。
     *
     * 与工作记忆、情节是**三套独立保留**：事实没有过期时间（「我家猫叫什么」
     * 一年后仍然成立），只有条数上限与置信度门槛。
     */
    facts: {
      enabled: boolean;
      /** 条数上限，超出按「置信度低、最久没确认」淘汰 */
      maxEntries: number;
      /** 低于该置信度的事实不注入提示词（spec: 低置信事实不参与注入） */
      minConfidence: number;
    };
    /**
     * 注入预算（design D8 的分层配额）。
     *
     * 三层各有各的配额，且总量有硬上限：工作记忆永不被挤掉，所以这里限制的是
     * 事实与情节这两层。合计超预算时先砍事实、再砍情节。
     *
     * 情节层的配额**不在这里**：它与 `episode.budgetChars` 是同一个数（都是
     * 「往事这一段最多多少字」），配两处必然有一天对不上——一处改了、另一处
     * 没改，症状是「召回明显没用满额度」或「提示词比预算长」。合成一份源。
     */
    budget: {
      /** 事实层字符配额 */
      factsChars: number;
      /** 两层合计的硬上限 */
      totalChars: number;
    };
    /**
     * 蒸馏（P1）：一段对话结束后把它压成摘要与事实。
     *
     * 默认**关闭**：它要花模型调用，先让工作记忆与检索跑一轮再开（design
     * 「Migration Plan」的第 2 条）。打开后也不会在对话中途触发——只在静默
     * 达到阈值后跑一次。
     */
    distill: {
      enabled: boolean;
      /** 静默多少秒算「这一段结束了」 */
      silenceSeconds: number;
      /** 每日调用次数上限；超了当天跳过，不报错 */
      dailyBudget: number;
      /** 一段最多喂多少条轮次 */
      maxTurns: number;
      /** 低于该置信度的事实不写入（比注入门槛更严，宁可少记） */
      minConfidence: number;
      /** 蒸馏用的模型；留空沿用 `OPENAI_MODEL` */
      model: string;
    };
  };
  /**
   * 工具结果缓存。
   *
   * 短期复用同一请求（天气、行情、地点），避免重复消耗外部接口与等待时间。
   * 默认开启且是纯收益：只缓存成功结果，未命中时行为与没有缓存完全一致。
   */
  toolCache: { enabled: boolean };
  /**
   * 工具清单与调用记录。
   *
   * 清单本身存在设置库（与四类词表一致），不再是配置项：没有「清单文件路径」这一说了。
   * `TOOLS_FILE` 环境变量仍然被识别，但只在**挂载一份现成清单**时用，而且按只读处理
   * （见 `tools-store.ts`）。
   * `records` 控制调用记录：关掉之后工具照常执行，只是不留痕。
   */
  tools: {
    records: { enabled: boolean; maxRows: number };
  };
  /**
   * 请求链路记录（控制台「请求记录」页）。
   *
   * 与 `tools.records` 分开：工具记录回答「工具被调了几次」，请求记录回答「这一声
   * 到底走了哪几步、卡在哪」。两者的保留量差一个量级（一个请求通常含多个工具），
   * 合成一个开关就只能同时关掉或同时留。
   */
  requests: {
    enabled: boolean;
    /** 保留条数上限。必须有限：记的是每一次提问，没有上限就会把持久卷写满 */
    maxRows: number;
    /**
     * 上下文采集（逐字提示词、工具入参与结果、模型输出）。
     *
     * 与上面的摘要记录**分开**：摘要一条约 300 字节，上下文一次请求可到上百 KB，
     * 保留策略也差着量级（按次 vs 按条）。合成一个开关就只能同时关掉或同时留，
     * 而「只想看摘要、不想存正文」是最常见的隐私诉求。
     */
    context: {
      enabled: boolean;
      /** 保留的**链路数**（不是行数）：一次请求会落 6–8 段 */
      maxTraces: number;
      /** 单段正文的字符上限；超出保头保尾 */
      maxChars: number;
    };
  };
  /**
   * 设备只读查询（控制台「设备」页）。
   *
   * 与 `openai.homeDevice` **分开**：那一项决定「对话里能不能问设备」，这一项决定
   * 「控制台能不能看设备」。默认关闭的理由见 design D6——读属性是向米家发真实
   * RPC，有频率限制，而设备页只是偶尔看一眼，不值得为默认体验去承担被限流的风险。
   */
  devices: {
    enabled: boolean;
    /** 同一设备两次读数的最短间隔：间隔内复用上一次结果并标明数据时间 */
    minIntervalSeconds: number;
  };
  /**
   * 分句与播报。
   *
   * `playback` 决定「边生成边播」还是「整段播」：默认开启（本次改动的目的），
   * 关掉后完全回到旧行为，不必回滚镜像。
   *
   * `playbackTimeoutMs` 是每段串行等待的上限：设备侧播放状态可能不可观测，
   * 超时就播下一段，绝不永久停在某一句上。
   */
  stream: {
    maxReplyLength: number;
    /** 单个分片的最短长度；不足的并入下一段，避免碎句一句一播 */
    minReplyLength: number;
    /** 边生成边播；`false` 时整段播 */
    playback: boolean;
    /** 每段等它播完的上限 */
    playbackTimeoutMs: number;
  };
  speaker: { heartbeat: number };
  callAIKeywords: string[];
  /** 配置存储的状态：设置库开不开、读到没有、哪一项写错了 */
  configFile: ConfigFileState;
  /** 库内类型/取值不对的项，供 /health 上报 */
  invalid: string[];
}

/**
 * 默认系统提示词。
 *
 * 带 `{time}` 的原因：模型训练数据里没有「今天」，不给时间就只能猜——
 * 「今天星期几」「明天几号」这类问题的答案会随对话日期漂移。`{time}`
 * 由 `@mi-gpt/chat` 在装配消息时替换成东八区的当前时间（含星期）。
 *
 * 只写在**默认值**里、不做强制追加：设置库与环境变量的优先级更高，
 * 部署者自定义的提示词会被原样发送，不额外拼东西。
 */
const kDefaultPromptSystem =
  '你是一个智能助手，请用简洁的语言回答用户的问题，每次回答控制在150字以内。当前的日期、星期与时间是：{time}。';
/**
 * 联网搜索前的提示语。
 *
 * 取值照抄线上种子文件里的那句（不是更长的「我去搜索一下，请稍等。」）：配置默认值
 * 变成「新装实例实际听到的那句」，升级时用户的听感才不变。
 */
const kDefaultSearchNotice = '我搜索一下';
/** 查地图前的提示语；和搜索分开，因为两件事的等待时长和预期不同 */
const kDefaultAmapNotice = '我查一下地图，请稍等。';
/**
 * 查天气前的提示语。
 *
 * 默认**空串，不播**：天气接口实测约 1 秒，与地点查询同量级，而早晨连着问几天
 * 天气会反复听到同一句提示，比静默等待更烦。想播就配 `AMAP_WEATHER_NOTICE`。
 */
const kDefaultWeatherNotice = '';
/**
 * 行情接口与名称检索地址。
 *
 * 写成常量而不是散落在默认值里：`referer` 和这两个地址是一组，改一个通常要知道
 * 另外两个的存在（接口一旦换域名，Referer 也得跟着换）。
 */
const kDefaultMarketQuoteEndpoint = 'https://hq.sinajs.cn/list';
const kDefaultMarketSuggestEndpoint = 'https://suggest3.sinajs.cn/suggest/';
/**
 * 行情接口有防盗链：不带这个 Referer 直接返回 403（实测响应体 9 字节），
 * 不是空串也不报错，所以它必须是可配的默认值而不是硬编码常量。
 */
const kDefaultMarketReferer = 'https://finance.sina.com.cn';
/**
 * 把「用户在哪个地区」拼进系统提示词。
 *
 * 搜索能拿到本地资料，但一次搜索回来常常混着好几个城市的结果（实测搜「今天
 * 天气」会同时返回重庆和台湾的页面），模型会顺着资料混着答。明说地区之后，
 * 它就只挑本地那条，也才知道「明天要带伞吗」里的「明天」是哪里的明天。
 */
function kLocationPrompt(location: string) {
  return `\n\n用户所在地区：${location}。涉及天气、气温、路况、限行、油价、营业时间等与地点相关的问题时，按这个地区理解和作答；用户在问题里明确说了别的地点时，以用户说的为准。`;
}

/**
 * 用设置库里的覆盖值与环境变量合成最终设置。
 *
 * 三层，优先级从高到低：环境变量 → 设置库 → 本文件里的默认值。
 *
 * `overrides` 由调用方从设置库读出（`settings/db.ts` 的 `readConfigRows`）；
 * 不传就是「一项都没改过」，全部取默认值——空卷、无任何环境变量的首次启动走的
 * 就是这条路，必须能完整跑起来。
 */
export function loadAppSettings(overrides: ReadonlyMap<string, unknown> = new Map()): AppSettings {
  const configFile: ConfigFileState = {
    path: 'settings.db',
    loaded: true,
  };

  const reader = createReader(overrides);
  /**
   * 密钥一律经解析器取：环境变量 > `/data/settings.db` > 空串。
   *
   * 用进程内共享的那一个实例（`getSecretResolver`）：设置页写入的就是它，
   * 于是「保存后下一次请求按新值执行」不需要重建任何东西。这里只取一次引用，
   * 取值则在每次调用 `get` 时发生——热加载重读配置时会拿到当时的真实值。
   */
  const secrets = getSecretResolver();

  const settings: AppSettings = {
    port: reader.number(kEnv.port, 'server.port', 3000, 1),
    // 控制台登录凭据也走解析链：环境变量优先，其次库里那份（设置页写入）
    apiToken: secrets.get(kEnv.apiToken) || undefined,
    // 登录会话的有效期：7 天是「一周内免重登」与「共享电脑上别留太久」的折中
    authCookieDays: reader.number(kEnv.authCookieDays, 'server.authCookieDays', 7, 1),
    /**
     * 挂载前缀：页面在 `<basePath>/`，接口在 `<basePath>/api/…`。
     *
     * 写错了不静默回退成 `/`：那样用户会以为配置生效了、实际访问的却是另一套地址。
     * 这里记进 `invalid`（启动日志与 `/health` 都看得见），同时回到 `/` 保证服务能用。
     */
    basePath: (() => {
      const raw = reader.string(kEnv.basePath, 'server.basePath', '/');
      const normalized = normalizeBasePath(raw);
      if (normalized === undefined) {
        reader.invalid.push(`server.basePath 不能含空白、? 或 #，实际是 ${JSON.stringify(raw)}`);
        return '/';
      }
      return normalized;
    })(),
    log: {
      level: reader.oneOf<'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent'>(
        kEnv.logLevel,
        'log.level',
        ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'],
        'info',
      ),
      format: reader.oneOf<'text' | 'json'>(kEnv.logFormat, 'log.format', ['text', 'json'], 'text'),
      maxField: reader.number(kEnv.logMaxField, 'log.maxField', 2000, 0),
      llmDump: reader.boolean(kEnv.logLlmDump, 'log.llmDump', false),
    },
    openai: {
      model: env(kEnv.openaiModel) || reader.string('', 'openai.model', '') || undefined,
      timeoutMs: reader.number(kEnv.openaiTimeout, 'openai.timeoutMs', 60000, 1),
      webSearch: {
        enabled: reader.boolean(kEnv.webSearchEnabled, 'openai.webSearch.enabled', true),
        strategy: reader.oneOf<'auto' | 'hybrid' | 'rule' | 'tools'>(
          kEnv.webSearchStrategy,
          'openai.webSearch.strategy',
          ['auto', 'hybrid', 'rule', 'tools'],
          'hybrid',
        ),
        provider: reader.oneOf<'exa' | 'local' | 'responses'>(
          kEnv.webSearchProvider,
          'openai.webSearch.provider',
          ['exa', 'local', 'responses'],
          // 配了 Exa 的 Key 就默认优先用它：Key 可能来自环境变量，也可能来自设置页
          secrets.has('EXA_API_KEY') ? 'exa' : 'local',
        ),
        notice: reader.stringAllowEmpty(
          kEnv.webSearchNotice,
          'openai.webSearch.notice',
          kDefaultSearchNotice,
        ),
        exa: {
          limit: reader.number(kEnv.exaLimit, 'openai.webSearch.exa.limit', 4, 1),
          timeout: reader.number(kEnv.exaTimeout, 'openai.webSearch.exa.timeoutMs', 10000, 1),
          maxSnippetLength: reader.number(
            kEnv.exaMaxChars,
            'openai.webSearch.exa.maxChars',
            600,
            1,
          ),
        },
        localSearch: {
          endpoint: reader.string(
            '',
            'openai.webSearch.localSearch.endpoint',
            'https://cn.bing.com/search',
          ),
          limit: reader.number(kEnv.webSearchLimit, 'openai.webSearch.localSearch.limit', 5, 1),
          timeout: reader.number(
            kEnv.webSearchTimeout,
            'openai.webSearch.localSearch.timeoutMs',
            8000,
            1,
          ),
        },
      },
      // 高德地点搜索：默认开启；Key 走解析链（环境变量 > 密钥表），绝不进可公开的载体
      amap: {
        enabled: reader.boolean(kEnv.amapEnabled, 'openai.amap.enabled', true),
        apiKey: secrets.get(kEnv.amapApiKey),
        // 高德坐标系（GCJ-02）的 `经度,纬度`；没配就让工具追问，不拿模型坐标兜底
        deviceLocation: reader.string(kEnv.amapDeviceLocation, 'openai.amap.deviceLocation', ''),
        timeout: reader.number(kEnv.amapTimeout, 'openai.amap.timeoutMs', 8000, 1),
        maxResults: reader.number(kEnv.amapMaxResults, 'openai.amap.maxResults', 2, 1),
        radius: reader.number(kEnv.amapRadius, 'openai.amap.radius', 3000, 1),
        notice: reader.stringAllowEmpty(kEnv.amapNotice, 'openai.amap.notice', kDefaultAmapNotice),
        weatherNotice: reader.stringAllowEmpty(
          kEnv.amapWeatherNotice,
          'openai.amap.weatherNotice',
          kDefaultWeatherNotice,
        ),
      },
      // 实时行情：默认开启，不需要任何 Key（接口公开），所以全部字段都能进设置库
      market: {
        enabled: reader.boolean(kEnv.marketEnabled, 'openai.market.enabled', true),
        quoteEndpoint: reader.string(
          kEnv.marketQuoteEndpoint,
          'openai.market.quoteEndpoint',
          kDefaultMarketQuoteEndpoint,
        ),
        suggestEndpoint: reader.string(
          kEnv.marketSuggestEndpoint,
          'openai.market.suggestEndpoint',
          kDefaultMarketSuggestEndpoint,
        ),
        referer: reader.string(kEnv.marketReferer, 'openai.market.referer', kDefaultMarketReferer),
        timeout: reader.number(kEnv.marketTimeout, 'openai.market.timeoutMs', 5000, 1),
      },
      // 米家设备问答：默认**开启**，不需要任何 Key（复用已有米家登录态）
      homeDevice: {
        enabled: reader.boolean(kEnv.homeDeviceEnabled, 'openai.homeDevice.enabled', true),
        maxDevices: reader.number(kEnv.homeDeviceMaxDevices, 'openai.homeDevice.maxDevices', 6, 1),
        queryTimeout: reader.number(
          kEnv.homeDeviceQueryTimeout,
          'openai.homeDevice.queryTimeoutMs',
          4000,
          1,
        ),
        specTimeout: reader.number(
          kEnv.homeDeviceSpecTimeout,
          'openai.homeDevice.specTimeoutMs',
          8000,
          1,
        ),
      },
    },
    profile: {
      location: reader.string(kEnv.location, 'profile.location', ''),
    },
    mi: {
      // 环境变量优先（逃生口），其次设置页写进 config 表的 MI_DID。
      // 空串表示「未配置」：`missingEnv` 据此报缺、`createConfig` 据此拒绝启动。
      did: reader.string('MI_DID', 'mi.did', ''),
    },
    prompt: {
      system: reader.string('', 'prompt.system', kDefaultPromptSystem),
    },
    context: {
      historyMaxLength: reader.number(kEnv.historyMaxLength, 'context.historyMaxLength', 10, 0),
    },
    memory: {
      enabled: reader.boolean(kEnv.memoryEnabled, 'memory.enabled', true),
      // 落在持久卷上：容器内除 `/data` 之外都不可写（镜像层是只读的）
      dir: reader.string(kEnv.memoryDir, 'memory.dir', '/data/memory'),
      ttlSeconds: reader.number(kEnv.memoryTtl, 'memory.ttlSeconds', 600, 1),
      // 0 表示「跟随 context.historyMaxLength」：两个上限本来就该一致，
      // 让用户只需调一个地方，但显式配了就以它为准。
      maxTurns: reader.number(kEnv.memoryMaxTurns, 'memory.maxTurns', 0, 0),
      /**
       * 默认 7 天：与引入本设置之前的情节保留期相同，不悄悄把数据留久。
       *
       * 设置库里的键沿用 `memory.episode.days` 的旧名没有意义——旧键是数字天数、
       * 新值是 token，混读会让「7」被误当成非法值；换新键，旧的库内值自然被忽略。
       */
      historyRetention: reader.retention(
        kEnv.memoryHistoryRetention,
        'memory.historyRetention',
        kDefaultHistoryRetention,
      ),
      episode: {
        enabled: reader.boolean(kEnv.memoryEpisodeEnabled, 'memory.episode.enabled', true),
        maxEntries: reader.number(kEnv.memoryEpisodeMax, 'memory.episode.maxEntries', 2000, 1),
        // 400 字符：与 design D8 给情节层的配额一致
        budgetChars: reader.number(kEnv.memoryEpisodeBudget, 'memory.episode.budgetChars', 400, 1),
      },
      facts: {
        // 与工作记忆不同，事实默认开启也不花钱：它只在蒸馏产出时写入，而蒸馏默认关闭
        enabled: reader.boolean(kEnv.memoryFactsEnabled, 'memory.facts.enabled', true),
        // 200 条：真实用户的长期属性远少于这个数，够挡住「把每句话都当事实」的失控
        maxEntries: reader.number(kEnv.memoryFactsMax, 'memory.facts.maxEntries', 200, 1),
        // 0.5：只出现一次的说法（模型给的 0.4 以下）落库但不注入，避免猜错的信息进提示词
        minConfidence: reader.number(
          kEnv.memoryFactsMinConfidence,
          'memory.facts.minConfidence',
          0.5,
          0,
        ),
      },
      budget: {
        // 三层配额照 design D8：事实 ≤400、情节 ≤400，合计 800
        factsChars: reader.number(kEnv.memoryBudgetFacts, 'memory.budget.factsChars', 400, 0),
        totalChars: reader.number(kEnv.memoryBudgetTotal, 'memory.budget.totalChars', 800, 0),
      },
      distill: {
        // 默认关闭：它要花模型调用，先让 P0/P3 跑一轮再开（design Migration Plan 第 2 条）
        enabled: reader.boolean(kEnv.memoryDistillEnabled, 'memory.distill.enabled', false),
        // 60 秒：短了会把「想了一下又接着说」切成两段，长了隔天的事当天记不上
        silenceSeconds: reader.number(
          kEnv.memoryDistillSilence,
          'memory.distill.silenceSeconds',
          60,
          5,
        ),
        // 每日 200 次：按一天 200 段对话估算，够用且能兜住异常循环
        dailyBudget: reader.number(kEnv.memoryDistillBudget, 'memory.distill.dailyBudget', 200, 0),
        // 20 条轮次：一段对话的合理长度，再长也不该整段喂进去
        maxTurns: reader.number(kEnv.memoryDistillMaxTurns, 'memory.distill.maxTurns', 20, 2),
        // 0.6：写入门槛比注入门槛（0.5）更严，宁可少记也不要记错
        minConfidence: reader.number(
          kEnv.memoryDistillMinConfidence,
          'memory.distill.minConfidence',
          0.6,
          0,
        ),
        /**
         * 蒸馏用的模型，默认 `deepseek-chat`（tasks 2.2）。
         *
         * 刻意不等同 `OPENAI_MODEL`：语音链路那条要的是快与稳，蒸馏要的是「把一段
         * 对话压成 JSON」，用便宜的小模型就够，按对话段的量算能省下一个数量级。
         * 想沿用主模型就把这一项显式写成与 `OPENAI_MODEL` 同一个值。
         */
        model: reader.string(kEnv.memoryDistillModel, 'memory.distill.model', 'deepseek-chat'),
      },
    },
    toolCache: {
      enabled: reader.boolean(kEnv.memoryCacheEnabled, 'toolCache.enabled', true),
    },
    tools: {
      records: {
        enabled: reader.boolean(kEnv.toolsRecordsEnabled, 'tools.records.enabled', true),
        // 保留上限：一条记录约 200 字节，5000 行约 1 MB，相对 1Gi 持久卷可忽略。
        // min 传 1：0 在这里没有意义（关掉记录请用 TOOLS_RECORDS_ENABLED），
        // 写 0 会被记进 invalid 而不是静默变成「永远清空」。
        maxRows: reader.number(kEnv.toolsRecordsMaxRows, 'tools.records.maxRows', 5000, 1),
      },
    },
    requests: {
      enabled: reader.boolean(kEnv.requestsRecordsEnabled, 'requests.records.enabled', true),
      /**
       * 保留上限：一条请求约 300 字节（含分段 JSON），2000 行约 0.6 MB。
       *
       * 这里**再加一道上限钳制**，`reader.number` 只有 min 没有 max：请求记录是「每次
       * 提问一行」，量级跟着说话次数走，一个填大的数字（比如 1000000）会让持久卷在几周
       * 内被写满，而那时最先坏的恰好是记忆库本身。所以超过 `kRequestsMaxRowsCap` 就按
       * 上限算，并在 `/health` 的 `invalid` 里说清楚它被改了——静默改小同样不可接受。
       *
       * min 传 1 与 `tools.records` 同理：0 不是「不保留」的意思（那是
       * `REQUESTS_RECORDS_ENABLED=0`），写 0 会被记进 invalid 而不是变成「永远清空」。
       */
      maxRows: clampRequestsMaxRows(
        reader.number(kEnv.requestsRecordsMaxRows, 'requests.records.maxRows', 2000, 1),
        reader,
      ),
      context: {
        /**
         * 默认**开**：这正是本功能存在的理由（排查「为什么这么答」），关着等于没做。
         * 代价用上限与页面上的删除入口控制，而不是靠默认关掉让人想不起来去开。
         */
        enabled: reader.boolean(kEnv.requestsContextEnabled, 'requests.context.enabled', true),
        // 20 次请求：一次 6–8 段 × ≤20k 字符，量级在几百 KB 到 3 MB 之间
        maxTraces: clampContextMaxTraces(
          reader.number(kEnv.requestsContextMaxTraces, 'requests.context.maxTraces', 20, 1),
          reader,
        ),
        maxChars: clampContextMaxChars(
          reader.number(kEnv.requestsContextMaxChars, 'requests.context.maxChars', 20000, 100),
          reader,
        ),
      },
    },
    devices: {
      // 默认关闭：读属性是向米家发真实 RPC，而设备页只是偶尔看一眼（design D6）
      enabled: reader.boolean(kEnv.devicesEnabled, 'devices.enabled', false),
      // 10 秒：连着点两次刷新不该变成两次 RPC，但也不能长到看不出变化
      minIntervalSeconds: reader.number(
        kEnv.devicesMinInterval,
        'devices.minIntervalSeconds',
        10,
        0,
      ),
    },
    stream: {
      maxReplyLength: reader.number(kEnv.maxReplyLength, 'stream.maxReplyLength', 100, 1),
      // 8 与 `@mi-gpt/stream` 的默认值一致：改这里要同时改那边，否则页面显示与
      // 实际分句对不上（这边的值经 `createConfig` 送进 `ChatBot.init`，是生效的那份）
      minReplyLength: reader.number(kEnv.minReplyLength, 'stream.minReplyLength', 8, 1),
      playback: reader.boolean(kEnv.streamPlayback, 'stream.playback', true),
      // 30 秒与 `@mi-gpt/miot` 的默认上限一致：长句本来就要等更久
      playbackTimeoutMs: reader.number(
        kEnv.playbackTimeout,
        'stream.playbackTimeoutMs',
        30_000,
        1000,
      ),
    },
    speaker: {
      heartbeat: reader.number(kEnv.heartbeat, 'speaker.heartbeat', 500, 500),
    },
    callAIKeywords: reader.stringArray('', 'callAIKeywords', ['']),
    configFile,
    invalid: reader.invalid,
  };

  return settings;
}

/**
 * 列出当前缺失的必需项（只返回名字，不含任何值）。
 *
 * 让服务在凭据未配置时照常启动并对外报告缺什么，而不是崩溃重启。
 *
 * 每一项都查解析链（环境变量 > 设置库）：页面能配的东西，配好了这里就必须认，
 * 否则「页面显示已填、健康信息还在报缺」会把人引向一个并不存在的问题。
 *
 * `fix` 说明这一项**补完之后做什么才生效**：`channel` 项（小米账号与音箱名称）
 * 落库后还要点「启动通道」；`model` 项保存即生效。页面据此分组与给入口，不必自己
 * 维护一份「哪些变量属于哪类」的表——那样迟早与这里的判据分叉。
 */
export type MissingFix = 'channel' | 'model' | 'tool';

export interface MissingItem {
  name: string;
  fix: MissingFix;
}

/** 当前缺失项及各自的生效方式（只返回名字，不含任何值） */
export function describeMissing(settings?: AppSettings): MissingItem[] {
  const missing: MissingItem[] = [];
  const secrets = getSecretResolver();

  const passToken = secrets.get('MI_PASS_TOKEN');
  if (!passToken) {
    if (!secrets.get('MI_USER_ID')) missing.push({ name: 'MI_USER_ID', fix: 'channel' });
    if (!secrets.get('MI_PASSWORD')) missing.push({ name: 'MI_PASSWORD', fix: 'channel' });
  }
  // 音箱名称是普通配置项（`mi.did`），同样是「补完点启动」那一档。
  // 传了快照就按快照判（页面里填的也算）；没传则只认环境变量——这个退路留给
  // 启动早期（设置库还没加载完）与单测。
  const did = settings ? settings.mi.did : env('MI_DID');
  if (!did) missing.push({ name: 'MI_DID', fix: 'channel' });
  if (!secrets.has('OPENAI_BASE_URL')) missing.push({ name: 'OPENAI_BASE_URL', fix: 'model' });
  if (!secrets.has('OPENAI_API_KEY')) missing.push({ name: 'OPENAI_API_KEY', fix: 'model' });

  return missing;
}

/** 只取名字：既有调用方（`/health`、`assertConfigured`）的形状保持不变 */
export function missingEnv(settings?: AppSettings): string[] {
  return describeMissing(settings).map((item) => item.name);
}

/**
 * 每项凭据的当前状态，供 `/health` 与设置页如实标注。
 *
 * 只回「已配置 / 来源 / 掩码」，**永不回完整值**：这个函数的结果会被序列化进
 * 响应体，一旦带上明文，掩码那条约定就只剩一半。
 *
 * 只列真正会用到的那几项，不遍历全库：库里可能残留早已不用的变量名，
 * 全部吐出来只会让页面出现一堆无解释的条目。
 */
export interface CredentialStatus {
  name: string;
  configured: boolean;
  source: SecretSource;
  masked?: string;
  inStore: boolean;
}

const kCredentialNames = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'EXA_API_KEY',
  'AMAP_API_KEY',
  'API_TOKEN',
] as const;

export function describeSecrets(): CredentialStatus[] {
  const secrets = getSecretResolver();
  return kCredentialNames.map((name) => secrets.describe(name));
}

/**
 * 免鉴权接口用的版本：去掉掩码，只留「有没有、从哪来」。
 *
 * 为什么 `/health` 不能带掩码：它是唯一免鉴权的接口（探活脚本要打）。带上末四位
 * 就等于把一个需要登录才能看的信息免费发出去；而「有没有配」这件事本来就已被
 * `missingEnv` 公开，不算新增泄漏。
 */
export function describeSecretSources(): Array<{
  name: string;
  configured: boolean;
  source: SecretSource;
}> {
  return describeSecrets().map(({ name, configured, source }) => ({ name, configured, source }));
}

/**
 * 决定是否需要重建模型客户端的那几项凭据的指纹。
 *
 * 覆盖 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` / `EXA_API_KEY` /
 * `AMAP_API_KEY` 五项：热加载时比较新旧指纹，只有真的变了才重建，避免每次
 * 热加载都切断连接池与 keep-alive。
 *
 * 为什么不直接比明文：指纹会存进 `state`、也可能出现在日志或排障输出里，
 * 存明文等于在内存与日志里多开一处泄漏点。摘要足够判断「一样不一样」，
 * 反推不出原值。
 *
 * `model` 由调用方传入（它来自设置库或环境变量，不经密钥表）：模型名本身
 * 每次请求都会传，重建与否都不影响正确性——列进来只是为了让「这五项任一项
 * 变了就重建」这条判断只有一处实现，不必记哪几项在库里、哪几项在配置里。
 */
export function clientCredentialFingerprint(model?: string): string {
  const secrets = getSecretResolver();
  const material = [
    secrets.get('OPENAI_API_KEY'),
    secrets.get('OPENAI_BASE_URL'),
    model ?? '',
    secrets.get('EXA_API_KEY'),
    secrets.get('AMAP_API_KEY'),
  ].join('\u0000');
  return createHash('sha256').update(material).digest('hex');
}

/** onMessage 里只用到这两个级别，收窄接口便于测试替身 */
export interface MessageLogger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

/**
 * 从「设置 + 环境变量」组装 MiGPT 配置。
 *
 * 非敏感项来自 `settings`（设置库或环境变量），账号和密钥只读环境变量与密钥表：
 * 镜像里不含任何凭据，ConfigMap 里也不含。
 */
/**
 * 组装记忆端口（引擎与 `/memory/*` 接口共用同一份）。
 *
 * 抽出来是为了**只有一个来源**：`createMemoryPort` 按「目录 + 作用域」缓存实例，
 * 两处各自拼参数，只要有一项拼错（比如 `maxTurns` 用 0 还是用历史上限），就会得到
 * 两个签名不同、互不相干的端口——症状是控制台里看到的条数与对话里实际注入的不一样。
 *
 * 作用域取 `MI_DID`：记忆是「某个音箱的对话」，换音箱不该接着上一台的上下文。
 * 没有 `MI_DID` 时（凭据没配全，引擎本来也不会启动）退化成默认作用域，
 * 接口至少还能读到空记忆而不是报错。
 */
export function createMemoryPortForSettings(
  settings: AppSettings,
  log: MessageLogger,
): ComposedMemoryPort | undefined {
  const did = settings.mi.did;
  return createMemoryPort({
    enabled: settings.memory.enabled,
    dir: settings.memory.dir,
    scope: did,
    ttlSeconds: settings.memory.ttlSeconds,
    // 0 表示跟随模型可见历史的上限：两个口径必须一致，否则多出来的部分喂进去
    // 会让 `_addMessage` 的追加逻辑静默失效。
    maxTurns: settings.memory.maxTurns || settings.context.historyMaxLength,
    // 保留期是一个数：`turns` 清理与情节召回都跟它走。`ttlSeconds` 只管
    // 「重启后接回多少」，两处分开后才会出现「保留 90 天但每轮只记得 10 分钟」。
    retentionDays: historyRetentionDays(settings.memory.historyRetention),
    // 情节检索的保留期不再是独立配置：与 `turns` 共用 `retentionDays`。
    episode: {
      enabled: settings.memory.episode.enabled,
      maxEntries: settings.memory.episode.maxEntries,
      budgetChars: settings.memory.episode.budgetChars,
    },
    facts: {
      enabled: settings.memory.facts.enabled,
      maxEntries: settings.memory.facts.maxEntries,
      minConfidence: settings.memory.facts.minConfidence,
      budget: settings.memory.budget,
    },
    /**
     * 蒸馏：只在显式开启时挂上。
     *
     * `complete` 走引擎侧的纯文本补全（不挂工具、不走联网搜索）——蒸馏要的是
     * 「把这段对话压成 JSON」，任何工具被规则命中都会让它先去查天气，既慢又
     * 可能把外部资料写进长期事实。
     *
     * 这里用箭头函数包一层而不是传 `OpenAI.complete` 的引用：引用会把 `this`
     * 丢掉，而 `complete` 依赖实例上的 `_client`。
     */
    distill: settings.memory.distill.enabled
      ? {
          enabled: true,
          silenceSeconds: settings.memory.distill.silenceSeconds,
          dailyBudget: settings.memory.distill.dailyBudget,
          maxTurns: settings.memory.distill.maxTurns,
          minConfidence: settings.memory.distill.minConfidence,
          complete: (prompt: string) =>
            OpenAI.complete(prompt, {
              model: settings.memory.distill.model || settings.openai.model,
              // 蒸馏跑在后台，超时比语音链路宽一些：宁可多等，也别白花一次预算
              timeoutMs: settings.openai.timeoutMs,
            }),
        }
      : undefined,
    log,
  });
}

export function createConfig(
  settings: AppSettings,
  log: MessageLogger,
  /**
   * 工具调用记录的写入回调。
   *
   * 未传入就等于「不记录」：行为与引入记录之前完全一致。开关、库可用性都在
   * `index.ts` 里判过——这里只负责把它送进引擎配置，不重复判断。
   */
  recordToolCall?: (record: ToolCallRecord) => void,
  /**
   * 模型输入输出的采集回调。
   *
   * 与 `recordToolCall` 完全同一条路，区别只在采什么：那个记「工具被调用」，
   * 这个记「模型收到了什么、答了什么」。未传入等于「不采集」。
   */
  recordPrompt?: (record: PromptRecord) => void,
  /**
   * 语音入口的采集器工厂。
   *
   * 由 `index.ts` 注入而不是这里直接 import 存储：`createConfig` 只管装配方式，
   * 存储的开关、目录与上限都在 `index.ts` 判过。返回 `undefined` 等于「这次不采集」。
   */
  openCapture?: (traceId: string) => RequestCapture | undefined,
): MiGPTConfig {
  /**
   * 小米凭据也走解析链，与模型 Key 同一条规则：环境变量优先，其次设置页写入的
   * `secrets` 表。这样「配完点启动通道」才成立——否则页面里填了也读不到。
   */
  const secrets = getSecretResolver();
  const passToken = secrets.get('MI_PASS_TOKEN');
  const userId = secrets.get('MI_USER_ID');
  const password = secrets.get('MI_PASSWORD');

  if (!passToken && !(userId && password)) {
    throw new Error('缺少小米账号配置：请设置 MI_USER_ID + MI_PASSWORD，或 MI_PASS_TOKEN');
  }

  const did = settings.mi.did;
  if (!did) {
    throw new Error('缺少音箱名称：请设置 MI_DID（米家里显示的名字）');
  }

  /**
   * 模型三项走同一条解析链。
   *
   * 这里现取而不是从 `settings` 里读：`AppSettings` 是配置快照，密钥不在其中
   * （见 `settings/secrets.ts` 的说明）——快照里根本没有密钥字段，想泄漏都没得漏。
   */
  const apiKey = secrets.get('OPENAI_API_KEY');
  const baseURL = secrets.get('OPENAI_BASE_URL');
  const model = settings.openai.model;
  if (!apiKey || !baseURL || !model) {
    throw new Error('缺少模型配置：请设置 OPENAI_BASE_URL、OPENAI_API_KEY、OPENAI_MODEL');
  }

  const { webSearch } = settings.openai;
  const location = settings.profile.location.trim();

  return {
    // 调试开关跟随日志级别：要 debug 日志的人，多半也想要 debug 配置转储
    debug: settings.log.level === 'debug' || settings.log.level === 'trace',
    callAIKeywords: settings.callAIKeywords,
    speaker: {
      did,
      userId,
      password,
      passToken,
      heartbeat: settings.speaker.heartbeat,
    },
    openai: {
      baseURL,
      apiKey,
      model,
      webSearch: {
        enabled: webSearch.enabled,
        // 决定「要不要搜」：hybrid（规则强制 + 模型兜底，默认）/ rule / tools / auto
        strategy: webSearch.strategy,
        // 联网方式：exa（Exa 搜索 API，最稳）/ local（抓必应页面）/ responses（服务商自带）
        // 默认 local；配置了 EXA_API_KEY 就自动优先用 exa。
        provider: webSearch.provider,
        // 本地型问题（天气、限行、油价…）的搜索词会补上这个地名，
        // 否则「今天天气」搜回来的是随机某个城市的结果。
        location,
        exa: {
          // 同样走解析链：Key 可能来自环境变量，也可能来自设置页
          apiKey: secrets.get('EXA_API_KEY'),
          endpoint: env('EXA_ENDPOINT') ?? 'https://api.exa.ai/search',
          limit: webSearch.exa.limit,
          timeout: webSearch.exa.timeout,
          maxSnippetLength: webSearch.exa.maxSnippetLength,
        },
        localSearch: {
          endpoint: webSearch.localSearch.endpoint,
          limit: webSearch.localSearch.limit,
          timeout: webSearch.localSearch.timeout,
        },
        fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
        // 搜索前先播一句，避免 2-4 秒静默让人以为卡住了
        notice: webSearch.notice,
      },
      // 高德地点搜索：自己的开关和 Key，和联网搜索互不影响。
      // 只开这一个、把 webSearch 关掉时，「附近最近的药店」照样能查。
      amap: {
        enabled: settings.openai.amap.enabled,
        apiKey: settings.openai.amap.apiKey,
        deviceLocation: settings.openai.amap.deviceLocation,
        timeout: settings.openai.amap.timeout,
        maxResults: settings.openai.amap.maxResults,
        radius: settings.openai.amap.radius,
        notice: settings.openai.amap.notice,
        weatherNotice: settings.openai.amap.weatherNotice,
      },
      // 实时行情：不需要 Key，开关独立于联网搜索与高德。
      // 关掉搜索只留行情时，「现在金价多少」照样能查。
      market: {
        enabled: settings.openai.market.enabled,
        quoteEndpoint: settings.openai.market.quoteEndpoint,
        suggestEndpoint: settings.openai.market.suggestEndpoint,
        referer: settings.openai.market.referer,
        timeout: settings.openai.market.timeout,
      },
      // 米家设备问答：不需要 Key，开关独立于搜索、高德与行情。
      // 关掉它之后，设备类问法回到原有的问答与搜索策略（不会出现「规则还命中着、
      // 但能力已经关掉」这种半开状态）。
      homeDevice: {
        enabled: settings.openai.homeDevice.enabled,
        maxDevices: settings.openai.homeDevice.maxDevices,
        queryTimeout: settings.openai.homeDevice.queryTimeout,
        specTimeout: settings.openai.homeDevice.specTimeout,
      },
      extra: {
        requestOptions: {
          timeout: settings.openai.timeoutMs,
        },
      },
    },
    prompt: {
      // 地区写进系统提示词而不只是搜索词：搜索能拿到本地资料，但模型看到一堆
      // 来自各地的结果时仍可能混着答；这里明确告诉它用户在哪儿。
      system: location
        ? `${settings.prompt.system}${kLocationPrompt(location)}`
        : settings.prompt.system,
    },
    context: {
      historyMaxLength: settings.context.historyMaxLength,
    },
    /**
     * 惰性取得工作记忆端口。
     *
     * 也是函数而不是实例，理由与 `miDevice` 相同但更实际：`createConfig` 会被
     * 热加载反复调用，而记忆的目录与开关可能跟着配置变了；存实例会固化成
     * 第一次的取值。返回 `undefined` 表示本次不启用记忆（关闭、目录不可写），
     * `ChatBot` 按「没有记忆」继续跑。
     *
     * 作用域用 `MI_DID`：记忆是「某个音箱的对话」，换音箱不该接着上一台的上下文。
     *
     * 组装逻辑在 `createMemoryPortForSettings` 里，`/memory/*` 接口调的是同一个
     * 函数——两处各自拼参数迟早会拼出两个签名不同的端口，症状是控制台看到的条数
     * 与对话里实际注入的对不上。
     */
    memory: () => createMemoryPortForSettings(settings, log),
    /**
     * 工具结果缓存。
     *
     * 与 `memory` 不同，这里给的是**实例**而不是函数：缓存的目录只有
     * `memory.dir` 一处决定，不像记忆端口那样要跟着作用域（`MI_DID`）走；
     * 而 `ChatBot.init()` 本来就只在启动时取一次，不存在「热加载后要重取」
     * 的问题。同样的目录由模块内的实例复用保证不重复打开。
     */
    toolCache: settings.toolCache.enabled
      ? createToolResultCache({ dir: settings.memory.dir, log })
      : undefined,
    /**
     * 工具调用记录。
     *
     * 与 `toolCache` 同一条路：给的是**实例**（一个函数），存储细节留在实现里。
     * `undefined` 就是「不记录」——`ChatBot.init()` 里 `?? undefined` 会把它变成
     * 引擎侧的「无回调」，工具照常执行。热加载重调 `createConfig` 时只换这一份，
     * 不影响已经开着的库。
     */
    recordToolCall,
    recordPrompt,
    stream: {
      maxReplyLength: settings.stream.maxReplyLength,
      // 不传这一项的话 `StreamResponse` 会用自己的默认值 8——两边保持一致时看不出差别，
      // 但部署者只改了一边（比如设 MIN_REPLY_LENGTH=2）就会以为配置没生效
      minReplyLength: settings.stream.minReplyLength,
    },
    /**
     * 惰性取得米家设备会话。
     *
     * 每次调用现取 `MiService.MiOT`，而不是在这里存一个实例：`createConfig`
     * 执行时米家还没登录（登录发生在引擎 `start()` 里），存下来就永远是
     * `undefined`。只暴露工具真正要用的两个方法，账号与 token 不外泄。
     */
    miDevice: () => {
      if (!settings.openai.homeDevice.enabled) return undefined;
      const miot = MiService.MiOT;
      if (!miot) return undefined;
      return {
        getDevices: () => miot.getDevices(),
        readProperties: (did, props, datasource) => miot.readProperties(did, props, datasource),
      };
    },
    async onMessage(engine, msg) {
      /**
       * 音箱消息是**第二个入口**（第一个是 HTTP）。
       *
       * 它不在任何请求里，所以必须自己开一条链路——否则这一声问出来的工具调用与模型
       * 作答都没有归属，请求记录页只看得到 `/ask`。同一个 `AsyncLocalStorage`，下游
       * 代码照旧零改动（design D5）。
       */
      return runWithTrace(async () => {
        /**
         * 语音入口的请求记录（tasks 3.3）。
         *
         * 以前这里只开了链路标识、从不落库，所以请求记录页永远看不到「刚才那一声」。
         * 挂在 `runWithTrace` 内部、用 `currentTraceId()` 取标识：与 HTTP 入口
         * 走同一套归属，下游（工具、模型）不必区分这一轮是从哪进来的。
         *
         * 分段只用固定键（`receive` / `tool` / `model` / `speak`），与 `/ask` 一致——
         * 页面按同一份 `kStepOrder` 渲染，两种入口的记录读起来是一样的。
         */
        const capture = openCapture?.(currentTraceId() ?? '');
        const startedAt = Date.now();
        let voiceError: string | undefined;
        /** 这一轮是否真的把回答交给了用户（外接模型或小爱原生） */
        let answered = false;
        /** 这一轮是否真的调了外接模型；小爱原生回答时不该出现「模型作答」分段 */
        let usedModel = false;
        capture?.question(msg.text);
        try {
          const xiaoAIAnswer =
            typeof msg.metadata?.xiaoAIAnswer === 'string' ? msg.metadata.xiaoAIAnswer.trim() : '';
          /**
           * 设备读数类问法必须**绕过**「保留小爱原生回答」。
           *
           * 小爱对「现在功耗多少」这种问法通常会给一句它自己编的兜底话术（有时
           * 甚至不像失败话术），保留它就等于整条设备工具链路永远轮不到执行，
           * 用户听到的是随口一个数字。所以先判设备意图：命中就照常往下走 LLM。
           */
          const deviceQuery = settings.openai.homeDevice.enabled && !!detectDeviceQuery(msg.text);
          const nativeFailure = isXiaoAIAnswerFailure(xiaoAIAnswer);
          let routeReason = '保留小爱原生答复';
          if (deviceQuery) routeReason = '设备查询，交给 MiGPT';
          else if (!xiaoAIAnswer) routeReason = '原生答复为空，交给 MiGPT';
          else if (nativeFailure) routeReason = '原生答复命中失败话术，交给 MiGPT';
          capture?.step('receive', {
            durationMs: 0,
            detail: xiaoAIAnswer ? `${routeReason}。小爱原话：${xiaoAIAnswer}` : routeReason,
          });
          if (deviceQuery) {
            log.info('设备相关问法，跳过小爱原生回答', {
              text: msg.text,
              nativeAnswer: xiaoAIAnswer || undefined,
            });
          } else if (xiaoAIAnswer && !nativeFailure) {
            log.info('保留小爱原生回答', { answer: xiaoAIAnswer });
            /**
             * 小爱自己答上了：这一轮没有走外接模型，但用户确实听到了一句回答。
             * 记成 `native` 而不是 `model`——列表里「答了什么」要能显示它，
             * 而把它记成模型作答会在排查时误导「为什么模型没被调用」。
             *
             * 结局记为成功：这一轮确实答上了，只是答的人是小爱。以前标成
             * 「被中断」，列表里看起来像出了问题——而它恰恰是正常的一次唤醒。
             */
            capture?.answer(xiaoAIAnswer, 'native');
            answered = true;
            return { handled: true };
          }
          if (xiaoAIAnswer) {
            log.info('小爱无法回答，切换外接 LLM', { answer: xiaoAIAnswer });
          }

          const stopped = await engine.speaker.abortXiaoAI();
          if (!stopped) {
            log.warn('未能确认已停止小爱原生播报，继续切换外接 LLM');
          }

          // 优先走 MiNA TTS：不同型号的 MIoT 指令集不同，
          // xiaomi.wifispeaker.lx06 上 doAction(5, 3) 会返回 -704220025（指令不存在）。
          //
          // `blocking: true` 让 `speaker.play` 等到**设备真的念完**才返回（见
          // `packages/next/src/speaker.ts`）：逐句播报必须串行，直接连发会互相打断。
          // `stream.playbackTimeoutMs` 是每段等待的上限，设备状态不可观测时靠它兜底。
          const say = async (text: string, options?: { blocking?: boolean }) => {
            const played = options?.blocking
              ? await engine.speaker.play({
                  text,
                  blocking: true,
                  timeout: settings.stream.playbackTimeoutMs,
                })
              : await engine.speaker.play({ text });
            if (played) return true;
            try {
              return await engine.MiOT.doAction(5, 3, text);
            } catch {
              return false;
            }
          };
          /** 串行播报用：每段都等它念完；失败不外抛，交给调用方按「这轮没播出去」处理 */
          const sayBlocking = async (text: string) => {
            await say(text, { blocking: true });
          };

          await say('正在思考中');

          /**
           * 打断判据（design 决策 7）：用户说了新问题，或引擎已经停了。
           *
           * 每播一段之前都问一次；命中就取消流、丢弃剩余分片，并停掉设备侧当前播放。
           * 只清队列不停设备，会出现「已经取消但设备还在念上一句」。
           */
          let stoppedByUser = false;
          const shouldStop = () => {
            if (stoppedByUser) return true;
            const latest = (engine as { lastMsg?: { timestamp?: number } }).lastMsg;
            if ((latest?.timestamp ?? 0) > msg.timestamp) {
              stoppedByUser = true;
              return true;
            }
            if ((engine as { status?: string }).status === 'stopped') {
              stoppedByUser = true;
              return true;
            }
            return false;
          };
          const stopDevice = async () => {
            log.info('播报被打断，停止剩余分句');
            await engine.speaker.abortXiaoAI().catch(() => false);
          };

          /**
           * 回退：流式请求失败时改用非流式补全并整段播报（design 决策 6）。
           *
           * 这条覆盖「服务商不支持 stream + tools」：报错时用户的预期是「照常听到
           * 回答」，而不是一句沉默。补问答不上才报告失败，绝不出现空回复。
           */
          const fallback = async (reason: string) => {
            log.warn('流式播报回退为整段播报', { reason });
            try {
              usedModel = true;
              const text = await engine.askAI(msg, { stream: false });
              if (text.text) {
                log.info('音箱播报模型回答（回退）', { text: text.text });
                await say(text.text);
                // 回退这条是用户最终真正听到的那句：回答要记下来，
                // 否则记录里会显示「走到模型，但没有回答」
                capture?.answer(text.text, 'model');
              }
            } catch (error) {
              log.warn('回退整段播报也失败', {
                error: error instanceof Error ? error.message : String(error),
              });
            }
          };

          // 走流式：模型出一个短句就播一句，用户不必等整段生成完。
          // 真正要联网搜索时先播一句提示，避免长时间静默。
          //
          // `stream.playback=false` 时显式要非流式：完全回到旧行为（等整段生成完再
          // 一次播），不靠「流式但只播一段」去模拟——那是两条路径，迟早不一致。
          usedModel = true;
          const reply = await engine.askAI(
            msg,
            settings.stream.playback
              ? webSearch.notice
                ? {
                    onSearchStart: async () => {
                      log.info('播报搜索提示', { notice: webSearch.notice });
                      await say(webSearch.notice);
                    },
                  }
                : undefined
              : {
                  stream: false,
                  ...(webSearch.notice
                    ? {
                        onSearchStart: async () => {
                          log.info('播报搜索提示', { notice: webSearch.notice });
                          await say(webSearch.notice);
                        },
                      }
                    : {}),
                },
          );

          if (reply.stream) {
            // 按分句消费流：每句单独播是必须的——小爱对单条 TTS 文本长度有限制
            // （见 stream.maxReplyLength）。循环本身用 `playStream`（design 决策 4）：
            // 引擎默认播报与这里共用同一份实现，才不会出现两条路径各自演进。
            const result = await playStream({
              stream: reply.stream,
              play: sayBlocking,
              shouldStop,
              onCancel: stopDevice,
              onChunk: (text, index) => {
                log.info('音箱播报模型回答', { text, index: index + 1 });
              },
            });

            // 结局只有三种，必须分开处理：
            // - `canceled`：用户打断或引擎停止——不再补播，否则会把刚被打断的话再念一遍；
            // - `empty`：一个分片都没收到——回退成整段播报，总比沉默好；
            // - `played`：把流念完了。若生成以报错收尾，已经念出去的部分保持原样。
            if (result.status === 'empty') {
              const outcome = await reply.stream.done;
              if (!outcome.ok) {
                await fallback(outcome.error.message);
              } else {
                await fallback('流式没有返回任何分片');
              }
            } else if (result.status === 'played') {
              const outcome = await reply.stream.done;
              if (!outcome.ok) {
                // 已经播出去一部分再报错：补问会产生两段语义不连贯的回答，
                // 只记日志。用户至少听到了一些内容，比再念一遍更好。
                log.warn('流式生成中途报错，保留已播出内容', { error: outcome.error.message });
              }
            }
            /**
             * 记下真正播出去的内容（按分片顺序拼回整段）。
             *
             * 三个分支都要记：`canceled` 也把已经念出去的部分留下——那是用户
             * 实际听到的话；`empty` 时回退分支自己会记，这里不重复。
             */
            const spoken = result.chunks.join('');
            if (spoken) capture?.answer(spoken, 'model');
          } else if (reply.text) {
            // 非流式分支（显式 `stream: false` 或供应商不支持流）照旧整段播。
            log.info('音箱播报模型回答', { text: reply.text });
            await say(reply.text);
            capture?.answer(reply.text, 'model');
          }

          // 阻止引擎再走默认的 MiNA TTS 链路。
          answered = true;
          return { handled: true };
        } catch (caught) {
          voiceError = (caught as Error)?.message ?? String(caught);
          throw caught;
        } finally {
          /**
           * 收尾一律走 `finally`：失败时最需要这条记录，写在成功路径上就恰好把它漏掉。
           *
           * 没走到「回答」这一步（保留小爱原生回答、或中途抛错）时如实标注：
           * 前者不是失败，是这次根本没走外接模型；后者才标失败。
           *
           * `step` 必须写在 `finish` **之前**：`finish` 会把分段落库，之后再打点只有
           * 内存里的数组会变，库里那一条永远停在「走到一半」——以前就是这样。
           *
           * 只有真调过外接模型才打 `model` 段：小爱原生回答那一轮没有模型参与，
           * 给它画一段「模型作答」会让页面显示一个根本没发生的环节。
           */
          if (!voiceError && usedModel)
            capture?.step('model', { durationMs: Date.now() - startedAt });
          capture?.finish(
            voiceError
              ? { outcome: 'failed', error: voiceError }
              : { outcome: answered ? 'ok' : 'interrupted' },
          );
        }
      });
    },
  };
}
