import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { playStream } from '@mi-gpt/engine/playback';
import { type MiGPTConfig, MiService } from '@mi-gpt/next';
import { detectDeviceQuery } from '@mi-gpt/openai';
import type { ToolCallRecord } from '@mi-gpt/openai/tools/types';
import type { LogSettings } from '@mi-gpt/utils/log';
import { parse as parseYaml } from 'yaml';

import { createMemoryPort } from './memory/port.js';
import { createToolResultCache } from './memory/toolcache.js';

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
 * 1. 环境变量 —— **密钥只能来自这里**，镜像和 ConfigMap 里永远不放凭据；
 * 2. 配置文件 `CONFIG_FILE`（默认 `/etc/migpt/app.yaml`，由 ConfigMap 挂载）；
 * 3. 本文件的默认值。
 *
 * 这样分工的理由：提示词、搜索策略、超时、日志级别这类「会经常调、调一次要重启」
 * 的项放 ConfigMap，改完重启即生效，不用重建镜像；账号和密钥留在环境变量，
 * ConfigMap 因此可以公开查看、随手编辑，泄露风险为零。
 */
export const kDefaultConfigFile = '/etc/migpt/app.yaml';

/** 环境变量名（空字符串表示这一项不允许用环境变量覆盖） */
const kEnv = {
  port: 'PORT',
  apiToken: 'API_TOKEN',
  logLevel: 'LOG_LEVEL',
  logFormat: 'LOG_FORMAT',
  logMaxField: 'LOG_MAX_FIELD',
  logLlmDump: 'LOG_LLM_DUMP',
  openaiModel: 'OPENAI_MODEL',
  openaiProxy: 'OPENAI_ENABLE_PROXY',
  openaiTimeout: 'OPENAI_TIMEOUT_MS',
  location: 'LOCATION',
  webSearchEnabled: 'WEB_SEARCH_ENABLED',
  webSearchStrategy: 'WEB_SEARCH_STRATEGY',
  webSearchProvider: 'WEB_SEARCH_PROVIDER',
  webSearchNotice: 'WEB_SEARCH_NOTICE',
  webSearchRules: 'WEB_SEARCH_RULES_FILE',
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
  historyMaxLength: 'HISTORY_MAX_LENGTH',
  memoryEnabled: 'MEMORY_ENABLED',
  memoryDir: 'MEMORY_DIR',
  memoryTtl: 'MEMORY_TTL_SECONDS',
  memoryMaxTurns: 'MEMORY_MAX_TURNS',
  memoryEpisodeEnabled: 'MEMORY_EPISODE_ENABLED',
  memoryEpisodeDays: 'MEMORY_EPISODE_DAYS',
  memoryEpisodeMax: 'MEMORY_EPISODE_MAX',
  memoryEpisodeBudget: 'MEMORY_EPISODE_BUDGET',
  memoryCacheEnabled: 'TOOL_CACHE_ENABLED',
  toolsFile: 'TOOLS_FILE',
  toolsRecordsEnabled: 'TOOLS_RECORDS_ENABLED',
  toolsRecordsMaxRows: 'TOOLS_RECORDS_MAX_ROWS',
  maxReplyLength: 'MAX_REPLY_LENGTH',
  heartbeat: 'SPEAKER_HEARTBEAT_MS',
} as const;

function env(name: string): string | undefined {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

function envBool(name: string, fallback: boolean) {
  const v = env(name);
  if (v === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

/**
 * 配置文件的读取状态。
 *
 * `error` 只用来告诉用户「你挂了这个文件但读不出来」，不阻止启动：
 * 服务照常用默认值跑起来、/health 里能看到问题，比反复崩重启好排查。
 */
export interface ConfigFileState {
  path?: string;
  loaded: boolean;
  error?: string;
  /**
   * 只用于提示：默认路径读不到、但同目录还躺着一份旧的 `app.json`。
   *
   * 本版本只认 YAML，绝不读它；记下来只是为了让「升级后配置静默失效」变成一条
   * 看得见的告警——否则用户只会看到 loaded=false，不知道是文件名没跟着改。
   */
  legacyFile?: string;
}

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 默认路径读不到时，看一眼同目录是否还留着旧的 JSON 配置文件。
 *
 * 只做存在性判断，**绝不读取内容**：本版本只认 YAML。返回值仅用于打一条告警，
 * 让「升级后忘了改 ConfigMap 键名」这种静默失效变成看得见的问题。
 */
function findLegacyJson(configPath: string): string | undefined {
  const legacy = join(dirname(configPath), 'app.json');
  if (legacy === configPath) return undefined;
  return existsSync(legacy) ? legacy : undefined;
}

/**
 * 按点分路径读配置文件里的值，同时把类型/取值不对的项记进 `invalid`。
 *
 * 用显式读取而不是「深合并整个对象」，是为了每个字段都有类型校验和明确的环境
 * 变量覆盖点；未知键会被忽略，ConfigMap 里留 `_comment` 之类的注释键不会报错。
 */
function createReader(file: PlainObject) {
  const invalid: string[] = [];

  const at = (path: string): unknown => {
    let cursor: unknown = file;
    for (const key of path.split('.')) {
      if (!isPlainObject(cursor)) return undefined;
      cursor = cursor[key];
    }
    return cursor;
  };

  const fail = (label: string, expected: string, actual: unknown) => {
    invalid.push(`${label} 应为${expected}，实际是 ${JSON.stringify(actual)}`);
  };

  const reader = {
    invalid,

    /** 环境变量优先，其次配置文件，最后默认值 */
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
      if (envName && env(envName) !== undefined) return envBool(envName, fallback);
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
  };

  return reader;
}

/** 解析后的非敏感配置 */
export interface AppSettings {
  port: number;
  apiToken?: string;
  log: LogSettings;
  openai: {
    model?: string;
    enableProxy: boolean;
    timeoutMs: number;
    webSearch: {
      enabled: boolean;
      strategy: 'auto' | 'hybrid' | 'rule' | 'tools';
      provider: 'exa' | 'local' | 'responses';
      notice: string;
      rulesFile: string;
      exa: { limit: number; timeout: number; maxSnippetLength: number };
      localSearch: { endpoint: string; limit: number; timeout: number };
    };
    /**
     * 高德地点搜索：和 `webSearch` 完全独立的开关与凭据。
     *
     * Key 只能来自环境变量 `AMAP_API_KEY`——配置文件会被挂成 ConfigMap，
     * 谁都能看，凭据不放那儿。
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
     * 全部字段都不敏感，所以都能落进配置文件（不像 `amap.apiKey` 只走环境变量）。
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
     * 登录态。全部字段都不敏感，所以都能落进配置文件。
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
   * 工作记忆：把最近若干轮对话落盘，跨重启恢复。
   *
   * 默认**开启**且不改变任何对外行为——它只是让「进程重启后接不住上一句」
   * 这件事不再发生。要回到旧行为，`MEMORY_ENABLED=0` 一行即可。
   */
  memory: {
    enabled: boolean;
    /** 落盘根目录；默认在持久卷上 */
    dir: string;
    /** 静默时长（秒）：超过它的历史在恢复时丢弃，与既有 session 语义一致 */
    ttlSeconds: number;
    /** 恢复的历史条数上限；为 0 表示跟随 `context.historyMaxLength` */
    maxTurns: number;
    /**
     * 情节检索：隔天问「上次说的那家店」时把更早的对话召回进提示词。
     *
     * 与工作记忆是**两套保留期**，这点必须分清：工作记忆只看最近 600 秒，
     * 启动时还会把更早的行裁掉；情节则按天保留，是「隔天还能想起来」的唯一来源。
     */
    episode: {
      enabled: boolean;
      /** 保留天数：超过的条目不再参与召回 */
      days: number;
      /** 总条数上限，超出淘汰最旧的 */
      maxEntries: number;
      /** 注入字符预算：与事实/摘要共享总预算时，这只是情节自己那一段的上限 */
      budgetChars: number;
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
   * `file` 是运行期清单的位置（默认持久卷上的 `/data/tools.yaml`），
   * `TOOLS_FILE` 可把它指向别处（那种来源是只读的）。
   * `records` 控制调用记录：关掉之后工具照常执行，只是不留痕。
   */
  tools: {
    file: string;
    records: { enabled: boolean; maxRows: number };
  };
  stream: { maxReplyLength: number };
  speaker: { heartbeat: number };
  callAIKeywords: string[];
  /** 配置文件的状态：挂没挂、读到没有、哪一项写错了 */
  configFile: ConfigFileState;
  /** 配置文件里类型/取值不对的项，供 /health 上报 */
  invalid: string[];
}

/**
 * 默认系统提示词。
 *
 * 带 `{time}` 的原因：模型训练数据里没有「今天」，不给时间就只能猜——
 * 「今天星期几」「明天几号」这类问题的答案会随对话日期漂移。`{time}`
 * 由 `@mi-gpt/chat` 在装配消息时替换成东八区的当前时间（含星期）。
 *
 * 只写在**默认值**里、不做强制追加：配置文件与环境变量的优先级更高，
 * 部署者自定义的提示词会被原样发送，不额外拼东西。
 */
const kDefaultPromptSystem =
  '你是一个智能助手，请用简洁的语言回答用户的问题，每次回答控制在150字以内。当前的日期、星期与时间是：{time}。';
const kDefaultSearchNotice = '我去搜索一下，请稍等。';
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
 * 意图判定声明文件的默认路径。
 *
 * 默认是**空字符串**：规则本来就写在代码里（`@mi-gpt/openai` 的
 * `src/intent.yaml`，构建时内联进产物），不需要运行时再去磁盘上找一个
 * 不存在的文件，也就不会每次启动都刷一条「文件读不到」的告警。
 *
 * 只有想「不改镜像就调词表」时才需要外部文件：设 `WEB_SEARCH_RULES_FILE`
 * 或在配置文件里写 `openai.webSearch.rulesFile`，它优先于内置规则。
 */
const kDefaultRulesFile = '';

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
 * 读配置文件并和环境变量合成最终设置。
 *
 * 配置文件不存在不算错误（本地开发就没有这个文件，直接走默认值 + 环境变量）；
 * 显式给了 `CONFIG_FILE` 却读不到、或 YAML 写坏了，才算配置问题。
 *
 * `filePath` 用于读运行期配置（持久卷上那份）：传了就按它读，且读不到算错误——
 * 调用方明确要求读这个文件，静默回落默认值会让「配置没生效」变得无从查起。
 * 不传时行为与从前完全一致：`CONFIG_FILE` > 默认路径，路径不存在不算错。
 */
export function loadAppSettings(filePath?: string): AppSettings {
  const explicitPath = env('CONFIG_FILE');
  const path = filePath ?? explicitPath ?? kDefaultConfigFile;
  // 运行期配置是「点名要读的文件」，读不到必须报错；默认路径读不到是正常情况
  const mustExist = filePath !== undefined || explicitPath !== undefined;

  let file: PlainObject = {};
  const configFile: ConfigFileState = { path, loaded: false };

  try {
    const raw = readFileSync(path, 'utf8');
    const parsed: unknown = parseYaml(raw);
    if (!isPlainObject(parsed)) {
      configFile.error = '根节点必须是 YAML 映射';
    } else {
      file = parsed;
      configFile.loaded = true;
    }
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') {
      // 没挂配置文件是正常情况（本地开发就是这样），只有当用户显式指定了路径才算错
      if (mustExist) configFile.error = `CONFIG_FILE 指向的文件不存在：${path}`;
      // 不管是默认路径还是显式指定，都看一眼同目录是否还留着旧的 app.json：
      // 硬切换最常见的故障就是文件名没跟着改，只提示、绝不读取
      configFile.legacyFile = findLegacyJson(path);
    } else {
      configFile.error = `无法解析配置文件 ${path}：${message}`;
    }
  }

  const reader = createReader(file);

  const settings: AppSettings = {
    port: reader.number(kEnv.port, 'server.port', 3000, 1),
    apiToken: env(kEnv.apiToken),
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
      enableProxy: reader.boolean(kEnv.openaiProxy, 'openai.enableProxy', false),
      timeoutMs: reader.number(kEnv.openaiTimeout, 'openai.timeoutMs', 60000, 1),
      webSearch: {
        enabled: reader.boolean(kEnv.webSearchEnabled, 'openai.webSearch.enabled', false),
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
          env('EXA_API_KEY') ? 'exa' : 'local',
        ),
        notice: reader.stringAllowEmpty(
          kEnv.webSearchNotice,
          'openai.webSearch.notice',
          kDefaultSearchNotice,
        ),
        rulesFile: reader.string('', 'openai.webSearch.rulesFile', kDefaultRulesFile),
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
      // 高德地点搜索：默认关闭，Key 只从环境变量来（配置文件会被挂成 ConfigMap）
      amap: {
        enabled: reader.boolean(kEnv.amapEnabled, 'openai.amap.enabled', false),
        apiKey: env(kEnv.amapApiKey) ?? '',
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
      // 实时行情：默认关闭，不需要任何 Key（接口公开），所以全部字段都能进配置文件
      market: {
        enabled: reader.boolean(kEnv.marketEnabled, 'openai.market.enabled', false),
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
      episode: {
        enabled: reader.boolean(kEnv.memoryEpisodeEnabled, 'memory.episode.enabled', true),
        // 7 天：足够覆盖「上次」「前几天」这类指代，又不至于把半年前的对话捞回来
        days: reader.number(kEnv.memoryEpisodeDays, 'memory.episode.days', 7, 1),
        maxEntries: reader.number(kEnv.memoryEpisodeMax, 'memory.episode.maxEntries', 2000, 1),
        // 400 字符：与 design D8 给情节层的配额一致
        budgetChars: reader.number(kEnv.memoryEpisodeBudget, 'memory.episode.budgetChars', 400, 1),
      },
    },
    toolCache: {
      enabled: reader.boolean(kEnv.memoryCacheEnabled, 'toolCache.enabled', true),
    },
    tools: {
      // 运行期清单的位置。`TOOLS_FILE` 指向的路径按只读处理（见 tools-store.ts）。
      file: reader.string(kEnv.toolsFile, 'tools.file', '/data/tools.yaml'),
      records: {
        enabled: reader.boolean(kEnv.toolsRecordsEnabled, 'tools.records.enabled', true),
        // 保留上限：一条记录约 200 字节，5000 行约 1 MB，相对 1Gi 持久卷可忽略。
        // min 传 1：0 在这里没有意义（关掉记录请用 TOOLS_RECORDS_ENABLED），
        // 写 0 会被记进 invalid 而不是静默变成「永远清空」。
        maxRows: reader.number(kEnv.toolsRecordsMaxRows, 'tools.records.maxRows', 5000, 1),
      },
    },
    stream: {
      maxReplyLength: reader.number(kEnv.maxReplyLength, 'stream.maxReplyLength', 100, 1),
    },
    speaker: {
      heartbeat: reader.number(kEnv.heartbeat, 'speaker.heartbeat', 500, 500),
    },
    callAIKeywords: reader.stringArray('', 'callAIKeywords', ['']),
    configFile,
    invalid: reader.invalid,
  };

  // `WEB_SEARCH_RULES_FILE` 要允许「显式关掉」：设成空字符串表示不读外部规则文件，
  // 这与「没设置、用默认路径」是两件事，所以单独处理。
  const rulesFromEnv = process.env[kEnv.webSearchRules];
  if (rulesFromEnv !== undefined) {
    settings.openai.webSearch.rulesFile = rulesFromEnv.trim();
  }

  return settings;
}

/**
 * 列出当前缺失的必需环境变量名（只返回变量名，不含任何值）。
 *
 * 让服务在凭据未配置时照常启动并对外报告缺什么，而不是崩溃重启。
 * 这些项只能来自环境变量——密钥不进镜像，也不进 ConfigMap。
 */
export function missingEnv(): string[] {
  const missing: string[] = [];
  const passToken = env('MI_PASS_TOKEN');

  if (!passToken) {
    if (!env('MI_USER_ID')) missing.push('MI_USER_ID');
    if (!env('MI_PASSWORD')) missing.push('MI_PASSWORD');
  }
  if (!env('MI_DID')) missing.push('MI_DID');
  if (!env('OPENAI_BASE_URL')) missing.push('OPENAI_BASE_URL');
  if (!env('OPENAI_API_KEY')) missing.push('OPENAI_API_KEY');

  return missing;
}

/** onMessage 里只用到这两个级别，收窄接口便于测试替身 */
export interface MessageLogger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
}

/**
 * 从「设置 + 环境变量」组装 MiGPT 配置。
 *
 * 非敏感项来自 `settings`（配置文件或环境变量），账号和密钥只读环境变量：
 * 镜像里不含任何凭据，ConfigMap 里也不含。
 */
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
): MiGPTConfig {
  const passToken = env('MI_PASS_TOKEN');
  const userId = env('MI_USER_ID');
  const password = env('MI_PASSWORD');

  if (!passToken && !(userId && password)) {
    throw new Error('缺少小米账号配置：请设置 MI_USER_ID + MI_PASSWORD，或 MI_PASS_TOKEN');
  }

  const did = env('MI_DID');
  if (!did) {
    throw new Error('缺少音箱名称：请设置 MI_DID（米家里显示的名字）');
  }

  const apiKey = env('OPENAI_API_KEY');
  const baseURL = env('OPENAI_BASE_URL');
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
      // 云端直连，默认不走代理；需要时设 HTTP_PROXY 并把此项设为 true
      enableProxy: settings.openai.enableProxy,
      webSearch: {
        enabled: webSearch.enabled,
        // 决定「要不要搜」：hybrid（规则强制 + 模型兜底，默认）/ rule / tools / auto
        strategy: webSearch.strategy,
        // 联网方式：exa（Exa 搜索 API，最稳）/ local（抓必应页面）/ responses（服务商自带）
        // 默认 local；配置了 EXA_API_KEY 就自动优先用 exa。
        provider: webSearch.provider,
        // 外部规则文件：挂载一份 JSON 到容器里并指向它，改关键词就不用重建镜像。
        rulesFile: webSearch.rulesFile,
        // 本地型问题（天气、限行、油价…）的搜索词会补上这个地名，
        // 否则「今天天气」搜回来的是随机某个城市的结果。
        location,
        exa: {
          apiKey: env('EXA_API_KEY') ?? '',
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
     */
    memory: () =>
      createMemoryPort({
        enabled: settings.memory.enabled,
        dir: settings.memory.dir,
        scope: did,
        ttlSeconds: settings.memory.ttlSeconds,
        // 0 表示跟随模型可见历史的上限：两个口径必须一致，否则多出来的部分喂进去
        // 会让 `_addMessage` 的追加逻辑静默失效。
        maxTurns: settings.memory.maxTurns || settings.context.historyMaxLength,
        // 情节检索与工作记忆是两套保留期：前者按天，后者只看最近几分钟。
        // 分开配，改一个不会动另一个。
        episode: {
          enabled: settings.memory.episode.enabled,
          days: settings.memory.episode.days,
          maxEntries: settings.memory.episode.maxEntries,
          budgetChars: settings.memory.episode.budgetChars,
        },
        log,
      }),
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
    stream: {
      maxReplyLength: settings.stream.maxReplyLength,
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
      if (deviceQuery) {
        log.info('设备相关问法，跳过小爱原生回答', {
          text: msg.text,
          nativeAnswer: xiaoAIAnswer || undefined,
        });
      } else if (xiaoAIAnswer && !isXiaoAIAnswerFailure(xiaoAIAnswer)) {
        log.info('保留小爱原生回答', { answer: xiaoAIAnswer });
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
      const say = async (text: string) => {
        if (await engine.speaker.play({ text })) return true;
        try {
          return await engine.MiOT.doAction(5, 3, text);
        } catch {
          return false;
        }
      };

      await say('正在思考中');

      // 走流式：模型出一个短句就播一句，用户不必等整段生成完。
      // 真正要联网搜索时先播一句提示，避免长时间静默。
      const reply = await engine.askAI(
        msg,
        webSearch.notice
          ? {
              onSearchStart: async () => {
                log.info('播报搜索提示', { notice: webSearch.notice });
                await say(webSearch.notice);
              },
            }
          : undefined,
      );

      if (reply.stream) {
        // 按分句消费流：每句单独播是必须的——小爱对单条 TTS 文本长度有限制
        // （见 stream.maxReplyLength）。循环本身用 `playStream`（design 决策 4）：
        // 引擎默认播报与这里共用同一份实现，才不会出现两条路径各自演进。
        //
        // 这里暂不传 `shouldStop`：本次是纯重构，对外行为与改动前完全一致；
        // 打断（用户开口/引擎停止时停播并清空队列）留到 4.4 再加。
        await playStream({
          stream: reply.stream,
          play: async (text) => {
            log.info('音箱播报模型回答', { text });
            await say(text);
          },
        });
      } else if (reply.text) {
        // 非流式分支（显式 `stream: false` 或供应商不支持流）照旧整段播。
        log.info('音箱播报模型回答', { text: reply.text });
        await say(reply.text);
      }

      // 阻止引擎再走默认的 MiNA TTS 链路。
      return { handled: true };
    },
  };
}
