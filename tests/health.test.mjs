import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { buildHealth, describeReloadReason } from '../packages/server/dist/health.js';
import { applyLogSettings, logConfig } from '../packages/utils/dist/log.js';

/**
 * `/health` 的响应体（runtime-config「配置状态可观测」、intent-wordlists
 * 「生效词表可通过健康检查观测」）。
 *
 * 为什么值得单独测：这个接口免鉴权，是运维唯一能用的观测点，spec 里有三条承诺
 * 落在它身上。以前它的拼装逻辑写在 `index.ts` 的请求处理里，而那个文件一被 import
 * 就会 `main()` 起服务，所以这三条只能靠肉眼。现在拼装是纯函数，可以构造任意状态。
 *
 * 断言的落点：**字段形状与来源**，而不是「有没有这一段」。`lastError: null` 与
 * 「键缺失」对控制台是不同的（前者表示「已查、没有错」），把这类差异钉住。
 */

/** 一份干净的默认设置，按需覆盖 */
function settings(over = {}) {
  return { ...loadAppSettings(), ...over };
}

/** `ConfigStore.describe()` 的最小形状 */
function described(over = {}) {
  return {
    storage: 'settings.db',
    available: true,
    revision: 7,
    loaded: true,
    invalid: [],
    reloads: 3,
    lastReloadAt: '2026-12-05T10:00:00.000Z',
    lastReason: 'settings',
    legacyFiles: [],
    ...over,
  };
}

function input(over = {}) {
  return {
    settings: settings(),
    described: described(),
    missing: [],
    invalid: [],
    credentialSources: [],
    log: { level: 'info', format: 'text', maxField: 2000, llmDump: false },
    tools: {
      source: 'runtime',
      path: '/data/tools.yaml',
      hotReload: true,
      reloads: 1,
      error: undefined,
      available: 3,
    },
    recordsAvailable: true,
    speakerReady: true,
    speakerError: undefined,
    startedAtMs: 1_000_000,
    messagesHandled: 12,
    nowMs: 1_000_000 + 3_600_000,
    ...over,
  };
}

// ── 配置状态可观测 ─────────────────────────────────────────────────────────

test('/health 报告配置已加载、改动次数、最近一次改动的来源', () => {
  const body = buildHealth(input());

  assert.equal(body.runtimeConfig.storage, 'settings.db');
  assert.equal(body.runtimeConfig.available, true);
  // 「已加载」沿用既有字段 `configFile.loaded`，不另起一个同义键
  assert.equal(body.configFile.loaded, true);
  assert.equal(body.runtimeConfig.revision, 7);
  assert.equal(body.runtimeConfig.reloads, 3);
  assert.equal(body.runtimeConfig.lastReloadAt, '2026-12-05T10:00:00.000Z');
  assert.equal(body.runtimeConfig.lastReason, 'settings', '原始标识留给排障检索');
  assert.equal(body.runtimeConfig.lastReasonLabel, '页面保存', '同时给出一句人话');
});

test('重载来源的每一种标识都有可读名', () => {
  assert.equal(describeReloadReason('boot'), '启动装载');
  assert.equal(describeReloadReason('settings'), '页面保存');
  assert.equal(describeReloadReason('settings-secrets'), '页面保存密钥');
  assert.equal(describeReloadReason('manual'), '手动触发');
  assert.equal(describeReloadReason(undefined), undefined);
  assert.equal(describeReloadReason('something-new'), undefined, '未知标识不编造名词');
});

test('缺失项带「补完怎么生效」：channel 与 model 分开', () => {
  const body = buildHealth(
    input({
      missing: ['MI_USER_ID', 'OPENAI_API_KEY'],
      missingDetail: [
        { name: 'MI_USER_ID', fix: 'channel' },
        { name: 'OPENAI_API_KEY', fix: 'model' },
      ],
    }),
  );
  assert.deepEqual(body.missingEnv, ['MI_USER_ID', 'OPENAI_API_KEY']);
  assert.deepEqual(body.missingDetail, [
    { name: 'MI_USER_ID', fix: 'channel' },
    { name: 'OPENAI_API_KEY', fix: 'model' },
  ]);
  // 一个都不能混进取值
  assert.doesNotMatch(JSON.stringify(body.missingDetail), /sk-/);
});

test('/health 不含任何密钥取值或掩码', () => {
  const body = buildHealth(
    input({
      credentialSources: [
        { name: 'OPENAI_API_KEY', configured: true, source: 'store' },
        { name: 'AMAP_API_KEY', configured: false, source: 'missing' },
      ],
    }),
  );
  const text = JSON.stringify(body);

  assert.match(text, /OPENAI_API_KEY/, '名字要能看到');
  assert.doesNotMatch(text, /sk-|••••/, '不能出现明文或掩码');
  // 只报变量名：`missingEnv` 也不该混进值
  assert.deepEqual(body.missingEnv, []);
});

test('/health 的 ok 取决于「配置齐全 + 音箱就绪」，两者分别可查', () => {
  const missing = buildHealth(input({ missing: ['OPENAI_API_KEY'], speakerReady: true }));
  assert.equal(missing.ok, false);
  assert.equal(missing.configured, false);
  assert.deepEqual(missing.missingEnv, ['OPENAI_API_KEY']);
  // 老字段与带分类的新字段并存：老调用方只读 missingEnv
  assert.deepEqual(missing.missingDetail, []);

  const noSpeaker = buildHealth(input({ speakerReady: false, speakerError: '连接失败' }));
  assert.equal(noSpeaker.ok, false);
  assert.equal(noSpeaker.configured, true);
  assert.deepEqual(noSpeaker.speaker, { ready: false, error: '连接失败' });
});

test('/health 给语言环境变量的槽位用「未配置」占位，而不是空串', () => {
  const body = buildHealth(input({ settings: settings({ profile: { ...loadAppSettings().profile, location: '' } }) }));
  assert.equal(body.location, '(未配置)');

  const filled = buildHealth(input({ settings: settings({ profile: { ...loadAppSettings().profile, location: '合肥' } }) }));
  assert.equal(filled.location, '合肥');
});

// ── 词表来源与条数 ─────────────────────────────────────────────────────────

test('词表改过一类：该类来源为页面配置，未改的仍是默认，各自带条数', () => {
  const body = buildHealth(
    input({
      wordlists: {
        fresh: { source: 'builtin', count: 40 },
        local: { source: 'builtin', count: 25 },
        location: { source: 'builtin', count: 250 },
        facilities: { source: 'settings', count: 1 },
        source: 'settings',
        total: 316,
      },
    }),
  );

  assert.equal(body.wordlists.facilities.source, 'settings', '改过的那一类要标页面配置');
  assert.equal(body.wordlists.facilities.count, 1);
  assert.equal(body.wordlists.fresh.source, 'builtin', '没改的仍然是默认');
  assert.equal(body.wordlists.fresh.count, 40);
  assert.equal(body.wordlists.source, 'settings');
  assert.equal(body.wordlists.total, 316);
});

test('词表尚未装配时给一个形状完整的内置兜底', () => {
  const body = buildHealth(input({ wordlists: undefined }));

  // 控制台概览页按这四个键取值，缺键会让那一行凭空消失
  assert.deepEqual(body.wordlists, { source: 'builtin', total: 0 });
});

// ── 工具清单 ───────────────────────────────────────────────────────────────

test('工具清单没有错误时 lastError 是 null，不是缺键', () => {
  const body = buildHealth(input());
  assert.equal(body.tools.lastError, null, 'null 表示「查过、没错误」');
  assert.equal(body.tools.count, 3);
  // 默认配置里记录是开着的；这里断言的是「配置开 + 存储可用 → 报告为开」
  assert.equal(loadAppSettings().tools.records.enabled, true, '默认值前提变了，这条测试要跟着改');
  assert.equal(body.tools.records.enabled, true);
});

test('请求记录存储不可用时 records.enabled 为 false，即使配置里开着', () => {
  const on = buildHealth(input({ recordsAvailable: true }));
  assert.equal(on.tools.records.enabled, true);

  const off = buildHealth(input({ recordsAvailable: false }));
  assert.equal(off.tools.records.enabled, false, '存储都不可用，不能报告成「在记录」');
});

// ── 前缀与运行时长 ─────────────────────────────────────────────────────────

test('/health 带当前生效的挂载前缀与接口前缀', () => {
  const root = buildHealth(input());
  assert.equal(root.basePath, '/');
  assert.equal(root.apiPrefix, '/api');

  const sub = buildHealth(
    input({ settings: settings({ basePath: '/migpt' }) }),
  );
  assert.equal(sub.basePath, '/migpt');
  assert.equal(sub.apiPrefix, '/migpt/api');
});

test('uptimeSeconds 由注入的时间算出，不依赖真实时钟', () => {
  const body = buildHealth(input());
  assert.equal(body.uptimeSeconds, 3600);
});

// ── 改日志级别立即生效（/health 侧） ───────────────────────────────────────

/**
 * `applyLogSettings` 在热加载回调里被调用（`index.ts` 的 `store.onReload`），
 * 而 `/health` 的 `log` 段读的是 `logConfig()` 的实时值。这条测试把两边的接线
 * 串起来：应用一份新设置之后，`/health` 必须看到新级别。
 *
 * 不真的起服务、也不写日志：`logConfig()` 只看模块里的当前设置。
 */
test('应用新的日志设置后，/health 的 log.level 随之变化（无需重启）', () => {
  const saved = process.env.LOG_LEVEL;
  delete process.env.LOG_LEVEL;
  try {
    applyLogSettings({ level: 'warn', format: 'json' });
    const before = buildHealth(input({ log: logConfig() }));
    assert.equal(before.log.level, 'warn');
    assert.equal(before.log.format, 'json');

    // 等价于热加载回调里的那一步
    applyLogSettings({ level: 'debug' });
    const after = buildHealth(input({ log: logConfig() }));
    assert.equal(after.log.level, 'debug', '改级别之后 /health 必须报新值');
    assert.notEqual(before.log.level, after.log.level);
  } finally {
    applyLogSettings();
    if (saved !== undefined) process.env.LOG_LEVEL = saved;
  }
});

test('环境变量 LOG_LEVEL 仍然压过库内设置（逃生口语义不变）', () => {
  const saved = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'error';
  try {
    applyLogSettings({ level: 'debug' });
    assert.equal(logConfig().level, 'error', '环境变量优先');
  } finally {
    applyLogSettings();
    if (saved === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = saved;
  }
});
