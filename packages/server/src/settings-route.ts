/**
 * `/settings`：设置页的读写接口。
 *
 * # 为什么字段清单由服务端下发
 *
 * 「改完何时生效」是对实现的断言，不是文案。写在前端就等于有两份表：改一处实现要
 * 同时改前端，迟早会漏，而症状是「页面说立即生效、实际要重启」——比不标注更糟。
 * 所以清单（`settings/schema.ts`）与当前值在这里一起算好，前端只负责渲染。
 *
 * # 每项要回答的四个问题
 *
 * 1. **现在是什么值**：普通项直接回；密钥类**在启用登录凭据后回明文**，否则只给
 *    `masked`。回明文是刻意的：页面上的密钥输入框要预填当前值，用户才核对得了
 *    「存进去的到底是不是那一串」——只给末四位时，打错一位只能等到 401 才发现。
 *    前提是这道门真的关着（`API_TOKEN` 已设、请求已在 `index.ts` 被校验过）；
 *    没设凭据时任何能打开页面的人都等同管理员，此时不能把 Key 交出去。
 * 2. **这个值从哪来**：`source` = `env` / `store` / `default` / `missing`。
 *    只报「当前值」是不够的：页面里改过、却被环境变量压住时，用户需要看到究竟是谁
 *    说了算，否则会一直以为自己的保存没生效。
 * 3. **现在能不能改**：`editable` 是结构性判断（这个项设计上归不归页面），
 *    `editableNow` 还要叠加「是否被环境变量固定」与「写它是否需要登录凭据」。
 *    两者分开是因为原因不同：前者要说明「为什么它不归页面」，后者要说明「怎么解封」。
 * 4. **写坏了没有**：`invalid` + `invalidReason`，这就是 `config.ts` 里 `invalid`
 *    数组的逐项映射——用户能在分组里看到「这一项写错了、已回落默认值」。
 *
 * # 写入：按键更新，不存默认值副本
 *
 * 所有非密钥项都落在设置库的 `config` 表（与密钥同库不同表）。**只写用户提交的那
 * 几个键**；恢复默认就是删行——不把代码里的默认值复制一份进库，否则以后改代码里的
 * 默认值，老用户永远停在旧值上。
 *
 * 两个写入目标分开走：
 *
 * - **密钥**落 `settings.db` 的 `secrets` 表（`SecretResolver`）；
 * - **其余项**落 `settings.db` 的 `config` 表，经 `ConfigStore.writeEntries()`，
 *   于是共用既有那条热加载链路。
 *
 * # 并发
 *
 * 「读-改-写」会丢别人的改动：两个页面同时保存，后写的那份会把前一份覆盖掉。所以
 * 写入前比对配置版本（`config` 表的最大 `updated_at`），与客户端传来的不一致就返回
 * 409 让用户刷新。
 *
 * # 为什么不在这里做鉴权
 *
 * 与其他路由一致：`index.ts` 在调用本模块之前已统一判过。`authorized` 这个入参只
 * 让「未授权」这条分支可以在不起真服务的情况下被测到（`tests/settings-route.test.mjs`），
 * 生产路径上它恒为 `true`——真闸门是 `index.ts` 那道。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  type WordlistClass,
  builtinWordlist,
  kMaxWordlistItemLength,
  kMaxWordlistItems,
  kWordlistLabels,
} from '@mi-gpt/openai';

import { normalizeBasePath } from './base-path.js';
import type { AppSettings } from './config.js';
import type { ConfigWriteEntry } from './settings/db.js';
import {
  type SettingField,
  kAllSettingFields,
  kSettingGroups,
  readAtPath,
} from './settings/schema.js';

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, limit = 1024 * 256): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 密钥是否回明文（`/settings` 与 `/settings/tool-env` 共用这一处判断）。
 *
 * 开关是鉴权门：门关着时「谁都能打开控制台」，回明文等于把全部 Key 交出去；门开着时
 * 请求已经过 `index.ts` 的 `Authorization` 校验，登录者本就等同管理员——此时继续藏
 * 末四位只会让用户核对不了自己刚填的 Key。
 */
function echoSecrets(snapshot: SettingsSnapshot): boolean {
  return !!snapshot.settings.apiToken;
}

/** 一项当前取值的来源 */
type ValueSource = 'env' | 'store' | 'default' | 'missing';

/** 一次「现读」的结果：GET 拿它渲染，POST 写完再读一次拿它回显 */
export interface SettingsSnapshot {
  /** 当前生效配置（`store.current`） */
  settings: AppSettings;
  /** 库里实际存着的覆盖值（点分路径 → 值）；用来判断「这一项配过没有」 */
  overrides: ReadonlyMap<string, unknown>;
  config: {
    /** 配置存在哪；本版本恒为 `settings.db` */
    storage: string;
    /** 库可用吗；不可用时页面只能读默认值、写不进去 */
    available: boolean;
    /** 配置版本，客户端保存时原样带回，用来判「期间被别人改过没有」 */
    revision: number;
    invalid: string[];
    loaded: boolean;
    error?: string;
  };
}

export interface SettingsSecretPort {
  /** 当前生效值（环境变量 > 库内值 > 空串）。门开着时回显全部密钥，见文件头 */
  get(name: string): string;
  describe(name: string): {
    name: string;
    configured: boolean;
    source: 'env' | 'store' | 'missing';
    masked?: string;
    inStore: boolean;
  };
  set(name: string, value: string): void;
  remove(name: string): void;
  readonly available: boolean;
  readonly file?: string;
}

/**
 * 工具变量的读写口子（tasks 5.4）。
 *
 * 形状与 `SettingsSecretPort` 一致，但**故意是另一个端口**：两者的授权边界不同
 * （见 `settings/tool-env.ts` 文件头）。共用同一个接口会让「填一个工具变量」这条
 * 路径在类型上就能写到密钥表里去。
 */
export interface SettingsToolEnvPort {
  /** 取一个变量的值；没有返回空串。仅供 `revealValues()` 为真时回显 */
  get(name: string): string;
  describe(name: string): {
    name: string;
    configured: boolean;
    source: 'env' | 'store' | 'missing';
    masked?: string;
    inStore: boolean;
  };
  set(name: string, value: string): void;
  remove(name: string): void;
  readonly available: boolean;
  readonly file?: string;
}

export interface SettingsToolEnvOptions {
  store: SettingsToolEnvPort;
  /**
   * 当前清单里**被请求头引用**的变量名 → 用到它的工具名。
   *
   * 必须是函数：清单随时可能被改（页面新增工具、直编保存），拿一份快照会出现
   * 「刚加的工具、填它的变量却被拒」。
   */
  refs(): Map<string, string[]>;
  /**
   * 是否回明文（与 `/settings` 的密钥同一条规则，见 `echoSecrets`）。
   *
   * 必须是函数而不是布尔：登录凭据可以在页面上被设上/清掉，拿一份快照会出现
   * 「刚设完凭据，变量还是掩码」。
   */
  revealValues?(): boolean;
}

export interface SettingsWriteResult {
  changed: boolean;
  applied: boolean;
  invalid: string[];
  error?: string;
}

export interface SettingsRouteOptions {
  /**
   * 现读一次。
   *
   * 必须是函数而不是快照：写入要拿「此刻」的原文做基础，写完还要再读一次来回显——
   * 缓存一份会让「保存后页面显示的值」与真正生效的值差一拍。
   */
  read(): SettingsSnapshot;
  /** 密钥解析器：掩码与「配没配」只能从这里拿 */
  secrets: SettingsSecretPort;
  /** 写入配置键值并热加载；不传表示本进程不支持写配置 */
  writeConfig?(entries: ConfigWriteEntry[], reason?: string): Promise<SettingsWriteResult>;
  /** 密钥落库之后让引擎用上新凭据；不传表示没有引擎在跑 */
  onSecretsChanged?(): void | Promise<void>;
  /** 鉴权是否通过（生产路径恒为 true，见文件头） */
  authorized?: boolean;
  /**
   * 「还没设登录密码」时的窄通道：只接受 `set.apiToken` 一项。
   *
   * `index.ts` 在没有凭据时把 `POST /settings` 交给本路由（否则永远设不上密码，
   * 自锁）。但那条豁免不能顺带把「改模型地址、改提示词」也放出去——那等于
   * 「没设置 = 谁都能改配置」。这里逐项拒绝：只要请求里出现 `apiToken` 之外的路径，
   * 整次写入拒绝，且不落盘任何一项。
   */
  tokenSetupOnly?: boolean;
  /** 工具变量：不传表示本进程不提供这条入口 */
  toolEnv?: SettingsToolEnvOptions;
}

/** 密钥类：只回掩码或不回值 */
function isSecretLike(field: SettingField): boolean {
  return field.type === 'secret' || field.type === 'credential';
}

/** 词表类：值不在 `AppSettings` 里，由 `@mi-gpt/openai` 的运行时状态承载 */
function isWordlist(field: SettingField): boolean {
  return field.type === 'wordlist';
}

/** 按点分路径判断库里有没有这个键（`undefined` 与「显式 null」都算没写） */
function hasAtPath(overrides: ReadonlyMap<string, unknown>, path: string): boolean {
  if (!overrides.has(path)) return false;
  const value = overrides.get(path);
  return value !== undefined && value !== null;
}

/**
 * `config.ts` 记进 `invalid` 的文案以「哪一项」开头（见 `createReader` 的 `fail()`），
 * 这里按候选名做前缀匹配，把它归到对应字段上。
 *
 * 三个候选都要看：文件路径（`server.basePath`）、页面路径（`basePath`）、环境变量名
 * （`BASE_PATH`）。环境变量写错时 `fail()` 用的是变量名，只比对前两个会漏。
 */
function matchInvalid(field: SettingField, invalid: string[]): string | undefined {
  const candidates = [field.configPath, field.path, field.env].filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  for (const reason of invalid) {
    for (const candidate of candidates) {
      if (reason.startsWith(candidate)) return reason;
    }
  }
  return undefined;
}

/**
 * 写入前的取值校验。
 *
 * 与 `config.ts` 的读取器**刻意不同**：读取器遇到错值会回落默认值并记进 `invalid`
 * （配置是用户手写的，手上那份必须继续跑）；写入则当场拒绝——用户就在屏幕前，此时
 * 静默改成默认值等于骗他「已保存」。
 */
function validateValue(
  field: SettingField,
  raw: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  switch (field.type) {
    case 'boolean':
      if (typeof raw !== 'boolean') return { ok: false, error: '应为 true 或 false' };
      return { ok: true, value: raw };

    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return { ok: false, error: '应为数字' };
      }
      if (field.min !== undefined && raw < field.min) {
        return { ok: false, error: `不能小于 ${field.min}` };
      }
      if (field.max !== undefined && raw > field.max) {
        return { ok: false, error: `不能大于 ${field.max}` };
      }
      // 硬上限当场拒，不学读取器那样静默钳制：钳制之后用户在页面上看到的是另一个数，
      // 却以为保存成功——「请求记录被悄悄改小」正是最容易被当成「记录丢了」的那种故障
      if (field.cappedBy !== undefined && raw > field.cappedBy) {
        return { ok: false, error: `不能超过硬上限 ${field.cappedBy}` };
      }
      return { ok: true, value: raw };
    }

    case 'enum':
      if (typeof raw !== 'string' || !(field.options ?? []).includes(raw)) {
        return { ok: false, error: `应为以下之一：${(field.options ?? []).join(' / ')}` };
      }
      return { ok: true, value: raw };

    case 'stringArray':
      if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
        return { ok: false, error: '应为字符串数组' };
      }
      return { ok: true, value: raw };

    /**
     * 词表：逐类校验数量与单条长度，**整项拒绝**而不是截断。
     *
     * 报错必须说清「哪一类、实际多少条」：四条列表长得一样，只说「超限了」用户
     * 不知道该改哪条；静默截断则更糟——他会以为全部保存成功。
     */
    case 'wordlist': {
      if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
        return { ok: false, error: '应为词条列表' };
      }
      const words = [...new Set(raw.map((item: string) => item.trim()).filter(Boolean))];
      const label = kWordlistKeys[field.path]
        ? kWordlistLabels[kWordlistKeys[field.path] as WordlistClass]
        : field.label;

      if (words.length > kMaxWordlistItems) {
        return {
          ok: false,
          error: `${label}有 ${words.length} 条，超过上限 ${kMaxWordlistItems} 条：请先删减再保存（不会替你截断）`,
        };
      }
      const tooLong = words.find((item) => item.length > kMaxWordlistItemLength);
      if (tooLong) {
        return {
          ok: false,
          error: `${label}里「${tooLong.slice(0, 12)}…」有 ${tooLong.length} 字，超过单条上限 ${kMaxWordlistItemLength} 字`,
        };
      }
      return { ok: true, value: words };
    }
    case 'secret':
    case 'credential':
      if (typeof raw !== 'string') return { ok: false, error: '应为字符串' };
      /**
       * 登录密码有长度下限，其余密钥没有。
       *
       * 模型 Key 由服务商决定格式，页面另加规则只会误伤；登录密码是用户自己选的
       * 口令，短值在公网上几分钟就能撞开。这条与首次设置页的校验保持一致（同一个
       * 8 位），否则「首次设不了 4 位、设置页却能设」会让人以为绕过了什么。
       * 空串除外：它表示清空 = 关闭鉴权，是明确的动作，不是「设了一个太短的密码」。
       */
      if (field.path === 'apiToken' && raw.trim().length > 0 && raw.trim().length < 8) {
        return { ok: false, error: '至少 8 个字符。' };
      }
      return { ok: true, value: raw };

    default: {
      if (typeof raw !== 'string') return { ok: false, error: '应为字符串' };
      // 前缀写错会让整站地址失效（读侧只会回落 `/` 并记 invalid），所以写入时就挡住
      if (field.path === 'basePath') {
        const normalized = normalizeBasePath(raw);
        if (normalized === undefined) {
          return { ok: false, error: '不能含空白、? 或 #' };
        }
        return { ok: true, value: normalized };
      }
      return { ok: true, value: raw };
    }
  }
}

/**
 * 门的唯一豁免：登录凭据本身。
 *
 * 不豁免就会自锁——没设 `API_TOKEN` 时禁止改密钥，而设 `API_TOKEN` 这一项自己也算
 * 密钥，于是永远没有机会把门打开。豁免它不削弱这道门：改这一项正是「开门」这个动作。
 */
const kGateExempt = new Set(['apiToken']);

/** 门关上时跟着禁写的**配置项**（密钥类另外判断） */
const kGatedPaths = new Set(['openai.baseURL']);

/**
 * 设置页里「页面说了算」的密钥：登录密码。
 *
 * 它由使用者在页面亲自设定，环境变量只是升级前的初始值（见 `secrets.ts` 的
 * `kStoreFirstNames`）。所以它永远是可编辑的普通 password 框——不标「来自环境变量」、
 * 不锁成只读。页面若把它也按环境变量固定，用户就会遇到「密码能改却改不动」，
 * 而那条恢复路径（改环境变量）反而被藏进了部署配置里。
 */
const kStoreFirstPaths = new Set(['apiToken']);

/** 该项此刻的取值是否被环境变量固定住 */
function isFixedByEnv(field: SettingField, secrets: SettingsSecretPort): boolean {
  // 页面说了算的项（登录密码）：环境变量只是初始值，不构成「固定」
  if (kStoreFirstPaths.has(field.path)) return false;
  if (field.storage === 'config') {
    return field.env !== undefined && (process.env[field.env] ?? '').trim().length > 0;
  }
  return field.env !== undefined && secrets.describe(field.env).source === 'env';
}

/** 算出「此刻能不能改」，以及为什么不能 */
function lockedReasonOf(
  field: SettingField,
  options: { fromEnv: boolean; gateOpen: boolean },
): string | undefined {
  if (!field.editable) return field.reason;
  if (options.fromEnv) {
    return `当前取值来自环境变量 ${field.env}，改它要改部署配置并重启；页面无法覆盖环境变量。`;
  }
  if (!options.gateOpen && !kGateExempt.has(field.path)) {
    if (isSecretLike(field) || kGatedPaths.has(field.path)) {
      return '服务未设置控制台登录密码，此时不允许改写密钥与模型地址：任何知道地址的人都能把对话引到自己服务器上。请先设置登录密码。';
    }
  }
  return undefined;
}

/**
 * 把库里的一类词表行规整成页面可渲染的值。
 *
 * - 没有这个键 → `null`（沿用内置，页面显示默认清单并标注来源为默认）；
 * - 是数组 → 该数组（`[]` 就是「关闭该类」，前端据此要求显式确认）；
 * - 是别的东西 → `null` 并把坏值交给 `invalid`（读侧已经会记一条，这里不重复）。
 *
 * 绝不把「非数组」当成空数组：那会把一类功能悄悄关掉，而这正是最该避免的失效。
 */
function normalizeWordlistPayload(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * 某一类词表的代码内置清单。
 *
 * 从 `@mi-gpt/openai` 取，而不是在服务端再抄一份：两份清单迟早会分叉，而症状是
 * 「页面显示恢复默认、实际生效的却是另一批词」。
 */
function wordlistDefaults(path: string): readonly string[] | undefined {
  const key = kWordlistKeys[path];
  return key ? builtinWordlist(key) : undefined;
}

const kWordlistKeys: Record<string, WordlistClass | undefined> = {
  'wordlists.fresh': 'fresh',
  'wordlists.local': 'local',
  'wordlists.location': 'location',
  'wordlists.facilities': 'facilities',
};

/**
 * 把快照渲染成页面要的形状。
 *
 * GET 直接回它，POST 写完再算一次回它——于是「保存后页面显示的就是刚写进去的」
 * 不需要前端自己拼，也不需要它猜来源变成了什么。
 */
function buildPayload(options: SettingsRouteOptions, snapshot: SettingsSnapshot) {
  const invalid = snapshot.config.invalid ?? [];
  const gateOpen = !!snapshot.settings.apiToken;
  const reveal = echoSecrets(snapshot);

  const fields = kAllSettingFields.map((field) => {
    const described = field.env ? options.secrets.describe(field.env) : undefined;
    const fromEnv = isFixedByEnv(field, options.secrets);

    let source: ValueSource;
    if (isSecretLike(field)) {
      source = described?.source ?? 'missing';
    } else if (fromEnv) {
      source = 'env';
    } else if (hasAtPath(snapshot.overrides, field.configPath ?? field.path)) {
      source = 'store';
    } else {
      source = 'default';
    }

    const lockedReason = lockedReasonOf(field, { fromEnv, gateOpen });
    const invalidReason = matchInvalid(field, invalid);

    /**
     * 值分三类：
     * - 词表从库里的原始行取（不是 `AppSettings` 字段，`readAtPath` 永远读不到）；
     * - 密钥类**在门开着时**回明文，否则 `null` —— 见文件头第 1 条；
     * - 其余按路径读当前生效值。
     *
     * `value: null` 对词表表示「库里没有这一类」（= 沿用内置）；`[]` 表示显式关闭。
     * 这两种状态前端要分开渲染，所以不能用「空数组」兼表两者。
     */
    const wordlistValue = isWordlist(field)
      ? normalizeWordlistPayload(snapshot.overrides.get(field.path))
      : undefined;

    return {
      ...field,
      /**
       * 回显条件：`revealValue`（地址不是秘密）或鉴权门已开（`reveal`）。
       *
       * 门关着 = 没设 `API_TOKEN`，此时任何能打开控制台的人都能读，等于把 Key
       * 交给所有人；退回掩码。写入侧的门同样拒写，两处一致。
       */
      value: isSecretLike(field)
        ? field.revealValue || reveal
          ? options.secrets.get(field.env ?? '')
          : null
        : isWordlist(field)
          ? wordlistValue
          : (readAtPath(snapshot.settings, field.path) ?? null),
      /** 词表类：代码内置清单，页面用它回填与「改为默认」 */
      defaults: isWordlist(field) ? wordlistDefaults(field.path) : undefined,
      // 回显值的项不给掩码：给了前端就会在占位文字里显示掩码而不是真实值
      masked:
        field.type === 'secret' && !(field.revealValue || reveal) ? described?.masked : undefined,
      configured: described?.configured,
      inStore: described?.inStore,
      source,
      fromEnv,
      editableNow: lockedReason === undefined,
      lockedReason,
      invalid: invalidReason !== undefined,
      invalidReason,
      /** 该值已被代码里的硬上限钳过（例如请求记录条数） */
      cappedBy: field.cappedBy,
      /**
       * 保存后还需要点「启动通道」才生效（小米账号凭据与音箱名称）。
       *
       * 页面据此在项下写一行「已保存，尚未应用」而不是「立即生效」——混成后者
       * 会让人以为保存完就换好了账号。
       */
      needsChannelRestart: field.needsChannelRestart,
      /**
       * 归属工具；空数组 = 平台项，留在设置页。
       *
       * 工具页据此按「工具 → 展开面板」筛选，不需要页面自己维护一份变量↔工具的
       * 对照表——那会与字段清单分叉，正是这次问题（两个名字指同一份配置）的根因。
       */
      tools: field.tools ?? [],
    };
  });

  return {
    ok: !snapshot.config.error,
    groups: kSettingGroups,
    fields,
    /** 全局无效项：也包含无法归到任何字段上的那些（例如根节点写坏） */
    invalid,
    config: {
      storage: snapshot.config.storage,
      /** 库不可用时页面必须说明「改不了，只能改环境变量」 */
      available: snapshot.config.available,
      /** 客户端保存时要原样带回来，用来判断「期间被别人改过没有」 */
      revision: snapshot.config.revision,
      loaded: snapshot.config.loaded,
      error: snapshot.config.error ?? null,
    },
    secrets: {
      /** 库不可用时页面必须说明「改不了，只能改环境变量」 */
      available: options.secrets.available,
      file: options.secrets.file ?? null,
    },
    auth: {
      /**
       * 没有登录凭据时，密钥与模型地址这两类写入会被拒（design D3b）。
       * 页面据此把这几项标成不可编辑，而不是等用户填完再吃 409。
       */
      gateOpen,
    },
  };
}

/** 一条写入结果，逐项回报（spec: 单项无效不整体失败） */
interface ItemResult {
  path: string;
  ok: boolean;
  error?: string;
}

/** 一项要写入的东西：改库里的 config 表 / 改密钥表 */
interface PlannedWrite {
  field: SettingField;
  /** 密钥：环境变量名 */
  secretName?: string;
  /** 密钥值（空串表示删除库内值） */
  secretValue?: string;
  /** 配置：库里 `config` 表的键（与 `config.ts` reader 取值的路径逐字一致） */
  configPath?: string;
  /** 配置值；`undefined` 表示删键 */
  value?: unknown;
  remove?: boolean;
}

/**
 * 应用一次写入。
 *
 * 顺序有讲究：**先把所有项校验完，再动任何东西**。否则一项非法会让前半段已经落盘、
 * 后半段没落，用户看到的是「报错了但有些项生效了」，无从判断该重试哪几项。
 */
async function applyWrite(
  body: Record<string, unknown>,
  options: SettingsRouteOptions,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const setMap =
    body.set && typeof body.set === 'object' && !Array.isArray(body.set)
      ? (body.set as Record<string, unknown>)
      : {};
  const entries = Object.entries(setMap);
  const removals = (Array.isArray(body.unset) ? body.unset : []).filter(
    (item): item is string => typeof item === 'string',
  );

  if (entries.length === 0 && removals.length === 0) {
    return {
      status: 400,
      body: {
        ok: false,
        error: '没有要改的项：请给 set（路径→值）或 unset（要恢复默认的路径列表）',
      },
    };
  }

  /**
   * 首次设置通道：只允许写登录密码。
   *
   * 这一条必须在任何落盘之前判定（整批拒绝），而不是跳过非密码项继续写——后者会
   * 让未设置密码的实例被半截提交改掉配置，正是这条窄通道要避免的事。
   */
  if (options.tokenSetupOnly) {
    const foreign = [...entries.map(([path]) => path), ...removals].filter(
      (path) => path !== 'apiToken',
    );
    if (foreign.length > 0) {
      return {
        status: 403,
        body: {
          ok: false,
          error: `还没设置登录密码：现在只能设置密码，不能改其它项（收到 ${foreign.join('、')}）。请先设置密码再保存其它设置。`,
        },
      };
    }
  }

  const snapshot = options.read();
  const gateOpen = !!snapshot.settings.apiToken;
  const results: ItemResult[] = [];
  const plan: PlannedWrite[] = [];

  /** 校验一项并登记到计划里；失败时把原因记进 results */
  const consider = (path: string, raw: unknown, remove: boolean) => {
    const field = kAllSettingFields.find((item) => item.path === path);
    if (!field) {
      results.push({ path, ok: false, error: '未登记的设置项（页面与服务端清单不一致）' });
      return;
    }
    if (!field.editable) {
      results.push({ path, ok: false, error: field.reason ?? '该项不允许在页面修改' });
      return;
    }
    if (field.type === 'credential') {
      results.push({ path, ok: false, error: '账号凭据只能从环境变量读取，页面不接收写入' });
      return;
    }

    const locked = lockedReasonOf(field, {
      fromEnv: isFixedByEnv(field, options.secrets),
      gateOpen,
    });
    if (locked) {
      results.push({ path, ok: false, error: locked });
      return;
    }

    if (isSecretLike(field)) {
      if (!field.env) {
        results.push({ path, ok: false, error: '该项缺少对应的环境变量名，无法落库' });
        return;
      }
      if (remove) {
        // 删库内值 = 回落到环境变量或未配置，与解析器 `set('')` 同义
        plan.push({ field, secretName: field.env, secretValue: '' });
      } else {
        const checked = validateValue(field, raw);
        if (!checked.ok) {
          results.push({ path, ok: false, error: checked.error });
          return;
        }
        plan.push({ field, secretName: field.env, secretValue: String(checked.value) });
      }
      results.push({ path, ok: true });
      return;
    }

    const configPath = field.configPath ?? field.path;
    if (remove) {
      // 删键即回落代码默认值：不存一份默认值副本，避免与代码里改过的默认值脱节
      plan.push({ field, configPath, remove: true });
      results.push({ path, ok: true });
      return;
    }

    const checked = validateValue(field, raw);
    if (!checked.ok) {
      results.push({ path, ok: false, error: checked.error });
      return;
    }
    plan.push({ field, configPath, value: checked.value });
    results.push({ path, ok: true });
  };

  for (const [path, raw] of entries) consider(path, raw, false);
  for (const path of removals) consider(path, undefined, true);

  // ── 落盘 ────────────────────────────────────────────────────────────────────
  const configWrites = plan.filter((item) => item.configPath !== undefined);
  const secretWrites = plan.filter((item) => item.secretName !== undefined);
  let reloaded: SettingsWriteResult | undefined;

  if (configWrites.length > 0) {
    if (!options.writeConfig) {
      return {
        status: 409,
        body: {
          ok: false,
          results,
          error: '当前进程不支持通过接口写配置（设置库不可用）；请改用环境变量。',
        },
      };
    }
    // 并发保护：客户端看到的版本与库里现在的不一致，说明期间有别人写过
    const clientRevision = typeof body.revision === 'number' ? body.revision : undefined;
    if (clientRevision !== snapshot.config.revision) {
      return {
        status: 409,
        body: {
          ok: false,
          results,
          conflict: true,
          revision: snapshot.config.revision,
          error: '设置在此期间被改动过（可能来自另一个页面或密钥改动）：请刷新确认最新值后再保存。',
        },
      };
    }

    const entries: ConfigWriteEntry[] = configWrites.map((item) =>
      item.remove
        ? { path: item.configPath as string, value: undefined }
        : { path: item.configPath as string, value: item.value },
    );

    try {
      reloaded = await options.writeConfig(entries, 'settings');
    } catch (error) {
      const status = (error as { status?: number }).status ?? 500;
      return {
        status,
        body: { ok: false, results, error: (error as Error)?.message ?? String(error) },
      };
    }

    /**
     * 两种结局要分开：
     *
     * - 写进去并被采纳（`applied === true`）：200。
     * - 写进去了但没被采纳（解析失败）：422，保留的是上一份好的配置。
     *
     * `changed === false` 不再可能触发这里：写接口一律 `force: true` 重载，
     * 提交与现有值相同的值也算一次成功保存（不是错误）。
     */
    if (!reloaded.applied) {
      return {
        status: 422,
        body: {
          ok: false,
          results,
          error: reloaded.error ?? '配置未能生效，已保留上一份可用的配置',
          invalid: reloaded.invalid,
        },
      };
    }
  }

  if (secretWrites.length > 0) {
    if (!options.secrets.available) {
      return {
        status: 409,
        body: {
          ok: false,
          results,
          error: '密钥存储不可用（目录不可写），本次没有保存任何密钥；请改用环境变量。',
        },
      };
    }
    for (const item of secretWrites) {
      const name = item.secretName as string;
      const value = item.secretValue ?? '';
      if (value.trim()) options.secrets.set(name, value);
      else options.secrets.remove(name);
    }
    // 密钥写在 `secrets` 表，不改变 `config` 表的版本，热加载不会因此触发：
    // 显式通知一次，否则「页面存了新 Key、下一次请求还带旧的」——症状只有 401
    // 或计费落在旧账号，几乎查不出来
    await options.onSecretsChanged?.();
  }

  // 写完再读一次：回显的必须是**现在**的值与来源，不是请求进来时那一眼
  const after = options.read();
  return {
    status: results.every((item) => item.ok) ? 200 : 207,
    body: {
      results,
      changed: {
        config: reloaded?.changed ?? false,
        secrets: secretWrites.map((item) => item.field.path),
      },
      // 展开在前：`buildPayload` 里的 `ok` 是「配置本身有没有错」，而这里的 `ok` 是
      // 「这次提交有没有失败项」。两者含义不同，以提交结果为准
      ...buildPayload(options, after),
      ok: results.every((item) => item.ok),
    },
  };
}

/**
 * 处理 `/settings` 请求。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物）
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
/**
 * 工具变量：读当前可填的变量与状态，写取值（tasks 5.4）。
 *
 * # 只接受「请求头里引用过」的名字
 *
 * `envRefsOf` 只扫 `request.headers`，所以一个只写在 `url` 或 `body` 里的 `${VAR}`
 * 不会被这里认可。这不是偷懒，是刻意的边界：URL 里的密钥会进访问日志、错误消息和
 * 调用记录，而这条路径存在的目的是「让用户能填 Key 而不用改文件」。所以拒绝时要说
 * 清**原因和改法**，不能只回一句「不支持」。
 *
 * # 为什么 GET 也要列出没配置的变量
 *
 * 页面的入口是「这个工具缺什么」。只回已配置的名字，用户就得自己去声明里翻——而那
 * 正是这个页面要替掉的动作。
 */
async function handleToolEnv(
  req: IncomingMessage,
  res: ServerResponse,
  options: SettingsRouteOptions,
) {
  if (!options.toolEnv) {
    json(res, 404, { ok: false, error: '本进程没有提供工具变量入口' });
    return;
  }

  const { store, refs } = options.toolEnv;
  /**
   * 变量取值是否回明文。
   *
   * 与 `/settings` 的密钥同一条规则：门开着才回。`store.describe()` 不带取值，
   * 所以回显要单独从 `store.get()` 取——这也是为什么这条路径不能只靠 `describe`。
   */
  const reveal = options.toolEnv.revealValues?.() === true;

  /** 当前清单里的引用关系；每次现算，刚加的工具填变量不会被拒 */
  const describeAll = () => {
    const map = refs();
    const vars = [...map.entries()]
      .map(([name, tools]) => {
        const entry = store.describe(name);
        // 回显时把明文填进 `value`，掩码一并去掉：两个都给会让页面拿不准该显示哪个
        return reveal
          ? { ...entry, value: store.get(name), masked: undefined, tools }
          : { ...entry, value: null, tools };
      })
      // 变量名排序：页面列出来时位置稳定，不因清单顺序变动而跳
      .sort((a, b) => a.name.localeCompare(b.name));
    return vars;
  };

  if (req.method === 'GET') {
    json(res, 200, {
      ok: true,
      available: store.available,
      file: store.file ?? null,
      vars: describeAll(),
      /**
       * 这条局限写进响应而不是留在文档里：用户填了变量、工具却仍然「缺变量」，
       * 唯一的线索就是它。
       */
      note: '变量只能用于请求头（request.headers 里的 ${NAME}）；写在 url 或 body 里不会被识别，也不会进这里。',
    });
    return;
  }

  if (req.method !== 'PUT' && req.method !== 'POST') {
    json(res, 405, { ok: false, error: '支持 GET / PUT' });
    return;
  }

  let body: Record<string, unknown>;
  try {
    const raw = await readBody(req);
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    body = parsed as Record<string, unknown>;
  } catch (error) {
    json(res, 400, { ok: false, error: (error as Error)?.message ?? String(error) });
    return;
  }

  const setMap =
    body.set && typeof body.set === 'object' && !Array.isArray(body.set)
      ? (body.set as Record<string, unknown>)
      : {};
  const unset = (Array.isArray(body.unset) ? body.unset : []).filter(
    (item): item is string => typeof item === 'string',
  );

  if (Object.keys(setMap).length === 0 && unset.length === 0) {
    json(res, 400, {
      ok: false,
      error: '没有要改的变量：请给 set（变量名→取值）或 unset（要清除的变量名列表）',
    });
    return;
  }

  const known = refs();
  const results: Array<{ name: string; ok: boolean; error?: string }> = [];
  const writes: Array<{ name: string; value: string }> = [];

  /** 先全部校验，再动任何一个（与 `applyWrite` 同一条理由：不留半生效状态） */
  for (const [name, value] of Object.entries(setMap)) {
    const variable = name.trim();
    const owners = known.get(variable);
    if (!owners) {
      results.push({
        name: variable || '(空)',
        ok: false,
        error: `当前清单里没有请求头引用变量「${variable}」。变量只能用于请求头（request.headers 里的 \${${variable}}），写在 url 或 body 里不会被识别。`,
      });
      continue;
    }
    if (typeof value !== 'string') {
      results.push({ name: variable, ok: false, error: '取值必须是字符串' });
      continue;
    }
    results.push({ name: variable, ok: true });
    writes.push({ name: variable, value });
  }

  for (const raw of unset) {
    const variable = raw.trim();
    if (!known.has(variable)) {
      results.push({
        name: variable || '(空)',
        ok: false,
        error: `当前清单里没有请求头引用变量「${variable}」`,
      });
      continue;
    }
    results.push({ name: variable, ok: true });
    writes.push({ name: variable, value: '' });
  }

  const failed = results.filter((item) => !item.ok);
  if (failed.length > 0) {
    // 一项不支持就整体不写：部分生效会让「哪些变量生效了」无法从页面看出来
    json(res, 400, { ok: false, results, error: failed[0]?.error });
    return;
  }

  if (!store.available) {
    json(res, 409, {
      ok: false,
      results,
      error: '工具变量存储不可用（目录不可写），本次没有保存任何变量；请改用环境变量。',
    });
    return;
  }

  for (const item of writes) {
    // 空串在这里等同删除（`ToolEnvStore.set` 的既有语义），回落到环境变量或未配置
    if (item.value.trim()) store.set(item.name, item.value);
    else store.remove(item.name);
  }

  json(res, 200, {
    ok: true,
    results,
    vars: describeAll(),
    note: '变量只能用于请求头（request.headers 里的 ${NAME}）。',
  });
}

export async function handleSettings(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rel: string,
  options: SettingsRouteOptions,
): Promise<boolean> {
  if (rel === '/settings/tool-env') {
    if (options.authorized === false) {
      json(res, 401, {
        ok: false,
        error: '未授权：请先登录控制台，或提供 Authorization: Bearer <API_TOKEN> / 登录 Cookie',
      });
      return true;
    }
    await handleToolEnv(req, res, options);
    return true;
  }

  if (rel !== '/settings') return false;

  if (options.authorized === false) {
    json(res, 401, {
      ok: false,
      error: '未授权：请先登录控制台，或提供 Authorization: Bearer <API_TOKEN> / 登录 Cookie',
    });
    return true;
  }

  if (req.method === 'GET') {
    json(res, 200, {
      ...buildPayload(options, options.read()),
      query: url.search.length > 1 ? Object.fromEntries(url.searchParams) : undefined,
    });
    return true;
  }

  if (req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('请求体必须是 JSON 对象');
      }
      body = parsed as Record<string, unknown>;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      json(res, 400, { ok: false, error: message });
      return true;
    }

    const outcome = await applyWrite(body, options);
    json(res, outcome.status, outcome.body);
    return true;
  }

  json(res, 405, { ok: false, error: '支持 GET / POST' });
  return true;
}
