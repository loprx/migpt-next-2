import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { OpenAI } from '../packages/openai/dist/index.js';
import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * `@mi-gpt/chat` 侧的记忆接入（tasks 1.3 / 1.4）。
 *
 * `@mi-gpt/chat` 会发布到 npm，所以它只能认接口、不能碰磁盘。这里用一个纯内存的
 * 假端口，验的都是**契约**：
 *
 * - `init()` 从端口恢复历史，且条数裁到 `historyMaxLength`（否则 `_addMessage`
 *   的追加会静默失效）；
 * - 每轮问答各写一次，写的是**渲染后**的那条，与 `history` 里逐字相同；
 * - 模型失败/空答复走 `appendPending()`，且**不进**模型可见历史——
 *   兜底话术被当成上一轮的真实回答会污染下一轮；
 * - 端口抛错、恢复抛错都不能影响本轮问答；
 * - `dispose()` 只清内存、不清盘；
 * - 没注入端口时行为与引入记忆层之前完全一致。
 */

const kAmapOff = { enabled: false, apiKey: '', deviceLocation: '' };

/** 纯内存假端口：记录所有调用，行为完全可控 */
function fakePort(initial = [], options = {}) {
  const calls = [];
  const state = [...initial];
  let released = false;
  return {
    calls,
    state,
    released: () => released,
    load() {
      calls.push(['load']);
      if (options.loadThrows) throw new Error('磁盘坏了');
      return options.loadReturns === undefined ? [...state] : options.loadReturns;
    },
    append(msg, flags) {
      calls.push(['append', msg.text, flags]);
      if (options.appendThrows) throw new Error('磁盘满了');
      state.push(msg);
    },
    appendPending(msg, flags) {
      calls.push(['appendPending', msg.text, flags]);
      if (options.appendThrows) throw new Error('磁盘满了');
    },
    fragment(query) {
      calls.push(['fragment', query]);
      if (options.fragmentThrows) throw new Error('索引坏了');
      return options.fragment?.(query, calls) ?? '';
    },
    flush() {
      calls.push(['flush']);
    },
  };
}

/** 关掉所有工具与联网搜索：让 `chat()` 走最朴素的单次请求 */
function useFakeClient({ content = '好的', error } = {}) {
  const calls = [];
  OpenAI.config = {
    model: 'test-model',
    amap: kAmapOff,
    webSearch: { enabled: false, strategy: 'hybrid', provider: 'local', location: '', exa: {} },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          calls.push(params);
          if (error) throw error;
          return { choices: [{ message: { content } }] };
        },
      },
    },
  };
  return { calls };
}

function reset() {
  ChatBot.history = [];
  StreamResponse.init({ maxReplyLength: 200, firstReplyTimeout: 100 });
}

const userMessage = (text) => ({
  id: `id-${text}`,
  text,
  timestamp: Date.now(),
  sender: 'user',
});

test('没有注入端口时行为与引入记忆层之前一致', async () => {
  reset();
  const { calls } = useFakeClient({ content: '多云' });

  ChatBot.init({ openai: OpenAI.config });
  const answer = await ChatBot.chat(userMessage('今天天气怎么样'));

  assert.equal(answer, '多云');
  assert.equal(calls.length, 1, '不该因为记忆层多跑一次模型请求');
  assert.deepEqual(
    ChatBot.history.map((item) => item.sender),
    ['user', 'assistant'],
  );
});

test('init 从端口恢复历史，且条数裁到 historyMaxLength', () => {
  reset();
  const records = Array.from({ length: 6 }, (_, i) => ({
    id: `r${i}`,
    text: `第${i}句`,
    timestamp: i,
    sender: i % 2 === 0 ? 'user' : 'assistant',
  }));
  const port = fakePort(records);

  ChatBot.init({
    openai: OpenAI.config,
    context: { historyMaxLength: 4 },
    memory: () => port,
  });

  assert.deepEqual(port.calls, [['load']], '读路径只该在 init 时碰一次');
  assert.equal(ChatBot.history.length, 4, '超过窗口上限会让后续 _addMessage 静默失效');
  assert.deepEqual(
    ChatBot.history.map((item) => item.text),
    ['第2句', '第3句', '第4句', '第5句'],
    '恢复要取最近的若干条',
  );
});

test('每轮问答各写一次，落盘文本与 history 里逐字相同', async () => {
  reset();
  useFakeClient({ content: '杭州多云' });
  const port = fakePort();

  ChatBot.init({ openai: OpenAI.config, memory: () => port });
  await ChatBot.chat(userMessage('帮我查一下杭州天气'));

  const appends = port.calls.filter((call) => call[0] === 'append');
  assert.equal(appends.length, 2, 'user 与 assistant 各一条');
  assert.deepEqual(
    appends.map((call) => call[1]),
    ChatBot.history.map((item) => item.text),
    '重启前后的上下文必须逐字相同（含 {time} 前缀），恢复时不再过一遍模板',
  );
});

test('往事片段注入系统提示词：有片段时拼在后面，且先召回后落盘', async () => {
  reset();
  const { calls } = useFakeClient({ content: '那家九点关门' });
  const port = fakePort([], {
    fragment: () => '【可能相关的往事，来自更早的对话】\n- 望江路那家药店九点关门',
  });

  ChatBot.init({
    openai: OpenAI.config,
    prompt: { system: '你是傻妞。' },
    memory: () => port,
  });
  await ChatBot.chat(userMessage('那家药店几点关门'));

  const system = calls[0].messages.find((item) => item.role === 'system');
  assert.ok(system, '配了系统提示词就该有 system 消息');
  assert.match(system.content, /你是傻妞/, '原提示词必须保留');
  assert.match(system.content, /望江路那家药店九点关门/, '往事要真的进提示词，否则等于没实现');

  // 顺序：先召回、再把本轮写进历史。反了就会拿用户刚说的话去搜它自己，
  // bm25 必然命中，于是每一轮都把「刚才那句话」当往事注入一遍。
  const order = port.calls.map((call) => call[0]).filter((name) => name !== 'load');
  assert.equal(order[0], 'fragment', `召回必须在落盘之前，实际顺序 ${order.join(' → ')}`);
});

test('没有往事时系统提示词与引入记忆层之前逐字相同', async () => {
  reset();
  const { calls } = useFakeClient({ content: '好的' });
  const port = fakePort();

  ChatBot.init({
    openai: OpenAI.config,
    prompt: { system: '你是傻妞。' },
    memory: () => port,
  });
  await ChatBot.chat(userMessage('在吗'));

  const system = calls[0].messages.find((item) => item.role === 'system');
  assert.equal(system.content, '你是傻妞。', '没片段时不能多出空行或额外空白，否则回答风格会跟着变');
});

test('召回抛错按「没有往事」处理，本轮问答照常', async () => {
  reset();
  const { calls } = useFakeClient({ content: '好的' });
  const port = fakePort([], { fragmentThrows: true });

  ChatBot.init({
    openai: OpenAI.config,
    prompt: { system: '你是傻妞。' },
    memory: () => port,
  });
  const answer = await ChatBot.chat(userMessage('在吗'));

  assert.equal(answer, '好的', '索引坏了不能把一轮正常问答变成 502');
  assert.equal(calls[0].messages[0].content, '你是傻妞。');
});

test('模型失败：留标记且不把兜底话术写进历史', async () => {
  reset();
  useFakeClient({ error: new Error('503 upstream') });
  const port = fakePort();

  ChatBot.init({ openai: OpenAI.config, memory: () => port });
  // `OpenAI.chat` 内部把供应商错误转成空结果返回（不向上抛），所以这里看到的是
  // 「没拿到回答」——这正是 `_markFailed` 要覆盖的那条路。
  const answer = await ChatBot.chat(userMessage('今天几度'));
  assert.ok(!answer, '失败时不该有回答文本');

  const pending = port.calls.filter((call) => call[0] === 'appendPending');
  assert.equal(pending.length, 1, '「用户问了、模型挂了」必须在磁盘上留痕');
  assert.deepEqual(pending[0][2], { failed: true });
  assert.ok(
    !ChatBot.history.some((item) => item.sender === 'assistant'),
    '失败时不该出现 assistant 记录',
  );
});

test('模型返回空串也按失败处理', async () => {
  reset();
  useFakeClient({ content: '' });
  const port = fakePort();

  ChatBot.init({ openai: OpenAI.config, memory: () => port });
  const answer = await ChatBot.chat(userMessage('说点什么'));

  assert.equal(answer, '');
  assert.equal(port.calls.filter((call) => call[0] === 'appendPending').length, 1);
});

test('端口抛错不影响本轮问答（记忆是增强项）', async () => {
  reset();
  useFakeClient({ content: '多云' });
  const port = fakePort([], { appendThrows: true });

  ChatBot.init({ openai: OpenAI.config, memory: () => port });
  const answer = await ChatBot.chat(userMessage('明天天气'));

  assert.equal(answer, '多云', '磁盘满、只读都不能把一轮正常问答变成 502');
});

test('恢复抛错等价于没有记忆，启动不受影响', () => {
  reset();
  useFakeClient({ content: '多云' });
  const port = fakePort([], { loadThrows: true });

  ChatBot.init({ openai: OpenAI.config, memory: () => port });

  assert.deepEqual(ChatBot.history, []);
});

test('端口工厂返回 undefined 时不启用记忆', () => {
  reset();
  useFakeClient({ content: '多云' });
  let called = 0;

  ChatBot.init({
    openai: OpenAI.config,
    memory: () => {
      called += 1;
      return undefined;
    },
  });

  assert.equal(called, 1, '每次 init 都要重新取端口（配置热加载会再调一次）');
  assert.deepEqual(ChatBot.history, []);
});

test('dispose 只 flush 清内存，不清盘', async () => {
  reset();
  useFakeClient({ content: '多云' });
  const port = fakePort();

  ChatBot.init({ openai: OpenAI.config, memory: () => port });
  await ChatBot.chat(userMessage('明天天气'));
  ChatBot.dispose();

  assert.ok(
    port.calls.some((call) => call[0] === 'flush'),
    '退出前要把排队的写入刷掉',
  );
  assert.deepEqual(
    ChatBot.history,
    [],
    '进程内历史清空，但磁盘内容由实现自己决定保留——重启要能接住上一句',
  );
  assert.equal(port.released(), false, '`dispose` 不应触发删除记忆');
});

/**
 * 流式客户端替身：音箱链路（永远走流式）才是失败标记真正重要的地方。
 *
 * `create` 返回异步生成器；`error` 让它在第一次迭代就抛错，`hold` 让它在吐出
 * 第一段后停住，等用例调用 `release()` 再继续——用来制造「用户中途打断」。
 */
function useFakeStreamClient({ chunks = [], error, hold = false } = {}) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  OpenAI.config = {
    model: 'test-model',
    amap: kAmapOff,
    webSearch: { enabled: false, strategy: 'hybrid', provider: 'local', location: '', exa: {} },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create() {
          if (error) throw error;
          return (async function* () {
            for (const [index, text] of chunks.entries()) {
              if (hold && index > 0) await gate;
              yield { choices: [{ delta: { content: text } }] };
            }
          })();
        },
      },
    },
  };
  return { release };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('流式报错：照样留失败标记（引擎会播兜底话术，磁盘必须能看出这轮没答上）', async () => {
  reset();
  useFakeStreamClient({ error: new Error('502 upstream') });
  const port = fakePort();

  ChatBot.init({ openai: OpenAI.config, memory: () => port });
  const reply = await ChatBot.chatWithStream(userMessage('今天几度'));
  const answer = await reply.result();
  await sleep(20);

  assert.equal(answer, null, '报错时不该有回答文本（result() 对已取消的流返回 null）');
  const pending = port.calls.filter((call) => call[0] === 'appendPending');
  assert.equal(pending.length, 1);
  assert.deepEqual(pending[0][2], { failed: true });
  assert.ok(
    !ChatBot.history.some((item) => item.sender === 'assistant'),
    '兜底话术不能当作 assistant 的真实回答进入下一轮上下文',
  );
});

test('流式被用户打断：标记 truncated 而不是 failed', () => {
  reset();
  const { release } = useFakeStreamClient({ chunks: ['第一句会播出去', '第二句播不到了'], hold: true });
  const port = fakePort();

  ChatBot.init({ openai: OpenAI.config, memory: () => port });

  return (async () => {
    const reply = await ChatBot.chatWithStream(userMessage('讲个故事'));
    await sleep(20); // 让第一段先写进流
    reply.cancel();
    release();
    await sleep(30);

    // 被打断与「模型没答上」是两件事，落盘形状也不同（design D4）：
    // 模型确实答出了这段话，所以它**要进历史**，只是标记成 truncated；
    // 兜底话术才走 `appendPending`（不进历史）。
    const appends = port.calls.filter((call) => call[0] === 'append');
    const truncated = appends.filter((call) => call[2]?.truncated);
    assert.equal(truncated.length, 1, '被打断的回答要带 truncated 标记');
    assert.equal(
      port.calls.filter((call) => call[0] === 'appendPending').length,
      0,
      '打断不是失败，不该落 pending 标记',
    );
    assert.equal(
      ChatBot.history.filter((item) => item.sender === 'assistant').length,
      1,
      '回答本身要留在上下文里，否则下一轮会重复讲同一段',
    );
  })();
});
