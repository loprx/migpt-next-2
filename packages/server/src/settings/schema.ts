/**
 * 设置页的**唯一来源**：哪些项能改、改完何时生效、值从哪来。
 *
 * # 为什么这份表在服务端
 *
 * 「生效时机」是对实现的断言，不是文案。把它写在前端，改一处实现就要同时改前端
 * 那张表，迟早会漏；而症状是「页面说立即生效、实际要重启」——比不标注更糟。放在
 * 服务端、随字段清单一并下发，就只有一处需要维护。
 *
 * 判据也不是靠直觉分类，而是逐项去代码里找它的读取点：
 *
 * - `instant`：下一次请求 / 下一轮对话就按新值执行（`store.current` 每请求现取）；
 * - `instant-interrupts`：技术上立即生效，但会让正在进行的使用中断；
 * - `restart`：进程启动期只读一次。
 *
 * # 三个例外项，以及它们各自的原因
 *
 * 1. `basePath`、`apiToken` 是**每请求现取**的（`index.ts` 的 handler 先取
 *    `store.current`，再算前缀、再判鉴权），所以改完立即生效——但页面地址会当场
 *    换掉、或所有已登录浏览器立刻 401。这类必须单独一档并写清后果。
 * 2. `memory.dir` 一旦热改会造成两个库并存：对话侧走 `ChatBot.init →
 *    createMemoryPortForSettings`（跟着热加载重建），而 `createRequestStore` 只构造
 *    一次。两个组件从此指向不同的 SQLite 文件，「请求记录」与「记忆」里的时间线
 *    对不上，且谁都不会报错。所以它是 `restart`，并且不允许在页面改。
 * 3. `port` 由容器与 Ingress 共同决定，改它要重建 Pod，页面只显示不给改。
 *
 * # 为什么密钥项借用点分路径
 *
 * `openai.apiKey` 这样的路径在设置库里并不存在（密钥进 `secrets` 表，不进 `config` 表），但页面
 * 需要「模型地址、模型、密钥」三项并排显示，用同名路径最不容易让人以为它们存在
 * 两个地方。`storage: 'store'` 明确标出它真正的落点。
 */
import type { AppSettings } from '../config.js';

export type SettingGroup =
  | 'model'
  | 'speaker'
  | 'services'
  | 'memory'
  | 'records'
  | 'prompt'
  | 'appearance';

/** 生效时机三档；顺序即严重程度，便于前端按档位排版 */
export type EffectiveLevel = 'instant' | 'instant-interrupts' | 'restart';

/** 取值落点 */
export type SettingStorage = 'config' | 'store' | 'env';

export type SettingType =
  | 'boolean'
  | 'number'
  | 'string'
  | 'text'
  | 'enum'
  | 'stringArray'
  /** 词表：页面上是一组可增删的条目，语义见 `wordlists.*` 的字段说明 */
  | 'wordlist'
  /** 密钥：没设登录凭据时只回掩码；设了则回明文供页面预填核对 */
  | 'secret'
  /** 只从环境变量来的凭据：只回「配没配」，连掩码都不回 */
  | 'credential';

export interface SettingField {
  /** 点分路径；设置库里的项就是它，密钥项是页面上的同名展示路径 */
  path: string;
  /**
   * 设置库 `config` 表里的真实键路径；与 `path` 不同时才写。
   *
   * 为什么需要它：`path` 是 `AppSettings` 的字段路径（页面与代码读值都用它），
   * 而库里的键名有几处并不相同——`AppSettings.port` 在库里是
   * `server.port`，`openai.amap.timeout` 在库里是 `openai.amap.timeoutMs`，
   * `requests.enabled` 在库里是 `requests.records.enabled`。
   *
   * 不写这一项的后果不是报错，而是**写入静默失效**：`config.ts` 的 reader 按
   * 库里的键取值，写到 `port` 这个键上它永远读不到，页面显示保存成功、行为不变。
   * 正是本变更最想消灭的那类故障，所以差异必须显式登记、并由测试逐项核对。
   */
  configPath?: string;
  group: SettingGroup;
  label: string;
  /** 一句「它影响什么」，供页面做副标题 */
  desc?: string;
  type: SettingType;
  level: EffectiveLevel;
  /** 结构上是否允许编辑（不看当前值是否已被环境变量固定） */
  editable: boolean;
  /** `editable: false` 时必须写清原因，不能只禁用 */
  reason?: string;
  storage: SettingStorage;
  /** 对应的环境变量名；库内项也表示「它可能被谁覆盖」 */
  env?: string;
  /** `instant-interrupts` 必须写清后果 */
  interrupt?: string;
  options?: string[];
  /**
   * 枚举项的中文显示名：`options` 是存进库里的值（稳定、可被环境变量书写），
   * 页面显示这一份。不写就用原值——像 `text` / `json` 这种本身就够清楚。
   */
  optionLabels?: Record<string, string>;
  min?: number;
  max?: number;
  /** 数值项的单位，页面直接跟在输入框后面 */
  unit?: string;
  /** 该值有硬上限时说明它是多少（例如请求记录条数） */
  cappedBy?: number;
  /**
   * 这一项保存后还需要点「启动通道」才生效（小米账号凭据）。
   *
   * 与 `level: 'restart'` 的区别：`restart` 指「进程重启」，而这一项**不需要**重启
   * 进程——只要用户按下启动/重启通道。混成同一档会让文案说成「要重启服务」，
   * 而用户其实点一下就够。
   */
  needsChannelRestart?: boolean;
  /**
   * 这一项存在密钥表里，但**不是秘密、无条件回显当前值**。
   *
   * 只有 `openai.baseURL` 用：它会写进 `secrets` 表，只是因为解析链（环境变量 >
   * 库内值）和 Key 共用一套，而不是因为它需要保密。
   *
   * 与「设了登录凭据就回明文」（`echoSecrets`）的区别：那一档的前提是登录者通过了
   * 鉴权；这一项连没人登录时也要回显，因为地址本身不是凭据，而它写错的后果恰恰是
   * 「对话被发往别的服务器」，用户必须能核对。
   *
   * 置真的效果：`value` 照常回显、输入框预填当前值、不显示掩码；写入路径与鉴权门
   * 不变（仍走密钥表、仍受 `API_TOKEN` 那道门保护）。
   */
  revealValue?: boolean;
  /**
   * 这一项属于哪些工具（工具清单里的 `name`）。
   *
   * 不填 = 平台项（端口、前缀、登录凭据、小米账号、词表），留在设置页；填了则由
   * 工具页按「工具 → 展开面板」渲染，设置页的 `services` 组跳过它。共用字段
   * （`openai.amap.*` 同时属于三条高德工具）自然在多个面板出现，面板据此补一句
   * 「与 X、Y 共用同一个值」。
   *
   * 名字必须存在于内置清单里，否则面板永远不出现——`tests/settings-schema.test.mjs`
   * 逐项核对，防止写错变成静默的空面板。
   */
  tools?: string[];
}

/**
 * 分组顺序与标题。
 *
 * `appearance` 没有服务端字段：外观偏好只存在浏览器里（`localStorage`），不落
 * `app.yaml`。它列在这里是为了让「分组顺序」只有一处定义——页面按这个顺序渲染，
 * 外观卡片自己填进去即可。
 */
export const kSettingGroups: Array<{ id: SettingGroup; title: string }> = [
  // 不写 groups 的 desc：它只能把下面一屏字段的标签再念一遍（「模型地址、密钥与请求开销」），
  // 而字段就在同一张卡里。留一句只在特定状态下才成立的话才有价值，那种话归字段自己。
  { id: 'model', title: '大模型' },
  { id: 'speaker', title: '音箱与设备' },
  { id: 'services', title: '联网与外部服务' },
  { id: 'memory', title: '记忆' },
  { id: 'records', title: '记录与缓存' },
  { id: 'prompt', title: '提示词与地区' },
  { id: 'appearance', title: '外观' },
];

/** 小米账号相关的变量：可在页面填写，保存后要点启动通道才生效 */
const kCredentialEnv = ['MI_USER_ID', 'MI_PASSWORD', 'MI_PASS_TOKEN'] as const;

const kInterruptBasePath = '改完立即生效，但当前地址当场失效：请用新地址重新打开页面。';
const kInterruptApiToken =
  '改完立即生效，但除当前这个浏览器外，其它已登录的浏览器会立刻被退回登录页。';

/** 字段清单。顺序即页面内同一分组里的展示顺序。 */
export const kSettingFields: SettingField[] = [
  // ── 大模型 ────────────────────────────────────────────────────────────────
  {
    path: 'openai.baseURL',
    group: 'model',
    label: '模型请求地址',
    desc: '以 /v1 结尾，不含 /chat/completions。',
    type: 'secret',
    level: 'instant',
    editable: true,
    storage: 'store',
    env: 'OPENAI_BASE_URL',
    // 地址不是秘密：存密钥表只因与 Key 共用解析链，页面必须能看清现在连的是哪台
    revealValue: true,
  },
  {
    path: 'openai.apiKey',
    group: 'model',
    label: '模型 API Key',
    desc: '保存后立即用于下一次请求；正在生成的那一轮会中断。',
    type: 'secret',
    level: 'instant',
    editable: true,
    storage: 'store',
    env: 'OPENAI_API_KEY',
  },
  {
    path: 'openai.model',
    group: 'model',
    label: '模型名',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'OPENAI_MODEL',
  },
  /**
   * 蒸馏用的模型与前三个"模型"项共用同一台主机与同一个 Key，只是换一个更便宜的
   * 模型名。所以它归在「大模型」组里紧挨着「模型名」，不留在「记忆」组：那边看
   * 不到请求地址与 Key，单看一个模型名会让人以为还要另配一套连接。
   *
   * 默认 `deepseek-chat`（蒸馏只把一段对话压成 JSON，小模型足够，见 config.ts）；
   * 想跟主模型走就把值清空——空值表示"沿用「模型名」"。
   */
  {
    path: 'memory.distill.model',
    group: 'model',
    label: '蒸馏用模型',
    desc: '记忆蒸馏专用；默认 deepseek-chat，清空则沿用上面的「模型名」。',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_DISTILL_MODEL',
  },
  {
    path: 'openai.timeoutMs',
    group: 'model',
    label: '单次模型请求超时',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'OPENAI_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
  },
  {
    path: 'stream.maxReplyLength',
    group: 'model',
    label: '单句播报长度上限',
    desc: '小爱对单条 TTS 文本有长度限制，超过会被拒播。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MAX_REPLY_LENGTH',
    min: 1,
    unit: '字',
  },
  {
    path: 'stream.minReplyLength',
    group: 'model',
    label: '单句最短长度',
    desc: '不足这个长度的碎句并入下一段一起播，避免「好的。」被单独念出来。首句不受此限。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MIN_REPLY_LENGTH',
    min: 1,
    unit: '字',
  },
  {
    path: 'stream.playback',
    group: 'model',
    label: '边生成边播报',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'STREAM_PLAYBACK',
  },
  {
    path: 'stream.playbackTimeoutMs',
    group: 'model',
    label: '单句等待播放结束的上限',
    desc: '设备播放状态查不到时用来兜底：到点就播下一句，避免永久停在一句上。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'STREAM_PLAYBACK_TIMEOUT_MS',
    min: 1000,
    unit: '毫秒',
  },
  {
    path: 'speaker.heartbeat',
    group: 'speaker',
    label: '音箱通道心跳',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'SPEAKER_HEARTBEAT_MS',
    min: 500,
    unit: '毫秒',
  },
  {
    path: 'context.historyMaxLength',
    group: 'model',
    label: '上下文保留条数',
    desc: '喂给模型的历史消息上限；0 表示不带历史。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'HISTORY_MAX_LENGTH',
    min: 0,
    unit: '条',
  },

  // ── 联网与外部服务 ──────────────────────────────────────────────────────
  {
    path: 'openai.webSearch.enabled',
    group: 'services',
    label: '联网搜索',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'WEB_SEARCH_ENABLED',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.strategy',
    group: 'services',
    label: '何时搜索',
    desc: 'auto 每次都搜；hybrid 规则命中就搜、否则交给模型判断。',
    type: 'enum',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'WEB_SEARCH_STRATEGY',
    options: ['auto', 'hybrid', 'rule', 'tools'],
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.provider',
    group: 'services',
    label: '联网方式',
    desc: 'exa 最稳（需 Exa Key）；local 抓必应页面；responses 交给服务商。',
    type: 'enum',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'WEB_SEARCH_PROVIDER',
    options: ['exa', 'local', 'responses'],
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.notice',
    group: 'services',
    label: '搜索前的提示语',
    desc: '留空表示不播报。',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'WEB_SEARCH_NOTICE',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.exa.apiKey',
    group: 'services',
    label: 'Exa Key（web_search 用）',
    type: 'secret',
    level: 'instant',
    editable: true,
    storage: 'store',
    env: 'EXA_API_KEY',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.exa.limit',
    group: 'services',
    label: 'Exa 结果条数',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'EXA_LIMIT',
    min: 1,
    unit: '条',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.exa.timeout',
    configPath: 'openai.webSearch.exa.timeoutMs',
    group: 'services',
    label: 'Exa 超时',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'EXA_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.exa.maxSnippetLength',
    configPath: 'openai.webSearch.exa.maxChars',
    group: 'services',
    label: '单条摘要长度',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'EXA_MAX_CHARS',
    min: 1,
    unit: '字',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.localSearch.endpoint',
    group: 'services',
    label: '本地搜索地址',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.localSearch.limit',
    group: 'services',
    label: '本地搜索结果条数',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'WEB_SEARCH_LIMIT',
    min: 1,
    unit: '条',
    tools: ['web_search'],
  },
  {
    path: 'openai.webSearch.localSearch.timeout',
    configPath: 'openai.webSearch.localSearch.timeoutMs',
    group: 'services',
    label: '本地搜索超时',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'WEB_SEARCH_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
    tools: ['web_search'],
  },
  {
    path: 'openai.amap.enabled',
    group: 'services',
    label: '高德地点搜索',
    desc: 'search_places / search_route / search_weather 用；与联网搜索开关互不影响。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_ENABLED',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.apiKey',
    group: 'services',
    label: '高德 Key',
    type: 'secret',
    level: 'instant',
    editable: true,
    storage: 'store',
    env: 'AMAP_API_KEY',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.deviceLocation',
    group: 'services',
    label: '高德坐标系位置',
    desc: '经度,纬度（GCJ-02）。留空时工具会追问位置。',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_DEVICE_LOCATION',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.timeout',
    configPath: 'openai.amap.timeoutMs',
    group: 'services',
    label: '高德超时',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.maxResults',
    group: 'services',
    label: '高德结果条数',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_MAX_RESULTS',
    min: 1,
    unit: '条',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.radius',
    group: 'services',
    label: '搜索半径',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_RADIUS',
    min: 1,
    unit: '米',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.notice',
    group: 'services',
    label: '查地图前的提示语',
    desc: '留空表示不播报。',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_NOTICE',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.amap.weatherNotice',
    group: 'services',
    label: '查天气前的提示语',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AMAP_WEATHER_NOTICE',
    tools: ['search_places', 'search_weather', 'search_route'],
  },
  {
    path: 'openai.market.enabled',
    group: 'services',
    label: '实时行情',
    desc: 'search_quote 用，不需要任何 Key。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MARKET_ENABLED',
    tools: ['search_quote'],
  },
  {
    path: 'openai.market.quoteEndpoint',
    group: 'services',
    label: '行情接口地址',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MARKET_QUOTE_ENDPOINT',
    tools: ['search_quote'],
  },
  {
    path: 'openai.market.suggestEndpoint',
    group: 'services',
    label: '行情名称检索地址',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MARKET_SUGGEST_ENDPOINT',
    tools: ['search_quote'],
  },
  {
    path: 'openai.market.referer',
    group: 'services',
    label: '行情 Referer',
    desc: '接口有防盗链，不带直接 403。',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MARKET_REFERER',
    tools: ['search_quote'],
  },
  {
    path: 'openai.market.timeout',
    configPath: 'openai.market.timeoutMs',
    group: 'services',
    label: '行情超时',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MARKET_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
    tools: ['search_quote'],
  },
  {
    path: 'openai.homeDevice.enabled',
    group: 'services',
    label: '对话里问设备',
    desc: '需要米家已登录；不需要额外 Key。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'HOME_DEVICE_ENABLED',
    tools: ['home_device'],
  },
  {
    path: 'openai.homeDevice.maxDevices',
    group: 'services',
    label: '清单播报设备上限',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'HOME_DEVICE_MAX_DEVICES',
    min: 1,
    unit: '台',
    tools: ['home_device'],
  },
  {
    path: 'openai.homeDevice.queryTimeout',
    configPath: 'openai.homeDevice.queryTimeoutMs',
    group: 'services',
    label: '设备读取超时',
    desc: '休眠设备直连会挂到超时，所以这里要短。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'HOME_DEVICE_QUERY_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
    tools: ['home_device'],
  },
  {
    path: 'openai.homeDevice.specTimeout',
    configPath: 'openai.homeDevice.specTimeoutMs',
    group: 'services',
    label: '型号规格查询超时',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'HOME_DEVICE_SPEC_TIMEOUT_MS',
    min: 1,
    unit: '毫秒',
    tools: ['home_device'],
  },
  {
    path: 'port',
    configPath: 'server.port',
    group: 'services',
    label: '控制台端口',
    type: 'number',
    level: 'restart',
    editable: false,
    reason: '端口由容器与对外地址共同决定，改它要重建 Pod 并同步对外地址。',
    storage: 'config',
    env: 'PORT',
    min: 1,
  },
  {
    path: 'basePath',
    configPath: 'server.basePath',
    group: 'services',
    label: '控制台挂载前缀',
    type: 'string',
    level: 'instant-interrupts',
    editable: true,
    storage: 'config',
    env: 'BASE_PATH',
    interrupt: kInterruptBasePath,
  },
  {
    path: 'authCookieDays',
    configPath: 'server.authCookieDays',
    group: 'services',
    label: '登录有效期',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'AUTH_COOKIE_DAYS',
    min: 1,
    unit: '天',
  },
  {
    path: 'apiToken',
    group: 'services',
    label: '控制台登录密码',
    desc: '至少 8 个字符。',
    type: 'secret',
    level: 'instant-interrupts',
    editable: true,
    storage: 'store',
    env: 'API_TOKEN',
    interrupt: kInterruptApiToken,
  },

  // ── 记忆 ──────────────────────────────────────────────────────────────────
  {
    path: 'memory.enabled',
    group: 'memory',
    label: '工作记忆',
    desc: '把最近若干轮对话落盘，跨重启恢复。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_ENABLED',
  },
  {
    path: 'memory.dir',
    group: 'memory',
    label: '记忆库目录',
    type: 'string',
    level: 'restart',
    editable: false,
    reason:
      '改它会让记忆与请求记录指向两个不同的库：对话侧会跟着热加载重建，而请求记录存储只在进程启动时构造一次，之后两边的时间线就对不上了。',
    storage: 'config',
    env: 'MEMORY_DIR',
  },
  {
    path: 'memory.ttlSeconds',
    group: 'memory',
    label: '重启后接回的静默窗口',
    desc: '重启时只把这么久以内的历史接回上下文；不影响历史保留多久。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_TTL_SECONDS',
    min: 1,
    unit: '秒',
  },
  {
    path: 'memory.historyRetention',
    group: 'memory',
    label: '历史对话保留',
    desc: '会话页可见范围与情节召回共用这个期限；选「永久」时不按时间删，只受条数上限约束。',
    type: 'enum',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_HISTORY_RETENTION_DAYS',
    options: ['7d', '30d', '60d', '90d', '180d', '365d', '730d', 'forever'],
    optionLabels: {
      '7d': '7 天',
      '30d': '30 天',
      '60d': '60 天',
      '90d': '90 天',
      '180d': '180 天',
      '365d': '1 年',
      '730d': '2 年',
      forever: '永久',
    },
  },
  {
    path: 'memory.maxTurns',
    group: 'memory',
    label: '恢复的历史条数上限',
    desc: '0 表示跟随上下文保留条数。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_MAX_TURNS',
    min: 0,
    unit: '条',
  },
  {
    path: 'memory.episode.enabled',
    group: 'memory',
    label: '情节检索',
    desc: '隔天问「上次说的那家店」时把更早的对话召回进提示词；保留期跟随「历史对话保留」。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_EPISODE_ENABLED',
  },
  {
    path: 'memory.episode.maxEntries',
    group: 'memory',
    label: '情节条数上限',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_EPISODE_MAX',
    min: 1,
    unit: '条',
  },
  {
    path: 'memory.episode.budgetChars',
    group: 'memory',
    label: '情节注入预算',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_EPISODE_BUDGET',
    min: 1,
    unit: '字',
  },
  {
    path: 'memory.facts.enabled',
    group: 'memory',
    label: '长期事实',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_FACTS_ENABLED',
  },
  {
    path: 'memory.facts.maxEntries',
    group: 'memory',
    label: '事实条数上限',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_FACTS_MAX',
    min: 1,
    unit: '条',
  },
  {
    path: 'memory.facts.minConfidence',
    group: 'memory',
    label: '事实注入置信度门槛',
    desc: '低于它的事实落库但不注入，避免猜错的信息进提示词。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_FACTS_MIN_CONFIDENCE',
    min: 0,
    max: 1,
  },
  {
    path: 'memory.budget.factsChars',
    group: 'memory',
    label: '事实层注入预算',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_BUDGET_FACTS',
    min: 0,
    unit: '字',
  },
  {
    path: 'memory.budget.totalChars',
    group: 'memory',
    label: '记忆注入总预算',
    desc: '合计超预算时先砍事实、再砍情节；工作记忆永不被挤掉。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_BUDGET_TOTAL',
    min: 0,
    unit: '字',
  },
  {
    path: 'memory.distill.enabled',
    group: 'memory',
    label: '对话蒸馏',
    desc: '默认关闭：它要花模型调用。打开后只在静默达到阈值时跑一次。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_DISTILL_ENABLED',
  },
  {
    path: 'memory.distill.silenceSeconds',
    group: 'memory',
    label: '蒸馏静默阈值',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_DISTILL_SILENCE_SECONDS',
    min: 5,
    unit: '秒',
  },
  {
    path: 'memory.distill.dailyBudget',
    group: 'memory',
    label: '蒸馏每日调用上限',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_DISTILL_DAILY_BUDGET',
    min: 0,
    unit: '次',
  },
  {
    path: 'memory.distill.maxTurns',
    group: 'memory',
    label: '蒸馏单段条数上限',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_DISTILL_MAX_TURNS',
    min: 2,
    unit: '条',
  },
  {
    path: 'memory.distill.minConfidence',
    group: 'memory',
    label: '蒸馏写入门槛',
    desc: '比注入门槛更严：宁可少记，也不要记错。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'MEMORY_DISTILL_MIN_CONFIDENCE',
    min: 0,
    max: 1,
  },

  // ── 记录与缓存 ────────────────────────────────────────────────────────────
  {
    path: 'requests.enabled',
    configPath: 'requests.records.enabled',
    group: 'records',
    label: '请求记录',
    desc: '记录每一次提问走了哪几步、卡在哪。关掉之后问答照常。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'REQUESTS_RECORDS_ENABLED',
  },
  {
    path: 'requests.maxRows',
    configPath: 'requests.records.maxRows',
    group: 'records',
    label: '请求记录保留条数',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'REQUESTS_MAX_ROWS',
    min: 1,
    cappedBy: 5000,
    unit: '条',
  },
  {
    path: 'requests.context.enabled',
    configPath: 'requests.context.enabled',
    group: 'records',
    label: '请求上下文',
    desc: '记下每次提问逐字发给模型的提示词、工具入参与结果。关掉后只剩摘要。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'REQUESTS_CONTEXT_ENABLED',
  },
  {
    path: 'requests.context.maxTraces',
    configPath: 'requests.context.maxTraces',
    group: 'records',
    label: '上下文保留次数',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'REQUESTS_CONTEXT_MAX_TRACES',
    min: 1,
    cappedBy: 200,
    unit: '次',
  },
  {
    path: 'requests.context.maxChars',
    configPath: 'requests.context.maxChars',
    group: 'records',
    label: '单段上下文上限',
    desc: '一段提示词最多留多少字；超出保头保尾，标记已截断。',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'REQUESTS_CONTEXT_MAX_CHARS',
    min: 100,
    cappedBy: 100000,
    unit: '字',
  },
  {
    path: 'tools.records.enabled',
    group: 'records',
    label: '工具调用记录',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'TOOLS_RECORDS_ENABLED',
  },
  {
    path: 'tools.records.maxRows',
    group: 'records',
    label: '工具记录保留条数',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'TOOLS_RECORDS_MAX_ROWS',
    min: 1,
    unit: '条',
  },
  {
    path: 'devices.enabled',
    group: 'speaker',
    label: '控制台设备页',
    desc: '默认关闭：读属性是向米家发真实 RPC，有频率限制。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'DEVICES_ENABLED',
  },
  {
    path: 'devices.minIntervalSeconds',
    group: 'speaker',
    label: '设备读数最短间隔',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'DEVICES_MIN_INTERVAL_SECONDS',
    min: 0,
    unit: '秒',
  },
  {
    path: 'toolCache.enabled',
    group: 'records',
    label: '工具结果缓存',
    desc: '短期复用同一请求（天气、行情、地点），只缓存成功结果。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'TOOL_CACHE_ENABLED',
  },
  {
    path: 'log.level',
    group: 'records',
    label: '日志级别',
    type: 'enum',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'LOG_LEVEL',
    options: ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'],
  },
  {
    path: 'log.format',
    group: 'records',
    label: '日志格式',
    type: 'enum',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'LOG_FORMAT',
    options: ['text', 'json'],
  },
  {
    path: 'log.maxField',
    group: 'records',
    label: '单个日志字段上限',
    type: 'number',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'LOG_MAX_FIELD',
    min: 0,
    unit: '字',
  },
  {
    path: 'log.llmDump',
    group: 'records',
    label: '转储模型请求与响应',
    desc: '排障用；打开后日志量会明显变大。',
    type: 'boolean',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'LOG_LLM_DUMP',
  },

  // ── 小米账号与音箱 ────────────────────────────────────────────────────────
  {
    path: 'mi.did',
    group: 'speaker',
    label: '音箱名称（MI_DID）',
    type: 'string',
    level: 'restart',
    editable: true,
    storage: 'config',
    env: 'MI_DID',
    needsChannelRestart: true,
  },

  // ── 提示词与地区 ──────────────────────────────────────────────────────────
  {
    path: 'profile.location',
    group: 'prompt',
    label: '所在地区',
    desc: '同时影响提示词与本地型搜索词。',
    type: 'string',
    level: 'instant',
    editable: true,
    storage: 'config',
    env: 'LOCATION',
  },
  {
    path: 'prompt.system',
    group: 'prompt',
    label: '系统提示词',
    type: 'text',
    level: 'instant',
    editable: true,
    storage: 'config',
  },
  {
    path: 'callAIKeywords',
    group: 'prompt',
    label: '唤醒词',
    type: 'stringArray',
    level: 'instant',
    editable: true,
    storage: 'config',
  },

  // ── 意图判定词表 ───────────────────────────────────────────────────────────
  /**
   * 四类词表各一条。
   *
   * 语义只有一处在讲，其余三处照抄：**键不存在 = 沿用内置；空数组 = 关闭该类**。
   * 页面把「关闭」做成一个需要确认的动作，因为清空列表与沿用默认在表面上都是
   * 「一条都没有」，行为却相反——用户以为自己恢复默认，实际把天气识别关掉了。
   *
   * `storage: 'config'` 指落点（`config` 表），但**不经 `createReader`**：
   * `@mi-gpt/openai` 的模块状态由 `applyWordlistOverrides` 直接装配。
   */
  {
    path: 'wordlists.fresh',
    group: 'services',
    label: '联网触发词',
    desc: '命中就联网取最新资料。留空表示沿用内置清单；清空并确认则关闭按关键词触发联网。',
    type: 'wordlist',
    level: 'instant',
    editable: true,
    storage: 'config',
  },
  {
    path: 'wordlists.local',
    group: 'services',
    label: '本地型问题词',
    desc: '命中就把所在地区补进搜索词（天气、限行、油价…）。留空沿用内置；清空并确认则不再补地区。',
    type: 'wordlist',
    level: 'instant',
    editable: true,
    storage: 'config',
  },
  {
    path: 'wordlists.location',
    group: 'services',
    label: '地区词',
    desc: '用于判断「用户是否已经说了地点」，说了就不再补默认地区。留空沿用内置省市清单。',
    type: 'wordlist',
    level: 'instant',
    editable: true,
    storage: 'config',
  },
  {
    path: 'wordlists.facilities',
    group: 'services',
    label: '地点设施词',
    desc: '「附近有什么」里的设施类别（药店、医院…）。留空沿用内置；清空并确认则关闭按设施识别地点。',
    type: 'wordlist',
    level: 'instant',
    editable: true,
    storage: 'config',
  },
];

/**
 * 小米账号凭据：可在页面填写，保存后需要点「启动通道」才生效。
 *
 * 为什么不再是 `storage: 'env'` 的只读项：账号密码本身没有「只能部署时给出」的理由，
 * 拦着它的是通道的形态——轮询循环一次性启动，换账号要停旧循环再起新循环。这件事已经
 * 由显式「启动通道」承担，凭据自然可以进设置库（与模型 Key 同一张表、同一套掩码规则，
 * 环境变量仍优先）。
 *
 * 音箱名称 `MI_DID` 是普通配置项（`AppSettings.mi.did`），不在这张表里：它不是秘密，
 * 记忆作用域、设备页、工具页都要用到它。
 */
export const kCredentialFields: SettingField[] = kCredentialEnv.map((name) => ({
  path: name,
  group: 'speaker',
  label: name === 'MI_USER_ID' ? '小米账号' : name === 'MI_PASSWORD' ? '小米密码' : '小米登录令牌',
  type: 'secret',
  level: 'restart',
  editable: true,
  storage: 'store',
  env: name,
  // 保存只改「下次启动用的值」，不会自动重建通道——换账号会中断当前对话，
  // 必须是用户按下「启动通道」才发生。
  needsChannelRestart: true,
}));

/** 页面要展示的全部字段（含只读与不可编辑项） */
export const kAllSettingFields: SettingField[] = [...kSettingFields, ...kCredentialFields];

/** 按路径取字段定义 */
export function findSetting(path: string): SettingField | undefined {
  return kAllSettingFields.find((field) => field.path === path);
}

/** 按点分路径读一个值 */
export function readAtPath(settings: AppSettings, path: string): unknown {
  let cursor: unknown = settings;
  for (const key of path.split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}
