import assert from 'node:assert/strict';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import { clearAdcodeCache } from '../packages/openai/dist/tools/weather-search.js';

const { OpenAI } = Root;

/**
 * 天气工具的分发集成：天气问法必须走天气数据源，不能落到通用搜索。
 *
 * 断言的全是**调用次数**与**工具名**：说「没走通用搜索」只有请求记录能证明，
 * 日志里的时间、温度都不算证据。
 */

const kAmapConfig = {
  enabled: true,
  apiKey: 'test-key',
  deviceLocation: '117.20,31.80',
  endpoint: 'https://restapi.amap.com/v5/place',
  geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
  weatherEndpoint: 'https://restapi.amap.com/v3/weather/weatherInfo',
  timeout: 1000,
  maxResults: 2,
  radius: 3000,
  notice: '',
  weatherNotice: '',
};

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

const kLivePayload = {
  status: '1',
  lives: [{ province: '安徽', city: '合肥市', weather: '晴', temperature: '12', humidity: '99' }],
};

const kForecastPayload = {
  status: '1',
  forecasts: [
    {
      city: '合肥市',
      casts: [
        { date: '2026-12-02', week: '3', dayweather: '小雨', nightweather: '晴', daytemp: '18', nighttemp: '9' },
        { date: '2026-12-03', week: '4', dayweather: '晴', nightweather: '阴', daytemp: '18', nighttemp: '10' },
      ],
    },
  ],
};

const kFakeBingHtml = `
<div class="b_algo">
  <h2><a href="https://example.com/a">合肥明天天气</a></h2>
  <p>明天有雨，18~20℃。</p>
</div>`;

const plainAnswer = (content) => ({ choices: [{ message: { content } }] });

/** 模型要求调用某个工具 */
const wantsTool = (name, args = {}) => ({
  choices: [
    {
      message: {
        content: '',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      },
    },
  ],
});

/**
 * 装假客户端与假高德。
 *
 * `calls.amap` 按接口分开统计：地理编码与天气查询走同一个域名，
 * 只有看清路径才知道到底调了谁。
 */
function useFakeClient({ webSearch = {}, amap = kAmapConfig, replies = [plainAnswer('模型回答')] } = {}) {
  const calls = { chat: [], responses: [], amap: [], geocode: [], weather: [], bing: [] };
  let index = 0;

  OpenAI.config = {
    model: 'test-model',
    amap,
    // 本文件只关心搜索与天气；行情默认开着，关掉它免得混进工具清单
    market: { enabled: false },
    webSearch: {
      enabled: false,
      strategy: 'hybrid',
      provider: 'local',
      location: '合肥',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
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
      if (target.includes('weather/weatherInfo')) {
        calls.weather.push(target);
        const payload = target.includes('extensions=all') ? kForecastPayload : kLivePayload;
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      calls.geocode.push(target);
      return new Response(JSON.stringify(kGeocodePayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    calls.bing.push(target);
    return new Response(kFakeBingHtml, { status: 200 });
  };

  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
      Root.resetToolRegistry();
      clearAdcodeCache();
    },
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

/** 注入给模型的那条消息里有没有天气资料 */
function lastPrompt(calls) {
  const messages = calls.chat.at(-1)?.messages ?? [];
  return String(messages.at(-1)?.content ?? '');
}

function weatherParam(url, name) {
  return new URL(url).searchParams.get(name);
}

test('只开高德：问明天天气走天气工具，联网搜索零调用', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('明天天气怎么样'), stream: false },
    });

    assert.equal(calls.weather.length, 1, '应该调了一次天气接口');
    assert.equal(weatherParam(calls.weather[0], 'extensions'), 'all', '问明天用预报');
    assert.equal(weatherParam(calls.weather[0], 'city'), '340100', '天气接口只认 adcode');
    assert.equal(calls.bing.length, 0, '天气命中后不该再搜网页');
    assert.equal(calls.responses.length, 0);
    assert.match(lastPrompt(calls), /2026-12-03/, '预报资料进了提示词');
    assert.match(lastPrompt(calls), /18\/10℃/);
  } finally {
    restore();
  }
});

test('问当下天气用实况接口', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('现在天气怎么样'), stream: false },
    });

    assert.equal(calls.weather.length, 1);
    assert.equal(weatherParam(calls.weather[0], 'extensions'), 'base', '问当下用实况');
    assert.match(lastPrompt(calls), /12℃/);
    assert.equal(calls.bing.length, 0);
  } finally {
    restore();
  }
});

test('两个开关都开：天气问法不被通用搜索吃掉', async () => {
  const { calls, restore } = useFakeClient({ webSearch: { enabled: true, strategy: 'hybrid' } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('合肥明天天气怎么样'), stream: false },
    });

    assert.equal(calls.weather.length, 1, '规则层应命中天气工具');
    assert.equal(calls.bing.length, 0, '排在 web_search 前面，所以不会被它抢走');
  } finally {
    restore();
  }
});

test('同一城市的重复问法只编码一次（进程内缓存）', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({ createParams: { messages: userSays('明天天气怎么样'), stream: false } });
    await OpenAI.chat({ createParams: { messages: userSays('后天天气怎么样'), stream: false } });

    assert.equal(calls.weather.length, 2, '两次都真的查了天气');
    assert.equal(calls.geocode.length, 1, '城市名到 adcode 只该编码一次');
  } finally {
    restore();
  }
});

test('模型主动选天气工具时也按 scope 走对接口', async () => {
  const { calls, restore } = useFakeClient({
    webSearch: { enabled: false, strategy: 'tools' },
    replies: [wantsTool('search_weather', { city: '合肥', scope: 'forecast', day: 1 }), plainAnswer('明天晴')],
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('过一天冷不冷'), stream: false },
    });

    assert.equal(calls.weather.length, 1);
    assert.equal(weatherParam(calls.weather[0], 'extensions'), 'all');
    assert.equal(calls.bing.length, 0);
    assert.equal(answer, '明天晴');
  } finally {
    restore();
  }
});

test('天气工具挂给模型时函数名是 search_weather', async () => {
  const { calls, restore } = useFakeClient({
    webSearch: { enabled: true, strategy: 'tools' },
    replies: [plainAnswer('模型回答')],
  });
  try {
    await OpenAI.chat({ createParams: { messages: userSays('随便聊聊'), stream: false } });

    const offered = (calls.chat[0]?.tools ?? []).map((item) => item.function.name);
    // 行情默认关闭（market.enabled=false），所以这里不出现 search_quote——
    // 挂给模型的是「本次可用」集合，不是完整注册表。
    assert.deepEqual(offered, ['search_places', 'search_route', 'search_weather', 'web_search']);
  } finally {
    restore();
  }
});
