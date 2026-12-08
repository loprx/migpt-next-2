import assert from 'node:assert/strict';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';

const { OpenAI } = Root;

/**
 * 分发层回归：规则、模型工具列表、按名执行必须共用同一份可用集合。
 *
 * 这里只关心「被排除的工具执行次数必须为零」——包括三种排除方式：
 * 从清单移除、实现自己说不可用（配置关闭）、模型报了一个不在清单里的名字。
 */

/** 一份最小的必应结果页，够解析出 1 条命中（证明「搜了」） */
const kFakeBingHtml = `
<div class="b_algo">
  <h2><a href="https://example.com/a">北京今天天气</a></h2>
  <p>晴，-2~8℃，西北风3级。</p>
</div>`;

const plainAnswer = (content) => ({ choices: [{ message: { content } }] });

/** 模型要求调用某个工具 */
const wantsTool = (name, args = {}) => ({
  choices: [
    {
      message: {
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      },
    },
  ],
});

/**
 * 装一个假客户端并记录每次调用。
 *
 * `fetchCalls` 记录真正的外部搜索请求：断言「没有搜索调用」靠它，
 * 而不是靠日志。
 */
function useFakeClient({ queue = [plainAnswer('普通回答')], webSearch = {} } = {}) {
  const calls = { chat: [], responses: [], fetch: [] };
  let index = 0;

  OpenAI.config = {
    model: 'test-model',
    // 本文件只关心搜索工具；行情默认开着，关掉它免得混进工具清单
    market: { enabled: false },
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'local',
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
        return { output_text: '来自 responses 的回答', output: [] };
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

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.fetch.push(String(url));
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

/** 造一个假工具：可配置是否命中规则、是否可用，并记录执行次数 */
function fakeTool(name, { runCount, enabled } = {}) {
  return {
    name,
    enabled,
    describe: () => ({
      type: 'function',
      function: {
        name,
        description: `${name} 的测试描述`,
        parameters: { type: 'object', properties: {} },
      },
    }),
    run: async () => {
      runCount.count += 1;
      return { context: `${name} 的结果` };
    },
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

// ── 2.1 被排除的工具执行次数为零 ────────────────────────────────────────

test('从清单移除后：关键词仍然命中规则词表，但不执行任何搜索', async () => {
  Root.applyToolRegistry('tools: []');
  const { calls, restore } = useFakeClient({ webSearch: { strategy: 'rule' } });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });

    assert.equal(answer, '普通回答', '普通回答照常成功');
    assert.equal(calls.fetch.length, 0, '工具已从清单移除，不该发起搜索');
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.chat[0].tools, undefined, '不该给模型挂空工具列表');
  } finally {
    restore();
  }
});

test('禁用后：配置关掉搜索，responses 供应商分支也不该走', async () => {
  const { calls, restore } = useFakeClient({
    webSearch: { enabled: false, strategy: 'tools', provider: 'responses' },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });

    assert.equal(answer, '普通回答');
    assert.equal(calls.responses.length, 0, '搜索已关闭，不该走供应商搜索');
    assert.equal(calls.fetch.length, 0, '也不该本地抓取');
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.chat[0].tools, undefined);
  } finally {
    restore();
  }
});

test('禁用后：模型报了被禁用的工具名，也不能把它执行起来', async () => {
  const closedCount = { count: 0 };
  const openCount = { count: 0 };
  // closed 在清单里，但实现自己说不可用（相当于部署配置关闭了它）；
  // open 可用，所以这次请求仍然会去问模型，模型才可能报出 closed 这个名字。
  const closed = fakeTool('closed', { runCount: closedCount, enabled: () => false });
  const open = fakeTool('open', { runCount: openCount });
  Root.applyToolRegistry('tools:\n  - closed\n  - open\n', [closed, open]);

  const { calls, restore } = useFakeClient({
    queue: [wantsTool('closed'), plainAnswer('普通回答')],
    webSearch: { strategy: 'tools' },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('随便问点啥'), stream: false },
    });

    assert.equal(closedCount.count, 0, '被禁用的工具执行次数必须为零');
    assert.equal(calls.fetch.length, 0, '也不该触发联网搜索');

    // 模型只看到可用的那个，被禁用的连工具列表都进不去
    const offered = (calls.chat[0]?.tools ?? []).map((item) => item.function.name);
    assert.deepEqual(offered, ['open'], '模型工具列表里只有可用工具');
    assert.ok(answer.length > 0, '仍然给出回答');
  } finally {
    restore();
  }
});

test('模型返回不在清单内的名称：不执行任何工具，走普通回答', async () => {
  const runCount = { count: 0 };
  // 清单里只有 alpha，模型却报了 web_search
  const alpha = fakeTool('alpha', { runCount });
  Root.applyToolRegistry('tools:\n  - alpha\n', [alpha]);

  const { calls, restore } = useFakeClient({
    queue: [wantsTool('web_search', { query: '今天的新闻' }), plainAnswer('普通回答')],
    webSearch: { strategy: 'tools' },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('随便问点啥'), stream: false },
    });

    assert.equal(runCount.count, 0, '清单外的工具执行次数必须为零');
    assert.equal(calls.fetch.length, 0, '不该因为这个名称回落到联网搜索');
    assert.equal(answer, '普通回答', '拿不到工具就走普通回答');
  } finally {
    restore();
  }
});

test('清单里只登记 web_search 时，关键词命中会真的执行它', async () => {
  // 反向确认上面几条不是因为「永远不执行工具」才通过的
  const { calls, restore } = useFakeClient({ webSearch: { strategy: 'rule' } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });

    assert.equal(calls.fetch.length, 1, '这回应该真的搜了一次');
    assert.match(calls.chat[0].messages.at(-1).content, /联网检索到的参考资料/);
  } finally {
    restore();
  }
});

// ── 2.2 auto 与 responses 分支的回归 ───────────────────────────────────

test('空清单 + auto：不再强制搜索，普通回答成功且没有搜索调用', async () => {
  Root.applyToolRegistry('tools: []');
  const { calls, restore } = useFakeClient({ webSearch: { strategy: 'auto' } });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });

    assert.equal(answer, '普通回答');
    assert.equal(calls.fetch.length, 0, 'auto 也不该在无工具时强行搜索');
    assert.equal(calls.chat.length, 1);
    assert.equal(calls.chat[0].tools, undefined);
  } finally {
    restore();
  }
});

test('空清单 + responses：不走供应商搜索，也没有工具调用', async () => {
  Root.applyToolRegistry('tools: []');
  const { calls, restore } = useFakeClient({
    webSearch: { strategy: 'tools', provider: 'responses' },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });

    assert.equal(answer, '普通回答');
    assert.equal(calls.responses.length, 0, '空清单下不该调用 responses');
    assert.equal(calls.fetch.length, 0);
  } finally {
    restore();
  }
});

test('仅登记 web_search 时，responses 分支保持原有行为', async () => {
  const { calls, restore } = useFakeClient({
    webSearch: { strategy: 'tools', provider: 'responses' },
  });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: false },
    });

    assert.equal(calls.responses.length, 1, '工具可用时仍然交给供应商搜索');
    assert.deepEqual(calls.responses[0]?.tools, [{ type: 'web_search' }]);
    assert.equal(calls.responses[0]?.tool_choice, 'auto');
  } finally {
    restore();
  }
});

test('流式问答：同轮挂工具，模型不点名就不触发搜索', async () => {
  // 流式响应是异步可迭代的 chunk 序列，不是普通的 JSON 对象
  async function* streamChunks() {
    yield { choices: [{ delta: { content: '流式' } }] };
    yield { choices: [{ delta: { content: '回答' } }] };
  }

  const { calls, restore } = useFakeClient({
    queue: [streamChunks()],
    webSearch: { strategy: 'auto' },
  });
  try {
    let streamed = '';
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('今天天气怎么样'), stream: true },
      onStream: (text) => {
        streamed += text;
      },
    });

    assert.equal(answer, '流式回答');
    assert.equal(streamed, '流式回答');
    // `auto` 在流式下用 tool_choice 点名 web_search，模型没按要求调用时
    // 仍然只有一轮请求、没有真实搜索——这是「供应商不遵守强制工具」的兜底。
    assert.equal(calls.fetch.length, 0, '模型没调工具，不该发起真实搜索');
    assert.equal(calls.chat.length, 1);
    const offered = (calls.chat[0]?.tools ?? []).map((item) => item.function.name);
    assert.ok(offered.includes('web_search'), '流式请求要把工具交给模型');
    assert.deepEqual(calls.chat[0]?.tool_choice, {
      type: 'function',
      function: { name: 'web_search' },
    });
  } finally {
    restore();
  }
});

/**
 * 流式工具调用的主路径：同一个请求里模型自己点名要工具。
 *
 * 第一轮的流里只有 `tool_calls`、正文为空（供应商实测就是这样），此时不能
 * 往回吐任何字——否则工具资料到手后第二轮的答案会把这句话再说一遍。
 */
test('流式问答：模型点名工具时先执行工具，再流式生成答案', async () => {
  async function* toolCallChunks() {
    // id 与 name 只来一次，arguments 分片到达，模拟真实流式形态
    yield {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call-9', type: 'function', function: { name: 'web_', arguments: '' } },
            ],
          },
        },
      ],
    };
    yield {
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { name: 'search', arguments: '{"query":' } }] } },
      ],
    };
    yield {
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"合肥天气"}' } }] } }],
    };
  }

  async function* answerChunks() {
    yield { choices: [{ delta: { content: '合肥' } }] };
    yield { choices: [{ delta: { content: '明天多云。' } }] };
  }

  const { calls, restore } = useFakeClient({ queue: [toolCallChunks(), answerChunks()] });
  try {
    let streamed = '';
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('明天天气怎么样'), stream: true },
      onStream: (text) => {
        streamed += text;
      },
    });

    assert.equal(calls.fetch.length, 1, '模型点名后应该真的搜一次');
    assert.match(String(calls.fetch[0]), /search/, '请求发到了搜索端');
    assert.equal(calls.chat.length, 2, '一次判定 + 一次带资料的生成');
    assert.match(
      JSON.stringify(calls.chat[1].messages),
      /联网检索到的参考资料/,
      '工具资料进了第二轮提示词',
    );
    assert.equal(answer, '合肥明天多云。');
    assert.equal(streamed, '合肥明天多云。', '第二轮是流式逐字放行的');
  } finally {
    restore();
  }
});
