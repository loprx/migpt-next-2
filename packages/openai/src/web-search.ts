import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

import { parse as parseYaml } from 'yaml';

import intentYaml from './intent.yaml';
import { setFacilityWords } from './tools/place-search.js';

export interface WebSearchSource {
  title: string;
  url: string;
}

export interface WebSearchResult {
  text: string;
  searched: boolean;
  sources: WebSearchSource[];
}

/**
 * 意图判定规则：两个互相独立的决策。
 *
 * - `explicit` / `keywords` / `roles` / `matchCurrentYear` 回答「答案会不会随时间变」，
 *   决定值不值得去网上取最新资料（下面叫 fresh）；
 * - `locationKeywords` 回答「答案取不取决于你在哪儿」，决定查询要不要补用户地区（下面叫 local）。
 *
 * 两者正交：一句话可以同时命中（今天天气）、只前者（股价多少）、
 * 只后者（附近哪儿好吃），也可以都不命中（讲个笑话）。
 *
 * 运行时可用 `loadWebSearchRules(path)` 换成外部文件——YAML 或 JSON 都行，
 * 改关键词不需要重新构建镜像。
 */
export interface WebSearchRules {
  /** 是否把「当前年份」出现当作需要联网的信号 */
  matchCurrentYear?: boolean;
  /**
   * 与地区强相关的问法：命中这些词时，搜索词前会补上用户所在地区。
   *
   * 不写这个键就用内置清单（见 `kDefaultLocationKeywords`），写 `[]` 表示关闭
   * 「搜索词补地区」。它和上面的触发规则是两件事：这里只影响搜索词怎么拼，
   * 不参与「要不要搜」的判断。
   */
  locationKeywords?: string[];
  /** 显式要求联网的说法 */
  explicit?: {
    /** 前缀词，与动词组合：`网上` + `查` */
    prefixes?: string[];
    /** 动词：查 / 搜 / 搜索 */
    verbs?: string[];
    /** 独立短语，直接命中即算 */
    phrases?: string[];
  };
  /** 答案客观存在于网络的领域关键词 */
  keywords?: string[];
  /** 易变职位 */
  roles?: {
    titles?: string[];
    /** 与 titles 组合：`总统` + `是谁` */
    questions?: string[];
    /** 前置问法：`谁是` + `总统` */
    prefixQuestions?: string[];
  };
  /**
   * 地点搜索的设施类别词表（药店、医院、科技馆…）。
   *
   * 不写这个键就用地点模块的内置清单（`kDefaultFacilityWords`）；写 `[]` 表示
   * 关闭「按设施类别识别地点」，此时只有明说的地标或城市还能触发地点查询。
   * 与 `keywords` 完全同一条规则：缺项回落兜底，显式空数组才表示关闭。
   */
  facilityKeywords?: string[];
  /** `place.facilities` 写了但结构不对时的原因，供调用方告警 */
  facilityWordsError?: string;
}

interface CompiledRules {
  explicit?: RegExp;
  keywords?: RegExp;
  roles?: RegExp;
  location?: RegExp;
  matchCurrentYear: boolean;
}

/**
 * 从声明文件的对象形态里读出两个决策块。
 *
 * 只负责「读出来」，不做任何回落——内置默认值用它从 `intent.yaml` 取值，
 * 外部文件的合并留给 `normalizeIntentRules`。两处共用这一份读取逻辑，
 * 避免「内置支持新格式、外部只认旧格式」这种漂移。
 *
 * 同时接受老的扁平写法（`keywords` / `locationKeywords` 直接在顶层），
 * 已经挂在线上的旧 JSON 不用改就能继续用。
 */
type IntentBlocks = {
  explicit?: WebSearchRules['explicit'];
  keywords?: string[];
  roles?: WebSearchRules['roles'];
  matchCurrentYear?: boolean;
  locationKeywords?: string[];
};

function readIntentBlocks(input: Record<string, unknown>): IntentBlocks {
  const fresh = isPlainObject(input.fresh) ? input.fresh : undefined;
  const local = isPlainObject(input.local) ? input.local : undefined;

  const explicit = fresh ? fresh.explicit : input.explicit;
  const keywords = fresh ? fresh.keywords : input.keywords;
  const roles = fresh ? fresh.roles : input.roles;
  const currentYear = fresh ? fresh.currentYear : input.matchCurrentYear;
  const locationKeywords = local ? local.keywords : input.locationKeywords;

  return {
    explicit: isPlainObject(explicit) ? (explicit as WebSearchRules['explicit']) : undefined,
    keywords: asStringArray(keywords),
    roles: isPlainObject(roles) ? (roles as WebSearchRules['roles']) : undefined,
    matchCurrentYear: typeof currentYear === 'boolean' ? currentYear : undefined,
    locationKeywords: asStringArray(locationKeywords),
  };
}

/**
 * 内置默认意图规则。
 *
 * 内容声明在同目录的 `intent.yaml` 里——两个决策（fresh / local）分块写，
 * 改词表不用碰代码。它是**代码的一部分**：构建时由 tsup 的 `.yaml: text`
 * 内联成字符串，运行时不再读磁盘，所以跟着镜像一起走。
 *
 * 想不改镜像就调整关键词，挂一份外部文件并设 `WEB_SEARCH_RULES_FILE` 即可，
 * 那时这份内置值只是兜底。
 */
export const kDefaultIntentRules: WebSearchRules = (() => {
  let raw: unknown;
  try {
    raw = parseYaml(intentYaml);
  } catch {
    // 构建产物里的字符串解析不了属于打包事故，不能把服务拖挂：
    // 退化成「两个判断都关闭」，服务照常启动。
    raw = undefined;
  }
  const blocks: IntentBlocks = isPlainObject(raw) ? readIntentBlocks(raw) : {};
  return {
    explicit: blocks.explicit,
    keywords: blocks.keywords,
    roles: blocks.roles,
    matchCurrentYear: blocks.matchCurrentYear ?? true,
    locationKeywords: blocks.locationKeywords,
  };
})();

/** 内置的「需要地区上下文」问法清单（取自 `intent.yaml` 的 `local` 块） */
export const kDefaultLocationKeywords: string[] = kDefaultIntentRules.locationKeywords ?? [];

/** 正则里出现特殊字符时转义，避免外部 JSON 写坏规则 */
function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把字符串数组拼成安全的 `(a|b|c)` 分组；空数组返回 undefined */
function toGroup(words: unknown) {
  if (!Array.isArray(words)) return undefined;
  const items = words
    .filter((word): word is string => typeof word === 'string')
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
    .map(escapeRegex);
  return items.length > 0 ? `(?:${items.join('|')})` : undefined;
}

/**
 * 校验并编译规则。
 *
 * 任何字段缺失或类型不对都不抛错，只是该条判断失效——
 * 外部配置文件写坏了，最坏退化成「不联网」，不能把服务搞挂。
 */
export function compileWebSearchRules(rules: WebSearchRules): CompiledRules {
  const explicit = rules?.explicit ?? {};
  const prefixGroup = toGroup(explicit.prefixes);
  const verbGroup = toGroup(explicit.verbs);
  const phraseGroup = toGroup(explicit.phrases);

  const explicitParts: string[] = [];
  if (prefixGroup && verbGroup) {
    explicitParts.push(`${prefixGroup}.{0,6}${verbGroup}`);
  }
  if (phraseGroup) {
    explicitParts.push(phraseGroup);
  }

  const keywords = toGroup(rules?.keywords);
  // 没写就退回内置清单；显式写 [] 才表示关闭
  const locationGroup = toGroup(rules?.locationKeywords ?? kDefaultLocationKeywords);

  const roles = rules?.roles ?? {};
  const titleGroup = toGroup(roles.titles);
  const questionGroup = toGroup(roles.questions);
  const prefixQuestionGroup = toGroup(roles.prefixQuestions);

  const roleParts: string[] = [];
  if (titleGroup && questionGroup) {
    roleParts.push(`${titleGroup}.{0,8}${questionGroup}`);
  }
  if (prefixQuestionGroup && titleGroup) {
    roleParts.push(`${prefixQuestionGroup}.{0,8}${titleGroup}`);
  }

  return {
    explicit: explicitParts.length > 0 ? new RegExp(explicitParts.join('|'), 'i') : undefined,
    keywords: keywords ? new RegExp(keywords, 'i') : undefined,
    roles: roleParts.length > 0 ? new RegExp(roleParts.join('|'), 'i') : undefined,
    location: locationGroup ? new RegExp(locationGroup, 'i') : undefined,
    matchCurrentYear: rules?.matchCurrentYear !== false,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 只保留有内容的字符串项；不是数组返回 undefined（表示「这个键没写」）。
 *
 * 空白项必须丢掉：它会被拼成 `(?:  )` 这样的分组，永远匹配不上却又占着位置，
 * 排查时看不出是这一项在作怪。与 `toGroup` 的处理保持一致。
 */
function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** 设施词表的上限：条目数与单条长度 */
const kMaxFacilityWords = 200;
const kMaxFacilityWordLength = 32;

/**
 * 读外部文件里的设施词表（`place.facilities`）。
 *
 * 语义与 `fresh.keywords` 完全一致：
 * - 键没写（不是数组）→ `words` 为 undefined，表示「不进覆盖」，用地点模块的兜底清单；
 * - 显式写 `[]` → 空数组，表示关闭按设施类别识别地点；
 * - 写了内容 → 整份替换，而不是追加。
 *
 * 超限一律**整项拒绝**而不是截断：截断会让运维以为全部生效，而实际只采纳了一部分；
 * 整项拒绝配上告警，「这份清单没被采纳」一眼可见。
 */
function readFacilityWords(value: unknown): { words?: string[]; error?: string } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) {
    return { error: `place.facilities 应为词条序列，实际是 ${typeof value}` };
  }

  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  if (items.length > kMaxFacilityWords) {
    return {
      error: `place.facilities 有 ${items.length} 条，超过上限 ${kMaxFacilityWords} 条，整项未采纳`,
    };
  }
  const tooLong = items.find((item) => item.length > kMaxFacilityWordLength);
  if (tooLong) {
    return {
      error: `place.facilities 里「${tooLong.slice(0, 8)}…」有 ${tooLong.length} 字，超过单条上限 ${kMaxFacilityWordLength} 字，整项未采纳`,
    };
  }

  return { words: [...new Set(items)] };
}

/**
 * 把声明文件摊平成内部结构。
 *
 * 文件里分 `fresh:` 与 `local:` 两块——它们是两个互相独立的判断，分开写才看得清
 * 一句话命中了哪个、还是都没命中。内部仍用一个扁平对象，因为两者由同一次编译
 * 供两个谓词使用。
 *
 * 也接受老的扁平写法（`keywords` / `locationKeywords` 直接在顶层），已经挂在线上的
 * 旧 JSON 不用改就能继续用。
 *
 * 缺的键一律回落到内置清单：外部文件「只写了 local、忘了写 fresh」时，不会静默
 * 退化成「再也不联网」——那种失效在日志里看不出来，最难排查。
 */
export function normalizeIntentRules(input: Record<string, unknown>): WebSearchRules {
  const fresh = isPlainObject(input.fresh) ? input.fresh : undefined;
  const local = isPlainObject(input.local) ? input.local : undefined;

  // 新写法读嵌套，老写法读顶层
  const explicit = fresh ? fresh.explicit : input.explicit;
  const keywords = fresh ? fresh.keywords : input.keywords;
  const roles = fresh ? fresh.roles : input.roles;
  const currentYear = fresh ? fresh.currentYear : input.matchCurrentYear;
  const locationKeywords = local ? local.keywords : input.locationKeywords;
  // 设施词表只在 `place.facilities` 一处声明，没有老写法要兼容
  const place = isPlainObject(input.place) ? input.place : undefined;
  const facilityWords = readFacilityWords(place ? place.facilities : undefined);

  return {
    explicit: isPlainObject(explicit)
      ? (explicit as WebSearchRules['explicit'])
      : kDefaultIntentRules.explicit,
    keywords: asStringArray(keywords) ?? kDefaultIntentRules.keywords,
    roles: isPlainObject(roles) ? (roles as WebSearchRules['roles']) : kDefaultIntentRules.roles,
    matchCurrentYear:
      typeof currentYear === 'boolean'
        ? currentYear
        : (kDefaultIntentRules.matchCurrentYear ?? true),
    locationKeywords: asStringArray(locationKeywords) ?? kDefaultIntentRules.locationKeywords,
    facilityKeywords: facilityWords.words,
    ...(facilityWords.error ? { facilityWordsError: facilityWords.error } : {}),
  };
}

/**
 * 解析一份声明文件。
 *
 * 解析内容，不管文件名：格式由调用方（`loadWebSearchRules`）按扩展名把关，
 * 这里只负责内容。顶层扁平写法（`keywords` / `locationKeywords`）仍然认，
 * 是为了让已有的词表内容不用重写就能放进 `.yaml` 文件。
 * 返回 undefined 表示内容不是对象、语法坏了，或结构不符（见下）。
 */
export function parseIntentRules(raw: string): WebSearchRules | undefined {
  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  /**
   * `place.facilities` 不是序列时把整份文件判为不可用。
   *
   * 这种错几乎都是「把序列写成了标量」（`facilities: 药店`）。只丢这一项、让
   * 其余项照常生效，会让运维看到「文件已生效」却看不到设施词没换——正是这个
   * 变更要消灭的那种静默。条目**超限**是另一回事：那是规模问题，整项拒绝即可，
   * 文件本身仍然可用（见 `readFacilityWords`）。
   */
  if (
    isPlainObject(parsed.place) &&
    parsed.place.facilities !== undefined &&
    !Array.isArray(parsed.place.facilities)
  ) {
    return undefined;
  }
  return normalizeIntentRules(parsed);
}

let activeRules: WebSearchRules = kDefaultIntentRules;
let compiled: CompiledRules = compileWebSearchRules(activeRules);

/** 当前生效规则的来源：外部词表文件，还是随镜像发布的内置词表 */
export type WordlistSource = 'external' | 'builtin';

let activeRulesSource: WordlistSource = 'builtin';
let activeRulesFile: string | undefined;

/** 当前生效的规则（只读用途，比如 /health 展示） */
export function getWebSearchRules() {
  return activeRules;
}

/**
 * 当前生效规则的来源与文件路径。
 *
 * `/health` 与启动日志都从这里取：只报条数不报来源的话，「以为改了其实没改」
 * 这件事看不出来——条数可能恰好与内置相同，来源却是外部文件。
 */
export function getWebSearchRulesSource(): { source: WordlistSource; rulesFile?: string } {
  return {
    source: activeRulesSource,
    ...(activeRulesFile ? { rulesFile: activeRulesFile } : {}),
  };
}

/**
 * 替换生效规则。
 *
 * 传 `undefined` 恢复内置默认值。
 */
export function setWebSearchRules(rules?: WebSearchRules) {
  activeRules = rules ?? kDefaultIntentRules;
  compiled = compileWebSearchRules(activeRules);
  // 恢复内置时连来源一起清掉；装载外部文件后由 `loadWebSearchRules` 补上路径，
  // 否则 `_resetRules` 之后 `/health` 还会显示上一次的外部文件。
  if (!rules) {
    activeRulesSource = 'builtin';
    activeRulesFile = undefined;
  }
  return activeRules;
}

/**
 * 外部词表文件只接受这些扩展名。
 *
 * 为什么按扩展名判定而不是「内容像 YAML 就收下」：`yaml.parse` 对 JSON 一律成功
 * （JSON 是 YAML 的子集），按内容判定的话 `.json` 路径永远会被接受，硬切换就名存
 * 实亡。按扩展名判定能把「你配错了」变成一条明确的告警。
 */
const kRuleFileExtensions = ['.yaml', '.yml'];

/** 加载外部词表的结果：调用方据此选不同的告警文案 */
export type LoadRulesResult =
  | { ok: true; path: string }
  | {
      ok: false;
      path: string;
      /**
       * - `unsupported-format`：扩展名不是 YAML，按设计不读取
       * - `missing`：文件不存在
       * - `unparsable`：读到了但语法坏 / 根节点不是映射
       */
      reason: 'unsupported-format' | 'missing' | 'unparsable';
      /** `missing` 时探测到的同目录同名旧 JSON（只用于提示，绝不读取） */
      legacyFile?: string;
    };

/**
 * 从文件加载规则，并返回结果。
 *
 * 只接受 `.yaml` / `.yml`。返回 `ok: false` 时**不修改**当前生效的规则，
 * 由调用方决定是否告警并回落到内置词表——配置写错最坏退化成内置清单，
 * 不能让服务起不来。
 */
export function loadWebSearchRules(path: string): LoadRulesResult {
  const file = String(path ?? '').trim();
  if (!file) return { ok: false, path: file, reason: 'missing' };

  if (!kRuleFileExtensions.includes(extname(file).toLowerCase())) {
    return { ok: false, path: file, reason: 'unsupported-format' };
  }

  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    // 硬切换最常见的故障就是文件名没跟着改：同目录若还留着同名 .json，
    // 只提示、绝不读取（否则「只认 YAML」就成了空话）
    // 只换扩展名、保留原目录：直接对绝对路径做 `join(dirname, 完整路径)` 会把
    // 目录拼重复，探测就永远落空，这条告警等于没有。
    const legacy = join(dirname(file), `${basename(file, extname(file))}.json`);
    return {
      ok: false,
      path: file,
      reason: 'missing',
      ...(existsSync(legacy) ? { legacyFile: legacy } : {}),
    };
  }

  const rules = parseIntentRules(raw);
  if (!rules) return { ok: false, path: file, reason: 'unparsable' };

  setWebSearchRules(rules);
  // 设施词表与联网规则同在这一份文件里，装载时一起生效。晚一步应用的话，
  // `/health` 会报「文件已生效」却仍给出兜底条数——正是这个变更要消灭的
  // 「以为改了其实没改」。
  setFacilityWords(rules.facilityKeywords);
  // 装载成功才标记来源：上面几条失败分支都保留内置状态，`/health` 才不会把
  // 「配了但没读到」报成「外部词表已生效」。
  activeRulesSource = 'external';
  activeRulesFile = file;
  return { ok: true, path: file };
}

/**
 * Decide locally whether the latest user question needs fresh external information.
 *
 * 只认「答案客观上存在于网上」的关键词，不做语义猜测：
 * 一旦把「今天 / 现在 / 明天」这类时间词当触发条件，定闹钟、问几点也会
 * 被拉去搜「如何设置闹钟」的教程。宁可漏搜，让人觉得需要时自己说
 * 「联网查一下」，也不要满世界乱搜。
 *
 * 规则见 `intent.yaml` 的 `fresh` 块，可在运行时通过外部文件覆盖。
 */
export function shouldUseWebSearch(messages: any[]) {
  let text = '';
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user' && typeof messages[index]?.content === 'string') {
      text = messages[index].content.trim();
      break;
    }
  }
  if (!text) return false;

  if (compiled.explicit?.test(text)) return true;
  if (compiled.keywords?.test(text)) return true;
  if (compiled.roles?.test(text)) return true;
  if (compiled.matchCurrentYear && text.includes(String(new Date().getFullYear()))) return true;
  return false;
}

/**
 * 这个问题是不是在问「某个地方」的实时状况。
 *
 * 只用于决定要不要在搜索词里补地名，不参与「要不要联网」的判断。
 */
export function needsLocationContext(text: string) {
  return !!compiled.location?.test(String(text ?? ''));
}

/**
 * 地名清单：省、自治区、直辖市、特别行政区，以及各地的主要城市。
 *
 * 查询里出现其中任何一个，就认为用户已经指出了地点，不再补默认地区——
 * 否则「芜湖天气」会被拼成「合肥 芜湖天气」，搜回来的还是合肥。
 *
 * 为什么用清单而不是「关键词前面几个字当地名」这类结构猜测：中文里地名和
 * 普通词没有形态区别，「明天会下雨吗」的「明天会」、「查一下今天天气」的
 * 「查一下」都会被猜成地名，结果该补地区的问题反而不补了。清单只会在「没列
 * 到的城市」上保守一次（多补一个默认地区），不会污染最常见的那类问法。
 *
 * 匹配用子串，所以「芜湖市」「芜湖的天气」都能命中。
 */
export const kPlaceNames = [
  // 直辖市 / 特别行政区 / 省级行政区
  '北京',
  '上海',
  '天津',
  '重庆',
  '香港',
  '澳门',
  '河北',
  '山西',
  '辽宁',
  '吉林',
  '黑龙江',
  '江苏',
  '浙江',
  '安徽',
  '福建',
  '江西',
  '山东',
  '河南',
  '湖北',
  '湖南',
  '广东',
  '海南',
  '四川',
  '贵州',
  '云南',
  '陕西',
  '甘肃',
  '青海',
  '台湾',
  '内蒙古',
  '广西',
  '西藏',
  '宁夏',
  '新疆',
  // 安徽（音箱所在地，列全 16 个地级市）
  '合肥',
  '芜湖',
  '蚌埠',
  '淮南',
  '马鞍山',
  '淮北',
  '铜陵',
  '安庆',
  '黄山',
  '滁州',
  '阜阳',
  '宿州',
  '六安',
  '亳州',
  '池州',
  '宣城',
  // 其他常见城市
  '石家庄',
  '唐山',
  '秦皇岛',
  '邯郸',
  '保定',
  '张家口',
  '承德',
  '沧州',
  '廊坊',
  '衡水',
  '太原',
  '大同',
  '阳泉',
  '长治',
  '晋城',
  '临汾',
  '运城',
  '呼和浩特',
  '包头',
  '鄂尔多斯',
  '赤峰',
  '沈阳',
  '大连',
  '鞍山',
  '抚顺',
  '本溪',
  '丹东',
  '锦州',
  '营口',
  '盘锦',
  '葫芦岛',
  '长春',
  '吉林',
  '四平',
  '通化',
  '延吉',
  '哈尔滨',
  '齐齐哈尔',
  '大庆',
  '牡丹江',
  '佳木斯',
  '南京',
  '无锡',
  '徐州',
  '常州',
  '苏州',
  '南通',
  '连云港',
  '淮安',
  '盐城',
  '扬州',
  '镇江',
  '泰州',
  '宿迁',
  '杭州',
  '宁波',
  '温州',
  '嘉兴',
  '湖州',
  '绍兴',
  '金华',
  '衢州',
  '舟山',
  '台州',
  '丽水',
  '福州',
  '厦门',
  '泉州',
  '漳州',
  '莆田',
  '三明',
  '南平',
  '龙岩',
  '宁德',
  '南昌',
  '景德镇',
  '九江',
  '赣州',
  '上饶',
  '宜春',
  '吉安',
  '抚州',
  '济南',
  '青岛',
  '淄博',
  '枣庄',
  '东营',
  '烟台',
  '潍坊',
  '济宁',
  '泰安',
  '威海',
  '日照',
  '临沂',
  '德州',
  '聊城',
  '滨州',
  '菏泽',
  '郑州',
  '开封',
  '洛阳',
  '平顶山',
  '安阳',
  '新乡',
  '焦作',
  '许昌',
  '南阳',
  '商丘',
  '信阳',
  '周口',
  '驻马店',
  '武汉',
  '黄石',
  '十堰',
  '宜昌',
  '襄阳',
  '荆门',
  '孝感',
  '荆州',
  '黄冈',
  '咸宁',
  '长沙',
  '株洲',
  '湘潭',
  '衡阳',
  '邵阳',
  '岳阳',
  '常德',
  '张家界',
  '郴州',
  '永州',
  '怀化',
  '广州',
  '深圳',
  '珠海',
  '汕头',
  '佛山',
  '韶关',
  '湛江',
  '肇庆',
  '江门',
  '茂名',
  '惠州',
  '梅州',
  '汕尾',
  '河源',
  '阳江',
  '清远',
  '东莞',
  '中山',
  '潮州',
  '揭阳',
  '南宁',
  '柳州',
  '桂林',
  '梧州',
  '北海',
  '玉林',
  '百色',
  '海口',
  '三亚',
  '成都',
  '自贡',
  '攀枝花',
  '泸州',
  '德阳',
  '绵阳',
  '广元',
  '遂宁',
  '内江',
  '乐山',
  '南充',
  '宜宾',
  '达州',
  '雅安',
  '贵阳',
  '六盘水',
  '遵义',
  '安顺',
  '昆明',
  '曲靖',
  '玉溪',
  '大理',
  '丽江',
  '拉萨',
  '西安',
  '铜川',
  '宝鸡',
  '咸阳',
  '渭南',
  '延安',
  '汉中',
  '榆林',
  '兰州',
  '天水',
  '西宁',
  '银川',
  '乌鲁木齐',
  '克拉玛依',
  '台北',
  '高雄',
  '台中',
];

/**
 * 查询里是否已经指出了地点。
 *
 * 只认地名清单，不做「关键词前面几个字当地名」的结构猜测：中文里地名和普通词
 * 没有形态区别，「明天会下雨吗」的「明天会」、「查一下今天天气」的「查一下」
 * 都会被猜成地名，结果本该补地区的问题反而漏补——这正是要避免的方向。
 *
 * 代价是清单外的城市（比如县级市）会被当成没提地区，从而补上默认地区。
 * 但那种情况搜索结果依然可用，而漏补会让「今天天气」搜到随机的某个城市。
 */
export function hasPlaceName(text: string, location?: string) {
  const query = String(text ?? '');
  if (location && query.includes(location)) return true;
  return kPlaceNames.some((name) => query.includes(name));
}

/**
 * 给本地型问题补上默认地区。
 *
 * 「今天天气怎么样」直接搜回来的是随机某个城市的结果，加地名后才落到用户所在
 * 地区。只对地区型关键词生效（见 `locationKeywords`），问知识、闲聊、定闹钟都
 * 不动；查询里已经写了地名也不动。
 */
export function withLocationQuery(query: string, location?: string) {
  const text = String(query ?? '').trim();
  const place = String(location ?? '').trim();
  if (!text || !place) return text;
  if (!needsLocationContext(text)) return text;
  if (hasPlaceName(text, place)) return text;
  return `${place} ${text}`;
}

/**
 * 交给模型「要不要联网」的工具定义。
 *
 * 描述里必须明确排除闲聊、通识和本机操作，否则模型会把「定闹钟」「现在几点」
 * 也当成需要联网——实测换一份更啰嗦的中文描述，判对率立刻掉下来。
 *
 * 配了地区时会多一段：让模型自己把地名写进 query。像「明天要带伞吗」「今天风大吗」
 * 这类问法，句子里没有任何天气名词，靠词表永远枚举不完；但模型本来就知道
 * 「带伞」「风大」要查天气，把「用户在合肥」这个事实交给它，它会自己写成
 * 「合肥 明天天气」。
 */
export function createWebSearchTool(location?: string) {
  const place = String(location ?? '').trim();
  const description = [
    'Search the internet for real-time or fast-changing facts: news, weather, prices,',
    'exchange rates, stock quotes, sports scores, policies, product releases, opening hours.',
    'Do NOT call for common knowledge, explanations, chit-chat, jokes, or local device',
    'actions such as setting alarms, timers, volume or playback.',
  ];

  if (place) {
    description.push(
      `The user is located in ${place}. When the answer depends on where the user is — weather,`,
      'temperature, umbrella or clothing advice, air quality, traffic restrictions, road conditions,',
      `fuel prices, opening hours, nearby places — write ${place} into the query`,
      `(for example "明天要带伞吗" becomes "${place} 明天天气"). If the user names a different`,
      'place, use the one the user named instead.',
    );
  }

  return {
    type: 'function' as const,
    function: {
      name: 'web_search',
      description: description.join(' '),
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: place
              ? `搜索关键词，尽量保留用户原话里的关键实体；能落到地点时带上 ${place}`
              : '搜索关键词，尽量保留用户原话里的关键实体',
          },
        },
      },
      required: ['query'],
    },
  };
}

/** 不带地区的默认工具定义（`createWebSearchTool()` 的等价形式） */
export const kWebSearchTool = createWebSearchTool();

/** 从模型的工具调用里取出搜索词；解析失败返回空串，由调用方回落到原问题 */
export function parseToolQuery(toolCall: any): string {
  try {
    const parsed = JSON.parse(toolCall?.function?.arguments ?? '{}');
    return typeof parsed?.query === 'string' ? parsed.query.trim() : '';
  } catch {
    return '';
  }
}

export function sanitizeWebSearchText(text: string) {
  return text
    .replace(/\[([^\]]+)]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/【[^\]]*?†[^\]]*?】/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize the Responses API payload into text suitable for speech plus log-only sources.
 */
export function parseWebSearchResponse(response: any): WebSearchResult {
  const output = Array.isArray(response?.output) ? response.output : [];
  const searched = output.some((item: any) => item?.type === 'web_search_call');
  const sources: WebSearchSource[] = [];
  const contentTexts: string[] = [];

  for (const item of output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;

    for (const content of item.content) {
      if (content?.type === 'output_text' && typeof content.text === 'string') {
        contentTexts.push(content.text);
      }

      for (const annotation of content?.annotations ?? []) {
        if (annotation?.type !== 'url_citation') continue;
        const url = annotation.url ?? annotation.url_citation?.url;
        const title = annotation.title ?? annotation.url_citation?.title ?? url;
        if (typeof url === 'string' && url) {
          sources.push({ title: String(title), url });
        }
      }
    }
  }

  const uniqueSources = sources.filter(
    (source, index) => sources.findIndex((candidate) => candidate.url === source.url) === index,
  );
  const rawText =
    typeof response?.output_text === 'string' && response.output_text
      ? response.output_text
      : contentTexts.join('\n');

  return {
    text: sanitizeWebSearchText(rawText),
    searched,
    sources: uniqueSources,
  };
}
