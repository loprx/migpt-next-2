import assert from 'node:assert/strict';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';

const { OpenAI } = Root;

/**
 * 地点工具的分发集成：两个开关互不影响，且工具命中时不该再走通用搜索。
 *
 * 这里断言的都是「调用次数」——高德请求、必应抓取、模型补全各自几次。
 * 说「没走通用搜索」只有请求记录能证明，日志不算。
 */

const kAmapConfig = {
  enabled: true,
  apiKey: 'test-key',
  deviceLocation: '117.20,31.80',
  endpoint: 'https://restapi.amap.com/v5/place',
  geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
  timeout: 1000,
  maxResults: 2,
  radius: 3000,
  notice: '我查一下地图',
};

const kPoisPayload = {
  status: '1',
  count: '1',
  pois: [{ name: '国胜大药房', address: '望江路1号', location: '117.20,31.80', distance: '120' }],
};

const kGeocodePayload = {
  status: '1',
  geocodes: [{ formatted_address: '安徽省合肥市合肥南站', location: '117.23,31.82' }],
};

const kFakeBingHtml = `
<div class="b_algo">
  <h2><a href="https://example.com/a">合肥今天天气</a></h2>
  <p>晴，15~18℃。</p>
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
 * `calls.fetch` 里按主机名分开统计：高德和必应走的是同一个 `fetch`，
 * 只有看清 URL 才知道到底调了谁。
 */
function useFakeClient({
  webSearch = {},
  amap = kAmapConfig,
  replies = [plainAnswer('模型回答')],
  amapPayload = kPoisPayload,
} = {}) {
  const calls = { chat: [], responses: [], amap: [], bing: [], prompts: [] };
  let index = 0;

  OpenAI.config = {
    model: 'test-model',
    amap,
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
      // 地理编码要返回坐标，周边和城市搜索返回地点列表
      const payload = target.includes('geocode') ? kGeocodePayload : amapPayload;
      return new Response(JSON.stringify(payload), {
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
    },
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

/** 注入给模型的那条消息里有没有地点资料 */
function lastPrompt(calls) {
  const messages = calls.chat.at(-1)?.messages ?? [];
  return String(messages.at(-1)?.content ?? '');
}

// ── 2.1 拆分闸门：关掉联网搜索仍能执行地点工具 ───────────────────────────

test('只开高德：关掉联网搜索，地点查询照常执行且不抓必应', async () => {
  const { calls, restore } = useFakeClient();
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: false },
    });

    assert.equal(calls.amap.length, 1, '应该调了一次高德');
    // 查询串在 URL 里是编码过的，解码后再比对关键词和城市
    const cityUrl = new URL(calls.amap[0]);
    assert.equal(cityUrl.searchParams.get('keywords'), '科技馆');
    assert.equal(cityUrl.searchParams.get('region'), '合肥');
    assert.equal(calls.bing.length, 0, '联网搜索已关闭，不该抓任何网页');
    assert.equal(calls.responses.length, 0);
    assert.equal(calls.chat.length, 1, '注入资料后再问一次模型');
    assert.match(lastPrompt(calls), /科技馆/, '地点资料进了提示词');
    assert.equal(answer, '模型回答');
  } finally {
    restore();
  }
});

test('只开高德 + responses 供应商：模型仍要能选到地点工具', async () => {
  // 没有 web_search 可依赖时，不能因为 provider=responses 就不给模型挂工具
  const { calls, restore } = useFakeClient({
    webSearch: { enabled: false, provider: 'responses', strategy: 'tools' },
  });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: false },
    });

    assert.equal(calls.responses.length, 0, '不该走供应商搜索');
    const offered = (calls.chat[0]?.tools ?? []).map((item) => item.function.name);
    // 只开高德时，地点、路线、天气三个工具都挂在同一个 amap 开关下，一起交给模型
    assert.deepEqual(
      offered,
      ['search_places', 'search_route', 'search_weather'],
      '模型看到的是高德的三个工具',
    );
  } finally {
    restore();
  }
});

test('两个开关都开：地点问法优先，通用搜索零调用', async () => {
  const { calls, restore } = useFakeClient({ webSearch: { enabled: true } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('帮我搜一下合肥南站附近的药店'), stream: false },
    });

    assert.equal(calls.amap.length, 2, '一次地理编码 + 一次周边搜索');
    assert.equal(calls.bing.length, 0, '地点查询命中后不该再搜网页');
  } finally {
    restore();
  }
});

test('两个开关都开：非地点问题仍然走通用搜索', async () => {
  const { calls, restore } = useFakeClient({ webSearch: { enabled: true, strategy: 'rule' } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('今天黄金价格多少'), stream: false },
    });

    assert.equal(calls.amap.length, 0, '不是地点查询，不该调高德');
    assert.equal(calls.bing.length, 1, '原有联网搜索照常');
  } finally {
    restore();
  }
});

test('两个开关都关：地点问法走普通回答，一次外部请求都没有', async () => {
  const { calls, restore } = useFakeClient({ amap: { enabled: false, apiKey: '' } });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: false },
    });

    assert.equal(calls.amap.length, 0);
    assert.equal(calls.bing.length, 0);
    assert.equal(calls.chat.length, 1);
    assert.equal(answer, '模型回答');
  } finally {
    restore();
  }
});

// ── 2.2 三种结局：直接答复短路，不再请求补全 ─────────────────────────────

test('缺位置：直接播报追问，最终补全次数为零', async () => {
  const { calls, restore } = useFakeClient({
    amap: { ...kAmapConfig, deviceLocation: '' },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('附近最近的药店在哪'), stream: false },
    });

    assert.equal(calls.amap.length, 0, '没有中心点就不该发请求');
    assert.equal(calls.chat.length, 0, '追问是最终答复，不能再问一次模型');
    assert.match(answer, /位置|城市|小区/);
    assert.doesNotMatch(answer, /国胜大药房/, '不能出现没查过的店名');
  } finally {
    restore();
  }
});

test('地图服务失败：说明这次没查成，不交给模型编', async () => {
  const { calls, restore } = useFakeClient({
    amapPayload: { status: '0', info: 'INVALID_USER_KEY', infocode: '10001' },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: false },
    });

    assert.equal(calls.chat.length, 0, '失败也是最终答复');
    assert.match(answer, /没有成功|失败|稍后/);
    assert.doesNotMatch(answer, /科技馆.*路/, '不能出现编造的地点');
  } finally {
    restore();
  }
});

test('查无结果：说清楚没找到，不让模型补店名', async () => {
  const { calls, restore } = useFakeClient({ amapPayload: { status: '1', pois: [] } });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: false },
    });

    assert.equal(calls.chat.length, 0);
    assert.match(answer, /没有查到/);
  } finally {
    restore();
  }
});

test('auto 策略：地点问法交给高德，而不是强制搜一遍网页', async () => {
  const { calls, restore } = useFakeClient({ webSearch: { enabled: true, strategy: 'auto' } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('附近最近的药店在哪'), stream: false },
    });

    assert.equal(calls.amap.length, 1, '周边查询用音箱坐标');
    assert.equal(calls.bing.length, 0, 'auto 不该在地点问法上强推搜索');
  } finally {
    restore();
  }
});

test('auto 策略：非地点问法沿用原来的强制搜索', async () => {
  const { calls, restore } = useFakeClient({ webSearch: { enabled: true, strategy: 'auto' } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('今天黄金价格多少'), stream: false },
    });

    assert.equal(calls.amap.length, 0);
    assert.equal(calls.bing.length, 1, 'auto 的语义没变');
  } finally {
    restore();
  }
});

test('流式问答：工具挂给模型，模型不点名就不调高德', async () => {
  async function* streamChunks() {
    yield { choices: [{ delta: { content: '流式' } }] };
    yield { choices: [{ delta: { content: '回答' } }] };
  }

  const { calls, restore } = useFakeClient({ replies: [streamChunks()] });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: true },
    });

    assert.equal(answer, '流式回答');
    assert.equal(calls.amap.length, 0, '模型没点名，不该调高德');
    // 流式同样把工具交给模型：语音链路全靠这条，规则层不再是唯一出口
    const offered = (calls.chat[0]?.tools ?? []).map((item) => item.function.name);
    assert.ok(offered.includes('search_places'), '流式请求也要挂地点工具');
    assert.equal(calls.chat.length, 1, '同轮判定，不额外多一轮');
  } finally {
    restore();
  }
});

// ── 4.1 提示语按工具区分 ─────────────────────────────────────────────────

test('提示语带着工具名，播报方能区分「搜索」和「查地图」', async () => {
  const seen = [];
  const { restore } = useFakeClient();
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('合肥有哪些科技馆'), stream: false },
      onSearchStart: (text, tool) => seen.push([text, tool]),
    });
    assert.deepEqual(seen, [['科技馆', 'search_places']]);
  } finally {
    restore();
  }
});

test('原有联网搜索的提示语仍带 web_search', async () => {
  const seen = [];
  const { restore } = useFakeClient({
    webSearch: { enabled: true, strategy: 'rule' },
    amap: { enabled: false, apiKey: '' },
  });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('今天黄金价格多少'), stream: false },
      onSearchStart: (text, tool) => seen.push([text, tool]),
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0][1], 'web_search');
  } finally {
    restore();
  }
});

// ── 2.2 模型入口：三种结局与规则入口一致 ─────────────────────────────────

test('模型选了地点工具：拿到资料后注入提示词，搜索零调用', async () => {
  const { calls, restore } = useFakeClient({
    webSearch: { enabled: true, strategy: 'tools' },
    replies: [wantsTool('search_places', { keyword: '科技馆', city: '合肥' }), plainAnswer('模型回答')],
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('随便问点啥'), stream: false },
    });

    assert.equal(calls.amap.length, 1, '按模型给的参数查了一次高德');
    assert.equal(new URL(calls.amap[0]).searchParams.get('keywords'), '科技馆');
    assert.equal(calls.bing.length, 0, '地点工具生效时通用搜索零调用');
    assert.match(lastPrompt(calls), /科技馆/, '资料进了第二次调用的提示词');
    assert.equal(answer, '模型回答');
  } finally {
    restore();
  }
});

test('模型选了地点工具但缺位置：直接播报追问，不再补全', async () => {
  const { calls, restore } = useFakeClient({
    amap: { ...kAmapConfig, deviceLocation: '' },
    webSearch: { enabled: true, strategy: 'tools' },
    replies: [wantsTool('search_places', { keyword: '药店', nearby: true })],
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('随便问点啥'), stream: false },
    });

    assert.equal(calls.amap.length, 0, '没有中心点就不发请求');
    assert.equal(calls.chat.length, 1, '只有那轮工具探测，没有最终补全');
    assert.match(answer, /位置|城市|小区/);
    assert.equal(calls.bing.length, 0);
  } finally {
    restore();
  }
});

test('模型选了地点工具但没有匹配：直接说没找到，不用首轮回答', async () => {
  const { calls, restore } = useFakeClient({
    amapPayload: { status: '1', pois: [] },
    webSearch: { enabled: true, strategy: 'tools' },
    // 首轮回答里故意写了一个店名：绝不能被当成结果播出去
    replies: [wantsTool('search_places', { keyword: '科技馆', city: '合肥' }), plainAnswer('附近有科技馆')],
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('随便问点啥'), stream: false },
    });

    assert.equal(calls.chat.length, 1, '查无结果就是最终答复');
    assert.match(answer, /没有查到/);
    assert.doesNotMatch(answer, /附近有科技馆/, '不能用首轮那句可能编造的话');
  } finally {
    restore();
  }
});
