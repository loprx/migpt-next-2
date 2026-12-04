import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import {
  findSetting,
  kAllSettingFields,
  kSettingFields,
  kSettingGroups,
  readAtPath,
} from '../packages/server/dist/settings/schema.js';

/**
 * 字段清单（tasks 3.1）。
 *
 * 这份清单是设置页的**唯一来源**：它说一项「立即生效」就该立即生效，说一项「归页面改」
 * 页面才给控件。所以它错了不会报错，只会让页面说谎。四组断言分别对应四种会说谎的方式：
 *
 * 1. **漏登记**：`AppSettings` 加了字段、清单没加 → 那一项在页面上根本不存在，
 *    用户只能回去编辑 YAML，而这正是本变更要消除的。反射式遍历，加字段就失败。
 * 2. **路径写错**：清单按 `AppSettings` 的路径登记，但 `app.yaml` 里的键名有 11 处
 *    不一样（`port` → `server.port`）。路径错了的后果是**写入静默失效**——写到
 *    `config.ts` 从不读的键上，页面显示保存成功、行为不变。这里用「真写一份 YAML，
 *    再真读一次配置」的黑盒方式逐项验证，而不是比对源码文本。
 * 3. **生效时机错标**：`basePath` / `apiToken` 是每请求现取的，标成 `restart` 会让
 *    用户白重启一次；反过来把真需要重启的项标成 `instant`，用户会以为改了没用。
 * 4. **不可编辑却不给理由**：只禁用不解释，用户只会认为页面坏了。
 */

/** 造一个临时目录跑一次；`run` 里可以安全地用 `filePath` 读配置 */
function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-settings-schema-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 把点分路径写成嵌套对象，供生成 YAML 用 */
function nest(path, value) {
  const keys = path.split('.');
  const root = {};
  let cursor = root;
  for (const key of keys.slice(0, -1)) {
    cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[keys.at(-1)] = value;
  return root;
}

/** 递归列出配置对象里的叶子路径（只读状态字段不算行为项） */
function leaves(value, prefix = '', out = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    if (prefix) out.push(prefix);
    return out;
  }
  for (const key of Object.keys(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    // 这两项是「配置文件读得好不好」的状态，不是可调行为
    if (path === 'configFile' || path === 'invalid') continue;
    leaves(value[key], path, out);
  }
  return out;
}

/** 清掉某个环境变量，跑完再恢复：环境变量优先，留着它这个回环就不成立 */
function withoutEnv(name, run) {
  if (!name) return run();
  const had = Object.hasOwn(process.env, name);
  const previous = process.env[name];
  delete process.env[name];
  try {
    return run();
  } finally {
    if (had) process.env[name] = previous;
  }
}

/**
 * 给字段造一个「与当前值不同」的合法取值。
 *
 * 为什么不用固定取值：布尔项如果恰好设成当前默认值，这个回环即使路径写错也会通过
 * ——那样测试就变成了「碰巧成立」。取反 / 偏移保证写进去的值一定看得出来。
 */
function distinctValue(field, current) {
  if (field.type === 'boolean') return current !== true;
  if (field.type === 'number') {
    const min = field.min ?? Number.NEGATIVE_INFINITY;
    return Math.max(min, (typeof current === 'number' ? current : 0) + 7);
  }
  if (field.type === 'enum') {
    const option = (field.options ?? []).find((item) => item !== current);
    assert.ok(option, `${field.path} 的枚举只有一个可选值，无法构造不同取值`);
    return option;
  }
  if (field.type === 'stringArray') return ['schema-probe'];
  // 字符串与多行文本：basePath 会被归一化，所以给的必须是已经合法的前缀
  if (field.path === 'basePath') return '/schema-probe';
  return 'schema-probe';
}

test('清单覆盖 AppSettings 里所有可调项：加一个字段漏登记就让测试失败', () => {
  const settings = loadAppSettings();
  const all = leaves(settings);
  const registered = new Set(kAllSettingFields.map((field) => field.path));

  const missing = all.filter((path) => !registered.has(path));
  assert.deepEqual(
    missing,
    [],
    `这些字段在 AppSettings 里存在、但设置页清单没登记：${missing.join(', ')}`,
  );

  // 反向也要查：清单里写了一项 AppSettings 没有的路径，页面会渲染出一个永远读不到值的框
  const notInSettings = kSettingFields
    .filter((field) => field.type !== 'secret')
    .filter((field) => !all.includes(field.path))
    .map((field) => field.path);
  assert.deepEqual(
    notInSettings,
    [],
    `这些项登记了、但 AppSettings 里没有对应字段：${notInSettings.join(', ')}`,
  );
});

test('每个配置项的路径都真的被 config.ts 读到（防写入静默失效）', () => {
  const configFields = kSettingFields.filter((field) => field.storage === 'config');
  assert.ok(configFields.length > 40, '配置项数量明显不符，清单可能被截断了');

  const failures = [];
  withTempDir((dir) => {
    const filePath = join(dir, 'app.yaml');

    for (const field of configFields) {
      withoutEnv(field.env, () => {
        // 先读一次当前值（用来构造「不同的」取值），再写一份只含这一项的 YAML 重读
        const baseline = loadAppSettings();
        const current = readAtPath(baseline, field.path);
        const written = distinctValue(field, current);
        const configPath = field.configPath ?? field.path;

        writeFileSync(filePath, JSON.stringify(nest(configPath, written), null, 2), 'utf8');
        const loaded = loadAppSettings(filePath);
        const actual = readAtPath(loaded, field.path);

        if (JSON.stringify(actual) !== JSON.stringify(written)) {
          failures.push(
            `${field.path}（文件键 ${configPath}）：写 ${JSON.stringify(written)} 读到 ${JSON.stringify(actual)}`,
          );
        }
      });
    }
  });

  assert.deepEqual(
    failures,
    [],
    `这些项写进配置文件后读不出来，页面保存会静默失效：\n${failures.join('\n')}`,
  );
});

test('生效时机：basePath 与 apiToken 是立即生效但有打断，不是需重启', () => {
  const basePath = findSetting('basePath');
  const apiToken = findSetting('apiToken');
  assert.equal(basePath?.level, 'instant-interrupts');
  assert.equal(apiToken?.level, 'instant-interrupts');

  // 写清后果是这一档的全部意义：只标「立即生效」等于隐藏代价
  assert.ok(basePath?.interrupt?.includes('地址'), 'basePath 必须说明当前地址会失效');
  assert.ok(apiToken?.interrupt?.includes('登录'), 'apiToken 必须说明已登录浏览器会被退回');
});

test('生效时机：只有进程启动期只读一次的三项是需重启，且都不允许在页面改', () => {
  const restart = kSettingFields.filter((field) => field.level === 'restart').map((f) => f.path);
  // port 由容器与 Ingress 决定；memory.dir 热改会让记忆与请求记录分裂成两个库；
  // tools.file 只在 ToolsStore 构造时读一次（`index.ts` 的 `new ToolsStore({file})`）
  assert.deepEqual(restart.sort(), ['memory.dir', 'port', 'tools.file']);

  for (const path of restart) {
    const field = findSetting(path);
    assert.equal(field?.editable, false, `${path} 标了需重启就必须同时禁止页面编辑`);
    assert.ok(field?.reason, `${path} 不允许改就必须写出原因，不能只禁用`);
  }

  // memory.dir 的理由要能解释「为什么不能热改」：两个库会分裂
  assert.ok(findSetting('memory.dir')?.reason?.includes('两个不同的库'));
});

test('不可编辑的项都写了原因；可编辑的项都没有残留原因', () => {
  for (const field of kAllSettingFields) {
    if (!field.editable) {
      assert.ok(field.reason?.trim(), `${field.path} 不可编辑却没有 reason`);
    } else {
      assert.equal(field.reason, undefined, `${field.path} 可编辑却写了 reason`);
    }
  }
});

test('小米账号凭据只显示配没配：类型是 credential，且不回掩码', () => {
  const credentials = kAllSettingFields.filter((field) => field.type === 'credential');
  assert.deepEqual(
    credentials.map((field) => field.env).sort(),
    ['MI_DID', 'MI_PASSWORD', 'MI_PASS_TOKEN', 'MI_USER_ID'],
  );
  for (const field of credentials) {
    assert.equal(field.storage, 'env');
    assert.equal(field.editable, false);
    // 理由要能回答「为什么它不归页面」：账号凭据是部署时的登录态
    assert.ok(field.reason && field.reason.length > 10, `${field.path} 缺少不可编辑的原因`);
    // 来源说明里必须点明「只从环境变量读」，否则用户会去页面里找输入框
    assert.ok(field.desc?.includes('环境变量'), `${field.path} 的说明要写明只从环境变量读`);
  }
});

test('分组顺序与分组标题齐全，且每个字段都属于已有分组', () => {
  assert.deepEqual(
    kSettingGroups.map((group) => group.id),
    ['model', 'services', 'memory', 'records', 'prompt', 'appearance'],
  );
  const ids = new Set(kSettingGroups.map((group) => group.id));
  for (const field of kAllSettingFields) {
    assert.ok(ids.has(field.group), `${field.path} 的分组 ${field.group} 不在分组表里`);
  }
  // appearance 故意没有服务端字段：外观偏好只存在浏览器里
  const appearance = kAllSettingFields.filter((field) => field.group === 'appearance');
  assert.deepEqual(appearance, []);
});

test('密钥项的落点分两类：可改的进库、账号凭据只认环境变量', () => {
  const secretFields = kAllSettingFields.filter((field) => field.type === 'secret');
  assert.ok(secretFields.length >= 4, '可改写的密钥项应当有模型、地址、Exa、高德、登录凭据');
  for (const field of secretFields) {
    // 密钥明文不进 app.yaml：它会被挂成 ConfigMap，谁都能看
    assert.equal(field.storage, 'store', `${field.path} 是密钥，落点应当是设置库`);
    // 环境变量是逃生口：库坏了、页面进不去时仍能靠它把服务拉起来
    assert.ok(field.env, `${field.path} 必须能经环境变量给出（逃生口）`);
  }

  // 账号凭据刻意不进库：它是部署时的登录态，与 API Key 的语义不同（design Non-Goals）
  const credentials = kAllSettingFields.filter((field) => field.type === 'credential');
  for (const field of credentials) {
    assert.equal(field.storage, 'env', `${field.path} 是账号凭据，不能进设置库`);
  }
});
