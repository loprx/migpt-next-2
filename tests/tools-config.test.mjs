import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

import { overridesFromYaml } from './fixtures/yaml-overrides.mjs';

/**
 * 工具清单与调用记录的配置项（tasks 3.5）。
 *
 * 这几个值决定「清单从哪儿读」「要不要留痕」，都是部署时才会改、改错了又不会
 * 立刻报错的类型，所以用例盯的是三件事：
 *
 * - 默认值就是设计里写的那三个（`/data/tools.yaml`、开、5000）；
 * - 环境变量能覆盖，且覆盖后设置库里的旧值不再生效（优先级不能反）；
 * - 越界值要**被看见**：`TOOLS_RECORDS_MAX_ROWS=0` 不是「记 0 条」，而是记进
 *   `invalid` 并回落默认值——静默变成「永远清空」是最糟的解读。
 */

const kTouched = [
  'TOOLS_FILE',
  'TOOLS_RECORDS_ENABLED',
  'TOOLS_RECORDS_MAX_ROWS',
];

/** 一段环境变量下跑一次，收尾还原，避免用例之间互相污染 */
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

/** 把一段 YAML 当作设置库覆盖装载；去掉环境变量只留这一层 */
function withOverrides(yaml, run) {
  const overrides = overridesFromYaml(yaml);
  return withEnv({}, () => run(loadAppSettings(overrides), overrides));
}

test('默认值：/data/tools.yaml、记录开启、保留 5000 行', () => {
  withEnv({}, () => {
    const settings = loadAppSettings();
    assert.deepEqual(settings.tools, {
      file: '/data/tools.yaml',
      records: { enabled: true, maxRows: 5000 },
    });
  });
});

test('环境变量覆盖：三个变量各自生效', () => {
  withEnv(
    {
      TOOLS_FILE: '/etc/migpt/tools.yaml',
      TOOLS_RECORDS_ENABLED: '0',
      TOOLS_RECORDS_MAX_ROWS: '200',
    },
    () => {
      const settings = loadAppSettings();
      assert.deepEqual(settings.tools, {
        file: '/etc/migpt/tools.yaml',
        records: { enabled: false, maxRows: 200 },
      });
      assert.deepEqual(settings.invalid, [], '合法取值不该被记成无效项');
    },
  );
});

test('设置库里既能改清单路径也能关记录，环境变量仍优先', () => {
  withOverrides(
    `tools:
  file: /data/custom-tools.yaml
  records:
    enabled: false
    maxRows: 300
`,
    (settings) => {
      assert.deepEqual(settings.tools, {
        file: '/data/custom-tools.yaml',
        records: { enabled: false, maxRows: 300 },
      });
      assert.deepEqual(settings.invalid, []);
    },
  );

  withOverrides(
    `tools:
  records:
    maxRows: 300
`,
    (settings, overrides) => {
      // 设置库说 300，环境变量说 800：以环境变量为准
      withEnv({ TOOLS_RECORDS_MAX_ROWS: '800' }, () => {
        const overridden = loadAppSettings(overrides);
        assert.equal(overridden.tools.records.maxRows, 800);
      });
      assert.equal(settings.tools.records.maxRows, 300);
    },
  );
});

test('TOOLS_RECORDS_MAX_ROWS=0：记进 invalid 并回落 5000，而不是「记 0 条」', () => {
  withEnv({ TOOLS_RECORDS_MAX_ROWS: '0' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.tools.records.maxRows, 5000, '越界值回落默认，绝不静默变成 0');
    assert.equal(settings.invalid.length, 1, '必须留一条可见的记录');
    assert.match(settings.invalid[0], /TOOLS_RECORDS_MAX_ROWS/);
    assert.match(settings.invalid[0], /不小于 1/);
  });
});

test('TOOLS_RECORDS_MAX_ROWS 不是数字：同样进 invalid', () => {
  withEnv({ TOOLS_RECORDS_MAX_ROWS: '很多' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.tools.records.maxRows, 5000);
    assert.equal(settings.invalid.length, 1);
    assert.match(settings.invalid[0], /TOOLS_RECORDS_MAX_ROWS/);
  });
});

test('设置库里 maxRows 写成 0：同样被拦住', () => {
  withOverrides(
    `tools:
  records:
    maxRows: 0
`,
    (settings) => {
      assert.equal(settings.tools.records.maxRows, 5000);
      assert.equal(settings.invalid.length, 1);
      assert.match(settings.invalid[0], /tools\.records\.maxRows/);
    },
  );
});
