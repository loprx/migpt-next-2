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
 * 高德路径规划：驾车（含实时路况）与公共交通（地铁/公交/火车）。
 *
 * 为什么需要它：`search_places` 查的是「某个地方有什么」，`web_search` 只能搜回
 * 高德帮助文档——「从合肥到六安现在堵不堵」这类问法两者都答不了，实测搜回来的
 * 第一条就是 `amap.com/ssr/doc/traffic`（使用说明），模型只好说「我没法打开图层」。
 * 真正的实时路况只有路径规划接口给得出来：`route.paths[].steps[].tmcs[]`。
 *
 * 两条分支：
 * - 驾车：起点终点各自地理编码 → `v5/direction/driving` → 把 `tmcs` 汇总成
 *   「畅通/缓行/拥堵各多少米」，挑出缓行、拥堵的路段指示。
 * - 公共交通：地理编码同时取回城市编码 → `v5/direction/transit/integrated`
 *   → 把 `transits[].segments[]` 整理成「坐哪几趟车、哪站上、哪站下、几点发车」，
 *   并按用时挑出最快的一套。
 *
 * 选哪条由用户原话决定（见 `kTransitIntent`）：问公共交通却只算驾车，等于答错了问题。
 */

/** 一句话里表达「想知道怎么走 / 堵不堵 / 多久」的词 */
const kRouteIntent =
  /(堵车|堵不堵|堵吗|拥堵|路况|怎么走|怎么去|多远|多久|多长时间|要多久|开车|驾车|自驾|取道|路线|导航|通行|通不通|走哪条|走高速|用时|耗时|公共交通|怎么坐车|怎么坐|换乘|坐车|坐高铁|坐火车|坐动车|坐大巴|坐公交|坐地铁)/;

/**
 * 只想坐车的问法。
 *
 * 命中就用公共交通接口，**不能**再退回驾车——这正是线上的那条 bad case：
 * 「从合肥岗集到威海，公共交通需要多久」被当成驾车算了一遍（9 小时 54 分），
 * 模型只能拿着驾车数据解释「公共交通没有结果」，等于答错了问题。
 */
const kTransitIntent =
  /(公共交通|公交|地铁|轻轨|火车|高铁|动车|城际|大巴|客车|长途汽车|班车|坐车|怎么坐|换乘|车次|班次|时刻表)/;

/** 起终点成对出现：`从合肥到六安`、`合肥 到 六安`、`合肥开往六安` */
const kPairPattern =
  /([\u4e00-\u9fa5A-Za-z0-9]{2,12}?)(?:到|开往|通往|往|去)([\u4e00-\u9fa5A-Za-z0-9]{2,12})/;

/** 只有终点：`去合肥南站要多久`，起点用音箱坐标 */
const kSinglePattern = /(?:去|到|开往|往)([\u4e00-\u9fa5A-Za-z0-9]{2,12})/;

/** 地名前后常见的动词、口头语和助词，剥掉才能拿去地理编码 */
const kLeadingNoise =
  /^(?:从|由|自|打|在|麻烦|请|帮我|帮忙|我想|想|我|你能|能不能|可以|给我|查一下|查查|查询|看一下|看看)+/;
/**
 * 地名后面跟着的问法和意图词。
 *
 * `+` 让它能连着剥好几层：「去合肥南站要多久」先剥「要多久」，再剥「要」；
 * 「合肥到六安开车多久」先剥「多久」，再剥「开车」。不剥干净就会把「六安开车」
 * 当成一个地名去地理编码，查不到，然后误报「定位不到终点」。
 */
const kTrailingNoise =
  /(?:的|了|呢|吗|啊|呀|吧|附近|周边|那里|这里|现在|今天|明天|开车|驾车|自驾|走高速|私家车|公共交通|公交车|公交|地铁|轻轨|城际|长途汽车|班车|客车|大巴|高铁|火车|动车|车次|班次|时刻表|换乘|怎么坐车|怎么坐|乘坐|坐车|坐|乘|多长时间|多久|多远|多少公里|怎么样|怎么走|怎么去|堵不堵|堵吗|堵车|拥堵|路况|通行|通不通|耗时|用时|要|得|需要|用)+$/;

/** 明显的疑问词：剥完还在说明这不是地名 */
const kQuestionNoise = /(什么|怎么|多少|多久|多远|哪里|哪儿|是否|现在|今天|明天)/;

/** 路径规划的一次结果 */
export interface RouteSummary {
  /** 全程米数 */
  distance: number;
  /** 预计用时（秒），高德按实时路况算 */
  duration: number;
  /** 按路况状态汇总的米数（已排序，且不含「未知」） */
  statuses: { status: string; distance: number }[];
  /** 缓行、拥堵的连续路段，按距离从长到短 */
  congested: { instruction: string; status: string; distance: number }[];
}

/** 出行方式：驾车（带实时路况），或公共交通（地铁/公交/火车） */
export type RouteMode = 'driving' | 'transit';

/** 从一句话里判出来的路线请求 */
export interface RouteQuery {
  /** 起点；缺省表示用音箱坐标 */
  origin?: string;
  /** 终点 */
  destination: string;
  /** 走哪套接口；没提公共交通就是驾车 */
  mode: RouteMode;
}

/** 路况状态的展示顺序：从好到坏，播报时读起来才顺 */
const kStatusOrder = ['畅通', '缓行', '拥堵', '严重拥堵'];

/** 最多播报几段缓行/拥堵路段 */
const kMaxCongestedSegments = 2;

/**
 * 公共交通里的一段行程。
 *
 * 高德把一次出行切成 `segments[]`，每段可能是步行、地铁/公交、火车或打车。
 * 注意**一段里可能同时有步行和公交**（走去站台再坐车），所以解析要按字段取，
 * 不能「一个 segment 只认一种」。
 */
export interface TransitLeg {
  mode: 'walk' | 'bus' | 'subway' | 'train' | 'taxi';
  /** 线路或车次名，例如「轨道交通S1线」「D2148」 */
  line?: string;
  /** 上车站 / 起点 */
  from?: string;
  /** 下车站 / 终点 */
  to?: string;
  /** 发车时间，已格式化为 `HH:MM`，跨天会带「次日」 */
  departureTime?: string;
  /** 到达时间，同上 */
  arrivalTime?: string;
  /** 经过站数 */
  stops?: number;
  /** 本段距离（米） */
  distance?: number;
  /** 本段用时（秒） */
  duration?: number;
}

/** 一套公共交通方案 */
export interface TransitPlan {
  /** 全程用时（秒），含换乘与步行等待 */
  duration: number;
  /** 全程距离（米） */
  distance: number;
  /** 总票价（元）；高德有时不给 */
  fee?: number;
  /** 步行总距离（米） */
  walkingDistance: number;
  /** 是否含夜间车 */
  night: boolean;
  legs: TransitLeg[];
}

function cleanPlaceName(raw: string): string {
  const text = String(raw ?? '')
    .replace(kLeadingNoise, '')
    .replace(kTrailingNoise, '')
    .trim();
  if (!text) return '';
  if (kQuestionNoise.test(text)) return '';
  return text;
}

/**
 * 判断这句话是不是在问「从哪到哪怎么走 / 堵不堵」。
 *
 * 要两个要素同时成立：路线意图词，以及能取到的终点（成对时还要起点）。
 * 只有意图没有地点（「现在堵车吗」）证据不足，交回原策略——总比拿配置里的
 * 默认城市瞎推一条路线好。
 */
export function detectRouteQuery(text: string): RouteQuery | undefined {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  if (!kRouteIntent.test(raw)) return undefined;

  // 「公共交通」「高铁」「地铁」这类问法必须走公交接口：只算出一条驾车路线
  // 再说「公共交通没有结果」，等于答错了问题
  const mode: RouteMode = kTransitIntent.test(raw) ? 'transit' : 'driving';

  const pair = raw.match(kPairPattern);
  if (pair) {
    const origin = cleanPlaceName(pair[1] ?? '');
    const destination = cleanPlaceName(pair[2] ?? '');
    if (origin && destination) return { origin, destination, mode };
  }

  const single = raw.match(kSinglePattern);
  if (single) {
    const destination = cleanPlaceName(single[1] ?? '');
    if (destination) return { destination, mode };
  }

  return undefined;
}

/**
 * 解析路径规划响应。
 *
 * `status !== '1'` 一律抛错：高德用同一份结构表达鉴权失败、配额不足和参数错误，
 * 当成「没有路线」会让音箱说「没有到六安的路」，而真实原因是 Key 过期。
 * 有 status 但没有 paths 才是「确实算不出路线」，返回 undefined。
 */
export function parseAmapRoute(payload: any): RouteSummary | undefined {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const path = payload?.route?.paths?.[0];
  if (!path) return undefined;

  const totals = new Map<string, number>();
  const congested: RouteSummary['congested'] = [];

  for (const step of Array.isArray(path?.steps) ? path.steps : []) {
    let worstStatus = '';
    let worstDistance = 0;

    for (const tmc of Array.isArray(step?.tmcs) ? step.tmcs : []) {
      const status = String(tmc?.tmc_status ?? '').trim();
      const distance = Number(tmc?.tmc_distance ?? 0);
      if (!status || !Number.isFinite(distance) || distance <= 0) continue;

      totals.set(status, (totals.get(status) ?? 0) + distance);

      // 同一段路里取最坏的那条：播报「这段有拥堵」比「这段有缓行」更有用
      if (
        (status === '拥堵' || status === '严重拥堵' || status === '缓行') &&
        distance > worstDistance
      ) {
        worstStatus = status;
        worstDistance = distance;
      }
    }

    if (worstStatus) {
      congested.push({
        instruction: String(step?.instruction ?? '').trim(),
        status: worstStatus,
        distance: worstDistance,
      });
    }
  }

  const statuses = [...totals.entries()]
    .map(([status, distance]) => ({ status, distance }))
    .filter((item) => item.status !== '未知')
    .sort((a, b) => {
      const orderA = kStatusOrder.indexOf(a.status);
      const orderB = kStatusOrder.indexOf(b.status);
      // 清单外的状态排在最后，但仍要报出来，不能静默丢掉
      return (orderA === -1 ? 99 : orderA) - (orderB === -1 ? 99 : orderB);
    });

  return {
    distance: Number(path?.distance ?? 0),
    duration: Number(path?.cost?.duration ?? 0),
    statuses,
    congested: congested.sort((a, b) => b.distance - a.distance).slice(0, kMaxCongestedSegments),
  };
}

/** 高德把时间写成 `1433` / `0600` 这种四位数字；`nextDay` 表示跨到第二天 */
function formatClock(raw: unknown, nextDay: boolean) {
  const digits = String(raw ?? '').trim();
  if (!/^\d{3,4}$/.test(digits)) return undefined;
  const padded = digits.padStart(4, '0');
  return `${nextDay ? '次日' : ''}${padded.slice(0, 2)}:${padded.slice(2)}`;
}

/** 是不是地铁/轻轨：高德在 `buslines[].type` 里写「地铁线路」 */
function isRailTransit(type: string) {
  return /地铁|轻轨|有轨/.test(type);
}

/** 解析一套公共交通方案里的 `segments[]` */
function parseTransitLegs(segments: any[]): TransitLeg[] {
  const legs: TransitLeg[] = [];

  for (const segment of Array.isArray(segments) ? segments : []) {
    const line = segment?.bus?.buslines?.[0];
    const railway = segment?.railway;
    const taxi = segment?.taxi;

    if (line) {
      const departure = line?.departure_stop ?? {};
      const arrival = line?.arrival_stop ?? {};
      const name = String(line?.name ?? '').trim();
      legs.push({
        mode: isRailTransit(String(line?.type ?? '')) ? 'subway' : 'bus',
        ...(name ? { line: name } : {}),
        ...(String(departure?.name ?? '').trim() ? { from: String(departure.name).trim() } : {}),
        ...(String(arrival?.name ?? '').trim() ? { to: String(arrival.name).trim() } : {}),
        ...(formatClock(line?.start_time, false)
          ? { departureTime: formatClock(line?.start_time, false) }
          : {}),
        ...(Number(line?.via_num) > 0 ? { stops: Number(line.via_num) } : {}),
        ...(Number(line?.distance) > 0 ? { distance: Number(line.distance) } : {}),
        ...(Number(line?.cost?.duration) > 0 ? { duration: Number(line.cost.duration) } : {}),
      });
      continue;
    }

    if (railway) {
      const departure = railway?.departure_stop ?? {};
      const arrival = railway?.arrival_stop ?? {};
      const name = String(railway?.name ?? railway?.trip ?? '').trim();
      legs.push({
        mode: 'train',
        ...(name ? { line: name } : {}),
        ...(String(departure?.name ?? '').trim() ? { from: String(departure.name).trim() } : {}),
        ...(String(arrival?.name ?? '').trim() ? { to: String(arrival.name).trim() } : {}),
        // 火车站的 `start`/`end` 为 "1" 表示次日，和公交的 `start_time` 不是一回事
        ...(formatClock(departure?.time, String(departure?.start ?? '') === '1')
          ? {
              departureTime: formatClock(departure?.time, String(departure?.start ?? '') === '1'),
            }
          : {}),
        ...(formatClock(arrival?.time, String(arrival?.end ?? '') === '1')
          ? { arrivalTime: formatClock(arrival?.time, String(arrival?.end ?? '') === '1') }
          : {}),
        ...(Number(railway?.distance) > 0 ? { distance: Number(railway.distance) } : {}),
        ...(Number(railway?.time) > 0 ? { duration: Number(railway.time) } : {}),
      });
      continue;
    }

    if (taxi) {
      legs.push({
        mode: 'taxi',
        ...(String(taxi?.startname ?? '').trim() ? { from: String(taxi.startname).trim() } : {}),
        ...(String(taxi?.endname ?? '').trim() ? { to: String(taxi.endname).trim() } : {}),
        ...(Number(taxi?.distance) > 0 ? { distance: Number(taxi.distance) } : {}),
        ...(Number(taxi?.drivetime) > 0 ? { duration: Number(taxi.drivetime) } : {}),
      });
      continue;
    }

    const walking = segment?.walking;
    if (walking) {
      legs.push({
        mode: 'walk',
        ...(Number(walking?.distance) > 0 ? { distance: Number(walking.distance) } : {}),
        ...(Number(walking?.cost?.duration) > 0 ? { duration: Number(walking.cost.duration) } : {}),
      });
    }
  }

  return legs;
}

/** 解析一套方案 */
function parseTransitPlan(item: any): TransitPlan | undefined {
  if (!item) return undefined;

  const legs = parseTransitLegs(item?.segments ?? []);
  if (legs.length === 0) return undefined;

  const duration = Number(item?.cost?.duration ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) return undefined;

  const fee = Number(item?.cost?.transit_fee ?? Number.NaN);
  // 高德的 walking_distance 经常是空串，那就自己把步行段加起来
  const rawWalking = Number(item?.walking_distance ?? 0);
  const walkingDistance =
    Number.isFinite(rawWalking) && rawWalking > 0
      ? rawWalking
      : legs
          .filter((leg) => leg.mode === 'walk')
          .reduce((total, leg) => total + (leg.distance ?? 0), 0);

  return {
    duration,
    distance: Number(item?.distance ?? 0),
    ...(Number.isFinite(fee) && fee > 0 ? { fee } : {}),
    walkingDistance,
    night: Number(item?.nightflag ?? 0) === 1,
    legs,
  };
}

/**
 * 解析公共交通路径规划响应。
 *
 * 和驾车一样，`status !== '1'` 一律抛错——高德用同一份结构表达 Key 无效、配额不足
 * 和参数错误（公共交通还必须带对城市编码），当成「没有方案」会让音箱说
 * 「没有去威海的车」，而真实原因是参数没传对。
 *
 * 返回的数组**按用时从短到长排好**：实测高德给的顺序并不按时间（19 小时 54 分
 * 排在 10 小时 5 分 前面），直接取第一条会答错。
 */
export function parseAmapTransit(payload: any): TransitPlan[] | undefined {
  if (String(payload?.status ?? '0') !== '1') {
    const info = String(payload?.info ?? '未知错误');
    const code = String(payload?.infocode ?? '');
    throw new AmapError(code ? `${info}（${code}）` : info);
  }

  const transits = Array.isArray(payload?.route?.transits) ? payload.route.transits : [];
  const plans = transits
    .map((item: any) => parseTransitPlan(item))
    .filter((plan: TransitPlan | undefined): plan is TransitPlan => !!plan);

  if (plans.length === 0) return undefined;
  return plans.sort((a: TransitPlan, b: TransitPlan) => a.duration - b.duration);
}

/** 米数：一公里以内说米，否则说公里（保留一位小数，整数就不带 .0） */
export function formatDistance(meters: number) {
  const value = Number(meters ?? 0);
  if (!Number.isFinite(value) || value <= 0) return '0 米';
  if (value < 1000) return `${Math.round(value)} 米`;
  const km = value / 1000;
  const text = km >= 10 ? String(Math.round(km)) : km.toFixed(1).replace(/\.0$/, '');
  return `${text} 公里`;
}

/** 秒数：不到一分钟说秒，不到一小时说分钟，再长说「X 小时 Y 分钟」 */
export function formatDuration(seconds: number) {
  const value = Number(seconds ?? 0);
  if (!Number.isFinite(value) || value <= 0) return '用时未知';
  if (value < 60) return `${Math.round(value)} 秒`;
  if (value < 3600) return `${Math.round(value / 60)} 分钟`;
  const hours = Math.floor(value / 3600);
  const minutes = Math.round((value % 3600) / 60);
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
}

/** 把算出来的路线拼成可注入的参考资料 */
export function formatRouteContext(
  route: RouteSummary,
  query: { origin?: string; destination: string },
) {
  const from = query.origin ? query.origin : '当前所在位置';
  const lines = [
    '以下是高德地图刚算出的驾车路线（含实时路况，本次查询）：',
    '',
    `起点：${from} → 终点：${query.destination}`,
    `全程约 ${formatDistance(route.distance)}，预计用时 ${formatDuration(route.duration)}`,
  ];

  if (route.statuses.length > 0) {
    lines.push(
      `路况：${route.statuses.map((item) => `${item.status} ${formatDistance(item.distance)}`).join('，')}`,
    );
  }

  if (route.congested.length > 0) {
    lines.push('');
    lines.push('缓行/拥堵路段：');
    route.congested.forEach((item, index) => {
      lines.push(
        `[${index + 1}] ${item.status} 约 ${formatDistance(item.distance)}：${item.instruction}`,
      );
    });
  }

  lines.push('');
  lines.push(
    '请用简洁口语化的中文播报：先直接回答堵不堵，再给预计用时；提到路段时只说上面给出的行驶指示，',
    '不要编造路名、路况或查询结果里没有的信息。',
  );

  return lines.join('\n');
}

/** 一段行程的播报写法：`轨道交通3号线 合肥西站→合肥火车站（07:12 发车，7 站）` */
function formatLeg(leg: TransitLeg) {
  if (leg.mode === 'walk') {
    const parts = ['步行'];
    if (leg.distance) parts.push(formatDistance(leg.distance));
    if (leg.duration) parts.push(formatDuration(leg.duration));
    return parts.join(' ');
  }

  if (leg.mode === 'taxi') {
    const parts = ['打车'];
    if (leg.distance) parts.push(formatDistance(leg.distance));
    if (leg.duration) parts.push(formatDuration(leg.duration));
    return parts.join(' ');
  }

  const label = leg.mode === 'train' ? '火车' : leg.mode === 'subway' ? '地铁' : '公交';
  const parts = [leg.line ? `${label} ${leg.line}` : label];
  if (leg.from || leg.to) parts.push(`${leg.from ?? '起点'}→${leg.to ?? '终点'}`);
  if (leg.departureTime) parts.push(`${leg.departureTime} 发车`);
  if (leg.arrivalTime) parts.push(`${leg.arrivalTime} 到达`);
  if (leg.stops) parts.push(`${leg.stops} 站`);
  return parts.join('，');
}

/** 把公共交通方案拼成可注入的参考资料 */
export function formatTransitContext(
  plans: TransitPlan[],
  query: { origin?: string; destination: string },
) {
  const from = query.origin ? query.origin : '当前所在位置';
  const best = plans[0];
  if (!best) return '';
  const lines = [
    '以下是高德地图刚算出的公共交通方案（本次查询）：',
    '',
    `起点：${from} → 终点：${query.destination}`,
    `最快方案：全程约 ${formatDistance(best.distance)}，用时 ${formatDuration(best.duration)}${
      best.fee ? `，票价约 ${Math.round(best.fee)} 元` : ''
    }`,
  ];

  if (best.walkingDistance > 0) {
    lines.push(`其中步行约 ${formatDistance(best.walkingDistance)}`);
  }
  if (best.night) lines.push('方案包含夜间车次。');

  lines.push('');
  lines.push('换乘步骤：');
  best.legs.forEach((leg, index) => {
    lines.push(`[${index + 1}] ${formatLeg(leg)}`);
  });

  // 第二套方案只在明显不同（更快不了，但更便宜或换乘更少）时提一句，避免播报太长
  const alternative = plans[1];
  if (alternative) {
    const feeText = alternative.fee ? `，票价约 ${Math.round(alternative.fee)} 元` : '';
    lines.push('');
    lines.push(
      `另有备选：用时 ${formatDuration(alternative.duration)}，全程约 ${formatDistance(alternative.distance)}${feeText}。`,
    );
  }

  lines.push('');
  lines.push(
    '请用简洁口语化的中文播报：先直接回答公共交通要多久，再说最快方案坐哪几趟车、在哪换乘；',
    '只使用上面给出的线路、站点和时间，不要编造车次、班次或时刻表里没有的信息。',
  );

  return lines.join('\n');
}

/** 直接播报的三种说法：都必须是「这一轮算不出来」，不能变成编造的路线 */
export function routeReply(
  reason: 'clarify' | 'no_matches' | 'unavailable',
  detail?: {
    origin?: string;
    destination?: string;
    missing?: string;
    mode?: RouteMode;
  },
): ToolOutcome {
  const byTransit = detail?.mode === 'transit';
  const trip = byTransit ? '公共交通方案' : '驾车路线';
  const howto = byTransit ? '比如「从合肥坐高铁到威海要多久」' : '比如「从合肥到六安堵不堵」';

  if (reason === 'clarify') {
    if (detail?.missing === 'citycode') {
      return {
        kind: 'reply',
        reason: 'clarify',
        text: `公共交通要按城市查换乘，但我没能确定两地所在的城市。可以说得具体些，${howto}。`,
        summary: { reason, ...detail },
      };
    }
    if (detail?.missing === 'deviceLocation') {
      return {
        kind: 'reply',
        reason: 'clarify',
        text: `想帮你算到「${detail.destination}」的${trip}，但不知道你现在的位置。告诉我起点，比如「从合肥南站到${detail.destination}」。`,
        summary: { reason, ...detail },
      };
    }
    if (detail?.origin) {
      return {
        kind: 'reply',
        reason: 'clarify',
        text: `没能定位到起点「${detail.origin}」，所以这次没算${trip}。换个更具体的说法（比如加上城市或区名），我再试一次。`,
        summary: { reason, ...detail },
      };
    }
    if (detail?.destination) {
      return {
        kind: 'reply',
        reason: 'clarify',
        text: `没能定位到终点「${detail.destination}」，所以这次没算${trip}。可以说得具体些，${howto}。`,
        summary: { reason, ...detail },
      };
    }
    return {
      kind: 'reply',
      reason: 'clarify',
      text: `想知道怎么走得先知道从哪到哪，${howto}。`,
      summary: { reason, ...detail },
    };
  }

  if (reason === 'no_matches') {
    const to = detail?.destination ? `到「${detail.destination}」` : '这条路线';
    return {
      kind: 'reply',
      reason: 'no_matches',
      text: `高德没有算出去${to}的${trip}。可以换个起点或终点再试一次。`,
      summary: { reason, ...detail },
    };
  }

  return {
    kind: 'reply',
    reason: 'unavailable',
    text: `这次${trip}查询没有成功，稍后再问我一次吧。`,
    summary: { reason, ...detail },
  };
}

/**
 * 公共交通：拿到坐标还不够，还得有城市编码。
 *
 * `city1`/`city2` **只认城市编码**（实测城市名与 adcode 都返回 INVALID_PARAMS）。
 * 地理编码能直接给；地名解析不出城市时（用户只说了个村镇名）再补一次逆地理编码，
 * 还拿不到就追问——绝不拿一个猜出来的城市去查，那会算出一条错的换乘方案。
 */
async function runTransit(
  config: AmapConfig,
  query: {
    originText: string;
    destinationText: string;
    originPoint: { lng: number; lat: number };
    destinationPoint: { lng: number; lat: number };
    originCitycode: string;
    destinationCitycode: string;
  },
): Promise<ToolOutcome> {
  const { originText, destinationText, originPoint, destinationPoint } = query;
  let originCitycode = query.originCitycode;
  let destinationCitycode = query.destinationCitycode;

  try {
    if (!originCitycode) {
      originCitycode = String((await regeocodeCity(originPoint, config))?.citycode ?? '').trim();
    }
    if (!destinationCitycode) {
      destinationCitycode = String(
        (await regeocodeCity(destinationPoint, config))?.citycode ?? '',
      ).trim();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('逆地理编码失败，改为直接答复', { destination: destinationText, error: message });
    return routeReply('unavailable', {
      origin: originText,
      destination: destinationText,
      mode: 'transit',
    });
  }

  if (!originCitycode || !destinationCitycode) {
    log.info('公共交通缺城市编码，改为追问', {
      origin: originText || '(设备坐标)',
      destination: destinationText,
      originCitycode,
      destinationCitycode,
    });
    return routeReply('clarify', {
      origin: originText,
      destination: destinationText,
      missing: 'citycode',
      mode: 'transit',
    });
  }

  try {
    const url = buildUrl(config.transitEndpoint, {
      key: config.apiKey,
      origin: `${originPoint.lng},${originPoint.lat}`,
      destination: `${destinationPoint.lng},${destinationPoint.lat}`,
      city1: originCitycode,
      city2: destinationCitycode,
      show_fields: 'cost',
    });
    const payload = await requestAmap(url, { timeout: config.timeout, label: '公共交通路径规划' });
    const plans = parseAmapTransit(payload);

    if (!plans) {
      log.info('高德没有算出公共交通方案', {
        origin: originText || '(设备坐标)',
        destination: destinationText,
        originCitycode,
        destinationCitycode,
      });
      return routeReply('no_matches', {
        origin: originText,
        destination: destinationText,
        mode: 'transit',
      });
    }

    const best = plans[0];
    if (!best) {
      return routeReply('no_matches', {
        origin: originText,
        destination: destinationText,
        mode: 'transit',
      });
    }
    return {
      context: formatTransitContext(plans, {
        origin: originText || undefined,
        destination: destinationText,
      }),
      summary: {
        mode: 'transit',
        origin: originText || '(设备坐标)',
        destination: destinationText,
        plans: plans.length,
        duration: best.duration,
        distance: best.distance,
        fee: best.fee,
        walkingDistance: best.walkingDistance,
        legs: best.legs.map((leg) => `${leg.mode}${leg.line ? ` ${leg.line}` : ''}`),
      },
    };
  } catch (error) {
    // 和驾车一样：超时、鉴权、配额、参数错误都说「这次没算成」，
    // 绝不退化成普通回答让模型编一套换乘方案
    const message = error instanceof Error ? error.message : String(error);
    log.warn('公共交通路径规划失败，改为直接答复', {
      origin: originText,
      destination: destinationText,
      error: message,
    });
    return routeReply('unavailable', {
      origin: originText,
      destination: destinationText,
      mode: 'transit',
    });
  }
}

/** 给模型看的工具定义：只暴露查询需要的公开参数 */
export function createRouteSearchTool(location?: string) {
  const place = String(location ?? '').trim();
  const description = [
    'Plan a trip between two places on a real map.',
    'mode="driving" (default) returns live traffic: whether it is jammed right now, how long it takes, how far it is.',
    'mode="transit" returns public transport plans: subway, bus and train connections, their duration, fare and transfers.',
    'Use mode="transit" whenever the user asks about public transport, metro, bus, coach or train',
    '("how long by public transport", "how to get there by train");',
    'use mode="driving" for "is it jammed from <A> to <B>", "how long to drive to <B>", "which route to take".',
    'Do NOT call it for finding shops or facilities (that is search_places), nor for flights.',
  ];
  if (place) {
    description.push(
      `The user is located in ${place}. When the user names no starting point, leave origin empty and the device location is used.`,
    );
  }

  return {
    type: 'function' as const,
    function: {
      name: 'search_route',
      description: description.join(' '),
      parameters: {
        type: 'object',
        properties: {
          origin: {
            type: 'string',
            description: '起点地名，例如「合肥」；用户没说起点时留空',
          },
          destination: {
            type: 'string',
            description: '终点地名，例如「六安」',
          },
          mode: {
            type: 'string',
            enum: ['driving', 'transit'],
            description:
              '出行方式：用户问公共交通/公交/地铁/火车/高铁/大巴时用 transit，问开车、堵不堵、路况时用 driving（默认）',
          },
        },
        required: ['destination'],
      },
    },
  };
}

/**
 * 驾车路线与实时路况工具。
 *
 * 与地点搜索共用 `amap` 的一套开关和 Key：同属高德，没必要再开一个开关。
 */
export const routeSearchTool: AgentTool = {
  name: 'search_route',

  // 路线与距离同样变化慢：同一对起终点半小时内复用。
  cacheSeconds: 1800,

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

  matchRule: (messages) => !!detectRouteQuery(latestUserText(messages)),

  ruleArgs: (messages) => {
    const query = detectRouteQuery(latestUserText(messages));
    if (!query) return {};
    return {
      destination: query.destination,
      ...(query.origin ? { origin: query.origin } : {}),
      ...(query.mode === 'transit' ? { mode: 'transit' } : {}),
    };
  },

  describe: (ctx) => createRouteSearchTool(ctx.location),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const destination = typeof parsed?.destination === 'string' ? parsed.destination.trim() : '';
      if (!destination) return undefined;
      const origin = typeof parsed?.origin === 'string' ? parsed.origin.trim() : '';
      const mode: RouteMode = parsed?.mode === 'transit' ? 'transit' : 'driving';
      return {
        destination,
        ...(origin ? { origin } : {}),
        ...(mode === 'transit' ? { mode } : {}),
      };
    } catch {
      return undefined;
    }
  },

  async run(args, ctx): Promise<ToolOutcome | undefined> {
    const config: AmapConfig = resolveConfig(ctx);
    if (!config.enabled || !config.apiKey) {
      // 配置被关掉了：不该走到这里（可用集合已经排除），但别抛错
      return undefined;
    }

    const destinationText = String(args?.destination ?? '').trim();
    const originText = String(args?.origin ?? '').trim();
    const mode: RouteMode = args?.mode === 'transit' ? 'transit' : 'driving';
    if (!destinationText) return routeReply('clarify', {});

    try {
      await ctx.onStart?.(destinationText, 'search_route');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('路线提示语播报失败，继续查询', { error: message });
    }

    let originPoint: { lng: number; lat: number } | undefined;
    let destinationPoint: { lng: number; lat: number } | undefined;
    // 公共交通必带城市编码，所以地理编码的同时把城市一起取出来
    let originCitycode = '';
    let destinationCitycode = '';

    try {
      // 终点优先解析：它错了就没有继续的必要
      const destHits = await geocodeAmap(destinationText, config);
      destinationPoint = parseCoordinates(destHits[0]?.location ?? '');
      if (!destinationPoint) {
        return routeReply('clarify', { destination: destinationText, mode });
      }
      destinationCitycode = String(destHits[0]?.citycode ?? '').trim();

      if (originText) {
        const originHits = await geocodeAmap(originText, config);
        originPoint = parseCoordinates(originHits[0]?.location ?? '');
        if (!originPoint) {
          return routeReply('clarify', { origin: originText, destination: destinationText, mode });
        }
        originCitycode = String(originHits[0]?.citycode ?? '').trim();
      } else {
        // 没说起点的问法（「去合肥南站要多久」）用音箱坐标；
        // 没配就追问，绝不拿模型或默认城市糊一个起点出来
        originPoint = parseCoordinates(config.deviceLocation);
        if (!originPoint) {
          return routeReply('clarify', {
            destination: destinationText,
            missing: 'deviceLocation',
            mode,
          });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('路线地理编码失败，改为直接答复', { destination: destinationText, error: message });
      return routeReply('unavailable', { origin: originText, destination: destinationText, mode });
    }

    if (mode === 'transit') {
      return runTransit(config, {
        originText,
        destinationText,
        originPoint,
        destinationPoint,
        originCitycode,
        destinationCitycode,
      });
    }

    try {
      const url = buildUrl(config.directionEndpoint, {
        key: config.apiKey,
        origin: `${originPoint.lng},${originPoint.lat}`,
        destination: `${destinationPoint.lng},${destinationPoint.lat}`,
        show_fields: 'cost,tmcs,navi',
      });
      const payload = await requestAmap(url, { timeout: config.timeout, label: '路径规划' });
      const route = parseAmapRoute(payload);

      if (!route) {
        log.info('高德没有算出租车路线', {
          origin: originText || '(设备坐标)',
          destination: destinationText,
        });
        return routeReply('no_matches', { origin: originText, destination: destinationText });
      }

      return {
        context: formatRouteContext(route, {
          origin: originText || undefined,
          destination: destinationText,
        }),
        summary: {
          origin: originText || '(设备坐标)',
          destination: destinationText,
          distance: route.distance,
          duration: route.duration,
          statuses: route.statuses.map((item) => `${item.status} ${Math.round(item.distance)}m`),
          congested: route.congested.map((item) => `${item.status} ${Math.round(item.distance)}m`),
        },
      };
    } catch (error) {
      // 超时、鉴权失败、配额不足、响应无法解析：都说「这次没算成」，
      // 绝不能退化成普通回答让模型编一条路线和路况出来
      const message = error instanceof Error ? error.message : String(error);
      log.warn('路径规划失败，改为直接答复', {
        origin: originText,
        destination: destinationText,
        error: message,
      });
      return routeReply('unavailable', { origin: originText, destination: destinationText });
    }
  },
};
