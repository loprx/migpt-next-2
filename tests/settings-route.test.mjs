import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { handleSettings } from '../packages/server/dist/settings-route.js';
import { ConfigStore } from '../packages/server/dist/runtime.js';
import {
  closeAllSettingsDbs,
  openSettingsDb,
  writeConfigValues,
} from '../packages/server/dist/settings/db.js';
import { createSecretResolver } from '../packages/server/dist/settings/secrets.js';

/**
 * `/api/settings` 接口（tasks 4.1–4.4）。
 *
 * 这个接口的每一处判断错了都不会报错，只会让页面说谎，所以逐条盯：
 *
 * 1. **密钥只回掩码**：能登录控制台不等于能拿走所有 Key。响应全文里不许出现明文，
 *    这条用「把整个 JSON 串起来搜」来断言，而不是只看某个字段——新增一项时最容易漏。
 * 2. **来源要说清是谁说了算**：环境变量压过库、库压过默认值。
 * 3. **无效项要归到对应字段上**：归错就变成在错误的分组里报警。
 * 4. **鉴权门只挡两类**：未设登录凭据时拒写密钥与模型地址，其余照常（design D3b）。
 * 5. **写入只动提交的键**：恢复默认是删库里的那一行，不是存一份默认值副本。
 * 6. **并发与单项失败都要分开回报**：409 是「别人改过了」，207 是「其中几项没成」。
 *
 * # 为什么测试直接改 `process.env`
 *
 * 路由里没有可注入的环境变量视图，这是有意的：`settings` 来自 `loadAppSettings()`，
 * 它读的就是 `process.env`。若给路由另喂一份注入视图，「来源」按注入算、「当前值」
 * 按真实环境算，两者一分歧，这个接口最不该说错的那件事（谁说了算）就先错了。
 *
 * # 为什么快照从真的 ConfigStore 取
 *
 * 生产链路上「当前配置」「库内覆盖」「配置版本」都出自同一个 `ConfigStore`，天然同源。
 * 测试若各喂一份，就会测出生产里不存在的状态（来源标 store、值却是默认值）。
 */

const kLog = { info: () => {}, warn: () => {} };

/** 会被本组用例碰到、因而必须被隔离的变量 */
const kTouched = [
  'API_TOKEN',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'EXA_API_KEY',
  'AMAP_API_KEY',
  'LOCATION',
  'LOG_LEVEL',
  'MI_PASSWORD',
  'SETTINGS_DB_FILE',
];

/** 造一个只够被测代码使用的响应对象，记录实际写出的状态与正文 */
function fakeRes() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

/**
 * 一套临时目录：真设置库 + 隔离过的环境变量。
 *
 * `env` 里的会设进 `process.env`（生产里的取值路径），没给的从环境里摘掉——否则
 * 开发机上恰好设了 `LOCATION`，断言会莫名其妙地失败。
 *
 * `seed` 是落进 `config` 表的一批键值，等价于「用户此前在页面上改过」。
 */
async function withHarness({ env = {}, seed = [], noDb = false }, run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-settings-route-'));
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];
  for (const [name, value] of Object.entries(env)) process.env[name] = value;

  // `noDb` 时用一个**文件**当父目录：建库必然失败，且不会污染系统目录权限
  const dbFile = noDb
    ? (() => {
        const blocker = join(dir, 'blocker');
        writeFileSync(blocker, 'x');
        return join(blocker, 'settings.db');
      })()
    : join(dir, 'settings.db');
  process.env.SETTINGS_DB_FILE = dbFile;

  const db = noDb ? undefined : openSettingsDb({ file: dbFile });
  if (!noDb) assert.ok(db, '测试库应当建得出来');
  if (seed.length > 0) {
    assert.equal(
      writeConfigValues(
        db,
        seed.map(([path, value]) => ({ path, value })),
      ),
      true,
    );
  }

  const store = new ConfigStore({ db, legacyFiles: [] });
  const resolver = createSecretResolver({ file: dbFile, env: process.env });

  /** 与生产同源：三个信息都出自同一个 store */
  const read = () => {
    const d = store.describe();
    return {
      settings: store.current,
      overrides: store.overrides,
      config: {
        storage: d.storage,
        available: d.available,
        revision: d.revision,
        invalid: d.invalid,
        loaded: d.loaded,
        error: d.error,
      },
    };
  };

  /** 真的写库并重载；返回 `ConfigStore.writeEntries()` 形状的结果 */
  const writeConfig = (entries, reason) => store.writeEntries(entries, reason);

  try {
    return await run({ dir, db, store, resolver, read, writeConfig });
  } finally {
    closeAllSettingsDbs();
    for (const name of kTouched) delete process.env[name];
    for (const [name, value] of saved) {
      if (value !== undefined) process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 走一次请求。`overrides` 可替换快照、写入函数等，用于构造失败路径。
 */
async function call(rel, { method = 'GET', body, ...overrides } = {}) {
  const res = fakeRes();
  const payload = method === 'POST' && body !== undefined ? JSON.stringify(body) : '';
  const req = {
    method,
    headers: {},
    on(event, handler) {
      if (event === 'data' && payload) handler(Buffer.from(payload));
      if (event === 'end') handler();
      return req;
    },
    destroy() {},
  };

  await handleSettings(req, res, new URL(`http://localhost${rel}`), rel, {
    read: overrides.read,
    secrets: overrides.resolver,
    writeConfig: overrides.writeConfig,
    onSecretsChanged: overrides.onSecretsChanged,
    authorized: overrides.authorized,
  });
  const written = res.state.body;
  return { handled: true, res, body: written ? JSON.parse(written) : undefined };
}

/** 按路径取字段，找不到就让测试失败（静默跳过会让断言变成空转） */
function fieldOf(body, path) {
  const field = body.fields.find((item) => item.path === path);
  assert.ok(field, `响应里没有 ${path} 这一项`);
  return field;
}

test('只认 /settings：其他路径原样交回给后面的路由', async () => {
  await withHarness({}, async (h) => {
    const res = fakeRes();
    const req = { method: 'GET', headers: {}, on() {}, destroy() {} };
    const options = { read: h.read, secrets: h.resolver, writeConfig: h.writeConfig };
    for (const rel of ['/config', '/tools', '/health', '/settings/x']) {
      const handled = await handleSettings(req, res, new URL('http://localhost/x'), rel, options);
      assert.equal(handled, false, `${rel} 不该被设置路由接走`);
    }
    assert.equal(
      await handleSettings(req, res, new URL('http://localhost/settings'), '/settings', options),
      true,
    );
  });
});

test('未通过鉴权的请求返回 401，且不带任何值', async () => {
  await withHarness({}, async ({ resolver, read }) => {
    const { res, body } = await call('/settings', { resolver, read, authorized: false });
    assert.equal(res.state.status, 401);
    assert.equal(body.ok, false);
    assert.equal(body.fields, undefined, '401 响应里不该有任何字段值');
  });
});

test('密钥字段只回掩码，响应全文不含明文', async () => {
  await withHarness({ env: { OPENAI_API_KEY: 'sk-super-secret-value-1234' } }, async (h) => {
    const { res, body } = await call('/settings', { ...h });
    assert.equal(res.state.status, 200);

    const apiKey = fieldOf(body, 'openai.apiKey');
    assert.equal(apiKey.value, null, '密钥不回值');
    assert.equal(apiKey.configured, true);
    assert.equal(apiKey.source, 'env');
    assert.match(apiKey.masked, /^••••[a-z0-9]{4}$/i);

    // 最关键的一条：整份响应里不许出现明文。搜索整个 JSON 串，
    // 因为漏掉任何一个字段（新增一项时最容易发生）都算泄漏。
    assert.ok(!res.state.body.includes('sk-super-secret-value-1234'), '响应正文里出现了明文');
  });
});

test('来源标注：环境变量 > 设置库 > 默认值', async () => {
  await withHarness(
    {
      env: { LOG_LEVEL: 'warn' },
      seed: [
        ['profile.location', '杭州市'],
        ['log.level', 'debug'],
      ],
    },
    async (h) => {
      const { body } = await call('/settings', { ...h });

      // 环境变量压过库里的同名项（逃生口的语义）
      const level = fieldOf(body, 'log.level');
      assert.equal(level.source, 'env', '环境变量在场时来源必须是 env');
      assert.equal(level.fromEnv, true);
      assert.equal(level.value, 'warn');

      const location = fieldOf(body, 'profile.location');
      assert.equal(location.source, 'store', '只改在库里时来源是 store');
      assert.equal(location.value, '杭州市');

      assert.equal(fieldOf(body, 'openai.model').source, 'default', '库里没写的项是默认值');
    },
  );
});

/**
 * 「默认值」不能只是来源标签，值本身也要是代码默认值。
 *
 * `buildPayload` 从 `AppSettings` 上读生效值，取不到时回落 `null`。如果那一处把
 * 默认值丢了（比如词表字段误用了 `readAtPath`），页面会渲染成「空着」——正是
 * settings-console 第一条明令禁止的状态，而只有 `source: 'default'` 的断言查不出来。
 */
test('从未改过的项：返回的是代码默认值，不是 null', async () => {
  await withHarness({}, async (h) => {
    const { body } = await call('/settings', { ...h });

    const prompt = fieldOf(body, 'prompt.system');
    assert.equal(prompt.source, 'default');
    assert.equal(
      prompt.value,
      loadAppSettings().prompt.system,
      '回显的必须是代码里那份默认值，不能是空值或另一份副本',
    );
    assert.ok(prompt.value.length > 0, '系统提示词不能是空值');
    assert.match(prompt.value, /\{time\}/, '默认提示词里有时间占位符，能证明这不是随口给的一个串');

    const maxReply = fieldOf(body, 'stream.maxReplyLength');
    assert.equal(typeof maxReply.value, 'number', '数值项要返回数字，不是 null');
    assert.ok(maxReply.value > 0);
  });
});

test('被环境变量固定住的项禁用手工编辑，并说明要改哪里', async () => {
  await withHarness({ env: { LOCATION: '成都市' } }, async (h) => {
    const { body } = await call('/settings', { ...h });
    const location = fieldOf(body, 'profile.location');

    // 结构性可编辑，但此刻改不动：环境变量优先，页面写库也压不过它
    assert.equal(location.editable, true, 'editable 表达「归不归页面」，不该被环境改变');
    assert.equal(location.editableNow, false);
    assert.ok(location.lockedReason?.includes('LOCATION'), '要说清是哪个环境变量压着');
  });
});

/**
 * 写侧的同一道门。
 *
 * 只读侧把控件置灰还不够：`POST /settings` 是公开的写入面，绕过页面直接提交也必须
 * 被拒。而「拒绝一项」不能连累同一次提交里的其它项——那正是 spec 要求的
 * 「其余项的保存结果不受影响」。
 */
test('写入被环境变量固定的项：该项被拒，其余项照常保存', async () => {
  await withHarness({ env: { LOCATION: '成都市' } }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'profile.location': '合肥', 'openai.model': 'new-model' }, revision },
    });

    assert.equal(res.state.status, 207, '一项成功一项失败 → 207');
    const blocked = body.results.find((item) => item.path === 'profile.location');
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /LOCATION/, '错误要说出是哪个环境变量');
    assert.match(blocked.error, /环境变量/, '并且说清页面改不动的原因');

    // 被拒的那一项没落库；另一个合法项照常生效
    assert.equal(h.store.overrides.has('profile.location'), false, '被拒的项不能落库');
    assert.equal(h.store.overrides.get('openai.model'), 'new-model');
  });
});

test('写入结构上不允许编辑的项（端口）：被拒并原样给出原因', async () => {
  await withHarness({}, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { port: 8080 }, revision },
    });

    const blocked = body.results.find((item) => item.path === 'port');
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /不能在页面里改/, '要用 schema 里写的那句原因，不要另造一句');
    assert.equal(h.store.overrides.has('server.port'), false);
  });
});

test('无效项归到对应字段上，用的是库里的键路径', async () => {
  await withHarness({}, async ({ resolver, writeConfig }) => {
    // config.ts 的 fail() 用**库里的键路径**开头，不是页面路径：
    // 请求记录的页面路径是 requests.maxRows，库里是 requests.records.maxRows
    const invalid = [
      'requests.records.maxRows 不能超过 5000，实际是 1000000，已按 5000 生效',
      'server.basePath 不能含空白、? 或 #，实际是 "/a b"',
    ];
    const read = () => ({
      settings: loadAppSettings(),
      overrides: new Map(),
      config: {
        storage: 'settings.db',
        available: true,
        revision: 1,
        invalid,
        loaded: true,
      },
    });

    const { body } = await call('/settings', { resolver, read, writeConfig });

    const maxRows = fieldOf(body, 'requests.maxRows');
    assert.equal(maxRows.invalid, true, '归错字段会让报警出现在别的分组里');
    assert.ok(maxRows.invalidReason?.includes('5000'));
    assert.equal(maxRows.cappedBy, 5000, '有硬上限的项要把上限一起给页面');

    assert.equal(fieldOf(body, 'basePath').invalid, true);
    assert.equal(fieldOf(body, 'profile.location').invalid, false, '没写错的不许跟着亮');
    assert.equal(body.invalid.length, 2, '无法归到字段上的也要能看见');
  });
});

// ── 写入（tasks 4.1–4.4）──────────────────────────────────────────────────

test('4.1 只改一项：库里只多出这一行，其它键一个不动', async () => {
  await withHarness(
    {
      seed: [
        ['log.level', 'info'],
        ['profile.location', '杭州市'],
      ],
    },
    async (h) => {
      const before = await call('/settings', { ...h });
      const { res, body } = await call('/settings', {
        ...h,
        method: 'POST',
        body: { set: { 'openai.model': 'new-model' }, revision: before.body.config.revision },
      });

      assert.equal(res.state.status, 200);
      assert.equal(body.ok, true);

      // 提交的那一项确实变了，未提交的键原样还在
      assert.equal(fieldOf(body, 'openai.model').value, 'new-model');
      assert.equal(h.store.overrides.get('openai.model'), 'new-model');
      assert.equal(h.store.overrides.get('log.level'), 'info');
      assert.equal(h.store.overrides.get('profile.location'), '杭州市');

      // 保存后的回显也要是「现在」的值与来源，不是请求进来时那一眼
      assert.equal(fieldOf(body, 'openai.model').source, 'store');
    },
  );
});

test('4.1 非法值被拒，库里一个字节都不变', async () => {
  await withHarness({ seed: [['openai.model', 'old-model']] }, async (h) => {
    const before = JSON.stringify([...h.store.overrides]);
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const cases = [
      { set: { 'openai.timeoutMs': -1 }, why: '小于下限' },
      { set: { 'openai.timeoutMs': 'abc' }, why: '类型不对' },
      { set: { 'openai.webSearch.provider': 'nope' }, why: '不在枚举里' },
      { set: { 'requests.maxRows': 999999 }, why: '超过硬上限' },
      { set: { basePath: '/a b' }, why: '前缀含空白' },
    ];

    for (const item of cases) {
      const { body } = await call('/settings', {
        ...h,
        method: 'POST',
        body: { set: item.set, revision },
      });
      assert.equal(body.ok, false, `${item.why} 应当被拒`);
      const failed = body.results.filter((r) => !r.ok);
      assert.equal(failed.length, 1, `${item.why} 应当只失败一项`);
      assert.ok(failed[0].error, `${item.why} 要说清为什么`);
      // 库没动：静默改成默认值等于骗用户「已保存」
      assert.equal(JSON.stringify([...h.store.overrides]), before, `${item.why} 不该改动库`);
    }
  });
});

test('4.1 多项里只有一项非法：合法的那些照常写入，失败项逐条回报', async () => {
  await withHarness({ seed: [['log.level', 'info']] }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: {
        set: { 'log.level': 'warn', 'openai.timeoutMs': -5, 'profile.location': '成都市' },
        revision,
      },
    });

    assert.equal(res.state.status, 207, '部分成功用 207，不要伪装成全成功或全失败');
    assert.equal(body.ok, false);

    const failed = body.results.filter((r) => !r.ok).map((r) => r.path);
    assert.deepEqual(failed, ['openai.timeoutMs']);

    assert.equal(h.store.overrides.get('log.level'), 'warn', '合法项应当写入');
    assert.equal(h.store.overrides.get('profile.location'), '成都市', '合法项应当写入');
    assert.equal(fieldOf(body, 'log.level').value, 'warn');
  });
});

test('4.2 并发保护：revision 不一致返回 409 且不写入', async () => {
  await withHarness({ seed: [['log.level', 'info']] }, async (h) => {
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      // 客户端拿着一个旧版本：说明期间有别人写过
      body: { set: { 'log.level': 'debug' }, revision: -1 },
    });

    assert.equal(res.state.status, 409);
    assert.equal(body.conflict, true);
    assert.ok(body.error.includes('刷新'), '要告诉用户先刷新，而不是让他重试同一次保存');
    assert.equal(h.store.overrides.get('log.level'), 'info', '冲突时不许写入');
  });
});

test('4.2 期间有别人写入：旧 revision 被拒，刷新后新 revision 成功', async () => {
  await withHarness({ seed: [['log.level', 'info']] }, async (h) => {
    const stale = (await call('/settings', { ...h })).body.config.revision;

    // 另一个页面先改了一项：版本前进。
    // 等 2ms：版本号是 `MAX(updated_at)`（毫秒），同一毫秒内的两次写入会拿到同一个
    // 版本——这是 design 里写明的、被接受的漏判，不是本用例要测的东西。
    await new Promise((resolve) => setTimeout(resolve, 2));
    await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'profile.location': '成都市' }, revision: stale },
    });

    const conflict = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'log.level': 'debug' }, revision: stale },
    });
    assert.equal(conflict.res.state.status, 409, '拿着旧版本的第二个写入必须被拒');

    // 刷新拿到新版本后重试
    const fresh = (await call('/settings', { ...h })).body.config.revision;
    assert.notEqual(fresh, stale, '写入后版本必须前进');
    const ok = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'log.level': 'debug' }, revision: fresh },
    });
    assert.equal(ok.body.ok, true);
    assert.equal(h.store.overrides.get('log.level'), 'debug');
  });
});

test('4.3 密钥落库：不进行为配置表，响应只回掩码', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    let notified = 0;

    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.apiKey': 'sk-brand-new-key-9876' }, revision },
      onSecretsChanged: () => {
        notified += 1;
      },
    });

    assert.equal(res.state.status, 200);
    assert.equal(body.ok, true);

    // 密钥不进 `config` 表：那张表的值会被 `/settings` 整体读出来
    assert.equal(h.store.overrides.has('openai.apiKey'), false, 'KEY 不该出现在行为配置里');
    assert.equal(
      h.store.overrides.has('openai.webSearch.exa.apiKey'),
      false,
      '同样进不了行为配置',
    );

    // 库里有值，而且下一次读只回掩码
    assert.equal(h.resolver.get('OPENAI_API_KEY'), 'sk-brand-new-key-9876');
    assert.equal(fieldOf(body, 'openai.apiKey').value, null);
    assert.match(fieldOf(body, 'openai.apiKey').masked, /9876$/);
    assert.ok(!res.state.body.includes('sk-brand-new-key-9876'), '响应里出现明文');

    // 密钥不在 config 表里，版本不会因它变化：必须显式通知一次，否则新 Key 不生效
    assert.equal(notified, 1, '写入密钥后必须通知引擎换成新凭据');
  });
});

test('4.3 密钥清空：回落到环境变量或未配置', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    h.resolver.set('OPENAI_API_KEY', 'sk-store-only-1111');
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.apiKey': '' }, revision },
    });

    assert.equal(body.ok, true);
    assert.equal(h.resolver.get('OPENAI_API_KEY'), '', '空串等同删除，不是存一个空值');
    assert.equal(fieldOf(body, 'openai.apiKey').configured, false);
    assert.equal(fieldOf(body, 'openai.apiKey').source, 'missing');
  });
});

test('4.4 鉴权门：无凭据时改 Key 与模型地址被拒，改提示词仍可写', async () => {
  await withHarness({ seed: [['prompt.system', '旧提示词']] }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const keyAttempt = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.apiKey': 'sk-somebody-elses' }, revision },
    });
    assert.equal(keyAttempt.body.ok, false);
    assert.ok(keyAttempt.body.results[0].error.includes('API_TOKEN'));
    assert.equal(h.resolver.get('OPENAI_API_KEY'), '', '门关着时不许落库');

    const baseAttempt = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.baseURL': 'https://evil.example.com/v1' }, revision },
    });
    assert.equal(baseAttempt.body.ok, false);
    assert.ok(baseAttempt.body.results[0].error.includes('API_TOKEN'));

    // 其余项照常可写：本地开发不填凭据是常态
    const promptAttempt = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'prompt.system': '新提示词' }, revision },
    });
    assert.equal(promptAttempt.body.ok, true);
    assert.equal(h.store.overrides.get('prompt.system'), '新提示词');
  });
});

test('4.4 设了登录凭据后，密钥与模型地址都能写', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: {
        set: {
          'openai.apiKey': 'sk-with-token-2222',
          'openai.baseURL': 'https://api.example.com/v1',
        },
        revision,
      },
    });

    assert.equal(body.ok, true);
    assert.equal(h.resolver.get('OPENAI_API_KEY'), 'sk-with-token-2222');
    assert.equal(h.resolver.get('OPENAI_BASE_URL'), 'https://api.example.com/v1');
  });
});

test('4.4 单项恢复默认值：只删库里的那一行，同组其他项不变', async () => {
  await withHarness(
    {
      seed: [
        ['memory.ttlSeconds', 123],
        ['memory.maxTurns', 7],
        ['memory.enabled', false],
      ],
    },
    async (h) => {
      const revision = (await call('/settings', { ...h })).body.config.revision;
      const { res, body } = await call('/settings', {
        ...h,
        method: 'POST',
        body: { unset: ['memory.ttlSeconds'], revision },
      });

      assert.equal(res.state.status, 200);
      assert.equal(body.ok, true);

      assert.equal(h.store.overrides.has('memory.ttlSeconds'), false, '要被删掉的行应当消失');
      assert.equal(h.store.overrides.get('memory.maxTurns'), 7, '同组其他键不许动');
      assert.equal(h.store.overrides.get('memory.enabled'), false, '同组其他键不许动');

      // 删键即回落**当前代码**的默认值（不是当初被覆盖时的那个值）
      const restored = fieldOf(body, 'memory.ttlSeconds');
      assert.equal(restored.source, 'default');
      assert.equal(restored.value, loadAppSettings().memory.ttlSeconds);
    },
  );
});

test('4.4 恢复默认值：密钥类清空的是库内值，不碰行为配置', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    h.resolver.set('EXA_API_KEY', 'exa-store-key-3333');
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { unset: ['openai.webSearch.exa.apiKey'], revision },
    });

    assert.equal(body.ok, true);
    assert.equal(h.resolver.get('EXA_API_KEY'), '');
    assert.equal(h.store.overrides.size, 0);
  });
});

test('不可编辑项与账号凭据一律拒写，并说明原因', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const attempts = [
      { set: { port: 8080 } },
      { set: { 'memory.dir': '/tmp/x' } },
      { set: { MI_PASSWORD: 'hijack' } },
      { set: { 'not.a.real.setting': 1 } },
    ];

    for (const item of attempts) {
      const { body } = await call('/settings', {
        ...h,
        method: 'POST',
        body: { ...item, revision },
      });
      assert.equal(body.ok, false, `${Object.keys(item.set)[0]} 应当被拒`);
      assert.ok(body.results[0].error, '拒绝必须带原因');
    }
    assert.equal(process.env.MI_PASSWORD, undefined, '账号凭据不许被写入环境');
    assert.equal(h.store.overrides.size, 0);
  });
});

test('空提交被拒成 400：不说清要改什么就不该动库', async () => {
  await withHarness({}, async (h) => {
    for (const body of [{}, { set: {} }, { unset: [] }]) {
      const { res, error } = await call('/settings', { ...h, method: 'POST', body }).then((r) => ({
        res: r.res,
        error: r.body.error,
      }));
      assert.equal(res.state.status, 400);
      assert.ok(error.includes('set'));
    }
  });
});

test('写进同样的值不算失败：内容没变也要回 200', async () => {
  await withHarness({ seed: [['log.level', 'warn']] }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'log.level': 'warn' }, revision },
    });

    // 提交相同值不是错误：报错只会让用户以为保存失败、反复重试
    assert.equal(res.state.status, 200);
    assert.equal(body.ok, true);
    assert.equal(fieldOf(body, 'log.level').value, 'warn');
  });
});

test('写库失败：500，界面上的配置保持原样', async () => {
  await withHarness({ seed: [['log.level', 'info']] }, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'log.level': 'debug' }, revision },
      writeConfig: async () => {
        throw Object.assign(new Error('磁盘满'), { status: 500 });
      },
    });

    assert.equal(res.state.status, 500);
    assert.equal(body.ok, false);
    assert.match(body.error, /磁盘满/);
    assert.equal(h.store.overrides.get('log.level'), 'info');
  });
});

test('库不可用：读得到默认值，保存被拒成 409 并说明改用环境变量', async () => {
  await withHarness({ noDb: true }, async ({ resolver, read }) => {
    const { body } = await call('/settings', { resolver, read });
    assert.equal(body.config.available, false);
    assert.equal(body.secrets.available, false);
    assert.equal(fieldOf(body, 'log.level').source, 'default');

    const write = await call('/settings', {
      resolver,
      read,
      writeConfig: async () => {
        throw Object.assign(new Error('设置库不可用，本次没有保存任何配置；请改用环境变量'), {
          status: 409,
        });
      },
      method: 'POST',
      body: { set: { 'log.level': 'debug' }, revision: body.config.revision },
    });
    assert.equal(write.res.state.status, 409);
    assert.match(write.body.error, /环境变量/);
  });
});

/* ---------- 5.1 / 5.3 / 5.4 词表 ---------- */

const kWordlistModule = await import('../packages/openai/dist/wordlists.js');
const kPlaceModule = await import('../packages/openai/dist/tools/place-search.js');
const { applyWordlistOverrides, describeWordlists, resetWordlists, builtinWordlist } =
  kWordlistModule;

test.afterEach?.(() => {});
test.after(resetWordlists);

/** 与 `index.ts` 的 reload 回调同一套装配：写库成功后把词表应用进运行态 */
function withWordlistSync(h) {
  return {
    ...h,
    async writeConfig(entries, reason) {
      const result = await h.writeConfig(entries, reason);
      applyWordlistOverrides({
        fresh: readWordlistOverride(h.store.overrides, 'wordlists.fresh'),
        local: readWordlistOverride(h.store.overrides, 'wordlists.local'),
        location: readWordlistOverride(h.store.overrides, 'wordlists.location'),
        facilities: readWordlistOverride(h.store.overrides, 'wordlists.facilities'),
      });
      return result;
    },
  };
}

function readWordlistOverride(overrides, path) {
  const value = overrides.get(path);
  return value === undefined ? undefined : value;
}

test('词表字段：从未改过时 value 为 null、带内置清单、来源为默认', async () => {
  await withHarness({}, async (h) => {
    const { body } = await call('/settings', { ...h });

    const fresh = fieldOf(body, 'wordlists.fresh');
    assert.equal(fresh.type, 'wordlist');
    assert.equal(fresh.value, null, '库里没有这一类时必须是 null，不能是空数组');
    assert.equal(fresh.source, 'default');
    assert.deepEqual(fresh.defaults, builtinWordlist('fresh'), '要带内置清单供页面回填');

    const facilities = fieldOf(body, 'wordlists.facilities');
    assert.deepEqual(facilities.defaults, builtinWordlist('facilities'));
  });
});

test('词表字段：显式空数组回 []（关闭），与「没配置」的 null 区分开', async () => {
  await withHarness({ seed: [['wordlists.facilities', []]] }, async (h) => {
    const { body } = await call('/settings', { ...h });
    const facilities = fieldOf(body, 'wordlists.facilities');
    assert.deepEqual(facilities.value, []);
    assert.equal(facilities.source, 'store');
  });
});

test('词表写入：存字符串数组并立即生效（端到端：新增设施词后地点识别命中）', async () => {
  await withHarness({}, async (raw) => {
    const h = withWordlistSync(raw);
    const revision = (await call('/settings', { ...h })).body.config.revision;

    const { res } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'wordlists.facilities': ['社区食堂'] }, revision },
    });
    assert.equal(res.state.status, 200);

    assert.deepEqual(raw.store.overrides.get('wordlists.facilities'), ['社区食堂']);
    assert.equal(
      kPlaceModule.detectPlaceQuery('附近有社区食堂吗')?.keyword,
      '社区食堂',
      '保存后紧接着的提问要命中新词',
    );
    assert.equal(kPlaceModule.detectPlaceQuery('最近的药店'), undefined, '整份替换');

    const described = describeWordlists();
    assert.equal(described.facilities.source, 'settings');
    assert.equal(described.facilities.count, 1);
    assert.equal(described.fresh.source, 'builtin', '其它类不受影响');
  });
});

test('词表写入：条目数超限被拒，报错含类别与实际条数', async () => {
  await withHarness({}, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const tooMany = Array.from({ length: 501 }, (_, index) => `词${index}`);

    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'wordlists.local': tooMany }, revision },
    });

    assert.equal(res.state.status, 207, '单项失败是 207');
    const result = body.results.find((item) => item.path === 'wordlists.local');
    assert.equal(result.ok, false);
    assert.match(result.error, /本地型问题词/);
    assert.match(result.error, /501/);
    assert.equal(h.store.overrides.has('wordlists.local'), false, '被拒的项不能落库');
  });
});

test('词表写入：单条过长被拒，报错指出那条与长度', async () => {
  await withHarness({}, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;
    const long = '超'.repeat(40);

    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'wordlists.fresh': ['股价', long] }, revision },
    });

    const result = body.results.find((item) => item.path === 'wordlists.fresh');
    assert.equal(result.ok, false);
    assert.match(result.error, /联网触发词/);
    assert.match(result.error, /40/);
  });
});

test('词表写入：去重与去空白后落库', async () => {
  await withHarness({}, async (h) => {
    const revision = (await call('/settings', { ...h })).body.config.revision;

    await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'wordlists.facilities': [' 狗粮 ', '狗粮', '', '猫粮'] }, revision },
    });

    assert.deepEqual(h.store.overrides.get('wordlists.facilities'), ['狗粮', '猫粮']);
  });
});

test('词表写入：恢复默认 = 删键，回到内置清单', async () => {
  await withHarness({ seed: [['wordlists.facilities', ['狗粮']]] }, async (raw) => {
    const h = withWordlistSync(raw);
    applyWordlistOverrides({ facilities: ['狗粮'] });
    const revision = (await call('/settings', { ...h })).body.config.revision;

    await call('/settings', { ...h, method: 'POST', body: { unset: ['wordlists.facilities'], revision } });

    assert.equal(h.store.overrides.has('wordlists.facilities'), false);
    const described = describeWordlists();
    assert.equal(described.facilities.source, 'builtin');
    assert.equal(kPlaceModule.detectPlaceQuery('附近的药店')?.keyword, '药店');
  });
});
