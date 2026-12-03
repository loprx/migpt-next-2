import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

/**
 * 记忆层的配置项（tasks 1.6）。
 *
 * 盯两件事：默认值必须与 design「P0 默认开启、不改变对外行为」一致，且**写错**
 * 的时候要落到默认值并在 `invalid` 里留痕——记忆配错了不该让服务起不来，但也
 * 不能让用户以为自己配上了。
 */

const kMemoryEnv = ['MEMORY_ENABLED', 'MEMORY_DIR', 'MEMORY_TTL_SECONDS', 'MEMORY_MAX_TURNS'];

/** 在临时目录里放一份 YAML 并清掉干扰判定的环境变量 */
function withConfig(yaml, run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-memcfg-'));
  const path = join(dir, 'app.yaml');
  writeFileSync(path, yaml, 'utf8');

  const touched = ['CONFIG_FILE', ...kMemoryEnv];
  const saved = new Map(touched.map((name) => [name, process.env[name]]));
  process.env.CONFIG_FILE = path;
  for (const name of kMemoryEnv) delete process.env[name];

  try {
    return run(loadAppSettings(), path);
  } finally {
    for (const name of kMemoryEnv) delete process.env[name];
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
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
      // 情节检索（P3）与工作记忆是两套保留期：这里按天，上面的 ttlSeconds 按分钟
      episode: { enabled: true, days: 7, maxEntries: 2000, budgetChars: 400 },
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
      },
      () => {
        const settings = loadAppSettings();
        assert.equal(settings.memory.enabled, false, 'MEMORY_ENABLED=0 必须能一键回到旧行为');
        assert.equal(settings.memory.dir, '/tmp/mem-test');
        assert.equal(settings.memory.ttlSeconds, 120);
        assert.equal(settings.memory.maxTurns, 6);
      },
    ),
  );
});

test('配置文件也能改，且环境变量优先级更高', () => {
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
        episode: { enabled: true, days: 7, maxEntries: 2000, budgetChars: 400 },
      });
      const invalid = settings.invalid.join('\n');
      assert.match(invalid, /memory\.enabled/);
      assert.match(invalid, /memory\.ttlSeconds/);
      assert.match(invalid, /memory\.maxTurns/);
    },
  );
});
