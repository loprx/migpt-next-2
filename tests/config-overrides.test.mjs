import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

/**
 * 覆盖层的取值与容错。
 *
 * 运行期配置不再来自文件：调用方把设置库里读出的「点分路径 → 值」整张 Map 交给
 * `loadAppSettings`。所以这里盯的是同一组老问题，只是载体变了：
 *
 * - 覆盖值能压过默认值；
 * - 类型/枚举/越界写错要报出来并回落默认值，而不是让服务起不来或静默取错值；
 * - 不认识的键不算错误（升级/回退跨版本时必须能跑）；
 * - 凭据永远不从覆盖层读（只认环境变量与密钥表）。
 *
 * 工程里不会有「未登记的键」，但库可能被旧版本或手工写入过，所以「未知键忽略」仍是
 * 必须成立的性质。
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

const kTouchedEnv = [
  'LOCATION',
  'LOG_LEVEL',
  'LOG_FORMAT',
  'LOG_LLM_DUMP',
  'AMAP_API_KEY',
  ...kAmapEnv,
];

/** 清掉会干扰判定的环境变量后跑一次 */
function withEnv(vars, run) {
  const saved = new Map(kTouchedEnv.map((name) => [name, process.env[name]]));
  for (const name of kTouchedEnv) delete process.env[name];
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

/** 用一份覆盖 Map 装载；`overrides` 可以是二维数组或 Map */
function withOverrides(overrides, run) {
  const map = overrides instanceof Map ? overrides : new Map(Object.entries(overrides));
  return withEnv({}, () => run(loadAppSettings(map)));
}

// ── 覆盖层的取值与容错 ───────────────────────────────────────────────────

test('覆盖值压过默认值，块标量原样成为配置值', () => {
  withOverrides(
    {
      'profile.location': '芜湖',
      'prompt.system': '第一行。\n第二行。\n',
    },
    (settings) => {
      assert.equal(settings.configFile.loaded, true);
      assert.equal(settings.profile.location, '芜湖');
      assert.equal(settings.prompt.system, '第一行。\n第二行。\n', '换行必须保留');
      assert.deepEqual(settings.invalid, []);
    },
  );
});

test('未登记的键被忽略，且不算配置错误', () => {
  withOverrides(
    {
      'profile.location': '合肥',
      _comment: '这一行是给人看的',
      'someFutureKey.nested': 1,
    },
    (settings) => {
      assert.equal(settings.profile.location, '合肥');
      assert.deepEqual(settings.invalid, [], '不认识的键不该被报成无效项');
    },
  );
});

test('类型写错：该项回落默认值，并记进 invalid', () => {
  withOverrides({ 'log.llmDump': 'yes' }, (settings) => {
    assert.equal(settings.log.llmDump, false, '写错就用默认值');
    assert.equal(settings.invalid.length, 1);
    assert.match(settings.invalid[0], /log\.llmDump/);
    assert.match(settings.invalid[0], /布尔值/);
  });
});

test('枚举写错：该项回落默认值，并记进 invalid', () => {
  withOverrides({ 'log.level': 'verbose' }, (settings) => {
    assert.equal(settings.log.level, 'info');
    assert.equal(settings.invalid.length, 1);
    assert.match(settings.invalid[0], /log\.level/);
  });
});

test('数值越界：该项回落默认值，并记进 invalid', () => {
  withOverrides({ 'server.port': 0 }, (settings) => {
    assert.equal(settings.port, 3000, '端口不能是 0');
    assert.equal(settings.invalid.length, 1);
    assert.match(settings.invalid[0], /server\.port/);
  });
});

test('坏值只影响那一项：同一份覆盖里其它项照常生效', () => {
  withOverrides({ 'log.level': 'verbose', 'log.format': 'json' }, (settings) => {
    assert.equal(settings.log.level, 'info', '坏的那项回落默认值');
    assert.equal(settings.log.format, 'json', '好的那项照常生效');
    assert.equal(settings.invalid.length, 1);
  });
});

// ── 三层优先级 ───────────────────────────────────────────────────────────

test('覆盖值压过默认值', () => {
  withOverrides({ 'profile.location': '芜湖' }, (settings) => {
    assert.equal(settings.profile.location, '芜湖');
    assert.deepEqual(settings.invalid, []);
  });
});

test('环境变量压过覆盖值，且不算无效项', () => {
  withEnv({ LOCATION: '北京' }, () => {
    const settings = loadAppSettings(new Map([['profile.location', '芜湖']]));
    assert.equal(settings.profile.location, '北京');
    assert.deepEqual(settings.invalid, [], '被环境变量覆盖不是配置错误');
  });
});

test('覆盖层没给时用默认值', () => {
  withOverrides({ 'log.format': 'json' }, (settings) => {
    assert.equal(settings.log.format, 'json');
    assert.equal(settings.log.level, 'info', '没配的项用默认值');
  });
});

test('空覆盖 Map 的产物与不传参数逐字段相等', () => {
  const withEmpty = loadAppSettings(new Map());
  const withDefault = loadAppSettings();
  assert.deepEqual(
    { ...withEmpty, configFile: undefined },
    { ...withDefault, configFile: undefined },
  );
});

// ── 凭据不从覆盖层读取 ───────────────────────────────────────────────────

test('覆盖层里写 Key 不会生效：凭据只来自环境变量与密钥表', () => {
  withOverrides(
    {
      'openai.amap.enabled': true,
      'openai.amap.apiKey': 'should-not-be-used',
    },
    (settings) => {
      assert.equal(settings.openai.amap.enabled, true, '开关是配置项，可以从覆盖层来');
      assert.equal(settings.openai.amap.apiKey, '', 'Key 只能来自 AMAP_API_KEY');
    },
  );
});

test('覆盖层里没有 Key 时，环境变量仍然生效', () => {
  withEnv({ AMAP_API_KEY: 'from-env' }, () => {
    const settings = loadAppSettings(new Map([['openai.amap.enabled', true]]));
    assert.equal(settings.openai.amap.apiKey, 'from-env');
  });
});
