import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { ConfigStore } from '../packages/server/dist/runtime.js';
import {
  closeAllSettingsDbs,
  openSettingsDb,
  readConfigRows,
  writeConfigValues,
} from '../packages/server/dist/settings/db.js';

/**
 * 空卷启动与降级（tasks 8.1 / 8.3）。
 *
 * 这个变更最核心的承诺是：**没有配置文件也能完整跑起来**。所以这里不 mock 存储，
 * 而是用真实的「全新空目录」走一遍启动路径：
 *
 * 1. 空目录 + 无行为环境变量 → 一份完整可用的默认配置，且库可写；
 * 2. 设置库文件被删掉 → 重启回到代码默认值，不报错；
 * 3. 库目录只读 → 读取仍然工作、保存失败并说明原因（不是崩溃）。
 *
 * 断言落在「失败会不会被静默吞掉」上：空卷启动若退化成一片空值，用户看到的是
 * 页面全空却没有任何错误——这正是本变更要消灭的那种故障。
 */

const kTouched = [
  'LOCATION',
  'LOG_LEVEL',
  'OPENAI_MODEL',
  'OPENAI_BASE_URL',
  'WEB_SEARCH_ENABLED',
  'AMAP_ENABLED',
  'MARKET_ENABLED',
  'MI_DID',
  'MI_USER_ID',
  'MI_PASSWORD',
  'MI_PASS_TOKEN',
];

/** 临时目录 + 干净的环境变量；用例结束即还原 */
async function withSandbox(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-startup-'));
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];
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

test('8.1 空卷启动：目录里什么都没有也能产出一份完整默认配置', async () => {
  await withSandbox(async (dir) => {
    const dbFile = join(dir, 'nested', 'deep', 'settings.db');
    // 目录链都不存在：`openSettingsDb` 自己创建（全新持久卷的真实形态）
    const db = openSettingsDb({ file: dbFile });
    assert.ok(db, '空卷上应当能建出设置库');

    const store = new ConfigStore({ db, legacyFiles: [] });
    const described = store.describe();

    assert.equal(described.loaded, true);
    assert.equal(described.available, true);
    assert.equal(described.error, undefined);
    assert.deepEqual(described.invalid, []);

    // 关键项都得是「像样的默认值」，不是空壳
    const settings = store.current;
    assert.equal(typeof settings.port, 'number');
    assert.ok(settings.prompt.system.length > 0);
    assert.equal(settings.profile.location, '', '地区默认空，由页面提示补填');
    assert.equal(settings.openai.webSearch.enabled, true, '联网默认开启');
    assert.equal(settings.openai.amap.enabled, true, '高德默认开启');
    assert.equal(settings.openai.market.enabled, true, '行情默认开启');
    assert.equal(settings.openai.webSearch.notice, '我搜索一下');
  });
});

test('8.1 空库与「没有库」产出的默认值逐字段相等', async () => {
  await withSandbox(async (dir) => {
    const db = openSettingsDb({ file: join(dir, 'settings.db') });
    const fromStore = new ConfigStore({ db, legacyFiles: [] }).current;
    const bare = loadAppSettings();

    // 两份都来自同一份代码默认值：空卷不该得到一套不同的值
    assert.deepEqual(JSON.parse(JSON.stringify(fromStore)), JSON.parse(JSON.stringify(bare)));
  });
});

test('8.1 空卷启动能写第一项设置（页面首次保存）', async () => {
  await withSandbox(async (dir) => {
    const db = openSettingsDb({ file: join(dir, 'settings.db') });
    const store = new ConfigStore({ db, legacyFiles: [] });

    const result = await store.writeEntries([{ path: 'profile.location', value: '合肥' }], 'settings');
    assert.equal(result.applied, true);
    assert.equal(store.current.profile.location, '合肥');
    // 写库真的落盘了，不是只在内存里
    assert.deepEqual(readConfigRows(db).get('profile.location'), '合肥');
  });
});

test('8.3 删掉设置库后重启：回到代码默认值，不报错', async () => {
  await withSandbox(async (dir) => {
    const file = join(dir, 'settings.db');
    const db = openSettingsDb({ file });
    assert.ok(db);
    writeConfigValues(db, [{ path: 'profile.location', value: '上海' }]);
    assert.equal(new ConfigStore({ db, legacyFiles: [] }).current.profile.location, '上海');

    // 模拟运维把库删了（或持久卷被重置）
    closeAllSettingsDbs();
    unlinkSync(file);

    const fresh = openSettingsDb({ file });
    assert.ok(fresh, '删库之后应当能重建');
    const store = new ConfigStore({ db: fresh, legacyFiles: [] });
    assert.equal(store.current.profile.location, '', '删库即回默认值');
    assert.equal(store.describe().error, undefined, '删库不是错误');
    assert.equal(store.describe().loaded, true);
  });
});

test('8.3 库只读：读取照常、保存失败并说明原因（不崩溃）', async () => {
  await withSandbox(async (dir) => {
    const file = join(dir, 'settings.db');
    const db = openSettingsDb({ file });
    assert.ok(db);
    writeConfigValues(db, [{ path: 'profile.location', value: '合肥' }]);

    const store = new ConfigStore({ db, legacyFiles: [] });
    assert.equal(store.current.profile.location, '合肥', '只读不影响读取');

    /**
     * 用 `PRAGMA query_only` 模拟只读介质（只读挂载 / 磁盘满的同一后果）：
     * 真实文件系统权限在 WAL 模式下挡不住写入——`-wal` 文件早已建好，改目录权限
     * 不会让 SQLite 写失败，那样测出来的只是「测试没生效」，不是真实降级行为。
     */
    db.db.exec('PRAGMA query_only = ON');
    try {
      const ok = writeConfigValues(db, [{ path: 'profile.location', value: '上海' }]);
      assert.equal(ok, false, '只读库上的写入应当明确失败，而不是假装成功');
      assert.equal(store.current.profile.location, '合肥', '失败时配置保持不变');
    } finally {
      db.db.exec('PRAGMA query_only = OFF');
    }
  });
});

test('8.3 设置库打不开时写入口拒绝保存并提示改环境变量', async () => {
  await withSandbox(async () => {
    const store = new ConfigStore({ db: undefined, legacyFiles: [] });
    assert.equal(store.available, false);
    // 空库情形下仍产出一份可用配置
    assert.equal(store.describe().loaded, true);

    await assert.rejects(
      () => store.writeEntries([{ path: 'log.level', value: 'debug' }]),
      (error) => error.status === 409 && /环境变量/.test(error.message),
    );
  });
});

test('8.3 库里的坏配置不会让启动失败：回落默认值并在 invalid 里留痕', async () => {
  await withSandbox(async (dir) => {
    const db = openSettingsDb({ file: join(dir, 'settings.db') });
    assert.ok(db);
    writeConfigValues(db, [
      { path: 'log.level', value: 'verbose' }, // 非枚举
      { path: 'profile.location', value: 42 }, // 非字符串
      { path: 'server.port', value: 'abc' }, // 非数字
    ]);

    const store = new ConfigStore({ db, legacyFiles: [] });
    const described = store.describe();

    assert.equal(described.loaded, true, '坏配置不能阻止启动');
    assert.equal(store.current.log.level, 'info');
    assert.equal(store.current.profile.location, '');
    assert.equal(store.current.port, 3000);
    assert.equal(described.invalid.length, 3, '三项都要在 /health 里看得见');
  });
});

/* ---------- 8.2 保存即生效（端到端） ---------- */

const { ChatBot } = await import('../packages/chat/dist/index.js');
const { applyWordlistOverrides } = await import('../packages/openai/dist/wordlists.js');
const { detectPlaceQuery } = await import('../packages/openai/dist/tools/place-search.js');

/**
 * 一次保存要同时改到两样东西：`AppSettings`（经 ConfigStore）与词表（经
 * `applyWordlistOverrides`）。两者分开存放，但用户视角是「一次保存」。
 *
 * 这里按 `index.ts` 的 reload 回调顺序走一遍：写库 → 应用设置 → 应用词表，
 * 然后**从真正发往模型的 system 消息**与**真实的地点识别**上验证生效——
 * 只断言配置对象变了，证明不了「下一次提问用的是新值」。
 */
function systemPromptOf(settings, system) {
  ChatBot.init({
    prompt: { system },
    openai: { clientOptions: { apiKey: 'test-key' } },
    context: { historyMaxLength: settings.context.historyMaxLength },
    stream: { maxReplyLength: settings.stream.maxReplyLength },
    memory: () => undefined,
  });
  const messages = ChatBot._getMessages({
    id: 'probe-save',
    text: '今天星期几',
    timestamp: Date.parse('2026-12-02T21:03:00+08:00'),
    sender: 'user',
  });
  return messages.find((m) => m.role === 'system')?.content ?? '';
}

test('8.2 保存后立即生效：新提示词出现在下一次请求，新设施词立即命中', async () => {
  await withSandbox(async (dir) => {
    const db = openSettingsDb({ file: join(dir, 'settings.db') });
    assert.ok(db);
    const store = new ConfigStore({ db, legacyFiles: [] });

    // 一次保存同时改提示词与词表（设置页就是一次 POST 提交多项）
    await store.writeEntries(
      [
        { path: 'prompt.system', value: '你是测试助手，只回答一句话。' },
        { path: 'wordlists.facilities', value: ['社区食堂'] },
      ],
      'settings',
    );

    // 模拟 reload 回调里的词表装配
    applyWordlistOverrides({
      facilities: store.overrides.get('wordlists.facilities'),
    });

    const system = systemPromptOf(store.current, store.current.prompt.system);
    assert.match(system, /你是测试助手，只回答一句话/);
    assert.doesNotMatch(system, /你是小爱同学/, '旧提示词不该还在');

    assert.equal(detectPlaceQuery('附近有社区食堂吗')?.keyword, '社区食堂');
    assert.equal(detectPlaceQuery('附近的药店'), undefined, '整份替换后旧词不再命中');
  });
});

test('8.2 保存后下一次重载沿用库内值，不回到默认', async () => {
  await withSandbox(async (dir) => {
    const file = join(dir, 'settings.db');
    const db = openSettingsDb({ file });
    assert.ok(db);
    const first = new ConfigStore({ db, legacyFiles: [] });
    await first.writeEntries([{ path: 'prompt.system', value: '保存后的提示词' }], 'settings');

    // 用一个新的 store（等价于重启后从同一个库装配）
    const second = new ConfigStore({ db, legacyFiles: [] });
    assert.equal(second.current.prompt.system, '保存后的提示词');
  });
});

test('生产路径：不注入 db 时按 SETTINGS_DB_FILE 打开设置库，页面可写', async () => {
  await withSandbox(async (dir) => {
    // `index.ts` 只传 `{ log }`；以前这里不打开库，导致线上「库可用」永远为假，
    // 设置页整页只读。这条用例钉住「不注入也真的打开了库」。
    const file = join(dir, 'settings.db');
    const saved = process.env.SETTINGS_DB_FILE;
    process.env.SETTINGS_DB_FILE = file;
    try {
      const store = new ConfigStore({ log: { info() {}, warn() {} }, legacyFiles: [] });
      assert.equal(store.available, true, '库应可用，否则页面写不进去');
      assert.equal(store.storage, 'settings.db');

      const result = await store.writeEntries([{ path: 'memory.historyRetention', value: '30d' }], 'settings');
      assert.equal(result.applied, true);
      assert.equal(store.current.memory.historyRetention, '30d');

      // 再开一个 store（等价于重启）：值还在，且确实落在上面那个文件里
      const second = new ConfigStore({ log: { info() {}, warn() {} }, legacyFiles: [] });
      assert.equal(second.current.memory.historyRetention, '30d');
      assert.deepEqual([...readConfigRows(openSettingsDb({ file })).keys()], ['memory.historyRetention']);
    } finally {
      if (saved === undefined) delete process.env.SETTINGS_DB_FILE;
      else process.env.SETTINGS_DB_FILE = saved;
    }
  });
});
