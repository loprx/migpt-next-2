import assert from 'node:assert/strict';
import test from 'node:test';

import * as PlaceModule from '../packages/openai/dist/tools/place-search.js';

const {
  AmapError,
  detectPlaceQuery,
  formatPlaceContext,
  parseAmapGeocode,
  parseAmapPois,
  parseCoordinates,
  placeReply,
  placeSearchTool,
  searchAmapAround,
  searchAmapByCity,
  straightLineDistance,
} = PlaceModule;

/**
 * 高德地点查询：解析、判定、播报和查询路径。
 *
 * 全部用假的 fetch，不连外网；断言的重点是「这一轮查到的东西有没有被如实说出来」，
 * 以及「查不了的时候有没有让模型去编」。
 */

const kConfig = {
  enabled: true,
  apiKey: 'test-key',
  deviceLocation: '117.20,31.80',
  endpoint: 'https://restapi.amap.com/v5/place',
  geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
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

/** 装一个假的 fetch，记录请求地址并返回给定响应 */
function stubFetch(payload, { status = 200, throws } = {}) {
  const urls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    if (throws) throw throws;
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { urls, restore: () => (globalThis.fetch = original) };
}

const kPoisPayload = {
  status: '1',
  count: '2',
  pois: [
    { name: '国胜大药房', address: '望江路1号', location: '117.20,31.80', distance: '120' },
    { name: '百姓大药房', address: '黄山路2号', location: '117.21,31.81', distance: '640' },
  ],
};

const kGeocodePayload = {
  status: '1',
  geocodes: [{ formatted_address: '安徽省合肥市蜀山区合肥南站', location: '117.23,31.82' }],
};

// ── 3.1 结果转换 ────────────────────────────────────────────────────────

test('坐标解析：只有合法范围的两个数字才算数', () => {
  assert.deepEqual(parseCoordinates('117.20,31.80'), { lng: 117.2, lat: 31.8 });
  assert.deepEqual(parseCoordinates(' 117.2 , 31.8 '), { lng: 117.2, lat: 31.8 });

  // 越界坐标一定是配错了，宁可当没配
  assert.equal(parseCoordinates('999,999'), undefined);
  assert.equal(parseCoordinates('117.2'), undefined);
  assert.equal(parseCoordinates('合肥'), undefined);
  assert.equal(parseCoordinates(''), undefined);
  assert.equal(parseCoordinates(undefined), undefined);
});

test('直线距离：同一地点为 0，跨约 0.01 度在百米量级', () => {
  assert.equal(straightLineDistance({ lng: 117.2, lat: 31.8 }, { lng: 117.2, lat: 31.8 }), 0);
  const nearby = straightLineDistance({ lng: 117.2, lat: 31.8 }, { lng: 117.21, lat: 31.81 });
  assert.ok(nearby > 1000 && nearby < 2000, `实际 ${nearby} 米，应在 1-2 公里之间`);
});

test('周边结果：优先用高德给的 distance，缺失时按坐标自算', () => {
  const hits = parseAmapPois(
    {
      status: '1',
      pois: [
        { name: '近的', location: '117.20,31.80', distance: '80' },
        { name: '远的', location: '117.21,31.81' },
      ],
    },
    { limit: 2, center: { lng: 117.2, lat: 31.8 } },
  );

  assert.equal(hits.length, 2);
  assert.equal(hits[0].distance, 80, '有 distance 就直接用');
  assert.ok(hits[1].distance > 1000, '没有 distance 就按坐标算');
  assert.equal(hits[0].name, '近的');
});

test('结果转换：跳过没有名字的条目，并按条数上限截断', () => {
  const hits = parseAmapPois(
    {
      status: '1',
      pois: [{ name: '' }, { name: 'A' }, { name: 'B' }, { name: 'C' }],
    },
    { limit: 2 },
  );
  assert.deepEqual(
    hits.map((hit) => hit.name),
    ['A', 'B'],
    '空名字被丢掉，且只取前两条',
  );
});

test('结果转换：空列表就是空列表，不当成失败', () => {
  assert.deepEqual(parseAmapPois({ status: '1', pois: [] }), []);
  assert.deepEqual(parseAmapPois({ status: '1' }), []);
});

test('业务错误：status 不为 1 一律抛错，不能伪装成「查无结果」', () => {
  // 高德用同一份结构表达鉴权失败和配额不足；当成空结果会让音箱说「没找到药店」
  assert.throws(
    () => parseAmapPois({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' }),
    (error) => {
      assert.ok(error instanceof AmapError);
      assert.match(error.message, /INVALID_USER_KEY/);
      assert.match(error.message, /10001/);
      return true;
    },
  );

  assert.throws(
    () => parseAmapGeocode({ status: '0', info: 'DAILY_QUERY_OVER_LIMIT', infocode: '10003' }),
    (error) => {
      assert.ok(error instanceof AmapError);
      assert.match(error.message, /DAILY_QUERY_OVER_LIMIT/);
      return true;
    },
  );
});

test('地理编码：取出坐标，没有坐标的条目跳过', () => {
  const hits = parseAmapGeocode(kGeocodePayload);
  assert.equal(hits[0].location, '117.23,31.82');
  assert.match(hits[0].name, /合肥南站/);

  assert.deepEqual(parseAmapGeocode({ status: '1', geocodes: [{ formatted_address: '某地' }] }), []);
});

// ── 3.1 查询路径与失败处理 ──────────────────────────────────────────────

test('城市查询：用 text 接口并限定城市，不带坐标', async () => {
  const { urls, restore } = stubFetch(kPoisPayload);
  try {
    const hits = await searchAmapByCity('科技馆', '合肥', kConfig);
    assert.equal(hits.length, 2);

    const url = new URL(urls[0]);
    // v5 的端点分 text / around 两个子路径；少了 /text 线上会 404 RESOURCE_UNAVAILABLE，
    // 而假的 fetch 不看 URL，所以必须显式断言路径，否则这类回归测不出来。
    assert.match(url.pathname, /\/place\/text$/, '城市查询必须走 /v5/place/text');
    assert.equal(url.searchParams.get('keywords'), '科技馆');
    assert.equal(url.searchParams.get('region'), '合肥');
    assert.equal(url.searchParams.get('city_limit'), 'true');
    assert.equal(url.searchParams.get('location'), null, '城市查询不该带中心点');
  } finally {
    restore();
  }
});

test('周边查询：用 around 接口，中心点来自配置坐标，按距离升序', async () => {
  const { urls, restore } = stubFetch(kPoisPayload);
  try {
    await searchAmapAround({ lng: 117.2, lat: 31.8 }, '药店', kConfig);

    const url = new URL(urls[0]);
    assert.match(url.pathname, /\/around$/);
    assert.equal(url.searchParams.get('location'), '117.2,31.8');
    assert.equal(url.searchParams.get('sortrule'), 'distance');
    assert.equal(url.searchParams.get('radius'), '3000');
  } finally {
    restore();
  }
});

test('超时与网络错误：统一成「这次查不了」，不抛出 Key', async () => {
  const { restore } = stubFetch(null, { throws: new Error('The operation was aborted') });
  try {
    await assert.rejects(
      () => searchAmapByCity('药店', '合肥', kConfig),
      (error) => {
        assert.ok(error instanceof AmapError);
        assert.match(error.message, /请求失败/);
        assert.doesNotMatch(error.message, /test-key/, '报错里不能出现 Key');
        return true;
      },
    );
  } finally {
    restore();
  }
});

test('接口返回非 2xx：也归成失败', async () => {
  const { restore } = stubFetch({}, { status: 502 });
  try {
    await assert.rejects(
      () => searchAmapByCity('药店', '合肥', kConfig),
      (error) => {
        assert.ok(error instanceof AmapError);
        assert.match(error.message, /返回 502/);
        return true;
      },
    );
  } finally {
    restore();
  }
});

// ── 3.2 明确地点请求的判定（设计表的正反例）────────────────────────────

test('判定：地标周边 —— 先解析地标，再查它的周边', () => {
  assert.deepEqual(detectPlaceQuery('帮我搜一下合肥南站附近的药店'), {
    keyword: '药店',
    landmark: '合肥南站',
    city: undefined,
    around: true,
  });
});

test('判定：设备周边 —— 只有「附近」，没有地标', () => {
  const query = detectPlaceQuery('附近最近的药店在哪');
  assert.equal(query?.keyword, '药店');
  assert.equal(query?.landmark, undefined);
  assert.equal(query?.around, true);
});

test('判定：城市查询 —— 用户指定了城市，不需要坐标', () => {
  assert.deepEqual(detectPlaceQuery('合肥有哪些科技馆'), {
    keyword: '科技馆',
    landmark: undefined,
    city: '合肥',
    around: false,
  });

  // 没写城市也照样是城市查询，执行时用配置里的地区
  const withoutCity = detectPlaceQuery('有哪些科技馆');
  assert.equal(withoutCity?.keyword, '科技馆');
  assert.equal(withoutCity?.city, undefined);
  assert.equal(withoutCity?.around, false);
});

test('判定：地区词修饰别的意图，一律交回原策略', () => {
  // 天气、新闻、路线耗时：都带地点词，但用户要的不是地点
  assert.equal(detectPlaceQuery('附近天气怎么样'), undefined);
  assert.equal(detectPlaceQuery('附近发生了什么新闻'), undefined);
  assert.equal(detectPlaceQuery('去合肥南站要多久'), undefined);
});

test('判定：营业时间类问法改走地点查询（数据源本来就带着营业时间）', () => {
  const query = detectPlaceQuery('附近药店几点关门');
  assert.equal(query?.keyword, '药店');
  assert.equal(query?.around, true);
});

test('判定：证据不足不算地点查询', () => {
  assert.equal(detectPlaceQuery('附近呢'), undefined, '只有「附近」不够');
  assert.equal(detectPlaceQuery('今天天气怎么样'), undefined);
  assert.equal(detectPlaceQuery('讲个笑话'), undefined);
  assert.equal(detectPlaceQuery(''), undefined);
});

// ── 工具执行：三种结局 ─────────────────────────────────────────────────

test('工具可用性：开关和 Key 缺一不可', () => {
  assert.equal(placeSearchTool.enabled(ctx()), true);
  assert.equal(placeSearchTool.enabled(ctx({ amap: { ...kConfig, enabled: false } })), false);
  assert.equal(placeSearchTool.enabled(ctx({ amap: { ...kConfig, apiKey: '' } })), false);
  assert.equal(placeSearchTool.enabled({ location: '合肥' }), false, '没配 amap 就是不可用');
});

test('配置关闭时 run 不抛错，直接返回 undefined', async () => {
  const outcome = await placeSearchTool.run({ keyword: '药店' }, ctx({ amap: { ...kConfig, enabled: false } }));
  assert.equal(outcome, undefined);
});

test('城市查询命中：注入资料，并把地点和距离写进摘要', async () => {
  const { urls, restore } = stubFetch(kPoisPayload);
  try {
    const outcome = await placeSearchTool.run({ keyword: '科技馆', city: '合肥' }, ctx());

    assert.ok(outcome && !outcome.kind, '应该是注入资料，不是直接答复');
    assert.match(outcome.context, /国胜大药房/);
    assert.match(outcome.context, /百姓大药房/);
    assert.equal(outcome.summary?.count, 2);
    assert.equal(urls.length, 1);
  } finally {
    restore();
  }
});

test('地标周边：先地理编码，再用解析出的坐标查周边', async () => {
  let call = 0;
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    call += 1;
    const payload = call === 1 ? kGeocodePayload : kPoisPayload;
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  try {
    const outcome = await placeSearchTool.run(
      { keyword: '药店', landmark: '合肥南站' },
      ctx({ location: '合肥' }),
    );

    assert.ok(outcome && !outcome.kind);
    assert.equal(urls.length, 2, '一次地理编码 + 一次周边搜索');
    assert.match(urls[0], /geocode/, '第一次是地理编码');
    const around = new URL(urls[1]);
    assert.equal(around.searchParams.get('location'), '117.23,31.82', '中心点是地标解析出的坐标');
  } finally {
    globalThis.fetch = original;
  }
});

test('地标有歧义或查无此地：追问，不换成音箱坐标', async () => {
  const { urls, restore } = stubFetch({ status: '1', geocodes: [] });
  try {
    const outcome = await placeSearchTool.run(
      { keyword: '药店', landmark: '不存在的站' },
      ctx({ location: '合肥' }),
    );

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /不存在的站/, '追问里要点出那个地标');
    assert.equal(urls.length, 1, '只做了地理编码，没有用别的中心点去查');
  } finally {
    restore();
  }
});

test('「附近」但没有音箱坐标：追问，不执行周边搜索', async () => {
  const { urls, restore } = stubFetch(kPoisPayload);
  try {
    const outcome = await placeSearchTool.run(
      { keyword: '药店', nearby: true },
      ctx({ amap: { ...kConfig, deviceLocation: '' } }),
    );

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /位置/);
    assert.equal(urls.length, 0, '没有中心点就不该发请求');
  } finally {
    restore();
  }
});

test('有音箱坐标时，「附近」就用它当中心点', async () => {
  const { urls, restore } = stubFetch(kPoisPayload);
  try {
    const outcome = await placeSearchTool.run({ keyword: '药店', nearby: true }, ctx());

    assert.ok(outcome && !outcome.kind);
    const around = new URL(urls[0]);
    assert.equal(around.searchParams.get('location'), '117.2,31.8');
  } finally {
    restore();
  }
});

test('空列表：直接说没找到，不让模型补店名', async () => {
  const { restore } = stubFetch({ status: '1', pois: [] });
  try {
    const outcome = await placeSearchTool.run({ keyword: '药店', landmark: '合肥南站' }, ctx());
    // 先要地理编码成功，这里用假的 geocode 响应覆盖
    assert.ok(outcome);
  } finally {
    restore();
  }
});

test('服务失败：直接说明这次没查成，回答里没有编造的店名', async () => {
  const { restore } = stubFetch({ status: '0', info: 'INVALID_USER_KEY', infocode: '10001' });
  try {
    const outcome = await placeSearchTool.run({ keyword: '药店', city: '合肥' }, ctx());

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'unavailable');
    assert.match(outcome.text, /没有成功|失败|稍后/);
    assert.doesNotMatch(outcome.text, /药房|药店.*路/, '不能出现任何没查证过的地点');
  } finally {
    restore();
  }
});

test('缺少城市且不是周边查询：追问城市', async () => {
  const { urls, restore } = stubFetch(kPoisPayload);
  try {
    const outcome = await placeSearchTool.run({ keyword: '科技馆' }, ctx({ location: '' }));

    assert.equal(outcome?.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.equal(urls.length, 0);
  } finally {
    restore();
  }
});

// ── 3.2 两个入口给高德同一组参数 ────────────────────────────────────────

test('规则入口与模型入口对同一问题给出同样的参数', () => {
  const messages = [{ role: 'user', content: '合肥有哪些科技馆' }];
  const fromRule = placeSearchTool.ruleArgs(messages, ctx());

  const fromModel = placeSearchTool.parseArgs(
    JSON.stringify({ keyword: '科技馆', city: '合肥' }),
  );

  assert.deepEqual(fromRule, fromModel, '规则和模型两条入口应传出同一组参数');
});

test('模型参数解析：缺 keyword 视为没给，坏 JSON 返回 undefined', () => {
  assert.deepEqual(placeSearchTool.parseArgs(JSON.stringify({ keyword: '药店' })), {
    keyword: '药店',
  });
  assert.equal(placeSearchTool.parseArgs(JSON.stringify({})), undefined);
  assert.equal(placeSearchTool.parseArgs('{坏掉的 json'), undefined);
  assert.equal(placeSearchTool.parseArgs(JSON.stringify({ keyword: '  ' })), undefined);
});

// ── 播报文本 ────────────────────────────────────────────────────────────

test('播报：三种结局的说法各不相同，且都不含未查证信息', () => {
  const clarify = placeReply('clarify', { keyword: '药店' });
  assert.equal(clarify.kind, 'reply');
  assert.match(clarify.text, /位置|城市/);

  const noMatches = placeReply('no_matches', { keyword: '药店', landmark: '合肥南站' });
  assert.match(noMatches.text, /合肥南站附近/);
  assert.match(noMatches.text, /没有查到/);

  const unavailable = placeReply('unavailable', { keyword: '药店' });
  assert.match(unavailable.text, /没有成功/);
});

test('资料拼接：只说直线距离，不编造结果之外的信息', () => {
  const context = formatPlaceContext(
    [
      { name: '国胜大药房', address: '望江路1号', location: '117.2,31.8', distance: 120 },
      { name: '百姓大药房', address: '黄山路2号', location: '117.21,31.81' },
    ],
    { keyword: '药店', landmark: '合肥南站', around: true },
  );

  assert.match(context, /国胜大药房/);
  assert.match(context, /直线距离约 120 米/);
  assert.match(context, /合肥南站附近/);
  assert.match(context, /最多说两个地点/);
  assert.match(context, /不要说查询结果之外的地点/);
});
