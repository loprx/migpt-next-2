import assert from 'node:assert/strict';
import test from 'node:test';

import * as RouteModule from '../packages/openai/dist/tools/route-search.js';
import * as Root from '../packages/openai/dist/index.js';

const {
  detectRouteQuery,
  formatDistance,
  formatDuration,
  formatRouteContext,
  formatTransitContext,
  parseAmapRoute,
  parseAmapTransit,
  routeReply,
  routeSearchTool,
} = RouteModule;

const { OpenAI } = Root;

/**
 * 驾车路线与实时路况。
 *
 * 全部用假的 fetch，不连外网。断言的重点是两件事故：
 * 1. 「从合肥到六安现在堵不堵」必须走高德路径规划，而不是搜回一份使用说明；
 * 2. 算不出路线时直接说明，绝不让模型编路况。
 */

const kConfig = {
  enabled: true,
  apiKey: 'test-key',
  deviceLocation: '117.227267,31.820567',
  endpoint: 'https://restapi.amap.com/v5/place',
  geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
  directionEndpoint: 'https://restapi.amap.com/v5/direction/driving',
  transitEndpoint: 'https://restapi.amap.com/v5/direction/transit/integrated',
  regeoEndpoint: 'https://restapi.amap.com/v3/geocode/regeo',
  timeout: 1000,
  maxResults: 2,
  radius: 3000,
  notice: '',
};

function ctx(overrides = {}) {
  return {
    amap: kConfig,
    location: '合肥',
    ...overrides,
  };
}

/** 高德实测返回结构的最小子集（2026-12 真实响应） */
const kRoutePayload = {
  status: '1',
  info: 'OK',
  infocode: '10000',
  route: {
    origin: '117.227267,31.820567',
    destination: '116.519729,31.735892',
    paths: [
      {
        distance: '73997',
        cost: { duration: '4635', tolls: '0', traffic_lights: '12' },
        steps: [
          {
            instruction: '沿长江西路快速路途径G312快速路向西行驶21.3千米直行进入隧道',
            step_distance: '21300',
            tmcs: [
              { tmc_status: '畅通', tmc_distance: '21000' },
              { tmc_status: '缓行', tmc_distance: '300' },
            ],
          },
          {
            instruction: '沿G312快速路向西行驶2.1千米直行进入隧道',
            step_distance: '2100',
            tmcs: [{ tmc_status: '拥堵', tmc_distance: '268' }],
          },
          {
            instruction: '进入合肥收费站',
            step_distance: '500',
            tmcs: [{ tmc_status: '未知', tmc_distance: '500' }],
          },
        ],
      },
    ],
  },
};

/**
 * 地理编码按地名给不同坐标。
 *
 * 起终点都返回同一份坐标的话，路径规划的两个参数就相等——测试会「过」，
 * 但根本没验证「起点坐标来自起点地名」这件事。所以这里按 address 区分。
 *
 * `citycode` 也一起给：公共交通的 `city1`/`city2` **只认城市编码**。
 */
const kGeocodeByAddress = {
  合肥: { location: '117.227267,31.820567', city: '合肥市', citycode: '0551' },
  六安: { location: '116.519729,31.735892', city: '六安市', citycode: '0564' },
  合肥南站: { location: '117.290832,31.796478', city: '合肥市', citycode: '0551' },
  合肥岗集: { location: '117.196684,31.947276', city: '合肥市', citycode: '0551' },
  威海: { location: '122.120519,37.513315', city: '威海市', citycode: '0631' },
};

function geocodePayloadFor(address, withCitycode = true) {
  const hit = kGeocodeByAddress[address];
  if (!hit) return { status: '1', geocodes: [] };
  return {
    status: '1',
    geocodes: [
      {
        formatted_address: `安徽省${address}`,
        location: hit.location,
        ...(withCitycode ? { city: hit.city, citycode: hit.citycode } : {}),
      },
    ],
  };
}

/**
 * 公共交通的实测返回结构（2026-12 真实响应，合肥岗集 → 威海）。
 *
 * 两条方案的高德原始顺序是「19 小时 54 分」在前、「10 小时 5 分」在后——
 * 就是要靠这份顺序验证「必须自己按用时排，不能取第一条」。
 */
const kTransitPayload = {
  status: '1',
  info: 'OK',
  infocode: '10000',
  route: {
    origin: '117.196684,31.947276',
    destination: '122.120519,37.513315',
    distance: '1068879',
    transits: [
      {
        cost: { duration: '71640', transit_fee: '179.000000' },
        distance: '1203928',
        walking_distance: '',
        nightflag: '0',
        segments: [
          {
            bus: {
              buslines: [
                {
                  name: '轨道交通S1线(新桥2号航站楼--五里墩)',
                  type: '地铁线路',
                  distance: '9438',
                  cost: { duration: '1200' },
                  start_time: '0600',
                  via_num: '2',
                  departure_stop: { name: '岗集' },
                  arrival_stop: { name: '合肥西站' },
                },
              ],
            },
          },
          { walking: { distance: '232', cost: { duration: '309' } } },
          {
            railway: {
              name: 'V1276(温州-包头)',
              trip: 'V1276',
              type: '普客火车',
              distance: '631720',
              time: '32160',
              departure_stop: { name: '合肥', time: '1433', start: '0' },
              arrival_stop: { name: '济南', time: '2329', end: '0' },
            },
          },
          {
            railway: {
              name: 'V4261(济南-威海)',
              trip: 'V4261',
              type: '普客火车',
              distance: '541740',
              time: '29640',
              departure_stop: { name: '济南', time: '0041', start: '1' },
              arrival_stop: { name: '威海', time: '0855', end: '1' },
            },
          },
        ],
      },
      {
        cost: { duration: '36300', transit_fee: '420.000000' },
        distance: '1110020',
        walking_distance: '',
        nightflag: '0',
        segments: [
          {
            bus: {
              buslines: [
                {
                  name: '轨道交通S1线(新桥2号航站楼--五里墩)',
                  type: '地铁线路',
                  distance: '9438',
                  cost: { duration: '1200' },
                  start_time: '0600',
                  via_num: '2',
                  departure_stop: { name: '岗集' },
                  arrival_stop: { name: '合肥西站' },
                },
              ],
            },
          },
          {
            railway: {
              name: 'D2148(南昌西-牟平)',
              trip: 'D2148',
              type: 'D字头的动车火车',
              distance: '1069867',
              time: '27840',
              departure_stop: { name: '合肥南', time: '1154', start: '0' },
              arrival_stop: { name: '威海', time: '1938', end: '0' },
            },
          },
          { walking: { distance: '80', cost: { duration: '96' } } },
        ],
      },
    ],
  },
};

/** 装一个假的 fetch：按 host/路径区分地理编码与路径规划 */
function stubFetch({
  routePayload = kRoutePayload,
  transitPayload = kTransitPayload,
  emptyGeocode = false,
  emptyRegeo = false,
  withCitycode = true,
  onRoute,
} = {}) {
  const urls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    urls.push(target);
    if (target.includes('/geocode/regeo')) {
      const payload = emptyRegeo
        ? { status: '1', regeocode: { addressComponent: {} } }
        : { status: '1', regeocode: { addressComponent: { city: '合肥市', citycode: '0551' } } };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (target.includes('/direction/transit/')) {
      return new Response(JSON.stringify(transitPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (target.includes('/direction/')) {
      if (onRoute) return onRoute(target);
      return new Response(JSON.stringify(routePayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const address = new URL(target).searchParams.get('address') ?? '';
    const payload = emptyGeocode
      ? { status: '1', geocodes: [] }
      : geocodePayloadFor(address, withCitycode);
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { urls, restore: () => (globalThis.fetch = original) };
}

// ── 判定：这句话是不是在问路线 ──────────────────────────────────────────

test('判定：成对起终点，取出两个地名', () => {
  assert.deepEqual(detectRouteQuery('从合肥到六安，现在堵车吗？'), {
    origin: '合肥',
    destination: '六安',
    mode: 'driving',
  });
  assert.deepEqual(detectRouteQuery('从合肥到六安，开车需要多久？'), {
    origin: '合肥',
    destination: '六安',
    mode: 'driving',
  });
  // 这句就是线上翻车的那条原话
  assert.deepEqual(detectRouteQuery('从合肥到六安，现在堵车吗，用高德地图看下实时路况？'), {
    origin: '合肥',
    destination: '六安',
    mode: 'driving',
  });
});

test('判定：只有终点时起点留给音箱坐标', () => {
  assert.deepEqual(detectRouteQuery('去合肥南站要多久'), {
    destination: '合肥南站',
    mode: 'driving',
  });
  assert.deepEqual(detectRouteQuery('到六安怎么走'), { destination: '六安', mode: 'driving' });
});

test('判定：意图词剥干净，不会把「六安开车」当地名', () => {
  // `kTrailingNoise` 的 `+` 就是为了这个：连着剥掉「多久」「开车」
  assert.deepEqual(detectRouteQuery('合肥到六安开车多久'), {
    origin: '合肥',
    destination: '六安',
    mode: 'driving',
  });
  assert.deepEqual(detectRouteQuery('合肥到六安堵不堵'), {
    origin: '合肥',
    destination: '六安',
    mode: 'driving',
  });
});

test('判定：没有路线意图就不算路线查询', () => {
  assert.equal(detectRouteQuery('合肥有哪些科技馆'), undefined);
  assert.equal(detectRouteQuery('帮我搜一下合肥南站附近的药店'), undefined);
  assert.equal(detectRouteQuery('今天黄金价格多少'), undefined);
  assert.equal(detectRouteQuery('讲个笑话'), undefined);
  assert.equal(detectRouteQuery(''), undefined);
});

test('判定：只有意图、没有地点时交回原策略', () => {
  // 「现在堵车吗」推不出一条具体路线，硬算只会瞎猜
  assert.equal(detectRouteQuery('现在堵车吗'), undefined);
  assert.equal(detectRouteQuery('路况怎么样'), undefined);
});

test('判定：问公共交通就走公交分支，不能算成驾车', () => {
  // 这句就是线上翻车的原话：算成了驾车（9 小时 54 分），模型只能说「公共交通没结果」
  assert.deepEqual(detectRouteQuery('从合肥岗集到威海，公共交通需要多久？'), {
    origin: '合肥岗集',
    destination: '威海',
    mode: 'transit',
  });
  assert.deepEqual(detectRouteQuery('合肥到威海坐高铁怎么走'), {
    origin: '合肥',
    destination: '威海',
    mode: 'transit',
  });
  assert.deepEqual(detectRouteQuery('从合肥到威海的火车要多久'), {
    origin: '合肥',
    destination: '威海',
    mode: 'transit',
  });
  assert.deepEqual(detectRouteQuery('去威海坐大巴多长时间'), {
    destination: '威海',
    mode: 'transit',
  });
  // 反过来：说开车、问路况的仍然是驾车
  assert.equal(detectRouteQuery('从合肥到威海开车要多久')?.mode, 'driving');
  assert.equal(detectRouteQuery('从合肥到威海堵不堵')?.mode, 'driving');
});

// ── 解析与汇总 ──────────────────────────────────────────────────────────

test('解析：全程距离、实时用时、按路况汇总', () => {
  const route = parseAmapRoute(kRoutePayload);

  assert.equal(route?.distance, 73997);
  assert.equal(route?.duration, 4635, '用时取 cost.duration（高德已含实时路况）');

  assert.deepEqual(
    route?.statuses.map((item) => item.status),
    ['畅通', '缓行', '拥堵'],
    '按从好到坏排序，且不出现「未知」',
  );
  assert.equal(route?.statuses.find((item) => item.status === '畅通')?.distance, 21000);
  assert.equal(route?.statuses.find((item) => item.status === '缓行')?.distance, 300);
  assert.equal(route?.statuses.find((item) => item.status === '拥堵')?.distance, 268);
});

test('解析：缓行/拥堵路段取同一段里最坏的那条，按距离倒序', () => {
  const route = parseAmapRoute(kRoutePayload);
  // 第一段同时有「畅通 21000」和「缓行 300」：播报该说缓行，不是畅通
  assert.equal(route?.congested.length, 2);
  assert.equal(route?.congested[0].status, '缓行');
  assert.match(route?.congested[0].instruction, /长江西路快速路/);
  assert.equal(route?.congested[1].status, '拥堵');
});

test('解析：业务错误抛出去，不能伪装成「没有路线」', () => {
  assert.throws(
    () => parseAmapRoute({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' }),
    (error) => {
      assert.equal(error.name, 'AmapError');
      assert.match(error.message, /INVALID_USER_KEY/);
      return true;
    },
  );
});

test('解析：算不出路线才是「没有路线」', () => {
  assert.equal(parseAmapRoute({ status: '1', route: { paths: [] } }), undefined);
  assert.equal(parseAmapRoute({ status: '1' }), undefined);
});

test('米数与时长的播报写法', () => {
  assert.equal(formatDistance(268), '268 米');
  assert.equal(formatDistance(1000), '1 公里');
  assert.equal(formatDistance(1081), '1.1 公里');
  assert.equal(formatDistance(73997), '74 公里');
  assert.equal(formatDistance(0), '0 米');

  assert.equal(formatDuration(29), '29 秒');
  assert.equal(formatDuration(4635), '1 小时 17 分钟');
  assert.equal(formatDuration(3600), '1 小时');
  assert.equal(formatDuration(0), '用时未知');
});

test('资料拼接：只给算出来的事实，并要求别编路况', () => {
  const route = parseAmapRoute(kRoutePayload);
  const context = formatRouteContext(route, { origin: '合肥', destination: '六安' });

  assert.match(context, /起点：合肥 → 终点：六安/);
  assert.match(context, /全程约 74 公里/);
  assert.match(context, /预计用时 1 小时 17 分钟/);
  assert.match(context, /畅通 21 公里/);
  assert.match(context, /缓行/);
  assert.match(context, /不要编造路名、路况/);
});

// ── 工具执行 ────────────────────────────────────────────────────────────

test('工具可用性：跟地点搜索共用 amap 的开关与 Key', () => {
  assert.equal(routeSearchTool.enabled(ctx()), true);
  assert.equal(routeSearchTool.enabled(ctx({ amap: { ...kConfig, enabled: false } })), false);
  assert.equal(routeSearchTool.enabled(ctx({ amap: { ...kConfig, apiKey: '' } })), false);
  assert.equal(routeSearchTool.enabled({ location: '合肥' }), false);
});

test('规则入口与模型入口给高德同一组参数', () => {
  const messages = [{ role: 'user', content: '从合肥到六安，现在堵车吗？' }];
  assert.deepEqual(routeSearchTool.ruleArgs(messages, ctx()), {
    destination: '六安',
    origin: '合肥',
  });

  assert.deepEqual(
    routeSearchTool.parseArgs(JSON.stringify({ origin: '合肥', destination: '六安' })),
    routeSearchTool.ruleArgs(messages, ctx()),
  );
});

test('模型参数解析：缺终点视为没给，坏 JSON 返回 undefined', () => {
  assert.deepEqual(routeSearchTool.parseArgs(JSON.stringify({ destination: '六安' })), {
    destination: '六安',
  });
  assert.equal(routeSearchTool.parseArgs(JSON.stringify({})), undefined);
  assert.equal(routeSearchTool.parseArgs('{坏掉的 json'), undefined);
  assert.equal(routeSearchTool.parseArgs(JSON.stringify({ destination: '  ' })), undefined);
});

test('执行：两次地理编码 + 一次路径规划，请求参数正确', async () => {
  const { urls, restore } = stubFetch();
  try {
    const outcome = await routeSearchTool.run(
      { origin: '合肥', destination: '六安' },
      ctx(),
    );

    assert.ok(outcome && !outcome.kind, '应该是注入资料，不是直接答复');
    assert.equal(urls.length, 3, '起点、终点各一次地理编码，再算一次路线');

    const routeUrl = new URL(urls.find((item) => item.includes('/direction/')));
    assert.match(routeUrl.pathname, /\/v5\/direction\/driving$/, '必须走 v5 驾车路径规划');
    assert.equal(routeUrl.searchParams.get('origin'), '117.227267,31.820567');
    assert.equal(routeUrl.searchParams.get('destination'), '116.519729,31.735892');
    assert.equal(routeUrl.searchParams.get('show_fields'), 'cost,tmcs,navi', '要路况就必须带 tmcs');
    assert.ok(!urls.join(' ').includes('test-key') || routeUrl.searchParams.has('key'));

    assert.match(outcome.context, /预计用时/);
    assert.equal(outcome.summary?.distance, 73997);
  } finally {
    restore();
  }
});

test('执行：没说起点时用音箱坐标，不做起点地理编码', async () => {
  const { urls, restore } = stubFetch();
  try {
    const outcome = await routeSearchTool.run({ destination: '六安' }, ctx());

    assert.ok(outcome && !outcome.kind);
    assert.equal(urls.length, 2, '一次终点地理编码 + 一次路线');
    const routeUrl = new URL(urls.find((item) => item.includes('/direction/')));
    assert.equal(routeUrl.searchParams.get('origin'), '117.227267,31.820567');
  } finally {
    restore();
  }
});

test('执行：没起点也没音箱坐标时追问，一次请求都不发', async () => {
  const { urls, restore } = stubFetch();
  try {
    const outcome = await routeSearchTool.run(
      { destination: '六安' },
      ctx({ amap: { ...kConfig, deviceLocation: '' } }),
    );

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /起点|位置/);
    assert.equal(urls.length, 1, '只解析了终点，没有拿坐标去算路线');
  } finally {
    restore();
  }
});

test('执行：终点定位不到就追问终点，不硬算', async () => {
  const { urls, restore } = stubFetch({ emptyGeocode: true });
  try {
    const outcome = await routeSearchTool.run({ origin: '合肥', destination: '不存在的地方' }, ctx());

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /不存在的地方/);
    assert.equal(
      urls.some((item) => item.includes('/direction/')),
      false,
      '终点都没定位到，不该调路径规划',
    );
  } finally {
    restore();
  }
});

test('执行：算不出路线时说清楚，不给编造路线留口子', async () => {
  const { restore } = stubFetch({ routePayload: { status: '1', route: { paths: [] } } });
  try {
    const outcome = await routeSearchTool.run({ origin: '合肥', destination: '六安' }, ctx());

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'no_matches');
    assert.match(outcome.text, /没有算出/);
  } finally {
    restore();
  }
});

test('执行：服务失败时直接说明，回答里没有编造的路况', async () => {
  const { restore } = stubFetch({
    routePayload: { status: '0', info: 'INVALID_USER_KEY', infocode: '10001' },
  });
  try {
    const outcome = await routeSearchTool.run({ origin: '合肥', destination: '六安' }, ctx());

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'unavailable');
    assert.match(outcome.text, /没有成功/);
    assert.doesNotMatch(outcome.text, /公里|分钟|拥堵/);
  } finally {
    restore();
  }
});

test('播报：三种结局的说法各不相同，且都不含未查证信息', () => {
  const clarify = routeReply('clarify', { destination: '六安', missing: 'deviceLocation' });
  assert.match(clarify.text, /起点/);

  const noMatches = routeReply('no_matches', { destination: '六安' });
  assert.match(noMatches.text, /没有算出/);

  const unavailable = routeReply('unavailable', {});
  assert.match(unavailable.text, /没有成功/);
});

// ── 公共交通：地铁/公交/火车 ────────────────────────────────────────────

test('公交解析：按用时排序，不取高德返回的第一条', () => {
  const plans = parseAmapTransit(kTransitPayload);

  // 高德原始顺序是 19 小时 54 分在前，10 小时 5 分在后
  assert.equal(plans.length, 2);
  assert.equal(plans[0].duration, 36300, '最快的方案必须排第一');
  assert.equal(plans[1].duration, 71640);
  assert.equal(plans[0].fee, 420);
  assert.equal(plans[1].fee, 179);
});

test('公交解析：分段整理成线路、上车站、下车站、发车时间', () => {
  const best = parseAmapTransit(kTransitPayload)[0];

  assert.equal(best.legs.length, 3);
  assert.equal(best.legs[0].mode, 'subway', '「地铁线路」要认成地铁');
  assert.match(best.legs[0].line, /轨道交通S1线/);
  assert.equal(best.legs[0].from, '岗集');
  assert.equal(best.legs[0].to, '合肥西站');
  assert.equal(best.legs[0].departureTime, '06:00');
  assert.equal(best.legs[0].stops, 2);

  assert.equal(best.legs[1].mode, 'train');
  assert.match(best.legs[1].line, /D2148/);
  assert.equal(best.legs[1].from, '合肥南');
  assert.equal(best.legs[1].to, '威海');
  assert.equal(best.legs[1].departureTime, '11:54');
  assert.equal(best.legs[1].arrivalTime, '19:38');

  assert.equal(best.legs[2].mode, 'walk');
  assert.equal(best.legs[2].distance, 80);
});

test('公交解析：跨天车次的时间标「次日」', () => {
  // 第二套方案里济南 00:41 发车属于次日（start="1"）
  const slow = parseAmapTransit(kTransitPayload)[1];
  const train = slow.legs.filter((leg) => leg.mode === 'train');
  assert.equal(train[0].departureTime, '14:33');
  assert.equal(train[1].departureTime, '次日00:41', '跨天要标出来，否则播报会错一整天');
  assert.equal(train[1].arrivalTime, '次日08:55');
});

test('公交解析：walking_distance 为空时自己把步行段加起来', () => {
  const plans = parseAmapTransit(kTransitPayload);
  assert.equal(plans[0].walkingDistance, 80);
  assert.equal(plans[1].walkingDistance, 232);
});

test('公交解析：业务错误抛出去，没有方案才是「没有方案」', () => {
  assert.throws(
    () => parseAmapTransit({ status: '0', info: 'INVALID_PARAMS', infocode: '20000' }),
    (error) => {
      assert.equal(error.name, 'AmapError');
      assert.match(error.message, /INVALID_PARAMS/);
      return true;
    },
  );
  assert.equal(parseAmapTransit({ status: '1', route: { transits: [] } }), undefined);
  assert.equal(parseAmapTransit({ status: '1' }), undefined);
});

test('公交资料拼接：最快方案、票价、换乘步骤，并要求别编车次', () => {
  const context = formatTransitContext(parseAmapTransit(kTransitPayload), {
    origin: '合肥岗集',
    destination: '威海',
  });

  assert.match(context, /公共交通方案/);
  assert.match(context, /起点：合肥岗集 → 终点：威海/);
  assert.match(context, /用时 10 小时 5 分钟/);
  assert.match(context, /票价约 420 元/);
  assert.match(context, /轨道交通S1线/);
  assert.match(context, /D2148/);
  assert.match(context, /另有备选/);
  assert.match(context, /不要编造车次/);
});

test('公交执行：走 transit 接口，并带上两地的城市编码', async () => {
  const { urls, restore } = stubFetch();
  try {
    const outcome = await routeSearchTool.run(
      { origin: '合肥岗集', destination: '威海', mode: 'transit' },
      ctx(),
    );

    assert.ok(outcome && !outcome.kind, '应该注入公共交通资料，不是直接答复');

    const transitCalls = urls.filter((item) => item.includes('/direction/transit/'));
    assert.equal(transitCalls.length, 1, '只调一次公共交通接口');
    assert.equal(
      urls.some((item) => item.includes('/direction/driving')),
      false,
      '问公共交通绝不能去算驾车',
    );

    const url = new URL(transitCalls[0]);
    assert.match(url.pathname, /\/v5\/direction\/transit\/integrated$/);
    assert.equal(url.searchParams.get('city1'), '0551');
    assert.equal(url.searchParams.get('city2'), '0631');
    assert.equal(url.searchParams.get('show_fields'), 'cost');

    assert.equal(outcome.summary?.mode, 'transit');
    assert.equal(outcome.summary?.duration, 36300);
  } finally {
    restore();
  }
});

test('公交执行：地名解析不出城市时用逆地理编码补，不猜城市', async () => {
  const { urls, restore } = stubFetch({ withCitycode: false });
  try {
    const outcome = await routeSearchTool.run(
      { origin: '合肥岗集', destination: '威海', mode: 'transit' },
      ctx(),
    );

    const regeoCalls = urls.filter((item) => item.includes('/geocode/regeo'));
    assert.equal(regeoCalls.length, 2, '起终点各补一次城市编码');
    assert.ok(urls.some((item) => item.includes('/direction/transit/')));
    assert.ok(outcome && !outcome.kind);
  } finally {
    restore();
  }
});

test('公交执行：拿不到城市编码就追问，不拿猜的城市去查', async () => {
  const { urls, restore } = stubFetch({ withCitycode: false, emptyRegeo: true });
  try {
    const outcome = await routeSearchTool.run(
      { origin: '合肥岗集', destination: '威海', mode: 'transit' },
      ctx(),
    );

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /城市/);
    assert.equal(
      urls.some((item) => item.includes('/direction/')),
      false,
      '没有城市编码就不该请求路径规划',
    );
  } finally {
    restore();
  }
});

test('公交执行：算不出方案时说清楚，不编一套换乘', async () => {
  const { restore } = stubFetch({
    transitPayload: { status: '1', route: { transits: [] } },
  });
  try {
    const outcome = await routeSearchTool.run(
      { origin: '合肥岗集', destination: '威海', mode: 'transit' },
      ctx(),
    );

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'no_matches');
    assert.match(outcome.text, /公共交通方案/);
  } finally {
    restore();
  }
});

test('公交执行：服务失败时直接说明，不退回驾车也不编车次', async () => {
  const { urls, restore } = stubFetch({
    transitPayload: { status: '0', info: 'CUQPS_HAS_EXCEEDED_THE_LIMIT', infocode: '10021' },
  });
  try {
    const outcome = await routeSearchTool.run(
      { origin: '合肥岗集', destination: '威海', mode: 'transit' },
      ctx(),
    );

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'unavailable');
    assert.match(outcome.text, /没有成功/);
    assert.doesNotMatch(outcome.text, /小时|元|轨道交通/);
    assert.equal(
      urls.some((item) => item.includes('/direction/driving')),
      false,
      '公共交通失败也不能偷偷算驾车',
    );
  } finally {
    restore();
  }
});

test('播报：公共交通的三种结局说的是「公共交通方案」，不是「驾车路线」', () => {
  const noMatches = routeReply('no_matches', { destination: '威海', mode: 'transit' });
  assert.match(noMatches.text, /公共交通方案/);
  assert.doesNotMatch(noMatches.text, /驾车/);

  const unavailable = routeReply('unavailable', { mode: 'transit' });
  assert.match(unavailable.text, /公共交通方案/);

  const citycode = routeReply('clarify', { mode: 'transit', missing: 'citycode' });
  assert.match(citycode.text, /城市/);
});

// ── 分发集成：这条问法必须离开 web_search ────────────────────────────────

const plainAnswer = (content) => ({ choices: [{ message: { content } }] });

function useFakeClient({ webSearch = {}, amap = kConfig, replies = [plainAnswer('模型回答')] } = {}) {
  const calls = { chat: [], responses: [], amap: [], bing: [] };
  let index = 0;

  OpenAI.config = {
    model: 'test-model',
    amap,
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'local',
      location: '合肥',
      fallbackNotice: '',
      localSearch: { limit: 5, timeout: 5000, maxSnippetLength: 300 },
      exa: {},
      ...webSearch,
    },
    extra: { requestOptions: {} },
  };

  OpenAI._client = {
    responses: {
      async create(params) {
        calls.responses.push(params);
        throw new Error('不该走到 responses');
      },
    },
    chat: {
      completions: {
        async create(params) {
          calls.chat.push(params);
          const next = replies[Math.min(index, replies.length - 1)];
          index += 1;
          return next;
        },
      },
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('amap.com')) {
      calls.amap.push(target);
      const payload = target.includes('/direction/transit/')
        ? kTransitPayload
        : target.includes('/direction/')
          ? kRoutePayload
          : target.includes('geocode')
            ? geocodePayloadFor(new URL(target).searchParams.get('address') ?? '')
            : { status: '1', pois: [] };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    calls.bing.push(target);
    return new Response('<div class="b_algo"><h2><a href="#">高德帮助</a></h2><p>使用说明</p></div>', {
      status: 200,
    });
  };

  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
      Root.resetToolRegistry();
    },
  };
}

test('集成：线上翻车的那条原话现在走高德路径规划，网页搜索零调用', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({
      createParams: {
        messages: [{ role: 'user', content: '从合肥到六安，现在堵车吗，用高德地图看下实时路况？' }],
        stream: false,
      },
    });

    const routeCalls = calls.amap.filter((item) => item.includes('/direction/'));
    assert.equal(routeCalls.length, 1, '必须算一次路线');
    assert.equal(calls.bing.length, 0, '规则命中路线后不该再搜网页');
    assert.equal(calls.responses.length, 0);
    assert.equal(calls.chat.length, 1, '注入路况资料后再问一次模型');
  } finally {
    restore();
  }
});

test('集成：线上这条「问公共交通、被算成驾车」的原话现在走公交接口', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({
      createParams: {
        messages: [{ role: 'user', content: '从合肥岗集到威海，公共交通需要多久？' }],
        stream: false,
      },
    });

    const transitCalls = calls.amap.filter((item) => item.includes('/direction/transit/'));
    assert.equal(transitCalls.length, 1, '必须走公共交通接口');
    assert.equal(
      calls.amap.some((item) => item.includes('/direction/driving')),
      false,
      '不能再算一条驾车路线',
    );
    assert.equal(calls.bing.length, 0, '规则命中后不该再搜网页');
    assert.equal(calls.responses.length, 0);
    assert.equal(calls.chat.length, 1, '注入公交换乘资料后再问一次模型');
  } finally {
    restore();
  }
});

test('集成：路线失败时直接播报，不再请求模型编路况', async () => {
  const originalFetch = globalThis.fetch;
  OpenAI.config = {
    model: 'test-model',
    amap: kConfig,
    webSearch: { enabled: true, strategy: 'hybrid', provider: 'local', location: '合肥' },
    extra: { requestOptions: {} },
  };
  const calls = { chat: [] };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          calls.chat.push(params);
          return plainAnswer('模型回答');
        },
      },
    },
  };
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/direction/')) {
      return new Response(JSON.stringify({ status: '0', info: 'DAILY_QUERY_OVER_LIMIT', infocode: '10003' }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify(kGeocodePayload), { status: 200 });
  };

  try {
    const answer = await OpenAI.chat({
      createParams: {
        messages: [{ role: 'user', content: '从合肥到六安，现在堵车吗？' }],
        stream: false,
      },
    });

    assert.equal(calls.chat.length, 0, '失败也是最终答复');
    assert.match(answer, /没有成功/);
    assert.doesNotMatch(answer, /公里|小时/);
  } finally {
    globalThis.fetch = originalFetch;
    Root.resetToolRegistry();
  }
});

test('集成：地点问法不会被路线工具抢走', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({
      createParams: {
        messages: [{ role: 'user', content: '帮我搜一下合肥南站附近的药店' }],
        stream: false,
      },
    });

    assert.equal(
      calls.amap.some((item) => item.includes('/direction/')),
      false,
      '附近药店不该算路线',
    );
    assert.equal(calls.amap.some((item) => item.includes('/place/')), true, '仍然走地点搜索');
  } finally {
    restore();
  }
});
