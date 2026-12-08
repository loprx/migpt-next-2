import assert from 'node:assert/strict';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';

const { OpenAI, withLocationQuery, needsLocationContext } = OpenAIModule;

/** 一份最小的必应结果页，够 parseBingHtml 抽出 1 条命中 */
const kFakeBingHtml = `
<div class="b_algo">
  <h2><a href="https://example.com/a">重庆今天天气</a></h2>
  <p>晴，15~18℃，南风1级。</p>
</div>`;

function useFakeClient({ location = '重庆' } = {}) {
  const calls = { chat: [], fetch: [] };

  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy: 'rule',
      provider: 'local',
      location,
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
      localSearch: { limit: 5, timeout: 5000, maxSnippetLength: 300 },
      exa: {},
    },
    extra: { requestOptions: {} },
  };

  OpenAI._client = {
    responses: {
      async create() {
        throw new Error('不该走到 responses');
      },
    },
    chat: {
      completions: {
        async create(params) {
          calls.chat.push(params);
          return { choices: [{ message: { content: '今天晴' } }] };
        },
      },
    },
  };

  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.fetch.push(String(url));
    return new Response(kFakeBingHtml, { status: 200 });
  };

  return { calls, restore: () => (globalThis.fetch = original) };
}

test('本地型问题会补上默认地区', () => {
  assert.equal(withLocationQuery('今天天气怎么样', '重庆'), '重庆 今天天气怎么样');
  assert.equal(withLocationQuery('明天限行吗', '重庆'), '重庆 明天限行吗');
  assert.equal(withLocationQuery('附近有什么好吃的', '重庆'), '重庆 附近有什么好吃的');
});

test('句子里没有天气名词、但实际在问天气的问法也补地区', () => {
  // 「带伞」「风大」这类问法不含「天气」二字，靠词表枚举不完，
  // 但常见说法要兜住：命中不了就搜回随机某个城市的结果。
  assert.equal(withLocationQuery('明天要带伞吗', '重庆'), '重庆 明天要带伞吗');
  assert.equal(withLocationQuery('今天风大吗', '重庆'), '重庆 今天风大吗');
  assert.equal(withLocationQuery('明天冷吗', '重庆'), '重庆 明天冷吗');
});

test('查询里已经有地名时不重复补', () => {
  // 补了会变成「重庆 上海天气」，反而搜错地方
  assert.equal(withLocationQuery('上海天气怎么样', '重庆'), '上海天气怎么样');
  assert.equal(withLocationQuery('北京明天限行吗', '重庆'), '北京明天限行吗');
  // 默认地区自己写出来了也不用再补
  assert.equal(withLocationQuery('重庆天气', '重庆'), '重庆天气');
});

test('非本地型问题不补地区', () => {
  // 知识、闲聊、本机操作都不该被塞进地名
  for (const text of ['介绍一下 OpenAI', '讲个笑话', '定个明天六点的闹钟', '1+1 等于几']) {
    assert.equal(withLocationQuery(text, '重庆'), text, text);
    assert.equal(needsLocationContext(text), false, text);
  }
});

test('没配地区时原样返回', () => {
  assert.equal(withLocationQuery('今天天气怎么样', ''), '今天天气怎么样');
  assert.equal(withLocationQuery('今天天气怎么样', undefined), '今天天气怎么样');
});

test('搜索请求里带上了地区', async () => {
  const { calls, restore } = useFakeClient({ location: '重庆' });
  try {
    await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '今天天气怎么样' }], stream: false },
    });

    assert.equal(calls.fetch.length, 1);
    const query = new URL(calls.fetch[0]).searchParams.get('q');
    assert.equal(query, '重庆 今天天气怎么样');
  } finally {
    restore();
  }
});

test('用户已指明地点时不改搜索词', async () => {
  const { calls, restore } = useFakeClient({ location: '重庆' });
  try {
    await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '上海天气怎么样' }], stream: false },
    });

    assert.equal(calls.fetch.length, 1);
    const query = new URL(calls.fetch[0]).searchParams.get('q');
    assert.equal(query, '上海天气怎么样');
  } finally {
    restore();
  }
});
