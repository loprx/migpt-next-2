import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ChatBot } from '../packages/chat/dist/index.js';
import { loadAppSettings } from '../packages/server/dist/config.js';

/**
 * 系统提示词里的时间上下文。
 *
 * 模型训练数据里没有「今天」，不给时间就只能猜：问「今天星期几」时答案会随着
 * 对话发生的日期漂移。这里盯三件事：
 *
 * 1. 默认提示词确实带 `{time}`，且真的被替换成东八区时间（含星期）；
 * 2. 部署者自定义的提示词被**原样**发送，不额外追加时间（优先级在配置文件那边）；
 * 3. 引用了不存在的变量名不会把服务搞挂，占位符原样保留。
 */

const kTimePattern = /\d{4}年\d{2}月\d{2}日星期[一二三四五六日] \d{2}:\d{2}/;

/** 只清掉会干扰判定的环境变量 */
function withEnv(vars, run) {
  const saved = new Map(Object.keys(vars).map((name) => [name, process.env[name]]));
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

/** 让 loadAppSettings 读一份临时配置，避免碰 /etc/migpt 下的真实文件 */
function withConfig(yaml, run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-prompt-'));
  const path = join(dir, 'app.yaml');
  writeFileSync(path, yaml, 'utf8');
  try {
    return withEnv({ CONFIG_FILE: path, LOCATION: undefined }, () => run(loadAppSettings()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 走真实的装配链路取出最终发给模型的 system 消息。
 *
 * 不直接调用 `replaceVars`：那只能证明替换函数本身没错，证明不了「服务实际发出去的
 * 提示词里有时间」。这里把 OpenAI.init 的配置截下来，看的就是最后一刻的文本。
 */
function systemPromptOf(system) {
  const captured = [];
  ChatBot.init({
    prompt: { system },
    openai: { clientOptions: { apiKey: 'test-key' } },
  });
  // 用私有装配入口，避免真的发一次网络请求
  const messages = ChatBot._getMessages({
    id: 'probe-1',
    text: '今天星期几',
    timestamp: Date.parse('2026-12-02T21:03:00+08:00'),
    sender: 'user',
  });
  captured.push(...messages);
  return captured.find((m) => m.role === 'system')?.content ?? '';
}

// ── 6.1 默认提示词就有时间 ─────────────────────────────────────────────────

test('默认提示词包含 {time} 占位符', () => {
  withConfig('server:\n  port: 3000\n', (settings) => {
    assert.match(settings.prompt.system, /\{time\}/, '默认值必须带 {time}，否则模型拿不到时间');
  });
});

test('{time} 被替换成含年/月/日/星期/时分的东八区时间', () => {
  withConfig('server:\n  port: 3000\n', (settings) => {
    const system = systemPromptOf(settings.prompt.system);
    assert.match(system, kTimePattern, `实际提示词：${system}`);
    assert.doesNotMatch(system, /\{time\}/, '替换后不该残留占位符');
  });
});

test('替换出的时间就是消息发生的时间，不是进程启动时间', () => {
  withConfig('server:\n  port: 3000\n', (settings) => {
    const system = systemPromptOf(settings.prompt.system);
    assert.match(system, /2026年12月02日星期三/, '应取消息的 timestamp');
    assert.match(system, /21:03/);
  });
});

// ── 6.2 自定义提示词保持原样 ───────────────────────────────────────────────

test('自定义提示词不含时间变量时，原样发送且不追加时间', () => {
  withConfig(
    `prompt:
  system: 你是一只猫，只用「喵」回答。
`,
    (settings) => {
      const system = systemPromptOf(settings.prompt.system);
      assert.equal(system, '你是一只猫，只用「喵」回答。', '不额外拼时间，尊重部署者的提示词');
      assert.doesNotMatch(system, kTimePattern);
    },
  );
});

test('自定义提示词引用 {time} 时同样被替换', () => {
  withConfig(
    `prompt:
  system: 现在是 {time}。
`,
    (settings) => {
      const system = systemPromptOf(settings.prompt.system);
      assert.match(system, kTimePattern);
      assert.doesNotMatch(system, /\{time\}/);
    },
  );
});

// ── 6.3 未知变量不致命 ─────────────────────────────────────────────────────

test('引用未知变量名时占位符原样保留，不抛错', () => {
  withConfig(
    `prompt:
  system: 时间是 {time}，地点是 {unknownVar}。
`,
    (settings) => {
      const system = systemPromptOf(settings.prompt.system);
      assert.match(system, kTimePattern, '已知变量照常替换');
      assert.match(system, /\{unknownVar\}/, '未知变量原样保留，不抛错');
    },
  );
});
