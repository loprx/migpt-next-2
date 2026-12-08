import assert from 'node:assert/strict';
import test from 'node:test';

import { MiService } from '../packages/next/dist/service.js';
import { MiSpeaker } from '../packages/next/dist/speaker.js';

test('abortXiaoAI returns the underlying MiNA stop result', async () => {
  const original = MiService.MiNA;
  try {
    MiService.MiNA = { stop: async () => true };
    assert.equal(await MiSpeaker.abortXiaoAI(), true);

    MiService.MiNA = { stop: async () => false };
    assert.equal(await MiSpeaker.abortXiaoAI(), false);
  } finally {
    MiService.MiNA = original;
  }
});

/**
 * 下面这组锁住「串行播报」的地基。
 *
 * `MiNA.play` 只等指令回执、不等播放结束，所以 `SpeakerManager.play` 必须在
 * `blocking: true` 时自己等到念完——否则下一句直接发出去会互相打断，
 * 听起来像抢话，比整段播报更差。
 *
 * 同时必须保证：不传 `blocking` 时行为与改动前完全一致（发完即返回），
 * 因为默认 `_response` 之外的调用方都靠这个语义。
 */

function fakeMina({ playResult = true, statusSequence = ['idle'] } = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async play({ text, url } = {}) {
      calls.push(['play', text ?? url]);
      return playResult;
    },
    async getStatus() {
      calls.push(['getStatus']);
      const status = statusSequence[Math.min(index++, statusSequence.length - 1)];
      return { status, volume: 50 };
    },
    async stop() {
      calls.push(['stop']);
      return true;
    },
  };
}

test('blocking: true 会等到播放结束后才返回', async () => {
  const original = MiService.MiNA;
  const mina = fakeMina({ statusSequence: ['playing', 'playing', 'idle'] });
  try {
    MiService.MiNA = mina;
    const ok = await MiSpeaker.play({ text: '好。', blocking: true });

    assert.equal(ok, true);
    // 先发 TTS，然后至少查过一次状态——这就是「等它念完」的证据
    assert.equal(mina.calls[0][0], 'play');
    assert.equal(mina.calls[0][1], '好。');
    assert.ok(
      mina.calls.some(([name]) => name === 'getStatus'),
      'blocking 时必须查询播放状态',
    );
  } finally {
    MiService.MiNA = original;
  }
});

test('不传 blocking 时行为与改动前一致：发完即返回，不查状态', async () => {
  const original = MiService.MiNA;
  const mina = fakeMina({ statusSequence: ['playing'] });
  try {
    MiService.MiNA = mina;
    const ok = await MiSpeaker.play({ text: '这句话不该等。' });

    assert.equal(ok, true);
    assert.deepEqual(
      mina.calls,
      [['play', '这句话不该等。']],
      '不阻塞时不得额外查询状态，否则每条播报都会变慢',
    );
  } finally {
    MiService.MiNA = original;
  }
});

test('播放指令失败时不进入等待（没什么可等）', async () => {
  const original = MiService.MiNA;
  const mina = fakeMina({ playResult: false, statusSequence: ['playing', 'idle'] });
  try {
    MiService.MiNA = mina;
    const ok = await MiSpeaker.play({ text: '发不出去。', blocking: true });

    assert.equal(ok, false);
    assert.deepEqual(
      mina.calls.filter(([name]) => name === 'getStatus'),
      [],
      'TTS 指令失败时不应再去等播放结束',
    );
  } finally {
    MiService.MiNA = original;
  }
});

test('音频链接播放不走等待逻辑', async () => {
  const original = MiService.MiNA;
  const mina = fakeMina({ statusSequence: ['playing', 'idle'] });
  try {
    MiService.MiNA = mina;
    const ok = await MiSpeaker.play({ url: 'https://example.com/a.mp3', blocking: true });

    assert.equal(ok, true);
    assert.deepEqual(
      mina.calls,
      [['play', 'https://example.com/a.mp3']],
      'url 播放有自己的一套状态，本次不改它的行为',
    );
  } finally {
    MiService.MiNA = original;
  }
});
