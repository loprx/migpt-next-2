import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import * as Root from '../packages/openai/dist/index.js';

/**
 * 模型输入输出采集（tasks 1.1 / 1.2 / 1.4）。
 *
 * 这一层要证明的是**证据本身**：一次问答里真正发出去的 messages、模型回了什么、
 * 工具拿到了什么参数和结果，都能按调用顺序取到。四条测试对应四件会真正搞坏证据的事：
 *
 * 1. 流式路径（语音链路走的那条）一次都没上报 → 最常见的那个问题看不到证据；
 * 2. 工具注入后的第二轮没上报 → 「工具资料有没有进提示词」无从判断；
 * 3. 工具只留摘要 → 「模型把哪个地名当成起点」这类问题答不了；
 * 4. 未注入时仍然上报 → 行为不再与引入采集之前一致。
 */

const kAmapOff = { enabled: false, apiKey: '', deviceLocation: '' };

/** 一份最小的可用配置：关掉所有需要外部服务的工具，只留探针 */
function baseConfig(overrides = {}) {
  return {
    model: 'test-model',
    amap: kAmapOff,
    market: { enabled: false },
    homeDevice: { enabled: false },
    webSearch: { enabled: false, strategy: 'hybrid', provider: 'local', location: '', exa: {} },
    extra: { requestOptions: {} },
    ...overrides,
  };
}

/** 构造一个假客户端，按给定剧本回应；每条剧本依次消费 */
function useFakeClient(script) {
  Root.OpenAI.config = baseConfig();
  let index = 0;
  const seen = [];
  Root.OpenAI._client = {
    chat: {
      completions: {
        async create(body) {
          seen.push(body);
          const respond = script[Math.min(index++, script.length - 1)];
          return respond(body);
        },
      },
    },
    responses: {
      async create(body) {
        seen.push(body);
        return { output_text: '', sources: [], searched: false };
      },
    },
  };
  return { seen };
}

/** 一个总是被用的探针工具：规则命中，避免依赖模型点名 */
function probeTool(runImpl) {
  return {
    name: 'probe_tool',
    matchRule: () => true,
    describe: () => ({
      type: 'function',
      function: { name: 'probe_tool', parameters: { type: 'object', properties: {} } },
    }),
    ruleArgs: () => ({ city: '合肥', days: 2 }),
    run: runImpl,
  };
}

/** 统一的清理：把注入的东西全还回去，测试之间不互相影响 */
function cleanup() {
  Root.OpenAI.setRecordPrompt(undefined);
  Root.OpenAI.setRecordToolCall(undefined);
  Root.OpenAI.setToolCache(undefined);
  Root.resetToolRegistry();
}

/** 流式响应在真实客户端上是一个异步迭代器，假客户端也必须给一个 */
async function* chunks(...parts) {
  for (const part of parts) yield { choices: [{ delta: { content: part } }] };
}

test('流式路径也上报输入与输出：system 提示词逐字可查', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '合肥今天晴，19/8℃' })),
  ]);
  // 工具先于模型：规则命中 → 注入 → 一次流式作答。
  // 用 `strategy: 'rule'` 让规则在流式下也强制取数——`hybrid` 下流式交给模型判定，
  // 假模型不点名工具，就走不到「注入后作答」这一段了。
  useFakeClient([() => chunks('合肥今天晴')]);
  Root.OpenAI.config = baseConfig({
    webSearch: { enabled: false, strategy: 'rule', provider: 'local', location: '', exa: {} },
  });

  const records = [];
  Root.OpenAI.setRecordPrompt((record) => records.push(record));

  try {
    const answer = await Root.OpenAI.chat({
      createParams: {
        messages: [
          { role: 'system', content: '你是小爱。今天是 2026年12月06日。' },
          { role: 'user', content: '合肥今天天气怎么样' },
        ],
        stream: true,
      },
    });

    assert.equal(answer, '合肥今天晴');

    const inputs = records.filter((record) => record.kind === 'input');
    const outputs = records.filter((record) => record.kind === 'output');
    assert.ok(inputs.length >= 1, '流式路径必须上报输入，否则语音链路永远没有证据');
    assert.ok(outputs.length >= 1, '流式路径必须上报输出');

    const first = inputs[0];
    assert.equal(first.stage, 'final');
    assert.equal(first.stream, true);
    assert.ok(Array.isArray(first.messages));
    // 逐字：system 提示词与用户原话都在，且没有被格式化成一整块字符串
    assert.equal(first.messages[0].role, 'system');
    assert.match(String(first.messages[0].content), /2026年12月06日/);
    assert.equal(first.messages.at(-1).content.includes('合肥今天天气怎么样'), true);
    assert.deepEqual(first.tools, ['probe_tool']);

    // 注入的工具资料也要出现在发给模型的那份里（这是「注入成功」的直接证据）
    const injected = inputs.find((record) =>
      JSON.stringify(record.messages ?? []).includes('合肥今天晴，19/8℃'),
    );
    assert.ok(injected, '工具资料必须能在某次模型输入里逐字找到');
  } finally {
    cleanup();
  }
});

test('工具上报完整入参与结果，不只有 200 字符摘要', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '资料正文' })),
  ]);
  useFakeClient([() => ({ choices: [{ message: { content: '好' } }] })]);

  const calls = [];
  Root.OpenAI.setRecordToolCall((record) => calls.push(record));

  try {
    await Root.OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '查天气' }], stream: false },
    });

    assert.equal(calls.length, 1, '规则命中一次就记一次');
    const call = calls[0];
    assert.equal(call.tool, 'probe_tool');
    assert.equal(call.trigger, '规则命中');
    // 完整入参：摘要会把这个对象切掉，这里必须原样拿得到
    assert.deepEqual(call.args, { city: '合肥', days: 2 });
    // 结果内容：模型看到的就是这段
    assert.deepEqual(call.result, { kind: 'context', text: '资料正文' });
    assert.equal(typeof call.argsDigest, 'string');
  } finally {
    cleanup();
  }
});

test('未注入采集时零上报，行为与引入之前一致', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '资料正文' })),
  ]);
  useFakeClient([() => ({ choices: [{ message: { content: '好' } }] })]);
  // 不调用 setRecordPrompt / setRecordToolCall

  try {
    const answer = await Root.OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '查天气' }], stream: false },
    });
    assert.equal(answer, '好');
  } finally {
    cleanup();
  }
});

test('采集实现抛错不影响回答', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '资料正文' })),
  ]);
  useFakeClient([() => ({ choices: [{ message: { content: '好' } }] })]);

  Root.OpenAI.setRecordPrompt(() => {
    throw new Error('库满了');
  });
  Root.OpenAI.setRecordToolCall(() => {
    throw new Error('库满了');
  });

  try {
    const answer = await Root.OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '查天气' }], stream: false },
    });
    // 采集是增强项：写不进去最多是这次没留痕
    assert.equal(answer, '好');
  } finally {
    cleanup();
  }
});

test('规则判定也上报：命中时带工具名，未命中时为空串', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '资料正文' })),
  ]);
  useFakeClient([() => ({ choices: [{ message: { content: '好' } }] })]);

  const records = [];
  Root.OpenAI.setRecordPrompt((record) => records.push(record));

  try {
    await Root.OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '查天气' }], stream: false },
    });

    const rules = records.filter((record) => record.kind === 'rule');
    assert.equal(rules.length, 1, '每次请求只有一次规则判定');
    assert.equal(rules[0].content, 'probe_tool');
    assert.deepEqual(rules[0].tools, ['probe_tool']);
  } finally {
    cleanup();
  }
});

test('ChatBot.init 转交 recordPrompt；未注入时零上报', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '资料正文' })),
  ]);
  useFakeClient([() => ({ choices: [{ message: { content: '好' } }] })]);

  const records = [];
  ChatBot.init({
    openai: baseConfig(),
    recordPrompt: (record) => records.push(record),
  });

  try {
    await ChatBot.chat({ id: 'm1', text: '查天气', timestamp: Date.now(), sender: 'user' });
    assert.ok(records.length >= 2, '一次问答至少一条输入、一条输出');
    assert.ok(records.some((record) => record.kind === 'input'));
    assert.ok(records.some((record) => record.kind === 'output'));
  } finally {
    // 不经过 ChatBot 的置空路径：直接清掉注入，避免影响后面的用例
    cleanup();
  }
});

test('上报的是真正发出去的请求体：model、messages、tools 一次取全', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    // 规则不命中：这一轮的意义是「交给模型选工具」，工具定义才会进最终请求体
    { ...probeTool(async () => ({ context: '资料正文' })), matchRule: () => false },
  ]);
  // `tools` 策略下由模型决定，请求体里带着完整工具定义
  Root.OpenAI.config = baseConfig({
    webSearch: { enabled: false, strategy: 'tools', provider: 'local', location: '', exa: {} },
  });
  const { seen } = useFakeClient([() => ({ choices: [{ message: { content: '好' }, finish_reason: 'stop' }] })]);

  const records = [];
  Root.OpenAI.setRecordPrompt((record) => records.push(record));

  try {
    await Root.OpenAI.chat({
      createParams: {
        model: 'gpt-test',
        messages: [
          { role: 'system', content: '你是小爱。' },
          { role: 'user', content: '查天气' },
        ],
        stream: false,
      },
    });

    const input = records.filter((record) => record.kind === 'input').at(-1);
    assert.ok(input?.request, '必须带原始请求体，页面要据此核对形状');
    // 与假客户端看到的**逐字一致**：不是调用方以为发出去的那份
    assert.deepEqual(input.request, seen.at(-1));
    assert.equal(input.model, 'gpt-test');
    assert.deepEqual(
      input.request.messages.map((message) => message.role),
      ['system', 'user'],
    );
    assert.ok(Array.isArray(input.request.tools), '工具定义要在请求体里');

    const outputs = records.filter((record) => record.kind === 'output');
    const output = outputs.find((record) => record.finishReason !== undefined);
    assert.ok(output, `没有任何输出带结束原因：${JSON.stringify(outputs.map((o) => o.stage))}`);
    assert.equal(output.finishReason, 'stop');
  } finally {
    cleanup();
  }
});

test('模型要求调用工具时上报工具名与原始 arguments', async () => {
  Root.applyToolRegistry('tools:\n  - probe_tool', [
    probeTool(async () => ({ context: '资料正文' })),
  ]);
  // 工具探测轮：模型吐 tool_calls，参数是它自己写的字符串
  useFakeClient([
    () => ({
      choices: [
        {
          message: {
            content: '',
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'probe_tool', arguments: '{"city":"合肥"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    }),
    () => ({ choices: [{ message: { content: '好' }, finish_reason: 'stop' }] }),
  ]);

  const records = [];
  Root.OpenAI.setRecordPrompt((record) => records.push(record));

  try {
    await Root.OpenAI.chat({
      createParams: { messages: [{ role: 'user', content: '查天气' }], stream: false },
    });

    const output = records
      .filter((record) => record.kind === 'output')
      .find((record) => Array.isArray(record.toolCalls) && record.toolCalls.length > 0);
    assert.ok(output, '模型点名工具时要留下证据');
    assert.deepEqual(output.toolCalls, [{ name: 'probe_tool', arguments: '{"city":"合肥"}' }]);
    assert.equal(output.finishReason, 'tool_calls');
  } finally {
    cleanup();
  }
});
