import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { OpenAI } from '../packages/openai/dist/index.js';
import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * `ChatBot.chatWithStream` 的失败信号（tasks 3.3）。
 *
 * 以前这条路径把 `OpenAI.chat(...)` 的 `.then()` 挂在后台：`await chatWithStream`
 * 拿到的只是流对象，供应商报错时调用方**完全不知情**——只能从「流是空的」去猜。
 * 结果就是 `server.onMessage` 没法在失败时回退成整段播报（tasks 4.2）。
 *
 * 现在返回的句柄多了 `done`：生成结束 resolve `{ ok: true }`，报错 resolve
 * `{ ok: false, error }`。它**不 reject**，所以「调用方忘了 await」也不会变成
 * 未处理的 rejection。这里从三条路验：
 *
 * 1. 供应商报错 → `done` 是 `{ ok: false }`，且 `onError` 照常被调；
 * 2. 没有任何人 await `done` → 进程里不出现 unhandledRejection；
 * 3. 正常回答 / 用户打断 → 都是 `{ ok: true }`（打断不是失败）。
 */

const kAmapOff = { enabled: false, apiKey: '', deviceLocation: '' };

function reset() {
  ChatBot.history = [];
  StreamResponse.init({ maxReplyLength: 200, firstReplyTimeout: 10 });
}

const userMessage = (text) => ({ id: `id-${text}`, text, timestamp: Date.now(), sender: 'user' });

function useFakeClient({ chunks = [], error } = {}) {
  OpenAI.config = {
    model: 'test-model',
    amap: kAmapOff,
    webSearch: {
      enabled: false,
      strategy: 'hybrid',
      provider: 'local',
      location: '',
      exa: {},
      localSearch: { limit: 5, timeout: 5000, maxSnippetLength: 300 },
    },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create() {
          if (error) throw error;
          return (async function* () {
            for (const text of chunks) {
              yield { choices: [{ delta: { content: text } }] };
            }
          })();
        },
      },
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('供应商报错：done 拿到 ok:false 与原始错误，onError 照常被调', async () => {
  reset();
  useFakeClient({ error: new Error('502 upstream') });
  ChatBot.init({ openai: OpenAI.config });

  const seen = [];
  const reply = await ChatBot.chatWithStream(userMessage('今天几度'), async (error) => {
    seen.push(error.message);
  });

  const outcome = await reply.done;

  assert.equal(outcome.ok, false, '调用方必须能拿到失败信号');
  assert.ok(outcome.ok === false && outcome.error instanceof Error);
  assert.match(outcome.error.message, /502 upstream/);
  assert.deepEqual(seen, ['502 upstream'], 'onError 回调不能因为改写法而丢掉');
});

test('没人 await done 也不会出现未处理的 rejection', async () => {
  reset();
  useFakeClient({ error: new Error('upstream exploded') });
  ChatBot.init({ openai: OpenAI.config });

  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    // 刻意不 await `reply.done`：真实调用方（老代码）就是这样
    await ChatBot.chatWithStream(userMessage('今天几度'));
    await sleep(50);
  } finally {
    process.off('unhandledRejection', onRejection);
  }

  assert.deepEqual(rejections, [], '失败信号走 done 的返回值，不走 rejection');
});

test('正常回答：done 是 ok:true，流里能看到完整正文', async () => {
  reset();
  useFakeClient({ chunks: ['合肥明天晴，', '18℃。'] });
  ChatBot.init({ openai: OpenAI.config });

  const reply = await ChatBot.chatWithStream(userMessage('明天天气怎么样'));
  const outcome = await reply.done;

  assert.equal(outcome.ok, true);
  // `done` 在流 flush 之后才 resolve：此时 `result()` 不会挂住
  assert.equal(await reply.result(), '合肥明天晴，18℃。');
});

test('用户中途打断：done 是 ok:true（打断不是失败，不该触发回退）', async () => {
  reset();
  useFakeClient({ chunks: ['第一句。', '第二句。'] });
  ChatBot.init({ openai: OpenAI.config });

  const reply = await ChatBot.chatWithStream(userMessage('讲个故事'));
  await sleep(20); // 让首句先写进流
  reply.cancel();
  const outcome = await reply.done;

  assert.equal(outcome.ok, true, '回退补问会把用户刚打断的话再答一遍');
});

