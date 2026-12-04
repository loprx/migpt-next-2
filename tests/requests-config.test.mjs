import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';

/**
 * 请求记录的配置项（tasks 5.5）。
 *
 * 两个值决定「记不记」与「留多少」，用例盯的是三件事：
 *
 * - 默认**开启**，默认上限 2000：这个页面的全部价值就是「刚才那一声发生了什么」，
 *   默认不记等于默认没用；
 * - 保留条数**必须有限**：写一个很大的数字不能被照单全收——这个表每次提问写一行，
 *   没有上限就会把持久卷写满，而那时最先坏的是记忆库；
 * - 越界与非法值必须**被看见**（进 `invalid`），而不是静默变成某个别的意思。
 */

const kTouched = [
  'CONFIG_FILE',
  'REQUESTS_RECORDS_ENABLED',
  'REQUESTS_MAX_ROWS',
  'TOOLS_RECORDS_ENABLED',
  'TOOLS_RECORDS_MAX_ROWS',
];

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

/** 写一份临时配置文件并去掉环境变量，验证「配置文件这一层」的行为 */
function withConfigFile(yaml, run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-requests-cfg-'));
  try {
    const path = join(dir, 'app.yaml');
    writeFileSync(path, yaml, 'utf8');
    return withEnv({}, () => run(loadAppSettings(path)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('默认值：开启、保留 2000 条', () => {
  withEnv({}, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.deepEqual(settings.requests, { enabled: true, maxRows: 2000 });
  });
});

test('与工具记录分开：关掉工具记录不影响请求记录', () => {
  withEnv({ TOOLS_RECORDS_ENABLED: '0' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.tools.records.enabled, false);
    assert.equal(settings.requests.enabled, true, '两个开关回答的是不同的问题，不能联动');
  });

  withEnv({ REQUESTS_RECORDS_ENABLED: '0' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.enabled, false);
    assert.equal(settings.tools.records.enabled, true);
  });
});

test('环境变量覆盖：REQUESTS_RECORDS_ENABLED=0 与自定义上限', () => {
  withEnv({ REQUESTS_RECORDS_ENABLED: '0', REQUESTS_MAX_ROWS: '50' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.enabled, false);
    assert.equal(settings.requests.maxRows, 50);
  });
});

test('配置文件这一层生效，环境变量优先级更高', () => {
  withConfigFile('requests:\n  records:\n    enabled: false\n    maxRows: 300\n', (settings) => {
    assert.equal(settings.requests.enabled, false);
    assert.equal(settings.requests.maxRows, 300);
  });

  withEnv({ REQUESTS_RECORDS_ENABLED: '1', REQUESTS_MAX_ROWS: '10' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.enabled, true);
    assert.equal(settings.requests.maxRows, 10);
  });
});

test('保留条数不能被配成无上限：超上限按上限生效并如实记录', () => {
  withEnv({ REQUESTS_MAX_ROWS: '1000000' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.maxRows, 5000, '必须是有限值，否则会把持久卷写满');
    assert.ok(
      settings.invalid.some((item) => item.includes('requests.records.maxRows')),
      `钳制必须被看见，否则用户以为记录是被丢掉的：${JSON.stringify(settings.invalid)}`,
    );
  });
});

test('上限写成 0 或负数：拒绝并回落默认，不静默变成「永远清空」', () => {
  withEnv({ REQUESTS_MAX_ROWS: '0' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.maxRows, 2000, '0 不是「不保留」的意思');
    assert.ok(
      settings.invalid.some((item) => item.includes('REQUESTS_MAX_ROWS')),
      `越界值必须进 invalid：${JSON.stringify(settings.invalid)}`,
    );
  });

  withEnv({ REQUESTS_MAX_ROWS: '-5' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.maxRows, 2000);
    assert.ok(settings.invalid.some((item) => item.includes('REQUESTS_MAX_ROWS')));
  });
});

test('上限恰好等于硬上限：合法，不进 invalid', () => {
  withEnv({ REQUESTS_MAX_ROWS: '5000' }, () => {
    const settings = loadAppSettings('/nonexistent/app.yaml');
    assert.equal(settings.requests.maxRows, 5000);
    assert.deepEqual(settings.invalid, [], '边界值本身不是错误');
  });
});

test('配置文件里写错类型：回落默认并记进 invalid', () => {
  withConfigFile('requests:\n  records:\n    enabled: "maybe"\n', (settings) => {
    assert.equal(settings.requests.enabled, true, '类型不对要回落默认值而不是猜');
    assert.ok(
      settings.invalid.some((item) => item.includes('requests.records.enabled')),
      `写错的项必须被看见：${JSON.stringify(settings.invalid)}`,
    );
  });
});
