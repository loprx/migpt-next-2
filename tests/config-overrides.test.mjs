import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

/**
 * 运行时配置文件的格式与容错。
 *
 * 配置文件是用户唯一会手改的部署产物，所以这里盯的是「改了之后到底有没有生效、
 * 写错了看不看得见」：注释和块标量要能用，类型/枚举/越界要报出来并回落默认值，
 * 凭据不能从文件里读，三层优先级不能颠倒。
 *
 * 每个用例都用 CONFIG_FILE 指向一份临时 YAML，不去碰 /etc/migpt 下的真实文件。
 */

const kAmapEnv = [
  'AMAP_ENABLED',
  'AMAP_API_KEY',
  'AMAP_DEVICE_LOCATION',
  'AMAP_TIMEOUT_MS',
  'AMAP_MAX_RESULTS',
  'AMAP_RADIUS',
  'AMAP_NOTICE',
];

/** 临时目录，用例结束即删 */
function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-cfg-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 写一份临时配置并让 loadAppSettings 去读它；顺带清掉会干扰判定的环境变量 */
function withConfig(yaml, run) {
  return withTempDir((dir) => {
    const path = join(dir, 'app.yaml');
    writeFileSync(path, yaml, 'utf8');

    const touched = ['CONFIG_FILE', 'LOCATION', 'AMAP_ENABLED', 'AMAP_API_KEY', 'LOG_LEVEL'];
    const saved = new Map(touched.map((name) => [name, process.env[name]]));
    const hadAmap = new Map(kAmapEnv.map((name) => [name, process.env[name]]));

    process.env.CONFIG_FILE = path;
    delete process.env.LOCATION;
    delete process.env.LOG_LEVEL;
    for (const name of kAmapEnv) delete process.env[name];

    try {
      return run(loadAppSettings(), path);
    } finally {
      for (const [name, value] of [...saved, ...hadAmap]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
}

/** 在给定环境变量下跑一次 */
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

// ── 3.1 格式、注释与容错 ─────────────────────────────────────────────────

test('注释被忽略，块标量原样成为配置值', () => {
  withConfig(
    `# 顶层注释
profile:
  # 城市写到市级
  location: 芜湖   # 行尾注释

prompt:
  system: |
    第一行。
    第二行。
`,
    (settings, path) => {
      assert.equal(settings.configFile.loaded, true);
      assert.equal(settings.configFile.path, path);
      assert.equal(settings.profile.location, '芜湖');
      assert.equal(settings.prompt.system, '第一行。\n第二行。\n', '块标量的换行必须保留');
      assert.deepEqual(settings.invalid, []);
    },
  );
});

test('未知键被忽略，且不算配置错误', () => {
  withConfig(
    `profile:
  location: 合肥
_comment: 这一行是给人看的
someFutureKey:
  nested: 1
`,
    (settings) => {
      assert.equal(settings.profile.location, '合肥');
      assert.deepEqual(settings.invalid, [], '不认识的键不该被报成无效项');
    },
  );
});

test('类型写错：该项回落默认值，并记进 invalid', () => {
  withConfig(
    `log:
  llmDump: "yes"
`,
    (settings) => {
      assert.equal(settings.log.llmDump, false, '写错就用默认值');
      assert.equal(settings.invalid.length, 1);
      assert.match(settings.invalid[0], /log\.llmDump/);
      assert.match(settings.invalid[0], /布尔值/);
    },
  );
});

test('枚举写错：该项回落默认值，并记进 invalid', () => {
  withConfig(
    `log:
  level: verbose
`,
    (settings) => {
      assert.equal(settings.log.level, 'info');
      assert.equal(settings.invalid.length, 1);
      assert.match(settings.invalid[0], /log\.level/);
    },
  );
});

test('数值越界：该项回落默认值，并记进 invalid', () => {
  withConfig(
    `server:
  port: 0
`,
    (settings) => {
      assert.equal(settings.port, 3000, '端口不能是 0');
      assert.equal(settings.invalid.length, 1);
      assert.match(settings.invalid[0], /server\.port/);
    },
  );
});

test('YAML 语法错误：报告行列位置，服务照常按默认值启动', () => {
  withConfig(
    `profile:
  location: 芜湖
 bad_indent: x
`,
    (settings) => {
      assert.equal(settings.configFile.loaded, false);
      assert.match(settings.configFile.error, /无法解析配置文件/);
      assert.match(settings.configFile.error, /line 3/, '错误里要有行号，否则用户不知道改哪');
      assert.equal(settings.profile.location, '');
    },
  );
});

test('根节点不是映射：也算配置问题，但照常启动', () => {
  withConfig(
    `- a
- b
`,
    (settings) => {
      assert.equal(settings.configFile.loaded, false);
      assert.match(settings.configFile.error, /根节点必须是 YAML 映射/);
    },
  );
});

// ── 3.2 三层优先级 ───────────────────────────────────────────────────────

test('文件值压过默认值', () => {
  withConfig(
    `profile:
  location: 芜湖
`,
    (settings) => {
      assert.equal(settings.profile.location, '芜湖');
      assert.deepEqual(settings.invalid, []);
    },
  );
});

test('环境变量压过文件值，且不算无效项', () => {
  withConfig(
    `profile:
  location: 芜湖
`,
    () => {
      const settings = withEnv({ LOCATION: '北京' }, () => loadAppSettings());
      assert.equal(settings.profile.location, '北京');
      assert.deepEqual(settings.invalid, [], '被环境变量覆盖不是配置错误');
    },
  );
});

test('文件和环境变量都没给时用默认值', () => {
  withConfig(
    `log:
  format: json
`,
    (settings) => {
      assert.equal(settings.log.format, 'json');
      assert.equal(settings.log.level, 'info', '没配的项用默认值');
    },
  );
});

// ── 3.3 凭据不从文件读取 ─────────────────────────────────────────────────

test('文件里写 Key 不会生效：凭据只来自环境变量', () => {
  withConfig(
    `openai:
  amap:
    enabled: true
    apiKey: should-not-be-used
`,
    (settings) => {
      assert.equal(settings.openai.amap.enabled, true, '开关是配置项，可以从文件来');
      assert.equal(settings.openai.amap.apiKey, '', 'Key 只能来自 AMAP_API_KEY');
    },
  );
});

test('文件里没有 Key 时，环境变量仍然生效', () => {
  withConfig(
    `openai:
  amap:
    enabled: true
`,
    () => {
      const settings = withEnv({ AMAP_API_KEY: 'from-env' }, () => loadAppSettings());
      assert.equal(settings.openai.amap.apiKey, 'from-env');
    },
  );
});
