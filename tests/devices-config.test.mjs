import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

import { overridesFromYaml } from './fixtures/yaml-overrides.mjs';

/**
 * 设备只读查询的配置项（tasks 3.3）。
 *
 * 两个值都决定「会不会向米家发 RPC」，所以用例盯的是三件事：
 *
 * - 默认**关闭**：读属性是真实 RPC，有频率限制，而设备页只是偶尔看一眼；
 * - 环境变量能覆盖设置库里的值，优先级不能反；
 * - 写错的值必须**被看见**（进 `invalid` 并回落默认），而不是静默变成某个别的意思——
 *   `DEVICES_MIN_INTERVAL_SECONDS=-1` 若静默当成「每次都读」，用户会以为间隔没生效。
 */

const kTouched = ['DEVICES_ENABLED', 'DEVICES_MIN_INTERVAL_SECONDS'];

/** 在一段环境变量下跑一次，收尾还原，避免用例之间互相污染 */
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
  return withEnv({}, () => run(loadAppSettings(overridesFromYaml(yaml))));
}

test('默认值：关闭、间隔 10 秒', () => {
  withEnv({}, () => {
    const settings = loadAppSettings();
    assert.deepEqual(settings.devices, { enabled: false, minIntervalSeconds: 10 });
  });
});

test('环境变量覆盖：DEVICES_ENABLED=1 与自定义间隔', () => {
  withEnv({ DEVICES_ENABLED: '1', DEVICES_MIN_INTERVAL_SECONDS: '30' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.devices.enabled, true);
    assert.equal(settings.devices.minIntervalSeconds, 30);
  });
});

test('环境变量优先于设置库', () => {
  withOverrides('devices:\n  enabled: true\n  minIntervalSeconds: 60\n', (settings) => {
    // 设置库这一层生效
    assert.equal(settings.devices.enabled, true);
    assert.equal(settings.devices.minIntervalSeconds, 60);
  });

  withEnv({ DEVICES_ENABLED: '0', DEVICES_MIN_INTERVAL_SECONDS: '5' }, () => {
    const settings = loadAppSettings();
    // 环境变量必须盖掉设置库与默认值
    assert.equal(settings.devices.enabled, false);
    assert.equal(settings.devices.minIntervalSeconds, 5);
  });
});

test('设置库里写错类型：回落默认并记进 invalid', () => {
  withOverrides('devices:\n  enabled: "yes-please"\n', (settings) => {
    assert.equal(settings.devices.enabled, false, '类型不对要回落默认值而不是猜');
    assert.ok(
      settings.invalid.some((item) => item.includes('devices.enabled')),
      `写错的项必须被看见：${JSON.stringify(settings.invalid)}`,
    );
  });
});

test('间隔写成负数：拒绝并回落默认，不静默当成「每次都读」', () => {
  withEnv({ DEVICES_MIN_INTERVAL_SECONDS: '-1' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.devices.minIntervalSeconds, 10, '负间隔没有意义，回落默认');
    assert.ok(
      settings.invalid.some((item) => item.includes('DEVICES_MIN_INTERVAL_SECONDS')),
      `越界值必须进 invalid：${JSON.stringify(settings.invalid)}`,
    );
  });
});

test('间隔设为 0 是合法值：表示每次都真读', () => {
  withEnv({ DEVICES_MIN_INTERVAL_SECONDS: '0' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.devices.minIntervalSeconds, 0);
    assert.deepEqual(settings.invalid, [], '0 是「不缓存」，不是错误');
  });
});
