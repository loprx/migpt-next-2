import assert from 'node:assert/strict';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';

const { OpenAI } = Root;

/**
 * 调用记录接入唯一执行入口（tasks 4.2）。
 *
 * 记录的价值全在「五条出口一条都不漏」：漏掉任何一个出口，记录里就会出现
 * 「这个工具从没被调用过」的假象——而排障最怕的正是「看起来对但不对」。
 *
 * 所以每条用例都只做一件事：让 `runTool` 走到某一个出口，断言产生**恰好一条**
 * 记录，且 `trigger` / `ok` / `cached` 三处都对应得上。另外两条边界：
 * - 记录实现自己抛错时，工具结果不受影响（记录是增强项，坏了不能拖垮问答）；
 * - 未注入回调时行为与引入记录之前完全一致。
 */

/** 把内置工具换成一个假工具，并给一个只会「不需要工具」的假模型 */
function useFakeChat({ tools = [] } = {}) {
  Root.applyToolRegistry(
    `tools:\n${tools.map((tool) => `  - ${tool.name}`).join('\n') || '  []'}`,
    tools.length ? tools : undefined,
  );

  const calls = [];
  OpenAI.config = {
    model: 'test-model',
    amap: { enabled: false, apiKey: '', deviceLocation: '' },
    market: { enabled: false },
    homeDevice: { enabled: false },
    webSearch: { enabled: false, strategy: 'rule', provider: 'local', location: '', exa: {} },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          calls.push(params);
          // 规则命中的那条路不会先问模型，所以这里的第一次调用往往就是收尾那一次：
          // 一律给正文，才验得出「工具那一层出问题也不影响回答」。
          return { choices: [{ message: { content: '模型回答' } }] };
        },
      },
    },
  };

  return {
    calls,
    restore() {
      OpenAI.setRecordToolCall(undefined);
      OpenAI.setToolCache(undefined);
      Root.resetToolRegistry();
    },
  };
}

/**
 * 一个可控的假工具。
 *
 * `matchRule` 恒为真，所以非流式请求会走「规则命中」那条路——这是最容易验证
 * 的一次执行。要验「模型判定需要」时，改用不实现 `matchRule` 的工具。
 */
function probeTool({ name = 'probe_tool', outcome, throws, cacheSeconds } = {}) {
  const runs = { count: 0 };
  const tool = {
    name,
    ...(cacheSeconds ? { cacheSeconds } : {}),
    matchRule: () => true,
    describe: () => ({
      type: 'function',
      function: { name, description: '记录接线测试工具', parameters: { type: 'object', properties: {} } },
    }),
    run: async () => {
      runs.count += 1;
      if (throws) throw throws;
      return outcome ?? { context: `${name} 的参考资料` };
    },
  };
  return { tool, runs };
}

/** 收记录的回调；`throwing` 用来验「实现抛错也不能影响调用」 */
function collector({ throwing = false } = {}) {
  const records = [];
  const sink = (record) => {
    records.push(record);
    if (throwing) throw new Error('记录写入失败');
  };
  return { records, sink };
}

const userSays = (text) => [{ role: 'user', content: text }];

/** 一次非流式问答，交给规则层命中工具 */
const askOnce = (text = '查一下') =>
  OpenAI.chat({ createParams: { messages: userSays(text), stream: false } });

test('出口一：缓存命中记一条 cached=true，且不再执行工具', async () => {
  const cache = { store: new Map(), get(key) { return this.store.get(key); }, set(key, value) { this.store.set(key, value); } };
  const { tool, runs } = probeTool({ cacheSeconds: 60, outcome: { context: '缓存测试资料' } });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setToolCache(cache);
  OpenAI.setRecordToolCall(sink);
  try {
    await askOnce();
    await askOnce();

    assert.equal(runs.count, 1, '第二次应命中缓存，不再执行工具');
    assert.equal(records.length, 2, '两次问答各记一条');
    assert.equal(records[0].cached, false, '第一次是真执行');
    assert.equal(records[1].cached, true, '第二次是缓存命中');
    assert.equal(records[1].ok, true);
    assert.equal(records[1].tool, 'probe_tool');
  } finally {
    restore();
  }
});

test('出口二：直接答复记 ok=true，trigger 用调用方给的 reason', async () => {
  const { tool } = probeTool({
    outcome: { kind: 'reply', reason: 'result', text: '客厅 21.5 度' },
  });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setRecordToolCall(sink);
  try {
    const answer = await askOnce('客厅现在几度');
    assert.equal(answer, '客厅 21.5 度', '直接答复原样返回');

    assert.equal(records.length, 1);
    assert.equal(records[0].trigger, '规则命中');
    assert.equal(records[0].ok, true, '查到了并逐字播报算成功');
    assert.equal(records[0].cached, false);
    assert.equal(records[0].error, undefined);
  } finally {
    restore();
  }
});

test('出口二（续）：查无结果与服务不可用都记 ok=false，并带原因', async () => {
  for (const reason of ['no_matches', 'unavailable']) {
    const { tool } = probeTool({ outcome: { kind: 'reply', reason, text: '没查到' } });
    const { restore } = useFakeChat({ tools: [tool] });
    const { records, sink } = collector();
    OpenAI.setRecordToolCall(sink);
    try {
      await askOnce();
      assert.equal(records.length, 1, `${reason} 也要留痕`);
      assert.equal(records[0].ok, false, `${reason} 是「这一轮没拿到资料」，不是成功`);
      assert.match(records[0].error, new RegExp(reason), '原因要能一眼看出是哪条路');
    } finally {
      restore();
    }
  }
});

test('出口三：注入资料记 ok=true，trigger 仍是规则命中', async () => {
  const { tool } = probeTool({ outcome: { context: '参考资料正文' } });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setRecordToolCall(sink);
  try {
    await askOnce();

    assert.equal(records.length, 1);
    assert.equal(records[0].ok, true);
    assert.equal(records[0].trigger, '规则命中');
    assert.equal(records[0].cached, false);
    assert.ok(records[0].durationMs >= 0, '耗时从进入 runTool 开始算');
  } finally {
    restore();
  }
});

test('出口四：空结果记 ok=false，error 是「没有返回可用内容」', async () => {
  const { tool } = probeTool({ outcome: { context: '' } });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setRecordToolCall(sink);
  try {
    await askOnce();

    assert.equal(records.length, 1);
    assert.equal(records[0].ok, false);
    assert.match(records[0].error, /没有返回可用内容/);
  } finally {
    restore();
  }
});

test('出口五：工具抛异常时先记录再原样抛出，问答不因此失败', async () => {
  const boom = new Error('接口 500');
  const { tool, runs } = probeTool({ throws: boom });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setRecordToolCall(sink);
  try {
    // 规则层那条 catch 会吞掉错误并使用普通回答：对外表现为「得到了模型回答」
    const answer = await askOnce();
    assert.equal(answer, '模型回答', '工具炸了不能把一轮问答变成失败');
    assert.equal(runs.count, 1);

    assert.equal(records.length, 1);
    assert.equal(records[0].ok, false);
    assert.match(records[0].error, /接口 500/, '错误摘要要保留原消息开头');
  } finally {
    restore();
  }
});

test('模型判定需要：trigger 是「模型判定需要」，不是「规则命中」', async () => {
  // 不实现 matchRule 的工具只能由模型点名；假模型首轮返回一次 tool_call
  const { tool } = probeTool({ outcome: { context: '模型点名取到的资料' } });
  delete tool.matchRule;

  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setRecordToolCall(sink);

  // 「模型判定需要」只在 tools / hybrid 下发生：rule 模式不给模型决定的机会
  OpenAI.config = { ...OpenAI.config, webSearch: { ...OpenAI.config.webSearch, strategy: 'hybrid' } };

  let round = 0;
  OpenAI._client = {
    chat: {
      completions: {
        async create() {
          round += 1;
          if (round === 1) {
            return {
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'probe_tool', arguments: '{}' },
                      },
                    ],
                  },
                },
              ],
            };
          }
          return { choices: [{ message: { content: '模型回答' } }] };
        },
      },
    },
  };

  try {
    await askOnce();
    assert.equal(records.length, 1, '模型点名那次要留痕');
    assert.equal(records[0].trigger, '模型判定需要');
  } finally {
    restore();
  }
});

test('argsDigest 只留摘要：JSON 前 200 字符，不带正文', async () => {
  const long = 'x'.repeat(500);
  const tool = {
    name: 'digest_tool',
    matchRule: () => true,
    ruleArgs: () => ({ query: long }),
    describe: () => ({
      type: 'function',
      function: { name: 'digest_tool', parameters: { type: 'object', properties: {} } },
    }),
    run: async () => ({ context: '资料' }),
  };

  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  OpenAI.setRecordToolCall(sink);
  try {
    await askOnce();
    assert.equal(records.length, 1);
    assert.ok(records[0].argsDigest.length <= 200, '入参摘要不能超过 200 字符');
    assert.ok(records[0].argsDigest.startsWith('{"query":"xxx'), '保留的是开头');
  } finally {
    restore();
  }
});

test('记录实现自己抛错：问答照常，工具照常执行', async () => {
  const { tool, runs } = probeTool({ outcome: { context: '资料' } });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector({ throwing: true });
  OpenAI.setRecordToolCall(sink);
  try {
    const answer = await askOnce();
    assert.equal(answer, '模型回答', '记录写入失败绝不能把一轮问答变成 502');
    assert.equal(runs.count, 1);
    assert.equal(records.length, 1, '确实尝试写过一次');
  } finally {
    restore();
  }
});

test('未注入记录回调：行为与引入记录之前一致，不产生任何记录', async () => {
  const { tool, runs } = probeTool({ outcome: { context: '资料' } });
  const { restore } = useFakeChat({ tools: [tool] });
  const { records, sink } = collector();
  // 只定义回调但不注入：确认 OpenAI 默认就是「不记录」
  void sink;
  try {
    const answer = await askOnce();
    assert.equal(answer, '模型回答');
    assert.equal(runs.count, 1, '工具照常执行');
    assert.equal(records.length, 0, '没有回调就不该有任何记录');
  } finally {
    restore();
  }
});
