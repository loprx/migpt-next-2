import assert from 'node:assert/strict';
import test from 'node:test';

import config from '../config.js';

function createEngine(calls, { abortResult = true } = {}) {
  return {
    config,
    speaker: {
      async abortXiaoAI() {
        calls.push(['abort']);
        return abortResult;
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
      return { text: '这是豆包返回的答案' };
    },
  };
}

test('enables model-directed web search', () => {
  assert.equal(config.openai.webSearch?.enabled, true);
  assert.equal(config.openai.webSearch?.strategy, 'hybrid');
});

test('uses the L05B MIoT text action for thinking and the AI answer', async () => {
  const calls = [];
  const message = {
    id: 'message-1',
    sender: 'user',
    text: '华为是一家什么样的公司',
    timestamp: 1,
  };
  const engine = createEngine(calls);

  const reply = await config.onMessage(engine, message);

  assert.deepEqual(calls, [
    ['abort'],
    ['tts', 5, 3, '正在思考中'],
    ['askAI', message.text, { stream: false }],
    ['tts', 5, 3, '这是豆包返回的答案'],
  ]);
  assert.deepEqual(reply, { handled: true });
});

test('keeps a useful native XiaoAI answer without interrupting it', async () => {
  const calls = [];
  const message = {
    id: 'message-native',
    sender: 'user',
    text: '今天杭州天气怎么样',
    timestamp: 2,
    metadata: {
      xiaoAIAnswer: '今天杭州晴到多云，最高气温三十八度。',
      xiaoAIAnswerType: 'TTS',
    },
  };

  const reply = await config.onMessage(createEngine(calls), message);

  assert.deepEqual(calls, []);
  assert.deepEqual(reply, { handled: true });
});

test('uses the external LLM for explicit XiaoAI failure answers', async () => {
  const failures = [
    '这个我不知道',
    '抱歉，我暂时无法回答',
    '这个问题我回答不了',
    '我没听懂你说什么',
    '你可以换个问题',
    '被你问住了，看来要更努力学习了',
    '每个问题你都问住了，看来我要更努力学习了',
    '本设备暂不支持该功能，请前往手机小爱查询',
    '这个我暂时还回答不上诶，我要再学习学习',
    '这个问题把我难住了，我会继续努力的',
    '被难住了诶，看我还要再学习一下',
  ];

  for (const [index, xiaoAIAnswer] of failures.entries()) {
    const calls = [];
    const message = {
      id: `message-failure-${index}`,
      sender: 'user',
      text: '这是一个小爱不会的问题',
      timestamp: 3 + index,
      metadata: { xiaoAIAnswer, xiaoAIAnswerType: 'TTS' },
    };

    await config.onMessage(createEngine(calls), message);

    assert.deepEqual(calls, [
      ['abort'],
      ['tts', 5, 3, '正在思考中'],
      ['askAI', message.text, { stream: false }],
      ['tts', 5, 3, '这是豆包返回的答案'],
    ]);
  }
});

test('continues to the thinking prompt when native playback cannot be stopped', async () => {
  const calls = [];
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    await config.onMessage(createEngine(calls, { abortResult: false }), {
      id: 'message-stop-failed',
      sender: 'user',
      text: '小爱不会的问题',
      timestamp: 99,
      metadata: { xiaoAIAnswer: '被你问住了', xiaoAIAnswerType: 'TTS' },
    });
  } finally {
    console.warn = originalWarn;
  }

  assert.match(warnings[0], /未能确认已停止小爱原生播报/);
  assert.deepEqual(calls, [
    ['abort'],
    ['tts', 5, 3, '正在思考中'],
    ['askAI', '小爱不会的问题', { stream: false }],
    ['tts', 5, 3, '这是豆包返回的答案'],
  ]);
});

// ── 示例配置的设备段（add-home-device-tool tasks 2.2） ───────────────────────

test('示例配置写明 homeDevice 段，取值与代码默认值一致', async () => {
  const { kDefaultOpenAIConfig } = await import('../packages/openai/dist/config.js');

  // 示例被本文件 import 成功本身就说明它能被加载；这里再钉住默认值，
  // 避免示例与代码默认值悄悄漂移（文档说默认 6 台、代码却改了 10 台）。
  assert.deepEqual(config.openai.homeDevice, kDefaultOpenAIConfig.homeDevice);

  // 示例里的凭据必须是占位符，不能是真实值
  assert.match(config.speaker.password, /xxxx/i);
  assert.match(config.openai.apiKey, /xxx/i);
});

// ── 设备问法强制接管（add-home-device-tool tasks 4.2） ─────────────────────────

/** 带原生回答的消息：不接管的话这条回答会被保留、模型根本不会被调用 */
const nativeMessage = (text, answer, timestamp = 10) => ({
  id: `message-native-${timestamp}`,
  sender: 'user',
  text,
  timestamp,
  metadata: { xiaoAIAnswer: answer, xiaoAIAnswerType: 'TTS' },
});

test('设备问法：有原生回答也照样走模型，不被「保留小爱原生回答」挡住', async () => {
  assert.equal(config.openai.homeDevice?.enabled, true, '示例默认开启，接管才生效');

  const calls = [];
  const message = nativeMessage('现在功耗多少', '这个我暂时还不清楚哦');

  const reply = await config.onMessage(createEngine(calls), message);

  assert.deepEqual(
    calls,
    [
      ['abort'],
      ['tts', 5, 3, '正在思考中'],
      ['askAI', '现在功耗多少', { stream: false }],
      ['tts', 5, 3, '这是豆包返回的答案'],
    ],
    '设备问答的数据只有模型 + 工具拿得到，原生回答再好也答不了读数',
  );
  assert.deepEqual(reply, { handled: true });
});

test('非设备问法：仍保留小爱的原生回答，不触发任何模型调用', async () => {
  const calls = [];
  const message = nativeMessage('今天杭州天气怎么样', '今天杭州晴到多云，最高气温三十八度。', 11);

  const reply = await config.onMessage(createEngine(calls), message);

  assert.deepEqual(calls, [], '非设备问法照旧保留原生回答');
  assert.deepEqual(reply, { handled: true });
});

test('关掉 homeDevice：设备问法回到原策略，原生回答仍被保留', async () => {
  const calls = [];
  const engine = createEngine(calls);
  engine.config = {
    ...config,
    openai: { ...config.openai, homeDevice: { ...config.openai.homeDevice, enabled: false } },
  };
  const message = nativeMessage('现在功耗多少', '这个我暂时还不清楚哦', 12);

  const reply = await config.onMessage(engine, message);

  assert.deepEqual(calls, [], '工具不可用时硬接管只会让小爱原本能答的话也丢掉');
  assert.deepEqual(reply, { handled: true });
});
