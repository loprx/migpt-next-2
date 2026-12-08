import assert from 'node:assert/strict';
import test from 'node:test';

import { MiMessageManager } from '../packages/next/dist/message.js';

const record = (requestId, time, query, answers = []) => ({ requestId, time, query, answers });
const answered = (text) => [{ type: 'TTS', tts: { text } }];

/**
 * 抓取一段执行期间写出的日志行。
 *
 * 日志最终是 `process.stdout.write` 一行一条，这里直接替换它，验证的是
 * 「用户真的能在日志面板里看到」这件事，而不是某个内部函数有没有被调用。
 */
async function captureLogs(run) {
  const original = process.stdout.write.bind(process.stdout);
  const lines = [];
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = original;
  }
  return lines;
}

const userLines = (lines) => lines.filter((line) => line.includes('用户消息'));

test('每一条用户消息都会留下一条日志，包括没回答的和会被过滤掉的', async () => {
  // 这条需求的来源：用户要自己翻日志判断「我说的话到底有没有到服务端」。
  // 所以日志必须打在**取到消息的那一刻**，早于任何处理判断——等原生回答超时
  // 的消息、以及 filterAnswer 会筛掉的消息，后面都不再经过任何一条日志。
  const responses = [
    { records: [record('old', 1, '旧问题', answered('旧答案'))] },
    {
      records: [
        // 小爱迟迟没回答 → 等原生回答会超时，这条消息不会被当成「新消息」处理
        record('pending', 2, '明天要带伞吗'),
        // 播放音乐时会有 TTS、Audio 两个 answer，会被 filterAnswer 筛掉
        record('music', 3, '放首歌', [{ type: 'TTS', tts: {} }, { type: 'Audio' }]),
        record('old', 1, '旧问题', answered('旧答案')),
      ],
    },
  ];
  let index = 0;
  const manager = new MiMessageManager({
    getConversations: async () => responses[Math.min(index++, responses.length - 1)],
    sleep: async () => {},
    pendingPollInterval: 50,
    pendingPollTimeout: 100,
  });

  const lines = await captureLogs(async () => {
    await manager.fetchNextMessage(); // 建立轮询起点
    await manager.fetchNextMessage(); // 等不到原生回答，超时
  });

  const hits = userLines(lines).join('\n');
  assert.match(hits, /明天要带伞吗/, '没有回答、最终没被处理的消息也必须有日志');
  assert.match(hits, /放首歌/, '被 filterAnswer 筛掉的消息也必须有日志');
});

test('同一条消息反复轮询只记一条，不刷屏', async () => {
  // 每一轮轮询都会把最新的几条消息重新拉一遍，若不去重，一句话会刷出几十条，
  // 日志反而没法看。
  const old = record('old', 1, '旧问题', answered('旧答案'));
  const pending = record('pending', 2, '今天风大吗');
  const responses = [{ records: [old] }, { records: [pending, old] }];
  let index = 0;
  const manager = new MiMessageManager({
    getConversations: async () => responses[Math.min(index++, responses.length - 1)],
    sleep: async () => {},
    pendingPollInterval: 50,
    pendingPollTimeout: 300, // 这段时间里会反复拉取
  });

  const lines = await captureLogs(async () => {
    await manager.fetchNextMessage();
    await manager.fetchNextMessage();
  });

  const hits = userLines(lines).filter((line) => line.includes('今天风大吗'));
  assert.equal(hits.length, 1, `同一句话应只记一条，实际记了 ${hits.length} 条`);
});

test('记录正文与原生回答状态，便于判断是走原生还是走外挂模型', async () => {
  const responses = [
    { records: [record('old', 1, '旧问题', answered('旧答案'))] },
    { records: [record('native', 2, '今天天气', answered('今天晴')), record('old', 1, '旧问题')] },
  ];
  let index = 0;
  const manager = new MiMessageManager({
    getConversations: async () => responses[Math.min(index++, responses.length - 1)],
    sleep: async () => {},
    pendingPollInterval: 50,
    pendingPollTimeout: 100,
  });

  const lines = await captureLogs(async () => {
    await manager.fetchNextMessage();
    await manager.fetchNextMessage();
  });

  const line = userLines(lines).find((item) => item.includes('今天天气'));
  assert.ok(line, '没有记录「今天天气」这条消息');
  assert.match(line, /nativeAnswer=TTS:今天晴/, '日志里应带上小爱的原生回答，便于判断是否被接管');
});
