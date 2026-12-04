import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { createConfig } from '../packages/server/dist/config.js';
import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * server 的 `onMessage` 接上流式播报（tasks 4.1–4.4）。
 *
 * 这一层是音箱听到的最终形态，所以断言的是**调用序列**：`tts` 调了几次、
 * 每次念的什么、顺序对不对。四条要求分别对应四个用例组：
 *
 * - 4.1 开关打开 → 按句多次 `tts`；开关关闭 → 只一次 `tts`（整段）；
 * - 4.2 流式报错 / 一个分片都没收到 → 自动非流式补问并整段播，不出现沉默；
 * - 4.3 工具直接答复 → 一次 `tts`，文本与工具给出的逐字一致；
 * - 4.4 播报中用户提出新问题 / 引擎停止 → 不再有新的 `tts`，且停掉设备播放。
 */

const kTouched = [
  'CONFIG_FILE',
  'MI_USER_ID',
  'MI_PASSWORD',
  'MI_DID',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'STREAM_PLAYBACK',
  'MIN_REPLY_LENGTH',
  'MAX_REPLY_LENGTH',
  'WEB_SEARCH_ENABLED',
];

function withEnv(vars, run) {
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];
  process.env.MI_USER_ID = 'user';
  process.env.MI_PASSWORD = 'pass';
  process.env.MI_DID = 'did-1';
  process.env.OPENAI_API_KEY = 'sk-test-0001';
  process.env.OPENAI_BASE_URL = 'https://example.test/v1';
  process.env.OPENAI_MODEL = 'test-model';
  for (const [name, value] of Object.entries(vars)) process.env[name] = value;
  try {
    return run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const kLogger = { info() {}, warn() {}, error() {}, debug() {} };

function withMessageEnv(vars, run) {
  return withEnv(vars, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    const config = createConfig(settings, kLogger);
    return run(config, settings);
  });
}

/** 假流：按给定分片逐次吐出；可以在指定位置触发「用户开口」或「引擎停止」 */
function fakeStream(chunks, { onRead } = {}) {
  let index = 0;
  let canceled = false;
  const stream = {
    status: 'responding',
    done: Promise.resolve({ ok: true }),
    read() {
      if (canceled) return { next: undefined, noMore: true };
      onRead?.(index);
      if (index < chunks.length) {
        return { next: chunks[index++], noMore: false };
      }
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
  return stream;
}

function createEngine(calls, reply, { engine = {} } = {}) {
  return {
    config: {},
    status: 'running',
    lastMsg: undefined,
    speaker: {
      async abortXiaoAI() {
        calls.push(['abort']);
        return true;
      },
      // 返回 false 让 `say` 回落到 MIoT 的 doAction：原有用例就是这样统计
      // 「音箱实际上念了什么」的，这里沿用同一口径便于对照
      async play({ text, blocking }) {
        calls.push(['speaker-play', text, blocking === true]);
        return false;
      },
    },
    MiOT: {
      async doAction(siid, aiid, text) {
        calls.push(['tts', siid, aiid, text]);
        return true;
      },
    },
    async askAI(receivedMessage, options) {
      calls.push(['askAI', receivedMessage.text, options]);
      if (typeof reply === 'function') return reply(receivedMessage, options);
      return reply;
    },
    ...engine,
  };
}

const message = (text = '华为是一家什么样的公司', extra = {}) => ({
  id: `message-${text}`,
  sender: 'user',
  text,
  timestamp: 1,
  ...extra,
});

test('4.1 开关打开：按句多次 tts，文本顺序与分片一致', async () => {
  StreamResponse.init({ maxReplyLength: 200, firstReplyTimeout: 10 });
  await withMessageEnv({ STREAM_PLAYBACK: '1' }, async (config, settings) => {
    assert.equal(settings.stream.playback, true);

    const calls = [];
    const stream = fakeStream(['今天杭州晴。', '最高气温十八度。']);
    const engine = createEngine(calls, { stream });

    const reply = await config.onMessage(engine, message());

    const tts = calls.filter((call) => call[0] === 'tts');
    assert.deepEqual(
      tts.map((call) => call[3]),
      ['正在思考中', '今天杭州晴。', '最高气温十八度。'],
      '思考提示之后逐句播报，顺序不能乱',
    );
    assert.deepEqual(reply, { handled: true });
    // 每一段都必须带 blocking：不带的话下一句会在上一句还没念完时发出去，
    // 听起来像抢话（这正是 design 里点名的「最坏结果」）
    const chunkPlays = calls.filter(
      (call) => call[0] === 'speaker-play' && call[1] !== '正在思考中',
    );
    assert.deepEqual(
      chunkPlays.map((call) => call[2]),
      [true, true],
      '逐句播报必须等每段念完（blocking: true）',
    );
    // askAI 收到的是默认形态（不显式传 stream: false）
    const ask = calls.find((call) => call[0] === 'askAI');
    assert.ok(ask[2]?.stream !== false, '开关打开时不该显式要求非流式');
  });
});

test('4.1 开关关闭：只一次 tts，整段播报', async () => {
  await withMessageEnv({ STREAM_PLAYBACK: '0' }, async (config, settings) => {
    assert.equal(settings.stream.playback, false);

    const calls = [];
    const engine = createEngine(calls, { text: '这是整段回答。' });

    await config.onMessage(engine, message());

    const tts = calls.filter((call) => call[0] === 'tts');
    assert.deepEqual(
      tts.map((call) => call[3]),
      ['正在思考中', '这是整段回答。'],
      '关闭后必须等整段生成完再一次性播',
    );
    const ask = calls.find((call) => call[0] === 'askAI');
    assert.equal(ask[2]?.stream, false, '关闭时应显式要非流式');
  });
});

test('4.2 流式一个分片都没收到：回退非流式整段播，不出现沉默', async () => {
  await withMessageEnv({ STREAM_PLAYBACK: '1' }, async (config) => {
    const calls = [];
    const stream = fakeStream([]);
    const engine = createEngine(calls, (_msg, options) => {
      if (options?.stream === false) return { text: '回退后的完整回答。' };
      return { stream };
    });

    await config.onMessage(engine, message());

    const tts = calls.filter((call) => call[0] === 'tts').map((call) => call[3]);
    assert.deepEqual(tts, ['正在思考中', '回退后的完整回答。']);
    assert.ok(
      calls.some((call) => call[0] === 'askAI' && call[2]?.stream === false),
      '回退时必须再走一次非流式补全',
    );
  });
});

test('4.2 流式报错：同样回退整段播，且不把错误当回答播出去', async () => {
  await withMessageEnv({ STREAM_PLAYBACK: '1' }, async (config) => {
    const calls = [];
    const stream = fakeStream([]);
    stream.done = Promise.resolve({ ok: false, error: new Error('502 upstream') });
    const engine = createEngine(calls, (_msg, options) => {
      if (options?.stream === false) return { text: '补问得到的回答。' };
      return { stream };
    });

    await config.onMessage(engine, message());

    const tts = calls.filter((call) => call[0] === 'tts').map((call) => call[3]);
    assert.deepEqual(tts, ['正在思考中', '补问得到的回答。']);
    assert.ok(!tts.includes('502 upstream'), '错误信息不是回答，不能念出来');
  });
});

test('4.3 工具直接答复：一次 tts，文本与工具给出的完全一致（不分句）', async () => {
  await withMessageEnv({ STREAM_PLAYBACK: '1' }, async (config) => {
    const calls = [];
    // 直接答复里带句号与问号：如果被当成普通流分句，会被切成多段
    const direct = '需要你告诉我一个位置，我才能帮你找附近的药店。';
    // 直接答复由 `chatWithStream` 一次性补写进队列（`writeWhole`），读走一片就结束
    let served = false;
    const stream = {
      status: 'responding',
      done: Promise.resolve({ ok: true }),
      read() {
        if (served) return { next: undefined, noMore: true };
        served = true;
        return { next: direct, noMore: false };
      },
      cancel() {
        this.status = 'canceled';
        return '';
      },
    };
    const engine = createEngine(calls, () => ({ stream }));

    await config.onMessage(engine, message('附近最近的药店在哪'));

    const tts = calls.filter((call) => call[0] === 'tts').map((call) => call[3]);
    assert.deepEqual(tts, ['正在思考中', direct], '直接答复必须一次念完');
  });
});

test('4.4 播报中用户提出新问题：剩余分片不再播，且停掉设备播放', async () => {
  await withMessageEnv({ STREAM_PLAYBACK: '1' }, async (config) => {
    const calls = [];
    const engineRef = { engine: undefined };
    const stream = fakeStream(['第一句。', '第二句。', '第三句。'], {
      onRead(index) {
        // 第二片被取走时，用户已经说了下一句
        if (index === 1) {
          engineRef.engine.lastMsg = { timestamp: 2 };
        }
      },
    });
    const engine = createEngine(calls, { stream });
    engineRef.engine = engine;

    await config.onMessage(engine, message());

    const tts = calls.filter((call) => call[0] === 'tts').map((call) => call[3]);
    assert.deepEqual(tts, ['正在思考中', '第一句。'], '第二句之后不得再有 tts');
    assert.ok(
      calls.filter((call) => call[0] === 'abort').length >= 2,
      '取消时要调用 abortXiaoAI 停掉设备侧播放',
    );
    assert.equal(stream.canceled, true);
  });
});

test('4.4 引擎停止：同样不再播剩余分片', async () => {
  await withMessageEnv({ STREAM_PLAYBACK: '1' }, async (config) => {
    const calls = [];
    const engineRef = { engine: undefined };
    const stream = fakeStream(['第一句。', '第二句。'], {
      onRead(index) {
        if (index === 1) engineRef.engine.status = 'stopped';
      },
    });
    const engine = createEngine(calls, { stream });
    engineRef.engine = engine;

    await config.onMessage(engine, message());

    const tts = calls.filter((call) => call[0] === 'tts').map((call) => call[3]);
    assert.deepEqual(tts, ['正在思考中', '第一句。'], '引擎停止后不得继续播');
    assert.equal(stream.canceled, true);
    assert.ok(
      calls.filter((call) => call[0] === 'abort').length >= 2,
      '引擎停止时也要停掉设备侧当前播放',
    );
  });
});

test('4.3 三种直接答复各播一次：追问位置 / 查无结果 / 地图故障', async () => {
  const { StreamResponse } = await import('../packages/stream/dist/index.js');
  const { placeReply } = await import('../packages/openai/dist/tools/place-search.js');

  const cases = [
    placeReply('clarify', { keyword: '药店' }),
    placeReply('no_matches', { keyword: '科技馆', city: '合肥' }),
    placeReply('unavailable', {}),
  ];

  for (const outcome of cases) {
    // 直接答复由 `chatWithStream` 用 `writeWhole` 一次性写进流（design 决策 5）。
    // 这里只验那一层：整段是否仍然是一个播放单元，不会被句号切开。
    StreamResponse.init({ maxReplyLength: 100, minReplyLength: 8, firstReplyTimeout: 10 });
    const stream = new StreamResponse();
    stream.writeWhole(outcome.text);
    stream.flush();

    const chunks = [];
    while (true) {
      const { next, noMore } = stream.read();
      if (next) chunks.push(next);
      if (noMore) break;
    }

    assert.deepEqual(chunks, [outcome.text], `${outcome.reason}：整段答复只能是一片`);
    assert.equal(await stream.result(), outcome.text);
  }
});
