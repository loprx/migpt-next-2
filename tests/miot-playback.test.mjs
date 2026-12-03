import assert from 'node:assert/strict';
import test from 'node:test';

import {
  estimatePlaybackMs,
  waitForPlaybackEnd,
} from '../packages/miot/dist/playback.js';

/**
 * 锁住「等到播放结束」这个查询的三条出口。
 *
 * 背景：`MiNA.play` 只等指令回执、不等播放结束，所以串行播报必须自己判断
 * 什么时候能发下一段。判断逻辑一旦出错，后果是抢话（更差）或永久卡住（最差）。
 *
 * 三个用例分别对应设备状态的三类现实：
 * - 状态可观测且真的播完了；
 * - 状态始终不可观测（TTS 不反映在 mediaplayer 里，或设备不回报）；
 * - 查询直接抛错（网络抖动、设备离线）。
 *
 * 三者都必须在上限内返回，一个都不许挂住。
 */

test('观察到 playing 后离开 playing，按实际播放结束返回', async () => {
  // 依次回报：idle → playing → playing → idle
  const sequence = ['idle', 'playing', 'playing', 'idle'];
  let index = 0;
  const statusOf = () => sequence[Math.min(index++, sequence.length - 1)];

  const result = await waitForPlaybackEnd({
    text: '这是一句话。',
    getStatus: async () => ({ status: statusOf() }),
    pollIntervalMs: 5,
    msPerChar: 20,
    minEstimateMs: 10,
    maxWaitMs: 5000,
  });

  assert.equal(result.reason, 'left-playing');
  assert.equal(result.observedPlaying, true);
  assert.equal(result.statusErrors, 0);
  assert.ok(result.waitedMs < 5000, '必须在上限内返回');
});

test('状态始终不可观测时，按估算时长等够了就返回，不挂住', async () => {
  let calls = 0;
  const result = await waitForPlaybackEnd({
    text: '这句话有二十个字左右用来估算时长。',
    // 设备永远说 idle：从来没有 playing
    getStatus: async () => {
      calls++;
      return { status: 'idle' };
    },
    pollIntervalMs: 5,
    msPerChar: 5,
    minEstimateMs: 20,
    maxWaitMs: 5000,
  });

  assert.equal(result.reason, 'estimate-elapsed');
  assert.equal(result.observedPlaying, false);
  assert.ok(result.estimatedMs >= 20, '估算时长不应低于下限');
  assert.ok(result.waitedMs >= result.estimatedMs, '必须至少等够估算时长');
  assert.ok(result.waitedMs < 5000, '必须在上限内返回');
  assert.ok(calls > 0, '期间应当有轮询尝试');
});

test('getStatus 抛错时按不可观测处理，不向上抛也不挂住', async () => {
  const result = await waitForPlaybackEnd({
    text: '设备查询一直失败。',
    getStatus: async () => {
      throw new Error('device offline');
    },
    pollIntervalMs: 5,
    msPerChar: 5,
    minEstimateMs: 20,
    maxWaitMs: 5000,
  });

  assert.equal(result.reason, 'estimate-elapsed');
  assert.equal(result.observedPlaying, false);
  assert.ok(result.statusErrors > 0, '应记录查询失败次数');
  assert.ok(result.waitedMs < 5000, '必须在上限内返回');
});

test('状态一直说仍在播放时，撞到上限就返回', async () => {
  const result = await waitForPlaybackEnd({
    text: '短句。',
    getStatus: async () => ({ status: 'playing' }),
    pollIntervalMs: 5,
    msPerChar: 5,
    minEstimateMs: 10,
    maxWaitMs: 60,
  });

  assert.equal(result.reason, 'timeout');
  assert.equal(result.observedPlaying, true);
  assert.ok(result.waitedMs >= 60, '应等满上限');
  assert.ok(result.waitedMs < 2000, '上限之后必须真的返回');
});

test('上限不会被估算时长以外的短值压低：长句仍按估算等待', () => {
  // 20 个字、每字 100ms = 2000ms；传入上限 100ms 也不该把它砍短
  const estimated = estimatePlaybackMs('一'.repeat(20), 100, 10);
  assert.equal(estimated, 2000);
});

test('估算时长：空白不发音，参与计算的只有实字', () => {
  assert.equal(estimatePlaybackMs('', 100, 50), 50);
  assert.equal(estimatePlaybackMs('   \n\t ', 100, 50), 50);
  assert.equal(estimatePlaybackMs('四个字', 100, 10), 300);
});
