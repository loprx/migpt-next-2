import { createLogger } from '@mi-gpt/utils/log';

import { latestUserText } from '../search.js';
import {
  type AmapConfig,
  AmapError,
  buildUrl,
  geocodeAmap,
  parseCoordinates,
  regeocodeCity,
  requestAmap,
  resolveConfig,
} from './place-search.js';
import type { AgentTool, ToolOutcome } from './types.js';

const log = createLogger('openai');

/**
 * 高德天气：实况与今明几天预报。
 *
 * 为什么需要它：问「明天天气怎么样」走通用搜索时，模型拿到的是若干条网页摘要
 * ——标题里带「明天有雨」、正文里写着另一个城市，答案常常自相矛盾（「明天15℃，
 * 不过也可能有22℃」）。天气接口一次就给回结构化的天气现象与气温，没有拼凑空间。
 *
 * 两条分支，由问法决定：
 * - 问当下 → `extensions=base`，取 `lives[0]`（实况观测）；
 * - 问某一天 → `extensions=all`，取 `forecasts[0].casts[]`（逐日预报）。
 *
 * 两者响应结构完全不同，所以**分开解析**，不合并成一种结构再猜字段。
 *
 * 天气接口**只认 adcode**（`340100` 这种）：实测传「合肥」「0551」都返回
 * INVALID_PARAMS。城市名到 adcode 靠地理编码自动补，并缓存在进程内
 * ——同一城市的重复问法不再多付一次往返。
 */

/** 一句话里表达「想知道天气」的词 */
const kWeatherIntent =
  /(天气|气温|温度|天气预报|下雨|下雪|降雨|降雪|冷不冷|热不热|穿什么|穿啥|穿衣|带伞|要不要带伞|紫外线|风力|风向|湿度|阴天|多云)/;

/** 问「当下」的说法：命中就用实况接口 */
const kLiveIntent = /(现在|当前|实时|此刻|这会儿|目前|外面|刚才)/;

/** 问「某一天」的说法：命中就用预报接口 */
const kForecastIntent =
  /(明天|明日|后天|大后天|未来|预报|这周|本周|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|今天|今日)/;

/** 地名前面常见的动词和口头语 */
const kLeadingNoise =
  /^(?:麻烦|请|帮我|帮忙|我想|想|我|你能|能不能|可以|给我|查一下|查查|查询|搜一下|看看|看一下|问一下|一下)+/;

/** 地名后面跟着的时间词与助词，剥掉才能拿去地理编码 */
const kTrailingNoise =
  /(?:的|了|呢|吗|啊|呀|吧|那边|那里|这儿|这里|最近|现在|当前|今天|今日|明天|明日|后天|大后天|未来|这周|本周|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天])+$/;

/** 不算地名的虚词：清理完只剩这些就当没说城市 */
const kStopWords = new Set([
  '附近',
  '周边',
  '周围',
  '这边',
  '那边',
  '这里',
  '那里',
  '外面',
  '天气',
]);

/** 哪个区域的天气 */
export interface WeatherQuery {
  /** 用户明确说的城市；没说就是 undefined，交给配置地区兜底 */
  city?: string;
  /** `live` 问当下，`forecast` 问某一天 */
  scope: 'live' | 'forecast';
  /** 距今天第几天：今天 0、明天 1、后天 2…；只有预报分支有 */
  dayOffset?: number;
}

/** 一条实况观测 */
export interface WeatherLive {
  province?: string;
  city?: string;
  /** 天气现象，例如「晴」「小雨」 */
  weather: string;
  /** 实时气温（℃），按高德原样保留 */
  temperature: string;
  windDirection?: string;
  windPower?: string;
  humidity?: string;
  /** 观测时间，高德格式 `2026-12-02 21:00:00` */
  reportTime?: string;
}

/** 一天的预报 */
export interface WeatherCast {
  date: string;
  /** 星期几，例如「星期三」 */
  week?: string;
  dayWeather: string;
  nightWeather: string;
  /** 白天最高气温（℃） */
  dayTemp: string;
  /** ��间最低气温（℃） */
  nightTemp: string;
  dayWind?: string;
  dayPower?: string;
  nightWind?: string;
  nightPower?: string;
}

/**
 * 取一句话里明确说的城市。
 *
 * 只认「天气关键词前面那一段」：把动词、时间词剥干净后还剩 2-6 个汉字才算地名，
 * 否则宁可不认——认错城市比不认更糟，会把北京的天气说成合肥的。
 */
export function findWeatherCity(text: string) {
  const raw = String(text ?? '');
  const index = raw.search(kWeatherIntent);
  if (index <= 0) return undefined;

  const candidate = raw
    .slice(0, index)
    .replace(kLeadingNoise, '')
    .replace(kTrailingNoise, '')
    .trim();

  if (candidate.length < 2 || candidate.length > 6) return undefined;
  if (kStopWords.has(candidate)) return undefined;
  // 带疑问词的一定不是地名：「哪里天气怎么样」
  if (/(什么|怎么|多少|哪里|哪儿|是否|哪)/.test(candidate)) return undefined;
  if (!/^[\u4e00-\u9fa5]+$/.test(candidate)) return undefined;
  return candidate;
}

/** 东八区的星期几：1=周一 … 7=周日 */
function utc8Weekday(now: Date) {
  // 北京没有夏令时，直接按 +8 小时位移后取 UTC 星期即可
  const shifted = new Date(now.getTime() + 8 * 3600 * 1000);
  const day = shifted.getUTCDay();
  return day === 0 ? 7 : day;
}

/** 星期几的说法 → 1..7 */
const kWeekdayWords: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
};

/**
 * 这句话问的是第几天。
 *
 * 先认「今天/明天/后天」这类明确说法，再认「周三/星期三」——后者要按当前日期换算，
 * 所以把 `now` 作为参数传进来，测试才能给定一个固定日期。
 */
export function dayOffsetOf(text: string, now: Date = new Date()): number | undefined {
  const raw = String(text ?? '');
  if (/大后天/.test(raw)) return 3;
  if (/后天/.test(raw)) return 2;
  if (/(明天|明日)/.test(raw)) return 1;
  if (/(今天|今日)/.test(raw)) return 0;

  const match = raw.match(/(?:周|星期|礼拜)([一二三四五六日天])/);
  const target = match?.[1] ? kWeekdayWords[match[1]] : undefined;
  if (target === undefined) return undefined;

  return (target - utc8Weekday(now) + 7) % 7;
}

/**
 * 判断这句话是不是在问天气。
 *
 * 只认天气意图词——不要求出现城市：没说的用配置地区兜底，这是天气问法的常态
 * （「明天天气怎么样」几乎没人带城市）。
 */
export function detectWeatherQuery(text: string, now: Date = new Date()): WeatherQuery | undefined {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  if (!kWeatherIntent.test(raw)) return undefined;

  const city = findWeatherCity(raw);
  const live = kLiveIntent.test(raw);
  const forecast = kForecastIntent.test(raw);

  // 「现在」优先：同一句话里既说现在又说明天，用户要的是此刻
  if (live && !forecast) {
    return { ...(city ? { city } : {}), scope: 'live' };
  }
  if (forecast) {
    const dayOffset = dayOffsetOf(raw, now);
    return {
      ...(city ? { city } : {}),
      scope: 'forecast',
      ...(dayOffset !== undefined ? { dayOffset } : {}),
    };
  }
  // 既没有时间词也没有「现在」：「天气怎么样」问的就是当下
  return { ...(city ? { city } : {}), scope: 'live' };
}

/**
 * 地名 → adcode 的进程内缓存。
 *
 * 只缓存**成功**结果：城市到 adcode 是静态映射，不需要失效；失败可能是网络抖动，
 * 缓存下来会让一次偶发错误变成长期错误。
 */
const kAdcodeCache = new Map<string, string>();

/** 清空缓存（测试与诊断用） */
export function clearAdcodeCache() {
  kAdcodeCache.clear();
}

/** 当前缓存条数（日志与测试用） */
export function adcodeCacheSize() {
  return kAdcodeCache.size;
}

/** 解析天气接口要的 adcode；编码失败抛 `AmapError`，解析不到返回 undefined */
export async function resolveAdcode(
  region: string,
  config: AmapConfig,
): Promise<string | undefined> {
  const key = String(region ?? '').trim();
  if (!key) return undefined;

  const cached = kAdcodeCache.get(key);
  if (cached) return cached;

  const hits = await geocodeAmap(key, config);
  const adcode = String(hits[0]?.adcode ?? '').trim();
  if (!adcode) return undefined;

  kAdcodeCache.set(key, adcode);
  return adcode;
}

/** 解析实况响应（`extensions=base` → `lives[0]`） */
export function parseWeatherLive(payload: any): WeatherLive | undefined {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? payload?.code ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const item = Array.isArray(payload?.lives) ? payload.lives[0] : undefined;
  if (!item) return undefined;

  const text = (value: any) => (typeof value === 'string' ? value.trim() : '');
  const weather = text(item?.weather);
  const temperature = text(item?.temperature);
  // 天气现象和气温缺一，这条实况就没有播报价值
  if (!weather || !temperature) return undefined;

  return {
    ...(text(item?.province) ? { province: text(item.province) } : {}),
    ...(text(item?.city) ? { city: text(item.city) } : {}),
    weather,
    temperature,
    ...(text(item?.winddirection) ? { windDirection: text(item.winddirection) } : {}),
    ...(text(item?.windpower) ? { windPower: text(item.windpower) } : {}),
    ...(text(item?.humidity) ? { humidity: text(item.humidity) } : {}),
    ...(text(item?.reporttime) ? { reportTime: text(item.reporttime) } : {}),
  };
}

/** 解析预报响应（`extensions=all` → `forecasts[0].casts[]`） */
export function parseWeatherForecast(payload: any): WeatherCast[] {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? payload?.code ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const casts = Array.isArray(payload?.forecasts?.[0]?.casts) ? payload.forecasts[0].casts : [];
  return casts
    .map((item: any): WeatherCast | undefined => {
      const text = (value: any) => (typeof value === 'string' ? value.trim() : '');
      const date = text(item?.date);
      const dayTemp = text(item?.daytemp);
      // 日期与气温是回答「哪天多少度」的唯一依据，缺了这条就不该进列表
      if (!date || !dayTemp) return undefined;
      return {
        date,
        ...(text(item?.week) ? { week: text(item.week) } : {}),
        dayWeather: text(item?.dayweather),
        nightWeather: text(item?.nightweather),
        dayTemp,
        nightTemp: text(item?.nighttemp),
        ...(text(item?.daywind) ? { dayWind: text(item.daywind) } : {}),
        ...(text(item?.daypower) ? { dayPower: text(item.daypower) } : {}),
        ...(text(item?.nightwind) ? { nightWind: text(item.nightwind) } : {}),
        ...(text(item?.nightpower) ? { nightPower: text(item.nightpower) } : {}),
      };
    })
    .filter((cast: WeatherCast | undefined): cast is WeatherCast => !!cast);
}

/** 实况的播报资料 */
export function formatWeatherLiveContext(live: WeatherLive, region: string) {
  const parts = [`${region}当前天气：${live.weather}，气温 ${live.temperature}℃`];
  if (live.windDirection || live.windPower) {
    parts.push(`风：${[live.windDirection, live.windPower].filter(Boolean).join(' ')}`);
  }
  if (live.humidity) parts.push(`湿度 ${live.humidity}%`);

  return [
    '以下是刚从高德天气查到的实况（本次查询）：',
    '',
    parts.join('；'),
    ...(live.reportTime ? ['', `观测时间：${live.reportTime}`] : []),
    '',
    '请用简洁口语化的中文播报，直接给天气现象与气温；只用上面给出的数值，不要补充预报或推测。',
  ].join('\n');
}

/** 一天的预报写法：`2026-12-02（星期三） 小雨转晴 18/9℃` */
function formatCast(cast: WeatherCast) {
  const weather =
    cast.nightWeather && cast.nightWeather !== cast.dayWeather
      ? `${cast.dayWeather}转${cast.nightWeather}`
      : cast.dayWeather;
  const range =
    cast.nightTemp && cast.nightTemp !== cast.dayTemp
      ? `${cast.dayTemp}/${cast.nightTemp}℃`
      : `${cast.dayTemp}℃`;
  const when = cast.week ? `${cast.date}（${cast.week}）` : cast.date;
  return `${when} ${weather} ${range}`;
}

/** 预报的播报资料 */
export function formatWeatherForecastContext(
  casts: WeatherCast[],
  options: { region: string; dayOffset?: number },
) {
  const { region, dayOffset } = options;
  const target =
    dayOffset !== undefined && dayOffset >= 0 && dayOffset < casts.length
      ? casts[dayOffset]
      : undefined;

  const lines = [
    '以下是刚从高德天气查到的预报（本次查询）：',
    '',
    ...(target ? [`要问的那天：${formatCast(target)}`, ''] : []),
    '预报明细：',
    ...casts.map((cast, index) => `[${index + 1}] ${formatCast(cast)}`),
  ];

  if (!target) {
    // 超出预报范围时不补编，说清楚只查到哪几天
    lines.push(
      '',
      `（数据源只给到 ${casts.length} 天，最早 ${casts[0]?.date ?? '—'}，最晚 ${casts[casts.length - 1]?.date ?? '—'}）`,
    );
  }

  lines.push(
    '',
    target
      ? '请用简洁口语化的中文播报那一天：先给天气现象，再给最高/最低气温；只用上面的数值。'
      : '用户问的那天超出预报范围，请说明只能查到上面这几天，不要给出那天的天气或气温。',
  );
  lines.push(`所在地：${region}。不要说查询结果之外的天气。`);

  return lines.join('\n');
}

/** 直接播报的三种说法：都必须是「这一轮查不了」，不能变成编造的天气 */
export function weatherReply(
  reason: 'clarify' | 'no_matches' | 'unavailable',
  detail?: { region?: string; missing?: string },
): ToolOutcome {
  if (reason === 'clarify') {
    if (detail?.missing === 'region') {
      return {
        kind: 'reply',
        reason: 'clarify',
        text: '想帮你查天气，但不知道你在哪个城市。告诉我城市名就行，比如「合肥明天天气」。',
        summary: { reason, ...detail },
      };
    }
    return {
      kind: 'reply',
      reason: 'clarify',
      text: `没能确定「${detail?.region ?? '这个地点'}」是哪个城市，所以这次没查天气。换个更明确的城市名（比如「合肥」而不是小区名），我再帮你查。`,
      summary: { reason, ...detail },
    };
  }

  if (reason === 'no_matches') {
    return {
      kind: 'reply',
      reason: 'no_matches',
      text: `${detail?.region ? detail.region : '这个城市'}这次没有查到天气数据，换个城市或稍后再问我一次吧。`,
      summary: { reason, ...detail },
    };
  }

  return {
    kind: 'reply',
    reason: 'unavailable',
    text: '这次天气查询没有成功，稍后再问我一次吧。',
    summary: { reason, ...detail },
  };
}

/** 给模型看的工具定义：只暴露查询需要的公开参数 */
export function createWeatherSearchTool(location?: string) {
  const place = String(location ?? '').trim();
  const description = [
    'Look up real weather: current conditions, or the forecast for the next few days.',
    'Use scope="live" for "what is the weather now", "is it raining outside", "how cold is it".',
    'Use scope="forecast" for "tomorrow weather", "will it rain the day after tomorrow", "how cold this weekend".',
    'Do NOT call it for finding places, opening hours, routes or news.',
  ];
  if (place) {
    description.push(
      `The user is located in ${place}. Leave city empty when the user names no city; otherwise pass the city the user said.`,
    );
  }

  return {
    type: 'function' as const,
    function: {
      name: 'search_weather',
      description: description.join(' '),
      parameters: {
        type: 'object',
        properties: {
          city: {
            type: 'string',
            description: `城市名，例如「合肥」${place ? `；用户没说城市时留空，默认用 ${place}` : ''}`,
          },
          scope: {
            type: 'string',
            enum: ['live', 'forecast'],
            description: 'live 问当下天气，forecast 问明天/后天等某一天（默认 live）',
          },
          day: {
            type: 'number',
            description: '问预报时距今天第几天：今天 0、明天 1、后天 2；问当下不用填',
          },
        },
      },
    },
  };
}

/**
 * 天气工具。
 *
 * 与地点、路线共用 `amap` 的一套开关和 Key：同属高德，没必要再开一个开关。
 * 但**失败语义独立**：天气查不成只说天气查不成，不影响地点与路线。
 */
export const weatherSearchTool: AgentTool = {
  name: 'search_weather',

  // 天气按 600 秒缓存：早晨连问「今天」「明天」时，同一城市同一天气不会重复请求。
  // 取 10 分钟而不是 30 分钟，是因为气温会随时间走，隔太久复用会说过期的数。
  cacheSeconds: 600,

  enabled: (ctx) => {
    const config = resolveConfig(ctx);
    return !!config.enabled && !!config.apiKey;
  },

  unavailableReason: (ctx) => {
    const config = resolveConfig(ctx);
    if (!config.enabled) return '已关闭（amap.enabled=false）';
    if (!config.apiKey)
      return '缺少高德 Key（页面：本工具的「配置」面板填，或设环境变量 AMAP_API_KEY）';
    return undefined;
  },

  matchRule: (messages) => !!detectWeatherQuery(latestUserText(messages)),

  ruleArgs: (messages) => {
    const query = detectWeatherQuery(latestUserText(messages));
    if (!query) return {};
    return {
      scope: query.scope,
      ...(query.city ? { city: query.city } : {}),
      ...(query.dayOffset !== undefined ? { day: query.dayOffset } : {}),
    };
  },

  describe: (ctx) => createWeatherSearchTool(ctx.location),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const city = typeof parsed?.city === 'string' ? parsed.city.trim() : '';
      const scope = parsed?.scope === 'forecast' ? 'forecast' : 'live';
      const rawDay = Number(parsed?.day);
      const day =
        Number.isFinite(rawDay) && rawDay >= 0 ? Math.min(Math.round(rawDay), 7) : undefined;
      return {
        scope,
        ...(city ? { city } : {}),
        ...(day !== undefined ? { day } : {}),
      };
    } catch {
      return undefined;
    }
  },

  async run(args, ctx): Promise<ToolOutcome | undefined> {
    const config = resolveConfig(ctx);
    if (!config.enabled || !config.apiKey) {
      // 配置被关掉了：不该走到这里（可用集合已经排除），但别抛错
      return undefined;
    }

    const scope: 'live' | 'forecast' = args?.scope === 'forecast' ? 'forecast' : 'live';
    const explicitCity = String(args?.city ?? '').trim();
    const rawDay = Number(args?.day);
    const dayOffset =
      Number.isFinite(rawDay) && rawDay >= 0 ? Math.min(Math.round(rawDay), 7) : undefined;

    // 提示语默认空串（D7：默认不播），配了才播；播报失败不影响查询
    if (config.weatherNotice) {
      try {
        await ctx.onStart?.(config.weatherNotice, 'search_weather');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn('天气提示语播报失败，继续查询', { error: message });
      }
    }

    /**
     * 地区顺序：用户明说的 → 配置地区 → 音箱坐标反查。
     * 三级都没结果就追问，绝不拿一个猜出来的城市去查——那会把别处的天气说成这儿的。
     */
    let region = explicitCity || String(ctx.location ?? '').trim();
    let adcode: string | undefined;

    try {
      if (region) {
        adcode = await resolveAdcode(region, config);
      } else {
        const point = parseCoordinates(config.deviceLocation);
        if (point) {
          const geo = await regeocodeCity(point, config);
          region = String(geo?.city ?? '').trim();
          adcode = String(geo?.adcode ?? '').trim() || undefined;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('天气地区解析失败，改为直接答复', { region, error: message });
      return weatherReply('unavailable', { region: region || undefined });
    }

    if (!region) {
      log.info('天气查询缺地区，改为追问', { explicitCity, scope });
      return weatherReply('clarify', { missing: 'region' });
    }

    if (!adcode) {
      log.info('天气地区无法解析为 adcode，改为追问', { region });
      return weatherReply('clarify', { region });
    }

    const extensions = scope === 'live' ? 'base' : 'all';

    try {
      const url = buildUrl(config.weatherEndpoint, {
        key: config.apiKey,
        city: adcode,
        extensions,
      });
      const payload = await requestAmap(url, { timeout: config.timeout, label: '天气查询' });

      if (scope === 'live') {
        const live = parseWeatherLive(payload);
        if (!live) {
          log.info('天气接口没有实况数据', { region, adcode });
          return weatherReply('no_matches', { region });
        }
        return {
          context: formatWeatherLiveContext(live, region),
          summary: {
            scope,
            region,
            adcode,
            weather: live.weather,
            temperature: live.temperature,
            reportTime: live.reportTime,
          },
        };
      }

      const casts = parseWeatherForecast(payload);
      if (casts.length === 0) {
        log.info('天气接口没有预报数据', { region, adcode });
        return weatherReply('no_matches', { region });
      }

      return {
        context: formatWeatherForecastContext(casts, { region, dayOffset }),
        summary: {
          scope,
          region,
          adcode,
          days: casts.length,
          dayOffset,
          target: dayOffset !== undefined ? casts[dayOffset]?.date : undefined,
        },
      };
    } catch (error) {
      // 超时、鉴权失败、配额不足、参数错误、响应无法解析：都说「这次没查成」，
      // 绝不退化成普通回答让模型编一套天气数据出来
      const message = error instanceof Error ? error.message : String(error);
      log.warn('天气查询失败，改为直接答复', { region, adcode, scope, error: message });
      return weatherReply('unavailable', { region });
    }
  },
};
