import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { OpenAI } from '../packages/openai/dist/index.js';
import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * 锁住一条曾经真实存在的缺陷：**流式 + 工具直接答复，答复被丢掉**。
 *
 * `packages/chat/src/index.ts` 的 `chatWithStream` 里，`OpenAI.chat` 拿到
 * 工具的直接答复（追问位置、查无结果、数据源不可用）后是**直接 return**，
 * 一个字都不经过 `onStream`。于是 `StreamResponse` 里没有内容，
 * `result()` 恒为空串：
 *
 * - `POST /ask` 用 `result()` 取整段文本，接口固定回 502「模型没有返回内容」；
 * - 音箱链路用 `read()` 取分句，这句追问念不出来，用户听到的是沉默。
 *
 * 为什么 326 个测试全绿也没抓到：工具层的用例断言的是 `run()` 的返回值，
 * `/ask` 的用例断言的是「模型正常回答」那条路。中间这一层没人从消费方视角验。
 *
 * 所以这里从消费者视角断言：**工具直接答复之后，`result()` 必须拿到那句话**，
 * 并且正常流式回答不得因为修复而被写两遍。
 */

const kAmapConfig = {
  enabled: true,
  apiKey: 'test-key',
  // 故意留空：问「附近」时工具无从确定位置，走「追问」这条直接答复
  deviceLocation: '',
  endpoint: 'https://restapi.amap.com/v5/place',
  geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
  weatherEndpoint: 'https://restapi.amap.com/v3/weather/weatherInfo',
  timeout: 1000,
  maxResults: 2,
  radius: 3000,
  notice: '',
  weatherNotice: '',
};

/** 模型点名要调工具（流式：id/name 一次到齐，arguments 分片） */
async function* toolCallChunks(name, args) {
  yield {
    choices: [
      { delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name } }] } },
    ],
  };
  yield {
    choices: [
      { delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] } },
    ],
  };
}

/** 模型直接流式回答，不调工具 */
async function* answerChunks(text) {
  yield { choices: [{ delta: { content: text } }] };
}

function useFakeClient({ replies = [] } = {}) {
  let index = 0;
  const calls = [];

  OpenAI.config = {
    model: 'test-model',
    amap: kAmapConfig,
    webSearch: {
      enabled: false,
      strategy: 'hybrid',
      provider: 'local',
      location: '合肥',
      fallbackNotice: '',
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
          calls.push(params);
          return replies[Math.min(index++, replies.length - 1)];
        },
      },
    },
  };

  return { calls };
}

/** 每个用例前重置两个单例，避免 history 与全局配置互相污染 */
function reset() {
  ChatBot.history = [];
  StreamResponse.init({ maxReplyLength: 200, firstReplyTimeout: 100 });
}

test('流式 + 工具直接答复：result() 必须拿到那句追问，不能是空串', async () => {
  reset();
  useFakeClient({
    // 「附近」+ 没有设备坐标 → search_places 直接答复「不知道你现在的位置」
    replies: [toolCallChunks('search_places', { keyword: '药店', nearby: true })],
  });

  ChatBot.init({ openai: OpenAI.config });

  const reply = await ChatBot.chatWithStream({
    id: 'reply-clarify',
    text: '附近最近的药店在哪',
    timestamp: Date.now(),
    sender: 'user',
  });
  const answer = await reply.result();

  // 这条断言就是缺陷本身：修复前它是 null / 空串，/ask 会误报 502
  assert.ok(answer, '/ask 用 `if (!answer)` 判空，拿不到文本就会误报 502');
  assert.match(answer, /不知道你现在的位置/, `应播出追问原文，实际是 ${JSON.stringify(answer)}`);
});

test('流式 + 工具直接答复：音箱那条路（read）也能念出这句话', async () => {
  reset();
  useFakeClient({
    replies: [toolCallChunks('search_places', { keyword: '药店', nearby: true })],
  });
  ChatBot.init({ openai: OpenAI.config });

  const reply = await ChatBot.chatWithStream({
    id: 'reply-read',
    text: '附近最近的药店在哪',
    timestamp: Date.now(),
    sender: 'user',
  });

  // 音箱消费方是逐句取，不是取整段——直接答复同样要进分句队列
  const chunks = [];
  while (true) {
    const { next, noMore } = reply.read();
    if (next) {
      chunks.push(next);
      continue;
    }
    if (noMore) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.ok(chunks.length > 0, '分句队列不能为空，否则音箱一个字都不念');
  assert.match(chunks.join(''), /不知道你现在的位置/);
});

test('正常流式回答不受修复影响：result() 是原文，且没有被写两遍', async () => {
  reset();
  useFakeClient({ replies: [answerChunks('合肥明天晴，18℃。')] });
  ChatBot.init({ openai: OpenAI.config });

  const reply = await ChatBot.chatWithStream({
    id: 'reply-normal',
    text: '明天天气怎么样',
    timestamp: Date.now(),
    sender: 'user',
  });
  const answer = await reply.result();

  // 补写是有条件的（流里一个字都没有时才补），正常回答若被补写会变成两句拼接
  assert.equal(answer, '合肥明天晴，18℃。');
});
