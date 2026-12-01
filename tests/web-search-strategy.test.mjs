import assert from 'node:assert/strict';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';

const { OpenAI } = OpenAIModule;

/** 一份最小的必应结果页，够 parseBingHtml 抽出 1 条命中 */
const kFakeBingHtml = `
<div class="b_algo">
  <h2><a href="https://example.com/a">北京今天天气</a></h2>
  <p>晴，-2~8℃，西北风3级。</p>
</div>`;

/**
 * 桩：可排队返回不同回答。
 *
 * 第二轮的「收集型」调用会拿走队列里的下一项，用来区分「模型要求搜索」和
 * 「模型直接回答」两种路径。
 */
function useFakeClient(queue, { strategy = 'hybrid' } = {}) {
  const calls = { chat: [], fetch: [] };
  let index = 0;

  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy,
      provider: 'local',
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
          const next = queue[Math.min(index, queue.length - 1)];
          index += 1;
          return next;
        },
      },
    },
  };

  return calls;
}

/** 包一层 fetch 桩，只接管必应抓取 */
function stubFetch(calls) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.fetch.push(String(url));
    return new Response(kFakeBingHtml, { status: 200 });
  };
  return () => {
    globalThis.fetch = original;
  };
}

const plainAnswer = (content) => ({ choices: [{ message: { content } }] });
const wantsSearch = (query) => ({
  choices: [
    {
      message: {
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'web_search', arguments: JSON.stringify({ query }) },
          },
        ],
      },
    },
  ],
});

test('rule 模式：命中关键词就搜索，只跑一次模型', async () => {
  const calls = useFakeClient([plainAnswer('今天晴')], { strategy: 'rule' });
  const restore = stubFetch(calls);
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '今天天气怎么样' }], stream: false },
    });

    assert.equal(answer, '今天晴');
    assert.equal(calls.fetch.length, 1, '应该抓了一次搜索');
    assert.equal(calls.chat.length, 1, '规则命中后不该再多问模型一次');
    const injected = calls.chat[0].messages.at(-1).content;
    assert.match(injected, /联网检索到的参考资料/);
    assert.equal(calls.chat[0].tools, undefined, '规则路径不该挂工具');
  } finally {
    restore();
  }
});

test('rule 模式：没命中就完全不搜索', async () => {
  const calls = useFakeClient([plainAnswer('一个笑话')], { strategy: 'rule' });
  const restore = stubFetch(calls);
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '讲个笑话' }], stream: false },
    });

    assert.equal(answer, '一个笑话');
    assert.equal(calls.fetch.length, 0, 'rule 模式不该兜底去问模型');
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.chat[0].tools, undefined);
  } finally {
    restore();
  }
});

test('tools 模式：关键词不参与，由模型决定不搜索', async () => {
  const calls = useFakeClient([plainAnswer('今天晴，不用查')], { strategy: 'tools' });
  const restore = stubFetch(calls);
  try {
    // 「今天天气怎么样」在 hybrid 下会命中规则，tools 模式必须交给模型
    const answer = await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '今天天气怎么样' }], stream: false },
    });

    assert.equal(answer, '今天晴，不用查');
    assert.equal(calls.fetch.length, 0, '模型没要求搜索就不该抓');
    assert.equal(calls.chat.length, 1, '模型直接回答时不该有第二次调用');
    assert.ok(calls.chat[0].tools, 'tools 模式要挂上工具');
  } finally {
    restore();
  }
});

test('hybrid 模式：规则没命中时，模型要求搜索则注入后回答', async () => {
  const calls = useFakeClient([wantsSearch('好看的电影'), plainAnswer('这是搜索结果里的推荐')]);
  const restore = stubFetch(calls);
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '最近有啥好看的' }], stream: false },
    });

    assert.equal(answer, '这是搜索结果里的推荐');
    assert.equal(calls.chat.length, 2, '第一轮判定 + 第二轮带资料回答');
    assert.ok(calls.chat[0].tools, '第一轮要挂工具给模型判断');
    assert.equal(calls.fetch.length, 1);
    assert.match(calls.chat[1].messages.at(-1).content, /联网检索到的参考资料/);
  } finally {
    restore();
  }
});

test('hybrid 模式：规则没命中且模型不搜索，直接返回第一轮回答', async () => {
  const calls = useFakeClient([plainAnswer('这是一个笑话')]);
  const restore = stubFetch(calls);
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '讲个笑话' }], stream: false },
    });

    assert.equal(answer, '这是一个笑话');
    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.chat.length, 1, '不搜索就不该有第二次调用');
  } finally {
    restore();
  }
});

test('模型判定失败时安静回落到普通回答，不谎报联网不可用', async () => {
  const calls = useFakeClient([plainAnswer('普通回答')]);
  // 第一轮判定直接抛错（比如服务商不支持工具调用）
  OpenAI._client.chat.completions.create = async (params) => {
    calls.chat.push(params);
    if (calls.chat.length === 1) throw new Error('tools not supported');
    return plainAnswer('普通回答');
  };
  const restore = stubFetch(calls);
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '讲个笑话' }], stream: false },
    });

    assert.equal(answer, '普通回答');
    assert.doesNotMatch(answer, /可能不是最新/, '判定失败不代表联网不可用，不该加提示');
  } finally {
    restore();
  }
});
