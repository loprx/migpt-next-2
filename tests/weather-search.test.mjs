import assert from 'node:assert/strict';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';
import * as PlaceModule from '../packages/openai/dist/tools/place-search.js';
import * as WeatherModule from '../packages/openai/dist/tools/weather-search.js';
import { kDefaultOpenAIConfig } from '../packages/openai/dist/config.js';
import { loadAppSettings } from '../packages/server/dist/config.js';

const { getAgentTools, resetToolRegistry } = OpenAIModule;
const { parseAmapGeocode, parseAmapRegeo } = PlaceModule;
const {
  adcodeCacheSize,
  clearAdcodeCache,
  createWeatherSearchTool,
  dayOffsetOf,
  detectWeatherQuery,
  findWeatherCity,
  formatWeatherForecastContext,
  formatWeatherLiveContext,
  parseWeatherForecast,
  parseWeatherLive,
  resolveAdcode,
  weatherSearchTool,
} = WeatherModule;

/**
 * 天气查询：解析、判定、地区解析、降级和 extensions 选择。
 *
 * 全部用假的 fetch，不连外网。断言重点是三件事：
 * 1. 实况与预报各按自己的结构解析，字段不串（问当下不能用预报顶，反之亦然）；
 * 2. 地区解析顺序与缓存行为（只缓存成功，失败不缓存）；
 * 3. 三类降级都直接给出「查不了」，绝不让模型编气温。
 */

const kConfig = {
  enabled: true,
  apiKey: 'test-key',
  deviceLocation: '117.20,31.80',
  endpoint: 'https://restapi.amap.com/v5/place',
  geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
  regeoEndpoint: 'https://restapi.amap.com/v3/geocode/regeo',
  weatherEndpoint: 'https://restapi.amap.com/v3/weather/weatherInfo',
  timeout: 1000,
  maxResults: 2,
  radius: 3000,
  notice: '',
  weatherNotice: '',
};

function ctx(overrides = {}) {
  return { amap: kConfig, location: '合肥', ...overrides };
}

/** 按 URL 片段分发响应，并记录每次请求的地址 */
function stubFetch(routes, { throws } = {}) {
  const urls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const text = String(url);
    urls.push(text);
    if (throws) throw throws;
    const route = Object.entries(routes).find(([fragment]) => text.includes(fragment));
    if (!route) throw new Error(`未准备的请求：${text}`);
    const [fragment, payload] = route;
    const status = typeof payload === 'object' && payload?.__status ? payload.__status : 200;
    const body = payload?.__status ? payload.body : payload;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { urls, restore: () => (globalThis.fetch = original) };
}

/** 实测响应：地理编码同时给出 adcode 与 citycode */
const kGeocodePayload = {
  status: '1',
  geocodes: [
    {
      formatted_address: '安徽省合肥市蜀山区',
      location: '117.23,31.82',
      city: '合肥市',
      citycode: '0551',
      adcode: '340100',
    },
  ],
};

/** 实测响应：实况（extensions=base） */
const kLivePayload = {
  status: '1',
  lives: [
    {
      province: '安徽',
      city: '合肥市',
      adcode: '340100',
      weather: '晴',
      temperature: '12',
      winddirection: '西南',
      windpower: '≤3',
      humidity: '99',
      reporttime: '2026-12-02 21:00:00',
    },
  ],
};

/** 实测响应：预报（extensions=all），覆盖两天 */
const kForecastPayload = {
  status: '1',
  forecasts: [
    {
      city: '合肥市',
      adcode: '340100',
      casts: [
        {
          date: '2026-12-02',
          week: '3',
          dayweather: '小雨',
          nightweather: '晴',
          daytemp: '18',
          nighttemp: '9',
          daywind: '东',
          daypower: '≤3',
          nightwind: '东',
          nightpower: '≤3',
        },
        {
          date: '2026-12-03',
          week: '4',
          dayweather: '晴',
          nightweather: '阴',
          daytemp: '18',
          nighttemp: '10',
        },
      ],
    },
  ],
};

function weatherParam(url, name) {
  return new URL(url).searchParams.get(name);
}

// ── 3.1 adcode 解析 ────────────────────────────────────────────────────────

test('地理编码同时给出 adcode 与 citycode，互不覆盖', () => {
  const [hit] = parseAmapGeocode(kGeocodePayload);
  assert.equal(hit.adcode, '340100', '天气接口只认 adcode');
  assert.equal(hit.citycode, '0551', '路线规划只认 citycode');
});

test('逆地理编码也带 adcode，天气能直接按音箱坐标查', () => {
  const city = parseAmapRegeo({
    status: '1',
    regeocode: { addressComponent: { city: '合肥市', citycode: '0551', adcode: '340100' } },
  });
  assert.deepEqual(city, { city: '合肥市', citycode: '0551', adcode: '340100' });
});

// ── 3.2 配置默认值 ─────────────────────────────────────────────────────────

test('默认配置有天气接口地址，提示语默认空串（默认不播）', () => {
  const amap = kDefaultOpenAIConfig.amap;
  assert.equal(amap.weatherEndpoint, 'https://restapi.amap.com/v3/weather/weatherInfo');
  assert.equal(amap.weatherNotice, '', 'D7：默认静默，播报会让早晨连问天气很烦');
});

test('服务端配置：天气提示语默认空串，可用环境变量打开', () => {
  const cleared = ['AMAP_WEATHER_NOTICE', 'AMAP_ENABLED', 'AMAP_API_KEY'];
  const saved = new Map(cleared.map((name) => [name, process.env[name]]));
  try {
    for (const name of cleared) delete process.env[name];
    assert.equal(loadAppSettings().openai.amap.weatherNotice, '');

    process.env.AMAP_WEATHER_NOTICE = '我查一下天气';
    assert.equal(loadAppSettings().openai.amap.weatherNotice, '我查一下天气');
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

// ── 3.3 实况与预报解析 ─────────────────────────────────────────────────────

test('实况解析：天气现象、气温、风向风力和湿度都取到', () => {
  assert.deepEqual(parseWeatherLive(kLivePayload), {
    province: '安徽',
    city: '合肥市',
    weather: '晴',
    temperature: '12',
    windDirection: '西南',
    windPower: '≤3',
    humidity: '99',
    reportTime: '2026-12-02 21:00:00',
  });
});

test('实况缺天气现象或气温时视为没有数据', () => {
  assert.equal(parseWeatherLive({ status: '1', lives: [{ weather: '晴' }] }), undefined);
  assert.equal(parseWeatherLive({ status: '1', lives: [{ temperature: '12' }] }), undefined);
  assert.equal(parseWeatherLive({ status: '1', lives: [] }), undefined);
});

test('预报解析：逐日映射日期、星期、白天/夜间天气与最高最低气温', () => {
  const casts = parseWeatherForecast(kForecastPayload);
  assert.equal(casts.length, 2);
  assert.deepEqual(casts[0], {
    date: '2026-12-02',
    week: '3',
    dayWeather: '小雨',
    nightWeather: '晴',
    dayTemp: '18',
    nightTemp: '9',
    dayWind: '东',
    dayPower: '≤3',
    nightWind: '东',
    nightPower: '≤3',
  });
  assert.equal(casts[1].date, '2026-12-03');
  assert.equal(casts[1].nightWeather, '阴');
});

test('数据源报错时解析抛错，不被当成「没有数据」', () => {
  assert.throws(
    () => parseWeatherLive({ status: '0', info: 'INVALID_PARAMS', infocode: '10001' }),
    /INVALID_PARAMS（10001）/,
  );
  assert.throws(
    () => parseWeatherForecast({ status: '0', info: 'INVALID_PARAMS', infocode: '10001' }),
    /INVALID_PARAMS（10001）/,
  );
});

test('上下文只包含数据源给出的数值，不补编预报', () => {
  const live = formatWeatherLiveContext(parseWeatherLive(kLivePayload), '合肥');
  assert.match(live, /晴/);
  assert.match(live, /12℃/);
  assert.match(live, /西南/);
  assert.match(live, /湿度 99%/);

  const forecast = formatWeatherForecastContext(parseWeatherForecast(kForecastPayload), {
    region: '合肥',
    dayOffset: 1,
  });
  assert.match(forecast, /要问的那天：2026-12-03/);
  assert.match(forecast, /18\/10℃/);
});

// ── 严格按「问的是哪一天」取预报项 ────────────────────────────────────────

test('预报超出数据源范围时说明只查到哪几天，不给那天的数值', () => {
  const text = formatWeatherForecastContext(parseWeatherForecast(kForecastPayload), {
    region: '合肥',
    dayOffset: 5,
  });
  assert.match(text, /只给到 2 天/, '要明确说清范围');
  assert.match(text, /不要给出那天的天气或气温/);
  assert.equal(/要问的那天/.test(text), false);
});

// ── 3.4 地区解析与缓存 ────────────────────────────────────────────────────

test('城市名解析成 adcode，并缓存成功结果', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({ 'geocode/geo': kGeocodePayload });
  try {
    assert.equal(await resolveAdcode('合肥', kConfig), '340100');
    assert.equal(await resolveAdcode('合肥', kConfig), '340100');
    assert.equal(urls.length, 1, '同一城市第二次查询不该再付一次编码往返');
    assert.equal(adcodeCacheSize(), 1);
  } finally {
    restore();
    clearAdcodeCache();
  }
});

test('编码失败不进缓存，下一次仍然真的去查', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({ 'geocode/geo': { status: '1', geocodes: [] } });
  try {
    assert.equal(await resolveAdcode('某小区', kConfig), undefined);
    assert.equal(adcodeCacheSize(), 0, '失败不缓存：偶发错误不能变成长期错误');
    assert.equal(await resolveAdcode('某小区', kConfig), undefined);
    assert.equal(urls.length, 2);
  } finally {
    restore();
    clearAdcodeCache();
  }
});

test('用户说的城市优先于配置地区', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({
    'geocode/geo': {
      status: '1',
      geocodes: [{ formatted_address: '北京市', location: '116.40,39.90', adcode: '110000' }],
    },
    'weather/weatherInfo': kForecastPayload,
  });
  try {
    const outcome = await weatherSearchTool.run(
      { city: '北京', scope: 'forecast', day: 1 },
      ctx({ location: '合肥' }),
    );
    assert.equal(outcome.summary.region, '北京', '答案不该混入合肥的数据');
    assert.equal(weatherParam(urls.at(-1), 'city'), '110000');
  } finally {
    restore();
    clearAdcodeCache();
  }
});

test('没说城市时用配置地区，无需反问', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({
    'geocode/geo': kGeocodePayload,
    'weather/weatherInfo': kForecastPayload,
  });
  try {
    const outcome = await weatherSearchTool.run({ scope: 'forecast', day: 0 }, ctx());
    assert.equal(outcome.summary.region, '合肥');
    assert.match(outcome.context, /2026-12-02/);
    assert.equal(urls.filter((url) => url.includes('geocode/geo')).length, 1);
  } finally {
    restore();
    clearAdcodeCache();
  }
});

test('没有配置地区时用音箱坐标反查城市', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({
    'geocode/regeo': {
      status: '1',
      regeocode: { addressComponent: { city: '合肥市', citycode: '0551', adcode: '340100' } },
    },
    'weather/weatherInfo': kLivePayload,
  });
  try {
    const outcome = await weatherSearchTool.run({ scope: 'live' }, ctx({ location: '' }));
    assert.equal(outcome.summary.region, '合肥市');
    assert.equal(weatherParam(urls.at(-1), 'city'), '340100');
  } finally {
    restore();
    clearAdcodeCache();
  }
});

// ── D6：按问法选 extensions ────────────────────────────────────────────────

test('问当下用 extensions=base，问某一天用 extensions=all', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({
    'geocode/geo': kGeocodePayload,
    'weather/weatherInfo': kLivePayload,
  });
  try {
    await weatherSearchTool.run({ scope: 'live' }, ctx());
    assert.equal(weatherParam(urls.at(-1), 'extensions'), 'base');
    assert.equal(weatherParam(urls.at(-1), 'city'), '340100', '天气接口只认 adcode');
  } finally {
    restore();
    clearAdcodeCache();
  }

  const forecast = stubFetch({
    'geocode/geo': kGeocodePayload,
    'weather/weatherInfo': kForecastPayload,
  });
  try {
    await weatherSearchTool.run({ scope: 'forecast', day: 1 }, ctx());
    assert.equal(weatherParam(forecast.urls.at(-1), 'extensions'), 'all');
  } finally {
    forecast.restore();
    clearAdcodeCache();
  }
});

// ── 3.5 工具契约 ───────────────────────────────────────────────────────────

test('可用性：amap 开关与 Key 缺一不可', () => {
  assert.equal(weatherSearchTool.enabled(ctx()), true);
  assert.equal(weatherSearchTool.enabled(ctx({ amap: { ...kConfig, enabled: false } })), false);
  assert.equal(weatherSearchTool.enabled(ctx({ amap: { ...kConfig, apiKey: '' } })), false);
  assert.equal(weatherSearchTool.enabled({ location: '合肥' }), false, '没配 amap 就是不可用');
});

test('规则层：实况与预报问法都命中，并取出城市与天数', () => {
  const now = new Date('2026-12-02T21:03:00+08:00');

  const live = detectWeatherQuery('现在天气怎么样', now);
  assert.equal(live.scope, 'live');

  const forecast = detectWeatherQuery('明天天气怎么样', now);
  assert.equal(forecast.scope, 'forecast');
  assert.equal(forecast.dayOffset, 1);

  const named = detectWeatherQuery('北京明天天气', now);
  assert.equal(named.city, '北京');
  assert.equal(named.dayOffset, 1);

  assert.equal(detectWeatherQuery('合肥有哪些科技馆', now), undefined, '地点问法不该进天气');
});

test('城市抽取：只认天气关键词前面那段，疑问词与虚词不算地名', () => {
  assert.equal(findWeatherCity('合肥明天天气'), '合肥');
  assert.equal(findWeatherCity('帮我查一下北京天气预报'), '北京');
  assert.equal(findWeatherCity('明天天气怎么样'), undefined, '没说城市就交给配置地区');
  assert.equal(findWeatherCity('哪里天气怎么样'), undefined);
  assert.equal(findWeatherCity('附近天气怎么样'), undefined, '「附近」不是城市名');
});

test('天数换算：「后天」为 2，周几按当前日期取最近的将来', () => {
  // 2026-12-02 是星期三
  const now = new Date('2026-12-02T21:03:00+08:00');
  assert.equal(dayOffsetOf('今天天气', now), 0);
  assert.equal(dayOffsetOf('明天天气', now), 1);
  assert.equal(dayOffsetOf('后天天气', now), 2);
  assert.equal(dayOffsetOf('大后天天气', now), 3);
  assert.equal(dayOffsetOf('周五天气', now), 2, '周三问周五是两天后');
  assert.equal(dayOffsetOf('周三天气', now), 0, '问当天就是今天');
});

test('模型参数解析：scope 默认 live，坏 JSON 返回 undefined', () => {
  assert.deepEqual(weatherSearchTool.parseArgs(JSON.stringify({ city: '合肥' })), {
    city: '合肥',
    scope: 'live',
  });
  assert.deepEqual(weatherSearchTool.parseArgs(JSON.stringify({ scope: 'forecast', day: 2 })), {
    scope: 'forecast',
    day: 2,
  });
  assert.equal(weatherSearchTool.parseArgs('{not json'), undefined);
});

test('工具说明：分清实况与预报，并排除地点/路线/新闻', () => {
  const described = createWeatherSearchTool('合肥');
  assert.equal(described.function.name, 'search_weather');
  assert.match(described.function.description, /scope="live"/);
  assert.match(described.function.description, /scope="forecast"/);
  assert.match(described.function.description, /合肥/, '地区写进工具描述');
  assert.deepEqual(Object.keys(described.function.parameters.properties), ['city', 'scope', 'day']);
  assert.equal(described.function.parameters.required, undefined, '城市可缺省，交给配置地区');
});

test('天气默认不播提示语，配了才播且只播一次', async () => {
  clearAdcodeCache();
  const started = [];
  const once = async (notice) => {
    const stub = stubFetch({
      'geocode/geo': kGeocodePayload,
      'weather/weatherInfo': kLivePayload,
    });
    try {
      await weatherSearchTool.run({ scope: 'live' }, {
        ...ctx({ amap: { ...kConfig, weatherNotice: notice } }),
        onStart: async (text, tool) => started.push(`${tool}:${text}`),
      });
    } finally {
      stub.restore();
      clearAdcodeCache();
    }
  };

  await once('');
  assert.deepEqual(started, [], 'D7：默认静默');

  await once('我查一下天气');
  assert.deepEqual(started, ['search_weather:我查一下天气']);
});

// ── 3.6 三类降级 ───────────────────────────────────────────────────────────

test('降级一：地区和城市都无法确定时追问，数据源零调用', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({});
  try {
    const outcome = await weatherSearchTool.run(
      { scope: 'live' },
      ctx({ location: '', amap: { ...kConfig, deviceLocation: '' } }),
    );
    assert.equal(outcome.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /哪个城市/);
    assert.equal(urls.length, 0, '不猜地区：一次请求都不该发');
  } finally {
    restore();
    clearAdcodeCache();
  }
});

test('降级二：地区解析不出 adcode 时请用户换城市，天气接口零调用', async () => {
  clearAdcodeCache();
  const { urls, restore } = stubFetch({ 'geocode/geo': { status: '1', geocodes: [] } });
  try {
    const outcome = await weatherSearchTool.run({ scope: 'live', city: '某小区' }, ctx());
    assert.equal(outcome.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
    assert.match(outcome.text, /更明确的城市名/);
    assert.equal(urls.filter((url) => url.includes('weather/weatherInfo')).length, 0);
  } finally {
    restore();
    clearAdcodeCache();
  }
});

test('降级三：数据源失败时说明失败，且不含任何气温数值', async () => {
  clearAdcodeCache();
  const { restore } = stubFetch({
    'geocode/geo': kGeocodePayload,
    'weather/weatherInfo': { status: '0', info: 'INVALID_PARAMS', infocode: '10001' },
  });
  try {
    const outcome = await weatherSearchTool.run({ scope: 'live' }, ctx());
    assert.equal(outcome.kind, 'reply');
    assert.equal(outcome.reason, 'unavailable');
    assert.match(outcome.text, /没有成功/);
    assert.equal(/\d+\s*℃/.test(outcome.text), false, '失败时不能出现气温数值');
    assert.equal(/晴|雨|阴/.test(outcome.text), false, '也不该出现天气现象');
  } finally {
    restore();
    clearAdcodeCache();
  }
});

// ── 3.7 注册表 ─────────────────────────────────────────────────────────────

test('注册表：search_weather 登记在 web_search 之前', () => {
  try {
    resetToolRegistry();
    assert.deepEqual(
      getAgentTools().map((tool) => tool.name),
      [
        'search_places',
        'search_route',
        'search_weather',
        'search_quote',
        'home_device',
        'web_search',
      ],
      '天气、行情与设备问答都必须排在通用搜索前面，否则会被 web_search 吃掉',
    );
  } finally {
    resetToolRegistry();
  }
});
