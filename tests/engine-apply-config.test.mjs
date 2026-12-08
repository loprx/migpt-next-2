import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { MiGPT } from '../packages/next/dist/index.js';
import { OpenAI } from '../packages/openai/dist/index.js';

/**
 * 换 Key 是否真的作用到请求上（tasks 2.1 / 2.2）。
 *
 * 这一组盯的是一个**静默失效**：`OpenAI.init` 里是
 * `this._client ??= new OpenAIClient({...})`——客户端一旦存在，传进去的新
 * `apiKey` 就被完全忽略。于是「页面上换了 Key」与「请求真的用上新 Key」之间
 * 没有必然联系，而症状（401、或计费落在旧账号）几乎无法从外部察觉。
 *
 * 所以这里不用「配置对象里是新值」当判据，而是**看桩服务收到的 Authorization**。
 */

/** 一个 OpenAI 兼容的最小桩服务：记录每次请求的 Authorization，回一句固定内容 */
function startStub() {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization ?? '' });
    // 请求体必须读完，否则连接会挂着
    req.resume();
    req.on('end', () => {
      const body = JSON.stringify({
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: 1,
        model: 'stub-model',
        choices: [{ index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }],
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseURL: `http://127.0.0.1:${port}/v1`,
        seen,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/** 一份够 `applyConfig` 用的最小配置 */
function configFor(baseURL, apiKey) {
  return {
    openai: { baseURL, apiKey, model: 'stub-model', timeoutMs: 5000 },
    prompt: { system: '你好' },
    context: { historyMaxLength: 10 },
    stream: { maxReplyLength: 100 },
  };
}

test('2.1 换 Key 后下一次请求带的是新值', async () => {
  const stub = await startStub();
  try {
    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-old-aaaaaaaa'), { credentialsChanged: true });
    await OpenAI.complete('第一次');
    assert.match(stub.seen.at(-1).authorization, /sk-old-aaaaaaaa/, '第一次应当带旧 Key');

    // 只换配置、不重置客户端：这正是「静默失效」的那条路，先确认它确实无效
    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-new-bbbbbbbb'));
    await OpenAI.complete('第二次');
    assert.match(
      stub.seen.at(-1).authorization,
      /sk-old-aaaaaaaa/,
      '不重置客户端时新 Key 不会生效——这是本用例存在的原因',
    );

    // 带上「凭据已变」标记：客户端被扔掉重建，新 Key 才真的用上
    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-new-bbbbbbbb'), { credentialsChanged: true });
    await OpenAI.complete('第三次');
    assert.match(stub.seen.at(-1).authorization, /sk-new-bbbbbbbb/, '重置后应当带新 Key');
  } finally {
    await stub.close();
  }
});

test('2.1 重置客户端不影响对话历史', async () => {
  const stub = await startStub();
  const seeded = [
    { id: 'm1', text: '我家猫叫豆豆', timestamp: 1, sender: 'user' },
    { id: 'm2', text: '记住了', timestamp: 2, sender: 'assistant' },
  ];
  const before = ChatBot.history;
  try {
    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-one-11111111'), { credentialsChanged: true });
    // 种一段历史，模拟「刚说过的指代」
    ChatBot.history = [...seeded];

    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-two-22222222'), { credentialsChanged: true });

    assert.deepEqual(ChatBot.history, seeded, '换 Key 不该清掉历史——否则刚说过的指代就接不上了');
  } finally {
    ChatBot.history = before;
    await stub.close();
  }
});

test('2.2 不传标记时客户端实例保持同一个', async () => {
  const stub = await startStub();
  try {
    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-same-33333333'), { credentialsChanged: true });
    const first = OpenAI._client;
    assert.ok(first, '初始化后应当有客户端');

    // 只改提示词这类装配参数：不该切断连接池
    MiGPT.applyConfig({
      ...configFor(stub.baseURL, 'sk-same-33333333'),
      prompt: { system: '换了个提示词' },
    });
    assert.equal(OpenAI._client, first, '普通热加载不该重建客户端');
  } finally {
    await stub.close();
  }
});

test('2.2 传标记时换成新实例', async () => {
  const stub = await startStub();
  try {
    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-a-44444444'), { credentialsChanged: true });
    const first = OpenAI._client;
    assert.ok(first);

    MiGPT.applyConfig(configFor(stub.baseURL, 'sk-b-55555555'), { credentialsChanged: true });
    assert.notEqual(OpenAI._client, first, '凭据变了应当换成新实例');
    assert.ok(OpenAI._client);
  } finally {
    await stub.close();
  }
});
