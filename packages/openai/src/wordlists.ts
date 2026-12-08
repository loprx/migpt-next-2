import { getFacilityWords, kDefaultFacilityWords, setFacilityWords } from './tools/place-search.js';
import {
  type WebSearchRules,
  getPlaceNames,
  getWebSearchRules,
  kDefaultIntentRules,
  kPlaceNames,
  setPlaceNames,
  setWebSearchRules,
} from './web-search.js';

/**
 * 四类意图词表的运行时覆盖。
 *
 * # 为什么单独一个文件
 *
 * 四类词表分散在两个模块状态里：`fresh` / `local` 是 `web-search.ts` 的
 * `activeRules`，设施词在 `place-search.ts`，地名清单是 `web-search.ts` 的
 * `activePlaceNames`。设置页一次保存可能同时改好几类，调用方不该知道「哪一类
 * 存在哪个模块里」——那是对实现的耦合，改一处内部结构就要改服务端。
 *
 * # 三态语义（与 `intent-wordlists` 的 spec 逐字对应）
 *
 * - **键不存在**（`undefined`）→ 沿用代码内置词表，来源记为 `builtin`；
 * - **空数组** → 关闭该类判断（来源 `settings`、条数 0）；
 * - **非空数组** → 整份替换，不是追加。
 *
 * 空数组与缺项必须是两种状态，否则「清空列表」会静默变回内置词表——用户以为
 * 关掉了，实际还在按默认清单匹配，这是最难从外部发现的一类失效。
 */

/** 每类词表的覆盖值；缺省表示沿用内置 */
export interface WordlistOverrides {
  fresh?: readonly string[];
  local?: readonly string[];
  location?: readonly string[];
  facilities?: readonly string[];
}

export type WordlistClass = keyof WordlistOverrides;

/** 一类词表的来源：代码内置，还是页面保存的覆盖值 */
export type WordlistSource = 'builtin' | 'settings';

export interface WordlistReport {
  source: WordlistSource;
  count: number;
}

export interface WordlistsDescription {
  fresh: WordlistReport;
  local: WordlistReport;
  location: WordlistReport;
  facilities: WordlistReport;
  /** 有任何一类来自页面配置时为 `settings`，四类全默认时为 `builtin` */
  source: WordlistSource;
  /** 四类条数之和，供概览页一行显示 */
  total: number;
}

/**
 * 科目名（页面与报错文案共用）。
 *
 * 报错必须说出「哪一类」：四条列表长得一样，只说「超限了」用户不知道该改哪条。
 */
export const kWordlistLabels: Record<WordlistClass, string> = {
  fresh: '联网触发词',
  local: '本地型问题词',
  location: '地区词',
  facilities: '地点设施词',
};

/** 每类当前是否来自覆盖值。单独记而不是从条数推断：条数可能恰好相同 */
const sources: Record<WordlistClass, WordlistSource> = {
  fresh: 'builtin',
  local: 'builtin',
  location: 'builtin',
  facilities: 'builtin',
};

/** 内置值：从模块常量取，只在这里固化一次 */
const kBuiltin: Record<WordlistClass, readonly string[]> = {
  fresh: kDefaultIntentRules.keywords ?? [],
  local: kDefaultIntentRules.locationKeywords ?? [],
  location: kPlaceNames,
  facilities: kDefaultFacilityWords,
};

/**
 * 某一类的代码内置清单（只读副本）。
 *
 * 给页面用：用户从未改过该类时，编辑器要能显示「现在的默认是什么」，否则
 * 「改为默认」与「当前就是这个」在界面上分不出来。设与 `apply` 同源的唯一一份，
 * 不再从 `getPlaceNames()` 这类「当前生效值」上取——那已被覆盖过。
 */
export function builtinWordlist(key: WordlistClass): readonly string[] {
  return kBuiltin[key];
}

/**
 * 只保留有内容的字符串项；不是数组返回 `undefined`（表示「这一类没写」）。
 *
 * 空白项必须丢掉：它会拼成 `(?:  )` 这样永远匹配不上的分组，还占着位置。
 * 去重同理——同一词条写两遍只会在正则里多一个分支。
 */
export function normalizeWordlist(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  ];
}

/**
 * 按覆盖值重新装配四类词表。
 *
 * 不传参数（或四类都缺省）等于回到内置词表，与启动时的默认状态一致——
 * 这让「恢复默认值」和「服务首次启动」走同一条路径，不必维护两套复位逻辑。
 *
 * 类型不对的值（库里被别的东西写坏）按「该类未配置」处理并记进 `errors`：
 * 绝不把非数组当成空数组（那会把功能悄悄关掉），也绝不抛错（配置坏了不能让
 * 问答整体不可用）。页面写入路径有类型校验，走到这里的坏值只可能来自库损坏。
 */
export function applyWordlistOverrides(overrides: WordlistOverrides = {}): {
  description: WordlistsDescription;
  errors: string[];
} {
  const errors: string[] = [];

  const pick = (key: WordlistClass): string[] | undefined => {
    const raw = overrides[key];
    if (raw === undefined) {
      sources[key] = 'builtin';
      return undefined;
    }
    const words = normalizeWordlist(raw);
    if (!words) {
      errors.push(`${kWordlistLabels[key]}应为字符串数组，已按内置词表处理`);
      sources[key] = 'builtin';
      return undefined;
    }
    sources[key] = 'settings';
    return words;
  };

  const fresh = pick('fresh');
  const local = pick('local');
  const location = pick('location');
  const facilities = pick('facilities');

  /**
   * `setWebSearchRules(undefined)` 让 `getWebSearchRules()` 返回那份内置对象本身，
   * 而不是一份「内容相同但不是默认值」的副本；任何按引用比较的调用方都看得到
   * 确定的默认状态。
   */
  if (fresh === undefined && local === undefined) {
    setWebSearchRules(undefined);
  } else {
    const rules: WebSearchRules = {
      ...kDefaultIntentRules,
      keywords: fresh ?? [...kBuiltin.fresh],
      locationKeywords: local ?? [...kBuiltin.local],
    };
    setWebSearchRules(rules);
  }

  setPlaceNames(location);
  setFacilityWords(facilities);

  return { description: describeWordlists(), errors };
}

/** 恢复四类词表到内置状态；测试与「清空全部覆盖」共用 */
export function resetWordlists() {
  applyWordlistOverrides();
}

/**
 * 某一类当前真正生效的条目。
 *
 * 页面编辑器用它回填：「从没改过」时也要看到内置的这批词，否则用户不知道
 * 自己是在「在默认清单上改」还是「从零开始写」。传入一次覆盖后再调用，
 * 拿到的就是覆盖值本身（不是合并结果）——四类都是整份替换语义。
 */
export function effectiveWordlist(key: WordlistClass): readonly string[] {
  if (key === 'fresh') return getWebSearchRules().keywords ?? [];
  if (key === 'local') return getWebSearchRules().locationKeywords ?? [];
  if (key === 'location') return getPlaceNames();
  return getFacilityWords();
}

/**
 * 当前生效的四类词表来源与条数。
 *
 * 条数从**真正生效的值**上取，而不是从覆盖值上取：某一类没配置时覆盖值是
 * `undefined`，但用户想看到的是「内置清单有多少条」。`/health` 与启动日志共用
 * 这一份结果。
 */
export function describeWordlists(): WordlistsDescription {
  const rules = getWebSearchRules();
  const report: Record<WordlistClass, WordlistReport> = {
    fresh: { source: sources.fresh, count: rules.keywords?.length ?? 0 },
    local: { source: sources.local, count: rules.locationKeywords?.length ?? 0 },
    location: { source: sources.location, count: getPlaceNames().length },
    facilities: { source: sources.facilities, count: getFacilityWords().length },
  };
  const keys = Object.keys(sources) as WordlistClass[];

  return {
    ...report,
    source: keys.some((key) => sources[key] === 'settings') ? 'settings' : 'builtin',
    total: keys.reduce((sum, key) => sum + report[key].count, 0),
  };
}
