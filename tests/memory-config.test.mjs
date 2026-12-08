import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

import { overridesFromYaml } from './fixtures/yaml-overrides.mjs';

/**
 * 记忆层的配置项（tasks 1.6）。
 *
 * 盯两件事：默认值必须与 design「P0 默认开启、不改变对外行为」一致，且**写错**
 * 的时候要落到默认值并在 `invalid` 里留痕——记忆配错了不该让服务起不来，但也
 * 不能让用户以为自己配上了。
 */

const kMemoryEnv = [
  'MEMORY_ENABLED',
  'MEMORY_DIR',
  'MEMORY_TTL_SECONDS',
  'MEMORY_MAX_TURNS',
  'MEMORY_HISTORY_RETENTION_DAYS',
];

/** 把一段 YAML 当作设置库覆盖装载，并清掉干扰判定的环境变量 */
function withConfig(yaml, run) {
  const saved = new Map(kMemoryEnv.map((name) => [name, process.env[name]]));
  for (const name of kMemoryEnv) delete process.env[name];
  const overrides = overridesFromYaml(yaml);
  try {
    return run(loadAppSettings(overrides), overrides);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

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

test('默认值：开启、落在持久卷、静默 600 秒、条数跟随历史上限', () => {
  withConfig('profile:\n  location: 合肥\n', (settings) => {
    assert.deepEqual(settings.memory, {
      enabled: true,
      // 容器内除 /data 外都不可写（镜像层只读），默认值必须落在这里
      dir: '/data/memory',
      ttlSeconds: 600,
      // 0 = 跟随 context.historyMaxLength，两个口径必须一致
      maxTurns: 0,
      // 历史对话保留：会话页可见范围 / turns 清理 / 情节召回共用一个数。
      // 默认 7 天 = 引入本设置之前的情节保留期，不悄悄把数据留久。
      historyRetention: '7d',
      // 情节检索（P3）不再有自己的保留期：maxEntries 与预算仍在
      episode: { enabled: true, maxEntries: 2000, budgetChars: 400 },
      // 长期事实（P1）：默认开启也不花钱——写入只发生在蒸馏产出时，而蒸馏默认关闭
      facts: { enabled: true, maxEntries: 200, minConfidence: 0.5 },
      // 注入预算（design D8）：事实 ≤400 + 情节 ≤400，合计硬上限 800
      // 情节层的配额只有一处：`episode.budgetChars`。配两处必然有一天对不上。
      budget: { factsChars: 400, totalChars: 800 },
      // 蒸馏默认关闭（design Migration Plan 第 2 条）：它要花模型调用
      distill: {
        enabled: false,
        silenceSeconds: 60,
        dailyBudget: 200,
        maxTurns: 20,
        // 写入门槛比注入门槛（0.5）更严：宁可少记，也不要记错
        minConfidence: 0.6,
        // 蒸馏单独配模型：按对话段的量算，用便宜的小模型就够
        model: 'deepseek-chat',
      },
    });
    assert.deepEqual(settings.invalid, []);
  });
});

test('环境变量覆盖：MEMORY_* 全部生效', () => {
  withConfig('', () =>
    withEnv(
      {
        MEMORY_ENABLED: '0',
        MEMORY_DIR: '/tmp/mem-test',
        MEMORY_TTL_SECONDS: '120',
        MEMORY_MAX_TURNS: '6',
        MEMORY_HISTORY_RETENTION_DAYS: '30',
      },
      () => {
        const settings = loadAppSettings();
        assert.equal(settings.memory.enabled, false, 'MEMORY_ENABLED=0 必须能一键回到旧行为');
        assert.equal(settings.memory.dir, '/tmp/mem-test');
        assert.equal(settings.memory.ttlSeconds, 120);
        assert.equal(settings.memory.maxTurns, 6);
        // 环境变量写纯天数最自然：`30` 与 `30d` 等价
        assert.equal(settings.memory.historyRetention, '30d');
      },
    ),
  );
});

test('历史保留期的两种写法：token 与纯天数都认，「0」表示永久', () => {
  for (const [raw, expected] of [
    ['90d', '90d'],
    ['90', '90d'],
    ['forever', 'forever'],
    ['0', 'forever'],
  ]) {
    withConfig(`memory:\n  historyRetention: ${raw}\n`, (settings) => {
      assert.equal(settings.memory.historyRetention, expected, `${raw} 应解析为 ${expected}`);
    });
  }

  // 认不出来就回落默认 + 留痕：静默按 7 天跑会让人以为「永久」没生效
  withConfig(`memory:\n  historyRetention: 3w\n`, (settings) => {
    assert.equal(settings.memory.historyRetention, '7d');
    assert.match(settings.invalid.join('\n'), /memory\.historyRetention/);
  });
});

test('设置库也能改，且环境变量优先级更高', () => {
  withConfig(
    `memory:
  enabled: false
  dir: /data/from-file
  ttlSeconds: 300
  maxTurns: 8
`,
    (settings) => {
      assert.equal(settings.memory.enabled, false);
      assert.equal(settings.memory.dir, '/data/from-file');
      assert.equal(settings.memory.ttlSeconds, 300);
      assert.equal(settings.memory.maxTurns, 8);
    },
  );

  withConfig(`memory:\n  dir: /data/from-file\n`, () =>
    withEnv({ MEMORY_DIR: '/data/from-env' }, () => {
      assert.equal(loadAppSettings().memory.dir, '/data/from-env');
    }),
  );
});

test('非法值回落默认并记入 invalid，而不是让服务起不来', () => {
  withConfig(
    `memory:
  enabled: 'yes please'
  ttlSeconds: 0
  maxTurns: -3
`,
    (settings) => {
      // 记忆是增强项：配错只报告，不阻断启动（与 ConfigFileState 的既有风格一致）
      assert.deepEqual(settings.memory, {
        enabled: true,
        dir: '/data/memory',
        ttlSeconds: 600,
        maxTurns: 0,
        historyRetention: '7d',
        episode: { enabled: true, maxEntries: 2000, budgetChars: 400 },
        facts: { enabled: true, maxEntries: 200, minConfidence: 0.5 },
        budget: { factsChars: 400, totalChars: 800 },
        distill: {
          enabled: false,
          silenceSeconds: 60,
          dailyBudget: 200,
          maxTurns: 20,
          minConfidence: 0.6,
          model: 'deepseek-chat',
        },
      });
      const invalid = settings.invalid.join('\n');
      assert.match(invalid, /memory\.enabled/);
      assert.match(invalid, /memory\.ttlSeconds/);
      assert.match(invalid, /memory\.maxTurns/);
    },
  );
});
