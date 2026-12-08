import assert from 'node:assert/strict';
import test from 'node:test';

import { createConfig, loadAppSettings } from '../packages/server/dist/config.js';
import { kDefaultStreamResponseConfig } from '../packages/stream/dist/config.js';

import { overridesFromYaml } from './fixtures/yaml-overrides.mjs';

/**
 * 分句与播报的配置（tasks 2.2）。
 *
 * 关注三件事：
 *
 * - **默认值**：`stream.playback` 默认开启、最短分片 8 字、等待上限 30 秒——
 *   升级后应当立刻早出声，而不是要先改一份配置；
 * - **能关**：`STREAM_PLAYBACK=false` 要真的把 switch 关掉（回退到整段播报），
 *   且最短分片与等待上限都能单独覆盖；
 * - **写错能被看见**：非法值回落默认并进 `invalid`，不能静默变成某个别的意思。
 *
 * 还有一条与 `@mi-gpt/stream` 的对齐断言：服务端把最短分片送进 `ChatBot.init`，
 * 如果两处默认值不一致，页面显示的值与实际分句对不上，而两边都不会报错。
 */

const kTouched = [
  'STREAM_PLAYBACK',
  'MIN_REPLY_LENGTH',
  'STREAM_PLAYBACK_TIMEOUT_MS',
  'MAX_REPLY_LENGTH',
  'MI_USER_ID',
  'MI_PASSWORD',
  'MI_DID',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
];

function withEnv(vars, run) {
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];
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

function withOverrides(yaml, run) {
  return withEnv({}, () => run(loadAppSettings(overridesFromYaml(yaml))));
}

test('默认值：边生成边播开启，最短分片 8 字，等待上限 30 秒', () => {
  withEnv({}, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.playback, true);
    assert.equal(settings.stream.minReplyLength, 8);
    assert.equal(settings.stream.playbackTimeoutMs, 30000);
    assert.deepEqual(settings.invalid, []);
  });
});

test('最短分片与 @mi-gpt/stream 的默认值一致（否则页面显示与实际分句对不上）', () => {
  withEnv({}, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.minReplyLength, kDefaultStreamResponseConfig.minReplyLength);
  });
});

test('关掉开关：STREAM_PLAYBACK=false 回退整段播报', () => {
  withEnv({ STREAM_PLAYBACK: 'false' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.playback, false);
    assert.equal(settings.invalid.length, 0, '关闭是合法取值，不该进 invalid');
  });

  withEnv({ STREAM_PLAYBACK: '0' }, () => {
    assert.equal(loadAppSettings().stream.playback, false);
  });
});

test('环境变量覆盖最短分片与等待上限', () => {
  withEnv({ MIN_REPLY_LENGTH: '2', STREAM_PLAYBACK_TIMEOUT_MS: '5000' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.minReplyLength, 2);
    assert.equal(settings.stream.playbackTimeoutMs, 5000);
  });
});

test('设置库这一层生效，环境变量优先级更高', () => {
  withOverrides(
    'stream:\n  playback: false\n  minReplyLength: 12\n  playbackTimeoutMs: 8000\n',
    (settings) => {
      assert.equal(settings.stream.playback, false);
      assert.equal(settings.stream.minReplyLength, 12);
      assert.equal(settings.stream.playbackTimeoutMs, 8000);
    },
  );

  // 环境变量必须盖过同一项在设置库里的值
  const overrides = overridesFromYaml('stream:\n  playback: false\n  minReplyLength: 12\n');
  withEnv({ STREAM_PLAYBACK: '1', MIN_REPLY_LENGTH: '4' }, () => {
    const settings = loadAppSettings(overrides);
    assert.equal(settings.stream.playback, true);
    assert.equal(settings.stream.minReplyLength, 4);
  });
});

test('非法值回落默认并记进 invalid', () => {
  withEnv({ STREAM_PLAYBACK: 'maybe' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.playback, true, '写错时保持默认开启，不猜');
    assert.ok(
      settings.invalid.some((item) => item.includes('STREAM_PLAYBACK')),
      `写错的项必须被看见：${JSON.stringify(settings.invalid)}`,
    );
  });

  withEnv({ MIN_REPLY_LENGTH: '0' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.minReplyLength, 8);
    assert.ok(settings.invalid.some((item) => item.includes('MIN_REPLY_LENGTH')));
  });

  withEnv({ STREAM_PLAYBACK_TIMEOUT_MS: '-1' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.stream.playbackTimeoutMs, 30000);
    assert.ok(settings.invalid.some((item) => item.includes('STREAM_PLAYBACK_TIMEOUT_MS')));
  });
});

test('配置文件里写错类型：回落默认并记进 invalid', () => {
  withOverrides('stream:\n  playback: "yes"\n', (settings) => {
    assert.equal(settings.stream.playback, true);
    assert.ok(
      settings.invalid.some((item) => item.includes('stream.playback')),
      `写错的项必须被看见：${JSON.stringify(settings.invalid)}`,
    );
  });
});

test('createConfig 把最短分片送进 ChatBot.init（改一边两处都要生效）', () => {
  withEnv(
    {
      MIN_REPLY_LENGTH: '3',
      MI_USER_ID: 'user',
      MI_PASSWORD: 'pass',
      MI_DID: 'did-1',
      OPENAI_API_KEY: 'sk-test-0001',
      OPENAI_BASE_URL: 'https://example.test/v1',
      OPENAI_MODEL: 'test-model',
    },
    () => {
      const settings = loadAppSettings();
      const config = createConfig(settings, {
        info() {},
        warn() {},
        error() {},
        debug() {},
      });
      assert.equal(config.stream?.minReplyLength, 3);
      assert.equal(config.stream?.maxReplyLength, settings.stream.maxReplyLength);
    },
  );
});
