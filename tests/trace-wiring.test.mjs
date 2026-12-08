import assert from 'node:assert/strict';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import { currentTraceId, runWithTrace } from '../packages/server/dist/trace.js';

/**
 * 链路标识真的穿到了下游（tasks 5.2）。
 *
 * `trace.ts` 自己的测试只证明「同一层里取得到」。这一条要证明的是**真正要紧的那件事**：
 * 一次提问引发的工具执行与模型作答——代码分在两个包、隔了好几层异步——拿到的是
 * **同一个**标识，而且两处都没有为了拿到它而多一个参数。
 *
 * 这是 design D5 选 `AsyncLocalStorage` 的全部理由：如果想靠加参数传标识，就得穿过
 * `openai` / `chat` / `miot` 的公共签名，漏一个就断链。
 */

const { OpenAI } = Root;

/**
 * 假聊天，两种模式：
 * - `hybrid`（默认）：首轮点名工具，次轮给正文——验「模型判定需要」那条路；
 * - `rule`：模型永远直接给正文，工具由 `matchRule` 命中——两条并发链路都真的会执行
 *   工具，取样次数才是可预期的。
 *
 * 每轮都记录当时看到的链路标识：这是本文件要断言的东西。
 */
function useFakeChat(tool, mode = 'hybrid') {
  Root.applyToolRegistry('tools:\n  - probe_tool', [tool]);

  OpenAI.config = {
    model: 'test-model',
    amap: { enabled: false, apiKey: '', deviceLocation: '' },
    market: { enabled: false },
    homeDevice: { enabled: false },
    webSearch: { enabled: false, strategy: mode, provider: 'local', location: '', exa: {} },
    extra: { requestOptions: {} },
  };

  const modelSaw = [];
  let round = 0;
  OpenAI._client = {
    chat: {
      completions: {
        async create() {
          // 模型调用在不同轮次由不同的异步栈发起，标识必须一直还在
          modelSaw.push(currentTraceId());
          round += 1;
          // 只有 hybrid 才让模型点名工具；rule 模式下工具已由规则层取过资料，
          // 再点名一次会多出一轮，取样次数就对不上了
          if (mode === 'hybrid' && round === 1) {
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

  return {
    modelSaw,
    restore() {
      OpenAI.setRecordToolCall(undefined);
      OpenAI.setToolCache(undefined);
      Root.resetToolRegistry();
    },
  };
}

test('工具执行与模型作答看到同一个 traceId，且都不是 undefined', async () => {
  const toolSaw = [];
  const tool = {
    name: 'probe_tool',
    describe: () => ({
      type: 'function',
      function: { name: 'probe_tool', parameters: { type: 'object', properties: {} } },
    }),
    run: async () => {
      // 工具实现是最深的一层：它不知道自己属于哪个请求，却能取到标识
      toolSaw.push(currentTraceId());
      return { context: '资料' };
    },
  };

  const { modelSaw, restore } = useFakeChat(tool);
  try {
    // HTTP 入口与音箱入口都是这样包的：一次 run 覆盖整条链路
    const answer = await runWithTrace(() =>
      OpenAI.chat({ createParams: { messages: [{ role: 'user', content: '查一下' }], stream: false } }),
    );

    assert.equal(answer, '模型回答');
    assert.equal(toolSaw.length, 1, '工具要真的被执行');
    assert.ok(toolSaw[0], '工具里取不到标识，链路就是断的');
    assert.equal(modelSaw.length, 2, '首轮点名 + 收尾作答');
    for (const seen of modelSaw) {
      assert.equal(seen, toolSaw[0], '工具与模型必须归到同一条链路，否则页面会看到两条各缺一半的记录');
    }
  } finally {
    restore();
  }
});

test('两条并发链路各自成条，不互相污染', async () => {
  const seen = [];
  const tool = {
    name: 'probe_tool',
    // 规则命中：不依赖模型点名，两条链路都会真的执行工具，能各自留下两次取样
    matchRule: () => true,
    describe: () => ({
      type: 'function',
      function: { name: 'probe_tool', parameters: { type: 'object', properties: {} } },
    }),
    run: async () => {
      seen.push(`tool:${currentTraceId()}`);
      // 交错：让两条链路在彼此的异步间隙里推进
      await new Promise((resolve) => setTimeout(resolve, 2));
      seen.push(`tool-late:${currentTraceId()}`);
      return { context: '资料' };
    },
  };

  const { restore } = useFakeChat(tool, 'rule');
  try {
    await Promise.all([
      runWithTrace(() => OpenAI.chat({ createParams: { messages: [{ role: 'user', content: 'a' }], stream: false } })),
      runWithTrace(() => OpenAI.chat({ createParams: { messages: [{ role: 'user', content: 'b' }], stream: false } })),
    ]);

    assert.equal(seen.length, 4, '两条链路各执行两次取样');

    /**
     * 两次取样是**交错**发生的：A 进工具 → B 进工具 → A 出工具 → B 出工具 只是其中
     * 一种顺序，实际由调度决定。所以不能按数组位置配对，只能按标识分组：
     * 每个标识必须恰好出现两次，且一次在异步间隙之前、一次在之后。
     */
    const before = new Map();
    const after = new Map();
    for (const entry of seen) {
      const [stage, id] = entry.split(':');
      assert.ok(id, `${stage} 阶段取不到标识，链路就是断的`);
      const bucket = stage === 'tool' ? before : after;
      bucket.set(id, (bucket.get(id) ?? 0) + 1);
    }

    assert.equal(before.size, 2, `两次提问混成一个标识：${[...before.keys()]}`);
    assert.deepEqual(
      [...before.keys()].sort(),
      [...after.keys()].sort(),
      '异步间隙之后标识丢了或串到另一条链路',
    );
    for (const count of [...before.values(), ...after.values()]) {
      assert.equal(count, 1, '同一条链路的每一阶段只执行一次');
    }
  } finally {
    restore();
  }
});
