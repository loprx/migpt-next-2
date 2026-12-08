import { createLogger } from '@mi-gpt/utils/log';

import { kDefaultOpenAIConfig } from '../config.js';
import { latestUserText } from '../search.js';
import type { AgentTool, ToolContext, ToolOutcome } from './types.js';

const log = createLogger('openai');

/**
 * 高德地点搜索。
 *
 * 三类查询，都由**用户原话**决定走哪条：
 * - 地标周边：先地理编码把「合肥南站」解析成坐标，再按半径查周边；
 * - 设备周边：「附近最近的药店」用配置里的音箱坐标（只在服务端配置里，不采信模型给的坐标）；
 * - 城市查询：「合肥有哪些科技馆」按城市限定范围，不需要任何坐标。
 *
 * 两类失败必须直接答复、不能交给模型编：缺位置要追问，查无结果和地图服务故障要说清楚。
 * 让模型自由发挥时，它会把「没找到」说成「附近有三家药店」。
 */

/** 高德配置（缺的项用默认值补齐） */
export interface AmapConfig {
  enabled: boolean;
  apiKey: string;
  deviceLocation: string;
  endpoint: string;
  geocodeEndpoint: string;
  /**
   * 驾车路径规划接口地址（v5 `direction/driving`）。
   *
   * 单独一项而不是从 `endpoint` 推出来：地点搜索在 `/v5/place` 下，路径规划在
   * `/v5/direction` 下，硬拼字符串省不了事，改一个还会顺手改坏另一个。
   */
  directionEndpoint: string;
  /**
   * 公共交通路径规划接口地址（v5 `direction/transit/integrated`）。
   *
   * 和驾车分开：两者响应结构完全不同（公交是 `transits[].segments[]` 分段），
   * 端点也不同，单独一项方便替换。
   */
  transitEndpoint: string;
  /**
   * 逆地理编码接口地址（v3 `geocode/regeo`）。
   *
   * 公共交通必须带 `city1`/`city2`，而这两个参数**只认城市编码**（实测传城市名
   * 或 adcode 都返回 INVALID_PARAMS）。音箱坐标本身没有城市编码，靠它补上。
   */
  regeoEndpoint: string;
  /** 天气查询接口地址（v3 `weather/weatherInfo`）；只认 adcode */
  weatherEndpoint: string;
  timeout: number;
  maxResults: number;
  radius: number;
  notice: string;
  /** 查天气前先播的提示语，默认空串（不播） */
  weatherNotice: string;
}

export function resolveConfig(ctx: ToolContext): AmapConfig {
  const defaults = kDefaultOpenAIConfig.amap as Partial<AmapConfig> | undefined;
  const own = (ctx.amap ?? {}) as Partial<AmapConfig>;
  return {
    enabled: own.enabled ?? defaults?.enabled ?? false,
    apiKey: String(own.apiKey ?? defaults?.apiKey ?? ''),
    deviceLocation: String(own.deviceLocation ?? defaults?.deviceLocation ?? ''),
    endpoint: String(own.endpoint ?? defaults?.endpoint ?? 'https://restapi.amap.com/v5/place'),
    geocodeEndpoint: String(
      own.geocodeEndpoint ?? defaults?.geocodeEndpoint ?? 'https://restapi.amap.com/v3/geocode/geo',
    ),
    directionEndpoint: String(
      own.directionEndpoint ??
        defaults?.directionEndpoint ??
        'https://restapi.amap.com/v5/direction/driving',
    ),
    transitEndpoint: String(
      own.transitEndpoint ??
        defaults?.transitEndpoint ??
        'https://restapi.amap.com/v5/direction/transit/integrated',
    ),
    regeoEndpoint: String(
      own.regeoEndpoint ?? defaults?.regeoEndpoint ?? 'https://restapi.amap.com/v3/geocode/regeo',
    ),
    weatherEndpoint: String(
      own.weatherEndpoint ??
        defaults?.weatherEndpoint ??
        'https://restapi.amap.com/v3/weather/weatherInfo',
    ),
    timeout: own.timeout ?? defaults?.timeout ?? 8000,
    maxResults: own.maxResults ?? defaults?.maxResults ?? 2,
    radius: own.radius ?? defaults?.radius ?? 3000,
    notice: String(own.notice ?? defaults?.notice ?? ''),
    weatherNotice: String(own.weatherNotice ?? defaults?.weatherNotice ?? ''),
  };
}

/** 一个匹配到的地点 */
export interface PlaceHit {
  name: string;
  address: string;
  /** `经度,纬度`（高德坐标系），可能为空 */
  location: string;
  /** 直线距离（米），只有周边查询才有 */
  distance?: number;
  /**
   * 所在城市名与城市编码（`0551` 这种），只有地理编码/逆地理编码才有。
   *
   * 公共交通路径规划**只认城市编码**：实测 `city1=合肥` 与 `city1=340121`
   * 都返回 INVALID_PARAMS，只有 `city1=0551` 能算。
   */
  city?: string;
  citycode?: string;
  /**
   * 行政区划编码（`340100` 这种），只有地理编码/逆地理编码才有。
   *
   * 天气接口**只认 adcode**：实测传「合肥」「0551」都返回 INVALID_PARAMS。
   * 和 `citycode` 是两个不同的编码，不能互相顶替——路线规划只认后者。
   */
  adcode?: string;
  /**
   * 营业信息，来自高德的 `business` 字段（只有地点搜索会返回）。
   *
   * 数据本来就在响应里——`show_fields=business` 早就请求了，只是以前解析时
   * 整块丢掉，于是「那家药店现在关门了吗」答不了。三个字段都可选：
   * 高德不返回时行为与以前完全一致。
   */
  business?: PlaceBusiness;
}

/** 高德 `business` 字段里我们真正会用到的部分 */
export interface PlaceBusiness {
  /** 今日营业时间，例如 `08:00-20:00`；全天营业等情形可能为空 */
  openToday?: string;
  /** 一周营业时间，例如 `周一至周日 08:00-20:00` */
  openWeek?: string;
  /** 所在商圈 */
  area?: string;
}

/** 地图查询失败：统一转换成「这次查不了」，不让调用方区分是哪一层 */
export class AmapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmapError';
  }
}

function timeoutSignal(ms: number): AbortSignal {
  const timeout = (AbortSignal as any)?.timeout;
  if (typeof timeout === 'function') return timeout.call(AbortSignal, ms);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
  return controller.signal;
}

/** `经度,纬度` 两个数字，且在合法范围内 */
export function parseCoordinates(text: string): { lng: number; lat: number } | undefined {
  const match = String(text ?? '')
    .trim()
    .match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!match) return undefined;

  const lng = Number(match[1]);
  const lat = Number(match[2]);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return undefined;
  // 越界坐标一定是配错了，宁可当没配，也不要拿它去查出一堆莫名其妙的结果
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return undefined;
  return { lng, lat };
}

/** 两点间直线距离（米） */
export function straightLineDistance(
  from: { lng: number; lat: number },
  to: { lng: number; lat: number },
) {
  const toRad = (value: number) => (value * Math.PI) / 180;
  const earthRadius = 6371000;
  const dLat = toRad(to.lat - from.lat);
  const dLng = toRad(to.lng - from.lng);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * earthRadius * Math.asin(Math.sqrt(a)));
}

/**
 * 解析高德地点接口的响应。
 *
 * `status !== '1'` 一律当失败：高德用同一份结构表达鉴权失败、配额不足和参数错误，
 * 把它们当成「查无结果」会让音箱说「没有找到药店」，而真实原因是 Key 过期。
 */
export function parseAmapPois(
  payload: any,
  options: { limit?: number; center?: { lng: number; lat: number } } = {},
): PlaceHit[] {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? payload?.code ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const pois = Array.isArray(payload?.pois) ? payload.pois : [];
  const limit = options.limit ?? kDefaultOpenAIConfig.amap?.maxResults ?? 2;

  return pois
    .map((item: any): PlaceHit | undefined => {
      const name = String(item?.name ?? '').trim();
      if (!name) return undefined;

      const location = typeof item?.location === 'string' ? item.location : '';
      const address =
        typeof item?.address === 'string' ? item.address.trim() : String(item?.adname ?? '').trim();

      // 周边查询优先用高德给的 distance，没有就自己按坐标算
      let distance: number | undefined;
      const rawDistance = item?.distance;
      if (rawDistance !== undefined && rawDistance !== '' && Number.isFinite(Number(rawDistance))) {
        distance = Math.round(Number(rawDistance));
      } else if (options.center) {
        const point = parseCoordinates(location);
        if (point) distance = straightLineDistance(options.center, point);
      }

      /**
       * 营业信息整块可能不存在（没请求 `show_fields=business`、或高德那边没有），
       * 空字符串也当没有：拼进播报里会变成「营业时间：」，比不说更糟。
       */
      const business = parseBusiness(item?.business);

      return { name, address, location, distance, ...(business ? { business } : {}) };
    })
    .filter((hit: PlaceHit | undefined): hit is PlaceHit => !!hit)
    .slice(0, limit);
}

/**
 * 从高德的 `business` 字段里取出营业时间与商圈。
 *
 * 三个字段各自可选：只要有一个有值就返回对象，全空返回 `undefined`
 * ——这样调用方只需要判断一次「有没有营业信息」，不用逐个字段判空。
 */
function parseBusiness(raw: any): PlaceBusiness | undefined {
  if (!raw || typeof raw !== 'object') return undefined;

  const text = (value: any) => (typeof value === 'string' ? value.trim() : '');
  const openToday = text(raw?.opentime_today);
  const openWeek = text(raw?.opentime_week);
  const area = text(raw?.business_area);
  if (!openToday && !openWeek && !area) return undefined;

  return {
    ...(openToday ? { openToday } : {}),
    ...(openWeek ? { openWeek } : {}),
    ...(area ? { area } : {}),
  };
}

/** 解析高德地理编码的响应，取第一条的坐标 */
export function parseAmapGeocode(payload: any): PlaceHit[] {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? payload?.code ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const geocodes = Array.isArray(payload?.geocodes) ? payload.geocodes : [];
  return geocodes
    .map((item: any): PlaceHit | undefined => {
      const name = String(item?.formatted_address ?? item?.province ?? '').trim();
      const location = typeof item?.location === 'string' ? item.location : '';
      if (!location) return undefined;
      const city = String(item?.city ?? '').trim();
      const citycode = String(item?.citycode ?? '').trim();
      const adcode = String(item?.adcode ?? '').trim();
      return {
        name: name || city,
        address: name,
        location,
        ...(city ? { city } : {}),
        ...(citycode ? { citycode } : {}),
        ...(adcode ? { adcode } : {}),
      };
    })
    .filter((hit: PlaceHit | undefined): hit is PlaceHit => !!hit);
}

/**
 * 拼一个带 Key 的请求地址。
 *
 * Key 只出现在这个字符串里，日志绝不打印它——出错时只上报接口名和状态码。
 */
export function buildUrl(endpoint: string, params: Record<string, string | number | undefined>) {
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export async function requestAmap(
  url: string,
  options: { timeout: number; label: string },
): Promise<any> {
  if (typeof fetch !== 'function') {
    throw new AmapError('当前 Node 运行时不支持 fetch（需要 Node 18+）');
  }

  let response: Response;
  try {
    response = await fetch(url, { signal: timeoutSignal(options.timeout) });
  } catch (error) {
    // 超时和网络错误都归成「这次查不了」；日志里只有接口名，没有 Key
    const message = error instanceof Error ? error.message : String(error);
    log.warn('高德请求失败', { api: options.label, error: message });
    throw new AmapError(`${options.label} 请求失败`);
  }

  if (!response.ok) {
    log.warn('高德接口返回异常状态', { api: options.label, status: response.status });
    throw new AmapError(`${options.label} 返回 ${response.status}`);
  }

  try {
    return await response.json();
  } catch {
    log.warn('高德响应无法解析', { api: options.label });
    throw new AmapError(`${options.label} 响应无法解析`);
  }
}

/** 城市内按关键词查地点 */
export async function searchAmapByCity(
  keyword: string,
  city: string,
  config: AmapConfig,
): Promise<PlaceHit[]> {
  // v5 的地点搜索分 text / around 两个子路径，endpoint 只到 /v5/place；
  // 少写这一段会得到 404 RESOURCE_UNAVAILABLE，而 around 那边早就补了 /around。
  const url = buildUrl(`${config.endpoint}/text`, {
    key: config.apiKey,
    keywords: keyword,
    region: city,
    city_limit: 'true',
    page_size: Math.max(config.maxResults, 1),
    show_fields: 'business',
  });
  const payload = await requestAmap(url, { timeout: config.timeout, label: '地点搜索' });
  return parseAmapPois(payload, { limit: config.maxResults });
}

/** 以某个坐标为中心查周边 */
export async function searchAmapAround(
  center: { lng: number; lat: number },
  keyword: string,
  config: AmapConfig,
): Promise<PlaceHit[]> {
  const url = buildUrl(`${config.endpoint}/around`, {
    key: config.apiKey,
    keywords: keyword,
    location: `${center.lng},${center.lat}`,
    radius: config.radius,
    sortrule: 'distance',
    page_size: Math.max(config.maxResults, 1),
    show_fields: 'business',
  });
  const payload = await requestAmap(url, { timeout: config.timeout, label: '周边搜索' });
  return parseAmapPois(payload, { limit: config.maxResults, center });
}

/** 把地点名解析成坐标；解析不到就是地名有误，不要退回其他中心点 */
export async function geocodeAmap(address: string, config: AmapConfig): Promise<PlaceHit[]> {
  const url = buildUrl(config.geocodeEndpoint, {
    key: config.apiKey,
    address,
    city: undefined,
  });
  const payload = await requestAmap(url, { timeout: config.timeout, label: '地理编码' });
  return parseAmapGeocode(payload);
}

/** 一个坐标所在的城市（公共交道路径规划要的城市编码） */
export interface GeoCity {
  /** 城市名，比如「合肥市」 */
  city?: string;
  /** 城市编码，比如「0551」——公交换乘接口只认这个 */
  citycode?: string;
  /** 行政区划编码，比如「340100」——天气接口只认这个 */
  adcode?: string;
}

/** 解析逆地理编码的响应，只取城市名与城市编码 */
export function parseAmapRegeo(payload: any): GeoCity | undefined {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? payload?.code ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const component = payload?.regeocode?.addressComponent;
  if (!component) return undefined;

  // 直辖市（北京/上海…）的 city 字段是空数组，改成用 province 兜底
  const city = String(component?.city ?? component?.province ?? '').trim();
  const citycode = String(component?.citycode ?? '').trim();
  const adcode = String(component?.adcode ?? '').trim();
  if (!city && !citycode && !adcode) return undefined;
  return {
    ...(city ? { city } : {}),
    ...(citycode ? { citycode } : {}),
    ...(adcode ? { adcode } : {}),
  };
}

/**
 * 坐标 → 城市编码。
 *
 * 公共交通必须传 `city1`/`city2`，而它们**只认城市编码**：实测 `city1=合肥`
 * 与 `city1=340121` 都返回 INVALID_PARAMS，只有 `city1=0551` 能算。
 * 音箱坐标本身没有城市编码，「去机场怎么坐车」这种没说起点的问法靠这里补。
 */
export async function regeocodeCity(
  point: { lng: number; lat: number },
  config: AmapConfig,
): Promise<GeoCity | undefined> {
  const url = buildUrl(config.regeoEndpoint, {
    key: config.apiKey,
    location: `${point.lng},${point.lat}`,
  });
  const payload = await requestAmap(url, { timeout: config.timeout, label: '逆地理编码' });
  return parseAmapRegeo(payload);
}

// ── 明确地点请求的判定 ──────────────────────────────────────────────────

/**
 * 设施类别：命中这些词，说明用户在找一类地方。
 *
 * 这是**兜底清单**——外部词表文件里写了 `place.facilities` 时整份替换它，
 * 不需要重建镜像。所以这里只求覆盖最常见的说法，长尾交给部署侧按需补。
 */
export const kDefaultFacilityWords = [
  '药店',
  '药房',
  '医院',
  '诊所',
  '卫生服务站',
  '超市',
  '便利店',
  '菜市场',
  '银行',
  'ATM',
  '加油站',
  '充电站',
  '停车场',
  '餐厅',
  '饭店',
  '餐馆',
  '咖啡',
  '奶茶',
  '小吃',
  '商场',
  '购物中心',
  '公园',
  '广场',
  '学校',
  '幼儿园',
  '大学',
  '地铁站',
  '公交站',
  '火车站',
  '机场',
  '酒店',
  '宾馆',
  '科技馆',
  '博物馆',
  '图书馆',
  '体育馆',
  '电影院',
  '景点',
  '派出所',
  '邮局',
  '理发店',
  '洗衣店',
  '花店',
  '书店',
  '五金店',
  '维修店',
];

/**
 * 明确不属于地点查询的问法。
 *
 * 「附近天气怎么样」「附近药店几点关门」「去合肥南站要多久」都带着地点词，
 * 但用户要的是天气或路线耗时——这些交回原策略，不该走地图。
 *
 * **营业时间类问法不在这里**：`show_fields=business` 早就把营业时间查回来了，
 * 把「几点关门」推给通用搜索只会得到一堆网页摘要。只有天气和路线仍然必须排除，
 * 否则「附近天气怎么样」会被地点查询吃掉。
 */
const kNonPlaceIntent =
  /(天气|气温|温度|下雨|下雪|降雨|降雪|空气质量|雾霾|穿衣|冷不冷|热不热|紫外线|新闻|资讯|热搜|热点|比分|赛程|战绩|股价|汇率|油价|金价|票价|路况|限行|政策|法规|怎么走|怎么去|多远|多久|多长时间|要多久)/;

/** 周边类问法：命中就以「附近」为中心查，而不是整城搜 */
const kAroundIntent = /(附近|周边|周围|最近的?|旁边)/;

/** 问「在哪里」的意图 */
const kWhereIntent = /(在哪|哪里|哪儿|什么地方|位置|怎么找)/;

/** 列举意图：「有哪些」「有什么」 */
const kListIntent = /(有哪些|有什么|有啥|哪家|哪几家)/;

/** 可能是地标的前缀里要剥掉的动词和口头语 */
const kLeadingNoise =
  /^(?:麻烦|请|帮我|帮忙|我想|想|我|你能|能不能|可以|给我|再)?(?:搜一下|搜搜|搜索|查一下|查查|查询|找一下|找找|看看|看一下|一下)*/;

/** 地名前的介词，剥掉才能拿去地理编码 */
const kTrailingNoise = /(?:的|在|去|到|从|里|里面|这|那)+$/;

/** 不算地标的虚词：清理完只剩这些就别当地标 */
const kStopLandmarks = new Set([
  '附近',
  '周边',
  '周围',
  '最近',
  '这',
  '那',
  '我',
  '你',
  '这里',
  '那里',
]);

/** 明确的某地 */
export interface PlaceQuery {
  /** 要找的对象：设施类别，或（只有地标时）地标本身 */
  keyword: string;
  /** 周边查询的中心地标，例如「合肥南站」 */
  landmark?: string;
  /** 用户明确说的城市 */
  city?: string;
  /** 是否周边查询 */
  around: boolean;
}

/**
 * 当前生效的设施词表。
 *
 * 默认就是兜底清单；外部词表文件里写了 `place.facilities` 时由
 * `setFacilityWords` 整份替换。装载时一次性冻结，判定时只读——
 * 不让一次问答变成一次磁盘读，也避免写坏的文件在每个请求上重复告警。
 */
let activeFacilityWords: readonly string[] = kDefaultFacilityWords;

/** 当前生效的设施词表（只读用途，比如日志与 /health 展示条数） */
export function getFacilityWords(): readonly string[] {
  return activeFacilityWords;
}

/**
 * 替换设施词表。
 *
 * 传 `undefined` 恢复兜底清单；传空数组表示关闭「按设施类别识别地点」——
 * 此时只有明说的地标或城市还能触发地点查询。
 */
export function setFacilityWords(words?: readonly string[]) {
  activeFacilityWords = words ? Object.freeze([...words]) : kDefaultFacilityWords;
  return activeFacilityWords;
}

/** 取第一段命中的设施类别（越长越具体，所以取最长的那次命中） */
function findFacility(text: string) {
  let best = '';
  for (const word of activeFacilityWords) {
    if (text.includes(word) && word.length > best.length) best = word;
  }
  return best;
}

/** 从「合肥有哪些科技馆」里取出「合肥」 */
function findExplicitCity(text: string) {
  const match = text.match(
    /([\u4e00-\u9fa5]{2,4})(?:市)?(?:的)?(?:有哪些|有什么|有啥|哪家|哪几家)/,
  );
  const candidate = match?.[1]?.trim();
  if (!candidate) return undefined;
  if (kStopLandmarks.has(candidate)) return undefined;
  if (findFacility(candidate)) return undefined;
  return candidate;
}

/** 取出「附近」前面那一段作为地标 */
function findLandmark(text: string) {
  const match = text.match(kAroundIntent);
  if (!match || match.index === undefined) return undefined;

  const prefix = text
    .slice(0, match.index)
    .replace(kLeadingNoise, '')
    .replace(kTrailingNoise, '')
    .trim();

  if (prefix.length < 2 || prefix.length > 20) return undefined;
  if (kStopLandmarks.has(prefix)) return undefined;
  if (findFacility(prefix)) return undefined;
  return prefix;
}

/**
 * 判断这句话是不是「明确的地点查询」。
 *
 * 要求两个要素同时成立：**说要找什么**（设施类别或地标），**有查找/定位/列举的意图**。
 * 「附近」单独出现证据不足（「附近呢」），必须交回原策略。
 */
export function detectPlaceQuery(text: string): PlaceQuery | undefined {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  if (kNonPlaceIntent.test(raw)) return undefined;

  const facility = findFacility(raw);
  const around = kAroundIntent.test(raw);
  const landmark = around ? findLandmark(raw) : undefined;
  const city = findExplicitCity(raw);

  /**
   * 没有要找的对象、也没有可解析的地标或城市：证据不足。
   *
   * 城市算独立证据：外部词表把设施词表显式清空后，「合肥有哪些科技馆」这种
   * 指名了城市的问法仍然该走地图（否则关掉设施词会连带关掉城市查询）。
   */
  if (!facility && !landmark && !city) return undefined;

  // 意图：在哪 / 有哪些 / 附近 ——「合肥南站在哪」这类地标问法也算
  const hasIntent = kWhereIntent.test(raw) || kListIntent.test(raw) || around || !!facility;
  if (!hasIntent) return undefined;

  return {
    keyword: facility || landmark || '',
    landmark,
    city,
    around,
  };
}

/** 一条结果的营业信息；没有就返回空串（不产出「营业时间：」这种半句） */
function formatBusiness(business?: PlaceBusiness) {
  if (!business) return '';
  const parts: string[] = [];
  const today = business.openToday ?? '';
  const week = business.openWeek ?? '';
  // 今日与一周两份数据通常重复，只在明显不同时都留下，免得播报里念两遍
  if (today && week && !week.includes(today)) parts.push(`营业时间 ${today}（${week}）`);
  else if (today || week) parts.push(`营业时间 ${today || week}`);
  if (business.area) parts.push(`商圈 ${business.area}`);
  return parts.join(' · ');
}

/** 把地点结果拼成可注入的参考资料；距离只说「直线距离」 */
export function formatPlaceContext(hits: PlaceHit[], query: PlaceQuery) {
  const scope = query.landmark
    ? `${query.landmark}附近`
    : query.around
      ? '音箱所在位置附近'
      : `${query.city || '当地'}`;

  // 有没有营业信息决定了要不要叮嘱「别推测开关门」：一条都没有时说了也是噪音
  let hasBusiness = false;
  const lines = hits.map((hit, index) => {
    const parts = [`[${index + 1}] ${hit.name}`];
    if (hit.address) parts.push(hit.address);
    if (typeof hit.distance === 'number') parts.push(`直线距离约 ${hit.distance} 米`);
    const business = formatBusiness(hit.business);
    if (business) {
      hasBusiness = true;
      parts.push(business);
    }
    return parts.join(' · ');
  });

  const instruction = [
    '请用简洁口语化的中文播报，最多说两个地点，带上地址；提到距离时说明是直线距离。',
  ];
  if (hasBusiness) {
    // 营业信息只是「查到的营业时段」，不是实时开关门状态，话不能说满
    instruction.push(
      '营业时间照上面的原文说；上面没给营业时间的地点，就说查不到，不要猜它开着还是关门了。',
    );
  }
  instruction.push('不要说查询结果之外的地点，也不要补充这些结果里没有的信息。');

  return [
    `以下是刚从高德地图查到的${scope}「${query.keyword}」（本次查询结果，可能不全）：`,
    '',
    lines.join('\n'),
    '',
    ...instruction,
  ].join('\n');
}

/** 直接播报的三种说法：都必须是「这一轮查不了」，不能变成编造的结果 */
export function placeReply(
  reason: 'clarify' | 'no_matches' | 'unavailable',
  detail?: { keyword?: string; landmark?: string; city?: string },
): ToolOutcome {
  if (reason === 'clarify') {
    // 地标定位不到时不换成音箱坐标：要把那个地标点出来，让用户确认或说得更具体
    if (detail?.landmark) {
      return {
        kind: 'reply',
        reason: 'clarify',
        text: `没能定位到「${detail.landmark}」，所以这次没查${detail.keyword || '附近的地点'}。你可以换个更具体的说法（比如加上城市或区名），我再帮你查。`,
        summary: { reason, ...detail },
      };
    }
    return {
      kind: 'reply',
      reason: 'clarify',
      text: `想帮你查${detail?.keyword || '地点'}，还需要一个位置：可以告诉我城市（比如「合肥有哪些${detail?.keyword || '药店'}」），或者你在哪个地标附近。`,
      summary: { reason, ...detail },
    };
  }

  if (reason === 'no_matches') {
    const scope = detail?.landmark
      ? `${detail.landmark}附近`
      : detail?.city
        ? `${detail.city}`
        : '这个范围';
    return {
      kind: 'reply',
      reason: 'no_matches',
      text: `${scope}没有查到${detail?.keyword || '匹配的地点'}。你可以换个说法，或者告诉我更具体的位置。`,
      summary: { reason, ...detail },
    };
  }

  return {
    kind: 'reply',
    reason: 'unavailable',
    text: '这次地图查询没有成功，稍后再问我一次吧。',
    summary: { reason, ...detail },
  };
}

/** 给模型看的工具定义：只暴露查询需要的公开参数 */
export function createPlaceSearchTool(location?: string) {
  const place = String(location ?? '').trim();
  const description = [
    'Look up real places on a map: nearby facilities (pharmacy, hospital, supermarket, bank,',
    'charging station, restaurant ...), or facilities in a named city, and answer where they are.',
    'Use it for "where is the nearest X", "what X are near <landmark>", "which X are in <city>".',
    'Results may carry opening hours: when they do, answer opening-hours questions from them,',
    'and when they do not, say the hours are unknown instead of guessing.',
    'Do NOT call it for weather, news, routes or travel time.',
  ];
  if (place) {
    description.push(
      `The user is located in ${place}. When the question is about "nearby", put ${place} or the landmark the user named into the city/landmark fields.`,
    );
  }

  return {
    type: 'function' as const,
    function: {
      name: 'search_places',
      description: description.join(' '),
      parameters: {
        type: 'object',
        properties: {
          keyword: {
            type: 'string',
            description: '要找的对象，尽量用短名词，例如「药店」「科技馆」',
          },
          city: {
            type: 'string',
            description: `城市名，例如「合肥」${place ? `；用户没说城市时用 ${place}` : ''}`,
          },
          landmark: {
            type: 'string',
            description: '周边查询的中心地标，例如「合肥南站」；只有用户在问「附近」时才填',
          },
        },
        required: ['keyword'],
      },
    },
  };
}

/**
 * 高德地点搜索工具。
 *
 * 只有 `amap.enabled` 打开且配了服务端 Key 才可用——两个条件缺一，注册表里的
 * 这一项就不参与规则、不进模型工具列表、也不能被按名执行。
 */
export const placeSearchTool: AgentTool = {
  name: 'search_places',

  // 地点很少变：同一个「附近的药店」半小时内重复问，直接复用上次结果。
  // 只缓存成功的资料（见 `runTool`），查无结果与追问位置都不写缓存。
  cacheSeconds: 1800,

  enabled: (ctx) => {
    const config = resolveConfig(ctx);
    return !!config.enabled && !!config.apiKey;
  },

  /**
   * 不可用原因要具体到「缺哪一项」，因为两件事的修法完全不同：
   * 关着就去开开关，开着但没 Key 就去工具页这条工具的「配置」面板里填
   * （环境变量仍然优先，被固定时面板会说明去哪改）。
   */
  unavailableReason: (ctx) => {
    const config = resolveConfig(ctx);
    if (!config.enabled) return '已关闭（amap.enabled=false）';
    if (!config.apiKey)
      return '缺少高德 Key（页面：本工具的「配置」面板填，或设环境变量 AMAP_API_KEY）';
    return undefined;
  },

  matchRule: (messages) => !!detectPlaceQuery(latestUserText(messages)),

  ruleArgs: (messages) => {
    const query = detectPlaceQuery(latestUserText(messages));
    if (!query) return { keyword: latestUserText(messages) };
    return {
      keyword: query.keyword,
      ...(query.city ? { city: query.city } : {}),
      ...(query.landmark ? { landmark: query.landmark } : {}),
      // 只有「附近」而没有具体地标时，才需要按音箱坐标查周边。
      // 有地标的话 landmark 本身就说明了是周边查询，不用再带这个标记。
      ...(query.around && !query.landmark ? { nearby: true } : {}),
    };
  },

  describe: (ctx) => createPlaceSearchTool(ctx.location),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const keyword = typeof parsed?.keyword === 'string' ? parsed.keyword.trim() : '';
      if (!keyword) return undefined;
      const city = typeof parsed?.city === 'string' ? parsed.city.trim() : '';
      const landmark = typeof parsed?.landmark === 'string' ? parsed.landmark.trim() : '';
      const nearby = parsed?.nearby === true;
      return {
        keyword,
        ...(city ? { city } : {}),
        ...(landmark ? { landmark } : {}),
        ...(nearby ? { nearby: true } : {}),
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

    const keyword = String(args?.keyword ?? '').trim();
    const landmark = String(args?.landmark ?? '').trim();
    const explicitCity = String(args?.city ?? '').trim();
    // 城市顺序：用户明确说的 → 配置里的地区
    const city = explicitCity || String(ctx.location ?? '').trim();
    /**
     * 三条查询路径的判定顺序：
     * 1. 有地标 → 以地标为中心查周边（用户问的就是那个地方）；
     * 2. 说了「附近」但没地标 → 以音箱坐标为中心查周边；
     * 3. 其余 → 按城市查（用户说的城市，或配置里的地区）。
     *
     * 「有哪些科技馆」属于第 3 条：它不带地标也不是周边问法，只要知道城市就能查。
     */
    const wantsAround = !!(landmark || args?.nearby);

    if (!keyword) {
      return placeReply('clarify', { city });
    }

    try {
      await ctx.onStart?.(keyword, 'search_places');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('地图提示语播报失败，继续查询', { error: message });
    }

    // 中心点：地标优先（用户在问那个地方），其次才是音箱坐标
    let center: { lng: number; lat: number } | undefined;
    let hits: PlaceHit[] = [];

    try {
      if (wantsAround) {
        if (landmark) {
          const candidates = await geocodeAmap(landmark, config);
          const point = parseCoordinates(candidates[0]?.location ?? '');
          if (!point) {
            // 地标查不到就追问，绝不换成音箱坐标——用户问的不是他家附近
            return placeReply('clarify', { keyword, landmark });
          }
          center = point;
        } else {
          center = parseCoordinates(config.deviceLocation);
          if (!center) {
            return {
              kind: 'reply',
              reason: 'clarify',
              text: `想帮你找附近的${keyword}，但不知道你现在的位置。告诉我你在哪个小区或地标附近，我就能查了。`,
              summary: { reason: 'clarify', keyword, missing: 'deviceLocation' },
            };
          }
        }

        hits = await searchAmapAround(center, keyword, config);
      } else {
        if (!city) {
          return placeReply('clarify', { keyword });
        }
        hits = await searchAmapByCity(keyword, city, config);
      }
    } catch (error) {
      // 超时、鉴权失败、配额不足、响应无法解析：都说「这次没查成」，
      // 绝不能退化成普通回答让模型编地点名和距离。
      const message = error instanceof Error ? error.message : String(error);
      log.warn('地图查询失败，改为直接答复', { keyword, landmark, error: message });
      return placeReply('unavailable', { keyword, landmark, city });
    }

    if (hits.length === 0) {
      log.info('地图没有匹配结果', { keyword, landmark, city });
      return placeReply('no_matches', { keyword, landmark, city });
    }

    return {
      context: formatPlaceContext(hits, {
        keyword,
        landmark: landmark || undefined,
        city,
        around: wantsAround,
      }),
      summary: {
        keyword,
        landmark,
        city,
        count: hits.length,
        places: hits.map((hit) => `${hit.name}${hit.distance ? ` ${hit.distance}m` : ''}`),
      },
    };
  },
};
