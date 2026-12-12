import assert from 'node:assert/strict';
import test from 'node:test';

import { createConfig, loadAppSettings } from '../packages/server/dist/config.js';
import { currentTraceId, runWithTrace } from '../packages/server/dist/trace.js';

/**
 * 语音入口真的落库了（tasks 3.3）。
 *
 * 这一条是本变更里最容易被忽略的一半：`/api/ask` 有记录不代表「刚才那一声」有记录。
 * 语音入口以前只开了链路标识、从不把结果交出去，于是请求记录页永远只显示 HTTP
 * 调用——而用户真正在排查的，恰恰是音箱为什么那样回答。
 *
 * 用例盯三件事：分段齐全、原话与回答都在、**没走外接模型时如实标注**（保留小爱
 * 原生回答不是失败，也不是成功作答）。
 */

const kTouched = [
  'MI_USER_ID',
  'MI_PASSWORD',
  'MI_DID',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'STREAM_PLAYBACK',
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

/** 一个记住所有调用的假采集器；形状与 `RequestCapture` 一致 */
function fakeCapture(traceId) {
  const steps = [];
  const calls = [];
  /** 事件发生顺序：用来断言 step 与 finish 的先后（落库之后打点等于没打） */
  const events = [];
  let finished;
  return {
    traceId,
    steps,
    calls,
    events,
    get finished() {
      return finished;
    },
    step(name, options) {
      events.push(`step:${name}`);
      steps.push({ name, ...options });
    },
    question(text) {
      calls.push(['question', text]);
    },
    modelCall(entry) {
      calls.push(['modelCall', entry.kind, entry.stage]);
    },
    toolCall(entry) {
      calls.push(['toolCall', entry.tool]);
    },
    answer(text, by) {
      calls.push(['answer', text, by]);
    },
    finish(options) {
      events.push('finish');
      finished = options;
    },
  };
}

function createEngine(calls, reply) {
  return {
    config: {},
    status: 'running',
    lastMsg: undefined,
    speaker: {
      async abortXiaoAI() {
        return true;
      },
      async play() {
        return false;
      },
    },
    MiOT: {
      async doAction() {
        return true;
      },
    },
    async askAI(_message, _options) {
      calls.push(['askAI']);
      return reply;
    },
  };
}

const message = (text = '合肥今天堵车吗', extra = {}) => ({
  id: `m-${text}`,
  sender: 'user',
  text,
  timestamp: 1,
  ...extra,
});

test('语音入口产生采集记录：分段、原话、回答都在，结局是成功', async () => {
  await withEnv({ STREAM_PLAYBACK: '0' }, async () => {
    const settings = loadAppSettings();
    const captures = [];
    const config = createConfig(
      settings,
      kLogger,
      undefined,
      undefined,
      (traceId) => {
        const capture = fakeCapture(traceId);
        captures.push(capture);
        return capture;
      },
    );

    const calls = [];
    const engine = createEngine(calls, { text: '现在不堵。' });

    const reply = await config.onMessage(engine, message());

    assert.deepEqual(reply, { handled: true });
    assert.equal(captures.length, 1, '一次语音问答应当且只应当开一条记录');

    const capture = captures[0];
    assert.ok(capture.traceId, '语音入口必须拿到自己的链路标识');
    assert.ok(
      capture.steps.some((step) => step.name === 'receive'),
      '收到请求这一段必须有',
    );
    assert.equal(capture.steps[0]?.detail, '原生答复为空，交给 MiGPT');
    assert.deepEqual(capture.calls[0], ['question', '合肥今天堵车吗'], '用户原话要进来');
    /**
     * 用户听到的那句话必须落进记录：只记原话不记回答，请求记录页就只回答得了
     * 「问了什么」，回答了什么得靠再进日志里翻——而那正是本功能要消灭的动作。
     */
    const answer = capture.calls.find((call) => call[0] === 'answer');
    assert.deepEqual(answer, ['answer', '现在不堵。', 'model'], '最终回答要记下来，并标明来自模型');
    assert.equal(capture.finished?.outcome, 'ok');

    /**
     * 「模型作答」这一段必须在 `finish` 之前打：`finish` 会把分段落库，之后再打点
     * 库里那一条永远停在没有 model 段——页面就会把一次成功回答显示成「走到一半」。
     */
    const modelAt = capture.events.indexOf('step:model');
    const finishAt = capture.events.indexOf('finish');
    assert.ok(modelAt >= 0, '模型作答分段不能缺席');
    assert.ok(modelAt < finishAt, `model 段要先于 finish 落库：${capture.events.join(' → ')}`);
  });
});

test('保留小爱原生回答时：记为成功，回答来自小爱而不是模型', async () => {
  await withEnv({ STREAM_PLAYBACK: '0' }, async () => {
    const settings = loadAppSettings();
    const captures = [];
    const config = createConfig(
      settings,
      kLogger,
      undefined,
      undefined,
      (traceId) => {
        const capture = fakeCapture(traceId);
        captures.push(capture);
        return capture;
      },
    );

    const calls = [];
    const engine = createEngine(calls, { text: '不该走到这里' });
    // 小爱自己答上了：这一轮不调外接模型
    const reply = await config.onMessage(engine, message('今天星期几', { metadata: { xiaoAIAnswer: '今天是星期六' } }));

    assert.deepEqual(reply, { handled: true });
    assert.equal(calls.filter((call) => call[0] === 'askAI').length, 0);
    const capture = captures[0];
    assert.ok(capture, '即使没走外接模型，这一声也要留痕');
    assert.equal(capture.steps[0]?.detail, '保留小爱原生答复。小爱原话：今天是星期六');
    /**
     * 这一轮确实答上了，只是答的人是小爱。记为 `ok` 而不是「被中断」：
     * 后者在列表里看起来像出了问题，而正常的语音唤醒恰恰就是这种形态。
     */
    assert.equal(capture.finished?.outcome, 'ok');
    /**
     * 小爱自己答的那句话也要记下来，且**标明不是模型说的**：列表里「答了什么」
     * 要在，标成 `model` 又会在排查时误导「模型明明调过」。
     */
    assert.deepEqual(
      capture.calls.find((call) => call[0] === 'answer'),
      ['answer', '今天是星期六', 'native'],
    );
    // 没调模型就不能有「模型作答」分段，否则页面会显示一个没发生的环节
    assert.equal(
      capture.steps.some((step) => step.name === 'model'),
      false,
      '小爱原生回答那一轮不该出现 model 段',
    );
  });
});

test('抛错时记成失败并带原因', async () => {
  await withEnv({ STREAM_PLAYBACK: '0' }, async () => {
    const settings = loadAppSettings();
    const captures = [];
    const config = createConfig(
      settings,
      kLogger,
      undefined,
      undefined,
      (traceId) => {
        const capture = fakeCapture(traceId);
        captures.push(capture);
        return capture;
      },
    );

    const engine = createEngine([], null);
    engine.askAI = async () => {
      throw new Error('模型挂了');
    };

    await assert.rejects(() => config.onMessage(engine, message()));
    assert.equal(captures[0].finished?.outcome, 'failed');
    assert.match(String(captures[0].finished?.error), /模型挂了/);
  });
});

test('不注入采集工厂时行为不变，也不需要开记录', async () => {
  await withEnv({ STREAM_PLAYBACK: '0' }, async () => {
    const settings = loadAppSettings();
    const config = createConfig(settings, kLogger);
    const calls = [];
    const engine = createEngine(calls, { text: '现在不堵。' });
    const reply = await config.onMessage(engine, message());
    assert.deepEqual(reply, { handled: true });
  });
});

test('语音入口与 HTTP 入口共用同一套标识语义：标识由 runWithTrace 提供', async () => {
  await withEnv({ STREAM_PLAYBACK: '0' }, async () => {
    const settings = loadAppSettings();
    const seen = [];
    const config = createConfig(settings, kLogger, undefined, undefined, (traceId) => {
      seen.push(traceId);
      return fakeCapture(traceId);
    });

    const calls = [];
    await runWithTrace(() => config.onMessage(createEngine(calls, { text: '好' }), message()));
    assert.equal(seen.length, 1);
    assert.match(seen[0], /^t[0-9a-z]+-/, '标识形状与 trace.ts 一致');
  });
});

void currentTraceId;
