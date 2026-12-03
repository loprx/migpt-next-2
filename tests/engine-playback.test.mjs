import assert from 'node:assert/strict';
import test from 'node:test';

import { playStream } from '../packages/engine/dist/playback.js';

/**
 * 锁住「逐句播出去」这段循环的三条要求（tasks 1.3）：
 *
 * - 三片依次播完；
 * - 第二片时出现新消息 → 立即停止，且不再发第三片；
 * - 引擎停止 → 清空剩余分片。
 *
 * 这段循环原本只存在于引擎默认播报里，server 的 `onMessage` 又自己写了一遍。
 * 抽成一处就是为了避免两条播报路径行为不一致；这里从「播了什么、没播什么」
 * 的角度断言，而不是看内部状态。
 *
 * 用假流而不是真 StreamResponse：真流的分片由「写入节奏 + firstReplyTimeout」
 * 共同决定，同步 write + flush 会把整段一次性提交成一片（实测如此），
 * 拿它做「三片」的断言测到的是分句逻辑，不是这里要验的播放循环。
 */

/** 按给定分片序列逐次吐出，行为与 StreamResponse.read() 的契约一致 */
function fakeStream(chunks) {
  let index = 0;
  let canceled = false;
  return {
    status: 'responding',
    read() {
      if (canceled) {
        return { next: undefined, noMore: true };
      }
      if (index < chunks.length) {
        const next = chunks[index++];
        return { next, noMore: false };
      }
      // 读完了，且消费方读到 noMore 即结束
      return { next: undefined, noMore: true };
    },
    cancel() {
      canceled = true;
      this.status = 'canceled';
      return '';
    },
    get canceled() {
      return canceled;
    },
  };
}

test('三片依次播完，顺序与文本一致', async () => {
  const stream = fakeStream(['第一句。', '第二句。', '第三句。']);
  const played = [];

  const result = await playStream({
    stream,
    play: async (text) => {
      played.push(text);
    },
    pollIntervalMs: 5,
  });

  assert.deepEqual(played, ['第一句。', '第二句。', '第三句。']);
  assert.equal(result.status, 'played');
  assert.deepEqual(result.chunks, played);
});

test('播完第二片时出现新消息：立即停止，不再发第三片', async () => {
  const stream = fakeStream(['第一句。', '第二句。', '第三句。']);
  const played = [];
  let interrupted = false;

  const result = await playStream({
    stream,
    play: async (text) => {
      played.push(text);
      // 第二片播完后用户提出了新问题
      if (played.length === 2) {
        interrupted = true;
      }
    },
    shouldStop: () => interrupted,
    pollIntervalMs: 5,
  });

  assert.deepEqual(played, ['第一句。', '第二句。'], '第三片不得播出');
  assert.equal(result.status, 'canceled');
  assert.equal(stream.canceled, true, '流必须被标记为取消');
});

test('引擎停止时同样立即停止，剩余分片清空', async () => {
  const stream = fakeStream(['第一句。', '第二句。', '第三句。']);
  const played = [];
  let running = true;
  let canceledCalls = 0;

  const result = await playStream({
    stream,
    play: async (text) => {
      played.push(text);
      // 播完第一句后引擎被停了
      if (played.length === 1) {
        running = false;
      }
    },
    shouldStop: () => !running,
    onCancel: () => {
      canceledCalls++;
    },
    pollIntervalMs: 5,
  });

  assert.deepEqual(played, ['第一句。']);
  assert.equal(result.status, 'canceled');
  assert.equal(canceledCalls, 1, '取消时应当触发停播动作');
  // 取消后再读，队列里不应再冒出剩余分片
  assert.equal(stream.read().next, undefined, '取消后不得再有分片可读');
});

test('一条都没念出来时报告 empty', async () => {
  const stream = fakeStream([]);
  const result = await playStream({ stream, play: async () => {}, pollIntervalMs: 5 });
  assert.equal(result.chunks.length, 0);
  assert.equal(result.status, 'empty');
});

test('播放抛错不吞掉：交给调用方处理，已播内容保留在结果里', async () => {
  const stream = fakeStream(['第一句。', '第二句。']);
  const played = [];

  await assert.rejects(
    playStream({
      stream,
      play: async (text) => {
        played.push(text);
        throw new Error('设备断开');
      },
      pollIntervalMs: 5,
    }),
    /设备断开/,
  );

  assert.deepEqual(played, ['第一句。'], '抛错发生在第一片，之后不再继续');
});

test('每段播报前回调 onChunk，段序号从 0 递增', async () => {
  const stream = fakeStream(['甲。', '乙。']);
  const seen = [];

  await playStream({
    stream,
    play: async () => {},
    onChunk: (text, index) => seen.push([text, index]),
    pollIntervalMs: 5,
  });

  assert.deepEqual(seen, [
    ['甲。', 0],
    ['乙。', 1],
  ]);
});
