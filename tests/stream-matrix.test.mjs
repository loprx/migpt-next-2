import assert from 'node:assert/strict';
import test from 'node:test';

import { OpenAI } from '../packages/openai/dist/index.js';

/**
 * 覆盖矩阵（tasks 6.2）：搜索策略 `rule` / `hybrid` / `tools` / `auto` / `responses`
 * 与流式/非流式组合，每种都必须有明确结局。
 *
 * 断言只盯「有没有结局」——要么带着工具资料生成出了回答，要么供应商搜索给了
 * 整段文本，绝不能出现「既不调工具、也没有回答」的空洞。各策略的具体语义
 * （何时搜、规则优先级）在 `tool-dispatch` / `place-dispatch` / `web-search-*`
 * 里验，这里只保证没有一种组合掉进无人处理的分支。
 *
 * `provider: responses` 是非流式专属路径（`useResponses` 要求 `!params.stream`）；
 * 流式时它应当落到同轮工具调用分支，而不是跳过搜索又不回答问题。
 */

const userSays = (text) => [{ role: 'user', content: text }];

const kPlain = (content) => ({ choices: [{ message: { content } }] });
const kFakeBing = `<div class="b_algo"><h2><a href="https://e.test/a">天气</a></h2><p>晴。</p></div>`;

function fakeClient({ webSearch = {} } = {}) {
  const calls = { chat: [], responses: [], fetch: [] };
  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'local',
      location: '合肥',
      fallbackNotice: '',
      localSearch: { limit: 3, timeout: 3000, maxSnippetLength: 200 },
      exa: {},
      ...webSearch,
    },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    responses: {
      async create() {
        calls.responses.push(1);
        return { output_text: 'responses 回答', output: [] };
      },
    },
    chat: {
      completions: {
        async create(params) {
          calls.chat.push(params);
          return params.stream
            ? (async function* () {
                yield { choices: [{ delta: { content: '流式回答。' } }] };
              })()
            : kPlain('整段回答');
        },
      },
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.fetch.push(String(url));
    return new Response(kFakeBing, { status: 200 });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

const kStrategies = ['rule', 'hybrid', 'tools', 'auto', 'responses'];

for (const strategy of kStrategies) {
  for (const stream of [false, true]) {
    test(`策略 ${strategy} × ${stream ? '流式' : '非流式'}：一定有回答文本`, async () => {
      const { calls, restore } = fakeClient({ webSearch: { strategy, provider: 'local' } });
      try {
        let streamed = '';
        const answer = await OpenAI.chat({
          createParams: { messages: userSays('今天天气怎么样'), stream },
          onStream: (text) => {
            streamed += text;
          },
        });
        const text = stream ? streamed : answer;
        assert.ok(text && text.length > 0, `${strategy}/${stream}：必须产出回答文本`);
        assert.ok(
          calls.chat.length + calls.responses.length > 0,
          '必须至少请求过一次模型（或供应商搜索）：零调用等于这一轮什么都没播',
        );
      } finally {
        restore();
      }
    });
  }
}

test('provider=responses × 非流式：走供应商搜索，不额外问模型', async () => {
  const { calls, restore } = fakeClient({ webSearch: { strategy: 'rule', provider: 'responses' } });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });
    assert.equal(answer, 'responses 回答');
    assert.equal(calls.responses.length, 1, '供应商搜索路径必须被走到');
    assert.equal(calls.chat.length, 0, 'responses 自带搜索，不需要再问一次模型');
  } finally {
    restore();
  }
});

test('provider=responses × 流式：落到同轮工具分支，仍有回答', async () => {
  const { calls, restore } = fakeClient({ webSearch: { strategy: 'rule', provider: 'responses' } });
  try {
    let streamed = '';
    await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: true },
      onStream: (text) => {
        streamed += text;
      },
    });
    assert.ok(streamed.length > 0, '流式不能因为供应商搜索不支持边生成边播就没有回答');
    assert.equal(calls.responses.length, 0, '流式不走 Responses API（它只回整段文本）');
  } finally {
    restore();
  }
});
