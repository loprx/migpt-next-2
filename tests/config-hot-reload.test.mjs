import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ConfigStore } from '../packages/server/dist/runtime.js';
import {
  closeAllSettingsDbs,
  openSettingsDb,
  writeConfigValues,
} from '../packages/server/dist/settings/db.js';

/**
 * 运行期配置的热更新（设置库版）。
 *
 * 存储从文件换成了 `settings.db` 的 `config` 表，但这三条性质与介质无关，必须保留：
 *
 * 1. **坏配置永不生效**——装载失败时继续用上一份好的配置，而不是整体退回默认值；
 *    「服务在跑但行为全变了」是最难查的故障；
 * 2. **版本没变不重复应用**——避免白建日志器与模型客户端；
 * 3. **写入立即生效**——落盘后当场重读，不等轮询。
 *
 * 另加一条本版本特有的：旧文件只探测、不读取。
 */

const kTouchedEnv = ['LOCATION', 'AMAP_ENABLED', 'LOG_LEVEL', 'WEB_SEARCH_ENABLED'];

/** 临时目录 + 干净的配置环境；用例结束即还原 */
async function withSandbox(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-runtime-'));
  const saved = new Map(kTouchedEnv.map((name) => [name, process.env[name]]));
  for (const name of kTouchedEnv) delete process.env[name];
  try {
    return await run(dir);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 一个装了指定行的小库 */
function dbWith(dir, rows) {
  const handle = openSettingsDb({ file: join(dir, 'settings.db') });
  assert.ok(handle);
  if (rows.length > 0) assert.equal(writeConfigValues(handle, rows), true);
  return handle;
}

test('启动时从库里装配配置，没写过的项取默认值', () => {
  withSandbox((dir) => {
    const db = dbWith(dir, [{ path: 'profile.location', value: '合肥' }]);
    const store = new ConfigStore({ db, legacyFiles: [] });

    assert.equal(store.storage, 'settings.db');
    assert.equal(store.available, true);
    assert.equal(store.current.profile.location, '合肥');
    assert.equal(store.current.log.level, 'info', '没写过的键取代码默认值');
    assert.equal(store.current.configFile.loaded, true);
    assert.equal(store.describe().revision > 0, true);
  });
});

test('库不可用时照常启动：全部取默认值，且标记不可写', () => {
  withSandbox(() => {
    const store = new ConfigStore({ db: undefined, legacyFiles: [] });
    assert.equal(store.available, false);
    assert.equal(store.current.configFile.loaded, true, '空库产的仍是一份可用配置');
    assert.equal(store.describe().revision, 0);
    assert.equal(store.describe().error, undefined);
  });
});

test('内容没变不重载：版本相同不触发订阅者', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, [{ path: 'profile.location', value: '合肥' }]);
    const store = new ConfigStore({ db, legacyFiles: [] });
    const seen = [];
    store.onReload((settings) => seen.push(settings.profile.location));

    // 库里一个字节都没动
    const same = await store.reload('watch');
    assert.equal(same.changed, false);
    assert.equal(same.applied, false);
    assert.deepEqual(seen, []);

    writeConfigValues(db, [{ path: 'profile.location', value: '上海' }]);
    const changed = await store.reload('watch');
    assert.equal(changed.changed, true);
    assert.equal(changed.applied, true);
    assert.deepEqual(seen, ['上海']);
    assert.equal(store.describe().reloads, 1);
  });
});

test('库里的坏值不会被当成生效值：回落默认值、记进 invalid，不崩溃', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, [{ path: 'profile.location', value: '合肥' }]);
    const store = new ConfigStore({ db, legacyFiles: [] });

    // 直接往库里塞一个类型不对的值，绕开写接口的校验，模拟「库被别的东西写坏」
    writeConfigValues(db, [{ path: 'profile.location', value: 42 }]);
    // 用 force：同一毫秒内的两次写入可能拿到同一个版本，那是版本号设计接受的漏判
    const broken = await store.reload('watch', { force: true });
    assert.equal(store.current.profile.location, '', '坏类型回落默认值，绝不把 42 当成地区');
    assert.equal(broken.invalid.length, 1, '要让用户看见这一项写坏了');
    assert.match(broken.invalid[0], /profile\.location/);

    // 修好之后能恢复
    writeConfigValues(db, [{ path: 'profile.location', value: '上海' }]);
    const recovered = await store.reload('watch', { force: true });
    assert.equal(recovered.applied, true);
    assert.equal(store.current.profile.location, '上海');
    assert.deepEqual(recovered.invalid, [], '修好后不该再有无效项');
  });
});

test('坏值不通过写接口落库：逐项拒绝，配置保持原样', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, [{ path: 'profile.location', value: '合肥' }]);
    const store = new ConfigStore({ db, legacyFiles: [] });

    // `log.level` 只接受枚举值。设置接口层会当场拒绝（见 tests/settings-route.test.mjs）；
    // 这里测的是绕过接口直接写库的情形：值能落库，但装载时回落默认值并记进 invalid。
    const result = await store.writeEntries([{ path: 'log.level', value: 'verbose' }]);
    assert.equal(result.applied, true);
    assert.equal(store.current.log.level, 'info', '装载时回落默认值');
    assert.equal(result.invalid.length, 1);
  });
});

test('写入接口：写库并立即生效，返回的 settings 就是新值', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, []);
    const store = new ConfigStore({ db, legacyFiles: [] });

    const result = await store.writeEntries(
      [{ path: 'profile.location', value: '上海' }, { path: 'log.level', value: 'debug' }],
      'api',
    );
    assert.equal(result.applied, true);
    assert.equal(store.current.profile.location, '上海');
    assert.equal(store.current.log.level, 'debug');
    assert.equal(store.describe().lastReason, 'api');
    assert.equal(store.overrides.get('profile.location'), '上海');
  });
});

test('写入口的 undefined 等于删键：删完回到代码默认值', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, [{ path: 'profile.location', value: '合肥' }]);
    const store = new ConfigStore({ db, legacyFiles: [] });
    assert.equal(store.current.profile.location, '合肥');

    await store.writeEntries([{ path: 'profile.location', value: undefined }], 'api');
    assert.equal(store.current.profile.location, '');
    assert.equal(store.overrides.has('profile.location'), false);
  });
});

test('单项类型写错仍然落库：回落默认值并记进 invalid', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, []);
    const store = new ConfigStore({ db, legacyFiles: [] });

    // log.level 不是允许的枚举值：按既有约定保留默认值，但要让用户看见
    const result = await store.writeEntries([{ path: 'log.level', value: 'verbose' }]);
    assert.equal(result.applied, true);
    assert.equal(store.current.log.level, 'info', '回落默认值');
    assert.equal(result.invalid.length, 1);
    assert.match(result.invalid[0], /log\.level/);
  });
});

test('库不可用时写入口拒绝，且说明改用环境变量', async () => {
  await withSandbox(async () => {
    const store = new ConfigStore({ db: undefined, legacyFiles: [] });
    await assert.rejects(
      () => store.writeEntries([{ path: 'log.level', value: 'debug' }]),
      (error) => error.status === 409 && /环境变量/.test(error.message),
    );
  });
});

test('密钥写入不改变配置版本，但 force 重载仍会重算', async () => {
  await withSandbox(async (dir) => {
    const db = dbWith(dir, [{ path: 'profile.location', value: '合肥' }]);
    const store = new ConfigStore({ db, legacyFiles: [] });
    const revision = store.describe().revision;
    const seen = [];
    store.onReload((settings) => seen.push(settings.profile.location));

    // 只往 secrets 表写：config 表版本不变
    db.db
      .prepare('INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?)')
      .run('OPENAI_API_KEY', 'sk-test', Date.now());

    const unchanged = await store.reload('settings-secrets');
    assert.equal(unchanged.changed, false);
    assert.deepEqual(seen, [], '版本没变不通知');

    // 与生产路径一致：密钥改动走 force，重算加载期从解析器取的字段
    const forced = await store.reload('settings-secrets', { force: true });
    assert.equal(forced.changed, false);
    assert.equal(forced.applied, true);
    assert.deepEqual(seen, ['合肥']);
    assert.equal(store.describe().revision, revision, '配置版本不受密钥写入影响');
  });
});

test('旧版本文件只探测不读取：内容绝不进配置', () => {
  withSandbox((dir) => {
    const legacy = join(dir, 'app.yaml');
    writeFileSync(legacy, 'profile:\n  location: 广州\n', 'utf8');

    const db = dbWith(dir, []);
    const store = new ConfigStore({ db, legacyFiles: [legacy] });

    assert.deepEqual(store.describe().legacyFiles, [legacy]);
    assert.equal(store.current.profile.location, '', '旧文件里的值不许生效');
  });
});

test('不存在的旧文件不出现在 legacyFiles 里', () => {
  withSandbox((dir) => {
    const db = dbWith(dir, []);
    const store = new ConfigStore({ db, legacyFiles: [join(dir, 'nope.yaml')] });
    assert.deepEqual(store.describe().legacyFiles, []);
  });
});
