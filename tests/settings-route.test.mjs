import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { handleSettings } from '../packages/server/dist/settings-route.js';
import { closeAllSettingsDbs } from '../packages/server/dist/settings/db.js';
import { createSecretResolver } from '../packages/server/dist/settings/secrets.js';

/**
 * `/api/settings` 接口（tasks 3.2 / 4.1–4.5）。
 *
 * 这个接口的每一处判断错了都不会报错，只会让页面说谎，所以逐条盯：
 *
 * 1. **密钥只回掩码**：能登录控制台不等于能拿走所有 Key。响应全文里不许出现明文，
 *    这条用「把整个 JSON 串起来搜」来断言，而不是只看某个字段——新增一项时最容易漏。
 * 2. **来源要说清是谁说了算**：环境变量压过文件、文件压过默认值。
 * 3. **无效项要归到对应字段上**：归错就变成在错误的分组里报警。
 * 4. **鉴权门只挡两类**：未设登录凭据时拒写密钥与模型地址，其余照常（design D3b）。
 * 5. **写入是定向更新**：只改提交的几个键，注释与其他键逐字保留——整份重写会
 *    无声地抹掉用户在直编里写的东西。
 * 6. **并发与单项失败都要分开回报**：409 是「别人改过了」，207 是「其中几项没成」。
 *
 * # 为什么测试直接改 `process.env`
 *
 * 路由里没有可注入的环境变量视图，这是有意的：`settings` 来自 `loadAppSettings()`，
 * 它读的就是 `process.env`。若给路由另喂一份注入视图，「来源」按注入算、「当前值」
 * 按真实环境算，两者一分歧，这个接口最不该说错的那件事（谁说了算）就先错了。
 *
 * # 为什么快照从真文件读
 *
 * 生产链路上「文件原文」与「当前配置」都出自 `ConfigStore`，天然同源。测试若各喂
 * 一份，就会测出生产里不存在的状态（来源标 file、值却是默认值）。所以这里一律先
 * 落一份真 YAML，再同时用它的原文与 `loadAppSettings(file)` 的产物做快照。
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
  'CONFIG_FILE',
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
 * 一套临时目录：真 `app.yaml` + 真密钥库 + 隔离过的环境变量。
 *
 * `env` 里的会设进 `process.env`（生产里的取值路径），没给的从环境里摘掉——否则
 * 开发机上恰好设了 `LOCATION`，断言会莫名其妙地失败。
 */
async function withHarness({ env = {}, file = null }, run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-settings-route-'));
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];
  for (const [name, value] of Object.entries(env)) process.env[name] = value;

  const filePath = join(dir, 'app.yaml');
  if (file !== null) writeFileSync(filePath, file, 'utf8');

  const resolver = createSecretResolver({ file: join(dir, 'settings.db'), env: process.env });

  /** 与生产同源：原文与配置都出自同一个文件 */
  const read = () => {
    const present = existsSync(filePath);
    return {
      settings: present ? loadAppSettings(filePath) : loadAppSettings(),
      fileContent: present ? readFileSync(filePath, 'utf8') : '',
      config: {
        path: filePath,
        source: 'runtime',
        hotReload: true,
        mtime: present ? statSync(filePath).mtime.toISOString() : undefined,
        invalid: [],
        loaded: present,
      },
    };
  };

  /** 真的把内容写回文件；返回 `ConfigStore.write()` 形状的结果 */
  const writeConfig = async (content) => {
    const changed = content !== read().fileContent;
    writeFileSync(filePath, content, 'utf8');
    return { changed, applied: true, invalid: [] };
  };

  try {
    return await run({ dir, filePath, resolver, read, writeConfig });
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

  let written = '';
  const handled = await handleSettings(req, res, new URL(`http://localhost${rel}`), rel, {
    read: overrides.read,
    secrets: overrides.resolver,
    writeConfig: overrides.writeConfig,
    onSecretsChanged: overrides.onSecretsChanged,
    authorized: overrides.authorized,
  });
  written = res.state.body;
  return { handled, res, body: written ? JSON.parse(written) : undefined };
}

/** 按路径取字段，找不到就让测试失败（静默跳过会让断言变成空转） */
function fieldOf(body, path) {
  const field = body.fields.find((item) => item.path === path);
  assert.ok(field, `响应里没有 ${path} 这一项`);
  return field;
}

test('只认 /settings：其他路径原样交回给后面的路由', async () => {
  await withHarness({}, async ({ resolver, read, writeConfig }) => {
    for (const rel of ['/config', '/tools', '/health', '/settings/x']) {
      const { handled } = await call(rel, { resolver, read, writeConfig });
      assert.equal(handled, false, `${rel} 不该被设置路由接走`);
    }
    assert.equal((await call('/settings', { resolver, read, writeConfig })).handled, true);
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

test('来源标注：环境变量 > 文件 > 默认值', async () => {
  await withHarness(
    {
      env: { LOG_LEVEL: 'warn' },
      file: ['profile:', '  location: 杭州市', 'log:', '  level: debug'].join('\n'),
    },
    async (h) => {
      const { body } = await call('/settings', { ...h });

      // 环境变量压过文件里的同名项（逃生口的语义）
      const level = fieldOf(body, 'log.level');
      assert.equal(level.source, 'env', '环境变量在场时来源必须是 env');
      assert.equal(level.fromEnv, true);
      assert.equal(level.value, 'warn');

      const location = fieldOf(body, 'profile.location');
      assert.equal(location.source, 'file', '只写在文件里时来源是 file');
      assert.equal(location.value, '杭州市');

      assert.equal(fieldOf(body, 'openai.model').source, 'default', '文件里没写的项是默认值');
    },
  );
});

test('被环境变量固定住的项禁用手工编辑，并说明要改哪里', async () => {
  await withHarness({ env: { LOCATION: '成都市' } }, async (h) => {
    const { body } = await call('/settings', { ...h });
    const location = fieldOf(body, 'profile.location');

    // 结构性可编辑，但此刻改不动：环境变量优先，页面写文件也压不过它
    assert.equal(location.editable, true, 'editable 表达「归不归页面」，不该被环境改变');
    assert.equal(location.editableNow, false);
    assert.ok(location.lockedReason?.includes('LOCATION'), '要说清是哪个环境变量压着');
  });
});

test('无效项归到对应字段上，用的是配置文件里的键路径', async () => {
  await withHarness({}, async ({ resolver, filePath, writeConfig }) => {
    // config.ts 的 fail() 用**文件里的键路径**开头，不是页面路径：
    // 请求记录的页面路径是 requests.maxRows，文件里是 requests.records.maxRows
    const invalid = [
      'requests.records.maxRows 不能超过 5000，实际是 1000000，已按 5000 生效',
      'server.basePath 不能含空白、? 或 #，实际是 "/a b"',
    ];
    const read = () => ({
      settings: loadAppSettings(),
      fileContent: '',
      config: {
        path: filePath,
        source: 'runtime',
        hotReload: true,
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

test('鉴权门：未设登录凭据时密钥与模型地址不可写，其余照常', async () => {
  await withHarness({}, async (h) => {
    const { body } = await call('/settings', { ...h });
    assert.equal(body.auth.gateOpen, false, '没有 API_TOKEN 时门是关的');

    for (const path of ['openai.apiKey', 'openai.baseURL', 'openai.webSearch.exa.apiKey']) {
      const field = fieldOf(body, path);
      assert.equal(field.editableNow, false, `${path} 在门关着时必须不可写`);
      assert.ok(field.lockedReason?.includes('API_TOKEN'), `${path} 要说明先设登录凭据`);
    }

    // 本地开发不填凭据是常态：其余项必须还能改，否则设置页在最需要调参时用不了
    for (const path of ['prompt.system', 'profile.location', 'log.level']) {
      const field = fieldOf(body, path);
      assert.equal(field.editableNow, true, `${path} 不该被鉴权门挡住`);
      assert.equal(field.lockedReason, undefined);
    }

    // 登录凭据自己必须豁免，否则永远没有机会把门打开
    assert.equal(fieldOf(body, 'apiToken').editableNow, true, 'apiToken 要能设，否则自锁');
  });
});

test('设了登录凭据之后门打开：三类都能写', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    const { body } = await call('/settings', { ...h });
    assert.equal(body.auth.gateOpen, true);
    for (const path of [
      'openai.apiKey',
      'openai.baseURL',
      'openai.webSearch.exa.apiKey',
      'prompt.system',
    ]) {
      assert.equal(fieldOf(body, path).editableNow, true, `${path} 在门开着时应当可写`);
    }
  });
});

test('进程启动期只读的项永远不可写，并带原因', async () => {
  await withHarness({}, async (h) => {
    const { body } = await call('/settings', { ...h });
    for (const path of ['port', 'memory.dir', 'tools.file']) {
      const field = fieldOf(body, path);
      assert.equal(field.editable, false);
      assert.equal(field.editableNow, false);
      assert.ok(field.reason?.trim(), `${path} 要写明为什么不能在页面改`);
    }
  });
});

test('小米账号凭据不回任何取值，也不给掩码', async () => {
  await withHarness({ env: { MI_PASSWORD: 'my-mi-password' } }, async (h) => {
    const { res, body } = await call('/settings', { ...h });
    const credential = fieldOf(body, 'MI_PASSWORD');
    assert.equal(credential.value, null);
    assert.equal(credential.masked, undefined, '账号凭据连掩码都不回');
    assert.equal(credential.configured, true);
    assert.equal(credential.editableNow, false);
    assert.ok(!res.state.body.includes('my-mi-password'), '响应里出现了账号密码');
  });
});

test('字段清单与分组一并下发：前端不需要自己维护第二张表', async () => {
  await withHarness({}, async (h) => {
    const { body } = await call('/settings', { ...h });
    assert.equal(body.ok, true);
    assert.deepEqual(
      body.groups.map((group) => group.id),
      ['model', 'services', 'memory', 'records', 'prompt', 'appearance'],
    );
    assert.equal(body.groups[0].title, '大模型', '分组顺序就是渲染顺序');
    assert.ok(body.fields.length > 70, '字段数量明显不符');
    for (const field of body.fields) {
      assert.ok(field.label, `${field.path} 缺少标签`);
      assert.ok(field.level, `${field.path} 缺少生效时机`);
    }
  });
});

test('PUT / DELETE 被拒成 405，并指向真正能写的入口', async () => {
  await withHarness({}, async (h) => {
    for (const method of ['PUT', 'DELETE']) {
      const { res, body } = await call('/settings', { ...h, method });
      assert.equal(res.state.status, 405, `${method} 应当被拒`);
      assert.equal(body.ok, false);
      assert.ok(body.error.includes('GET / POST'));
    }
  });
});

test('密钥库不可用时如实上报，页面据此说明「只能改环境变量」', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-settings-route-nodb-'));
  try {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, '', 'utf8');

    const resolver = createSecretResolver({
      file: join(blocker, 'settings.db'),
      env: {},
      log: kLog,
    });
    const read = () => ({
      settings: loadAppSettings(),
      fileContent: '',
      config: { path: '/dev/null/app.yaml', source: 'runtime', hotReload: true, invalid: [], loaded: false },
    });
    const { body } = await call('/settings', { resolver, read });
    assert.equal(body.secrets.available, false);
    assert.equal(body.secrets.file, null);
  } finally {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 写入（tasks 4.1–4.5）──────────────────────────────────────────────────────

test('4.1 只改一项：注释与其他键逐字保留', async () => {
  const original = [
    '# 顶部注释：这份文件我手工维护过',
    'log:',
    '  # 级别调到 warn 是因为日志太多',
    '  level: info',
    'openai:',
    '  model: old-model',
    'profile:',
    '  location: 杭州市',
    '',
  ].join('\n');

  await withHarness({ file: original }, async (h) => {
    const before = await call('/settings', { ...h });
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.model': 'new-model' }, mtime: before.body.config.mtime },
    });

    assert.equal(res.state.status, 200);
    assert.equal(body.ok, true);

    const written = readFileSync(h.filePath, 'utf8');
    // 注释必须还在：整份重写会把它们静默抹掉
    assert.ok(written.includes('# 顶部注释：这份文件我手工维护过'));
    assert.ok(written.includes('# 级别调到 warn 是因为日志太多'));
    // 未提交的键一个都不许动
    assert.ok(written.includes('level: info'));
    assert.ok(written.includes('location: 杭州市'));
    // 提交的那一项确实变了
    assert.equal(fieldOf(body, 'openai.model').value, 'new-model');

    // 保存后的回显也要是「现在」的值与来源，不是请求进来时那一眼
    assert.equal(fieldOf(body, 'openai.model').source, 'file');
  });
});

test('4.1 非法值被拒，文件一个字节都不变', async () => {
  await withHarness({ file: 'openai:\n  model: old-model\n' }, async (h) => {
    const before = readFileSync(h.filePath, 'utf8');
    const mtime = (await call('/settings', { ...h })).body.config.mtime;

    const cases = [
      { set: { 'openai.timeoutMs': -1 }, why: '小于下限' },
      { set: { 'openai.timeoutMs': 'abc' }, why: '类型不对' },
      { set: { 'openai.webSearch.provider': 'nope' }, why: '不在枚举里' },
      { set: { 'requests.maxRows': 999999 }, why: '超过硬上限' },
      { set: { basePath: '/a b' }, why: '前缀含空白' },
    ];

    for (const item of cases) {
      const { res, body } = await call('/settings', {
        ...h,
        method: 'POST',
        body: { set: item.set, mtime },
      });
      // 逐项失败：207 而不是 200，但也不整体失败成 4xx——其余项可能都成功了
      assert.equal(res.status, undefined);
      assert.equal(body.ok, false, `${item.why} 应当被拒`);
      const failed = body.results.filter((r) => !r.ok);
      assert.equal(failed.length, 1, `${item.why} 应当只失败一项`);
      assert.ok(failed[0].error, `${item.why} 要说清为什么`);
      // 文件没动：静默改成默认值等于骗用户「已保存」
      assert.equal(readFileSync(h.filePath, 'utf8'), before, `${item.why} 不该改动文件`);
    }
  });
});

test('4.1 多项里只有一项非法：合法的那些照常写入，失败项逐条回报', async () => {
  await withHarness({ file: 'log:\n  level: info\n' }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: {
        set: { 'log.level': 'warn', 'openai.timeoutMs': -5, 'profile.location': '成都市' },
        mtime,
      },
    });

    assert.equal(res.state.status, 207, '部分成功用 207，不要伪装成全成功或全失败');
    assert.equal(body.ok, false);

    const failed = body.results.filter((r) => !r.ok).map((r) => r.path);
    assert.deepEqual(failed, ['openai.timeoutMs']);

    const written = readFileSync(h.filePath, 'utf8');
    assert.ok(written.includes('level: warn'), '合法项应当写入');
    assert.ok(written.includes('成都市'), '合法项应当写入');
    assert.equal(fieldOf(body, 'log.level').value, 'warn');
  });
});

test('4.2 并发保护：mtime 不一致返回 409 且不写入', async () => {
  await withHarness({ file: 'log:\n  level: info\n' }, async (h) => {
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      // 客户端拿着一个旧的 mtime：说明期间有人在直编里改过
      body: { set: { 'log.level': 'debug' }, mtime: '2000-01-01T00:00:00.000Z' },
    });

    assert.equal(res.state.status, 409);
    assert.equal(body.conflict, true);
    assert.ok(body.error.includes('刷新'), '要告诉用户先刷新，而不是让他重试同一次保存');
    assert.equal(readFileSync(h.filePath, 'utf8'), 'log:\n  level: info\n', '冲突时不许写入');
  });
});

test('4.3 密钥落库：不进 app.yaml，响应只回掩码', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' }, file: 'log:\n  level: info\n' }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;
    let notified = 0;

    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.apiKey': 'sk-brand-new-key-9876' }, mtime },
      onSecretsChanged: () => {
        notified += 1;
      },
    });

    assert.equal(res.state.status, 200);
    assert.equal(body.ok, true);

    // 密钥不在配置文件里：那份会被挂成 ConfigMap，谁都能看
    const written = readFileSync(h.filePath, 'utf8');
    assert.ok(!written.includes('sk-brand-new-key-9876'), 'KEY 不该出现在 app.yaml 里');

    // 库里有值，而且下一次读只回掩码
    assert.equal(h.resolver.get('OPENAI_API_KEY'), 'sk-brand-new-key-9876');
    assert.equal(fieldOf(body, 'openai.apiKey').value, null);
    assert.match(fieldOf(body, 'openai.apiKey').masked, /9876$/);
    assert.ok(!res.state.body.includes('sk-brand-new-key-9876'), '响应里出现明文');

    // 密钥不在文件里，热加载不会因它触发：必须显式通知一次，否则新 Key 不生效
    assert.equal(notified, 1, '写入密钥后必须通知引擎换成新凭据');
  });
});

test('4.3 密钥清空：回落到环境变量或未配置', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    h.resolver.set('OPENAI_API_KEY', 'sk-store-only-1111');
    const mtime = (await call('/settings', { ...h })).body.config.mtime;

    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.apiKey': '' }, mtime },
    });

    assert.equal(body.ok, true);
    assert.equal(h.resolver.get('OPENAI_API_KEY'), '', '空串等同删除，不是存一个空值');
    assert.equal(fieldOf(body, 'openai.apiKey').configured, false);
    assert.equal(fieldOf(body, 'openai.apiKey').source, 'missing');
  });
});

test('4.4 鉴权门：无凭据时改 Key 与模型地址被拒，改提示词仍可写', async () => {
  await withHarness({ file: 'prompt:\n  system: 旧提示词\n' }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;

    const keyAttempt = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.apiKey': 'sk-somebody-elses' }, mtime },
    });
    assert.equal(keyAttempt.body.ok, false);
    assert.ok(keyAttempt.body.results[0].error.includes('API_TOKEN'));
    assert.equal(h.resolver.get('OPENAI_API_KEY'), '', '门关着时不许落库');

    const baseAttempt = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'openai.baseURL': 'https://evil.example.com/v1' }, mtime },
    });
    assert.equal(baseAttempt.body.ok, false);
    assert.ok(baseAttempt.body.results[0].error.includes('API_TOKEN'));

    // 其余项照常可写：本地开发不填凭据是常态
    const promptAttempt = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'prompt.system': '新提示词' }, mtime },
    });
    assert.equal(promptAttempt.body.ok, true);
    assert.ok(readFileSync(h.filePath, 'utf8').includes('新提示词'));
  });
});

test('4.4 设了登录凭据后，密钥与模型地址都能写', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' }, file: 'log:\n  level: info\n' }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;
    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: {
        set: {
          'openai.apiKey': 'sk-with-token-2222',
          'openai.baseURL': 'https://api.example.com/v1',
        },
        mtime,
      },
    });

    assert.equal(body.ok, true);
    assert.equal(h.resolver.get('OPENAI_API_KEY'), 'sk-with-token-2222');
    assert.equal(h.resolver.get('OPENAI_BASE_URL'), 'https://api.example.com/v1');
  });
});

test('4.5 单项恢复默认值：只删该项的键，同组其他项不变', async () => {
  const original = ['memory:', '  ttlSeconds: 123', '  maxTurns: 7', '  enabled: false', ''].join(
    '\n',
  );

  await withHarness({ file: original }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { unset: ['memory.ttlSeconds'], mtime },
    });

    assert.equal(res.state.status, 200);
    assert.equal(body.ok, true);

    const written = readFileSync(h.filePath, 'utf8');
    assert.ok(!written.includes('ttlSeconds'), '要被删掉的键应当消失');
    assert.ok(written.includes('maxTurns: 7'), '同组其他键不许动');
    assert.ok(written.includes('enabled: false'), '同组其他键不许动');

    // 删键即回落**当前代码**的默认值（不是当初被覆盖时的那个值）
    const restored = fieldOf(body, 'memory.ttlSeconds');
    assert.equal(restored.source, 'default');
    assert.equal(restored.value, loadAppSettings().memory.ttlSeconds);
  });
});

test('4.5 恢复默认值：密钥类清空的是库内值，不是文件键', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' }, file: 'log:\n  level: info\n' }, async (h) => {
    h.resolver.set('EXA_API_KEY', 'exa-store-key-3333');
    const mtime = (await call('/settings', { ...h })).body.config.mtime;

    const { body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { unset: ['openai.webSearch.exa.apiKey'], mtime },
    });

    assert.equal(body.ok, true);
    assert.equal(h.resolver.get('EXA_API_KEY'), '');
    assert.equal(readFileSync(h.filePath, 'utf8'), 'log:\n  level: info\n');
  });
});

test('不可编辑项与账号凭据一律拒写，并说明原因', async () => {
  await withHarness({ env: { API_TOKEN: 'token-123456' } }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;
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
        body: { ...item, mtime },
      });
      assert.equal(body.ok, false, `${Object.keys(item.set)[0]} 应当被拒`);
      assert.ok(body.results[0].error, '拒绝必须带原因');
    }
    assert.equal(process.env.MI_PASSWORD, undefined, '账号凭据不许被写入环境');
  });
});

test('空提交被拒成 400：不说清要改什么就不该动文件', async () => {
  await withHarness({ file: 'log:\n  level: info\n' }, async (h) => {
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
  await withHarness({ file: 'log:\n  level: warn\n' }, async (h) => {
    const mtime = (await call('/settings', { ...h })).body.config.mtime;
    const { res, body } = await call('/settings', {
      ...h,
      method: 'POST',
      body: { set: { 'log.level': 'warn' }, mtime },
    });

    // 提交相同值不是错误：报错只会让用户以为保存失败、反复重试
    assert.equal(res.state.status, 200);
    assert.equal(body.ok, true);
    assert.equal(fieldOf(body, 'log.level').value, 'warn');
  });
});
