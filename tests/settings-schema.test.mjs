import assert from 'node:assert/strict';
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
 *    用户只能回去手改库，而这正是本变更要消除的。反射式遍历，加字段就失败。
 * 2. **路径写错**：清单按 `AppSettings` 的路径登记，但库里的键名有 11 处不一样
 *    （`port` → `server.port`）。路径错了的后果是**写入静默失效**——写到 `config.ts`
 *    从不读的键上，页面显示保存成功、行为不变。这里用「真构造一份覆盖 Map，再真读
 *    一次配置」的黑盒方式逐项验证，而不是比对源码文本。
 * 3. **生效时机错标**：`basePath` / `apiToken` 是每请求现取的，标成 `restart` 会让
 *    用户白重启一次；反过来把真需要重启的项标成 `instant`，用户会以为改了没用。
 * 4. **不可编辑却不给理由**：只禁用不解释，用户只会认为页面坏了。
 */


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

  // 反向也要查：清单里写了一项 AppSettings 没有的路径，页面会渲染出一个永远读不到值的框。
  // 词表类是例外：它们存在 `@mi-gpt/openai` 的运行时状态里（design 决策 5），
  // 由 `applyWordlistOverrides` 装配，本来就不在 `AppSettings` 里。
  const notInSettings = kSettingFields
    .filter((field) => field.type !== 'secret' && field.type !== 'wordlist')
    .filter((field) => !all.includes(field.path))
    .map((field) => field.path);
  assert.deepEqual(
    notInSettings,
    [],
    `这些项登记了、但 AppSettings 里没有对应字段：${notInSettings.join(', ')}`,
  );
});

test('每个配置项的路径都真的被 config.ts 读到（防写入静默失效）', () => {
  // 词表类同样落 `config` 表，但不经 `createReader`（见上），不在这个回环里
  const configFields = kSettingFields.filter(
    (field) => field.storage === 'config' && field.type !== 'wordlist',
  );
  assert.ok(configFields.length > 40, '配置项数量明显不符，清单可能被截断了');

  const failures = [];

  for (const field of configFields) {
    withoutEnv(field.env, () => {
      // 先读一次当前值（用来构造「不同的」取值），再构造一份只含这一项的覆盖 Map 重读
      const baseline = loadAppSettings();
      const current = readAtPath(baseline, field.path);
      const written = distinctValue(field, current);
      const configPath = field.configPath ?? field.path;

      const loaded = loadAppSettings(new Map([[configPath, written]]));
      const actual = readAtPath(loaded, field.path);

      if (JSON.stringify(actual) !== JSON.stringify(written)) {
        failures.push(
          `${field.path}（库键 ${configPath}）：写 ${JSON.stringify(written)} 读到 ${JSON.stringify(actual)}`,
        );
      }
    });
  }

  assert.deepEqual(
    failures,
    [],
    `这些项写进设置库后读不出来，页面保存会静默失效：\n${failures.join('\n')}`,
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

test('生效时机：需重启的三项不允许在页面改；要启动通道的项可改但写明代价', () => {
  const restart = kSettingFields
    .filter((field) => field.level === 'restart' && !field.needsChannelRestart)
    .map((f) => f.path);
  // port 由容器与 Ingress 决定；memory.dir 热改会让记忆与请求记录分裂成两个库
  assert.deepEqual(restart.sort(), ['memory.dir', 'port']);

  for (const path of restart) {
    const field = findSetting(path);
    assert.equal(field?.editable, false, `${path} 标了需重启就必须同时禁止页面编辑`);
    assert.ok(field?.reason, `${path} 不允许改就必须写出原因，不能只禁用`);
  }

  // memory.dir 的理由要能解释「为什么不能热改」：两个库会分裂
  assert.ok(findSetting('memory.dir')?.reason?.includes('两个不同的库'));

  /**
   * 「要启动通道」是第四种时机：不需要重启进程，但保存本身也不生效。
   * 它必须可编辑（账号与音箱名称正是要搬进页面的东西），并由页面在标签旁给出
   * (i) 提示（`needsChannelRestart` → `tipIcon`）——否则用户保存完发现不生效，
   * 只会以为页面坏了。文案只在一处（页面），schema 只负责标出这一档。
   */
  const channel = kAllSettingFields.filter((field) => field.needsChannelRestart);
  assert.deepEqual(channel.map((field) => field.path).sort(), [
    'MI_PASSWORD',
    'MI_PASS_TOKEN',
    'MI_USER_ID',
    'mi.did',
  ]);
  for (const field of channel) {
    assert.equal(field.editable, true, `${field.path} 要能在这里配，否则入口不存在`);
    assert.equal(field.needsChannelRestart, true, `${field.path} 要标出「点启动通道才生效」`);
  }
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

test('小米账号凭据可在页面填，门开着时回显，并要点启动通道', () => {
  const miFields = kAllSettingFields.filter((field) => field.env?.startsWith('MI_'));
  assert.deepEqual(
    miFields.map((field) => field.env).sort(),
    ['MI_DID', 'MI_PASSWORD', 'MI_PASS_TOKEN', 'MI_USER_ID'],
  );
  for (const field of miFields) {
    // 可写：账号与音箱名称正是要搬进页面的东西
    assert.equal(field.editable, true);
    // 但保存不自动生效：写明要点启动通道
    assert.equal(field.needsChannelRestart, true, `${field.path} 要标注启动通道后才生效`);
    // 账号相关项归「音箱与设备」这一组：它们是核心模块，不该散在别处
    assert.equal(field.group, 'speaker', `${field.path} 要归到「音箱与设备」组`);
    // 密码/令牌仍是 secret（门关着时只回掩码）；音箱名称不是秘密，用普通字符串项
    if (field.path === 'mi.did') {
      assert.equal(field.type, 'string');
      assert.equal(field.storage, 'config');
    } else {
      assert.equal(field.type, 'secret');
      assert.equal(field.storage, 'store');
    }
  }
});

test('音箱与设备组：通道心跳与设备页开关都在这里，不再散在别的组', () => {
  const find = (path) => kAllSettingFields.find((field) => field.path === path);
  for (const path of ['speaker.heartbeat', 'devices.enabled', 'devices.minIntervalSeconds']) {
    assert.equal(find(path)?.group, 'speaker', `${path} 应归「音箱与设备」`);
  }
});

test('分组顺序与分组标题齐全，且每个字段都属于已有分组', () => {
  assert.deepEqual(
    kSettingGroups.map((group) => group.id),
    ['model', 'speaker', 'services', 'memory', 'records', 'prompt', 'appearance'],
  );
  const ids = new Set(kSettingGroups.map((group) => group.id));
  for (const field of kAllSettingFields) {
    assert.ok(ids.has(field.group), `${field.path} 的分组 ${field.group} 不在分组表里`);
  }
  // appearance 故意没有服务端字段：外观偏好只存在浏览器里
  const appearance = kAllSettingFields.filter((field) => field.group === 'appearance');
  assert.deepEqual(appearance, []);
});

test('密钥项一律落设置库；小米凭据也进库（环境变量仍优先）', () => {
  const secretFields = kAllSettingFields.filter((field) => field.type === 'secret');
  assert.ok(secretFields.length >= 4, '可改写的密钥项应当有模型、地址、Exa、高德、登录凭据');
  for (const field of secretFields) {
    // 密钥明文不进任何随镜像或 ConfigMap 公开的载体
    assert.equal(field.storage, 'store', `${field.path} 是密钥，落点应当是设置库`);
    // 环境变量是逃生口：库坏了、页面进不去时仍能靠它把服务拉起来
    assert.ok(field.env, `${field.path} 必须能经环境变量给出（逃生口）`);
  }

  // 小米账号三件套改为可写：它不再有「只能部署时给出」的理由，接手的是显式启动通道
  const miSecrets = secretFields.filter((field) => field.env?.startsWith('MI_'));
  assert.deepEqual(miSecrets.map((field) => field.path).sort(), [
    'MI_PASSWORD',
    'MI_PASS_TOKEN',
    'MI_USER_ID',
  ]);
  for (const field of miSecrets) {
    assert.equal(field.needsChannelRestart, true, `${field.path} 要标注「点启动通道后生效」`);
  }
  // 已经没有只读的 credential 项：那个类型留给「确实不给页面」的凭据，
  // 目前一条都没有——有的话必须写明原因。
  const credentials = kAllSettingFields.filter((field) => field.type === 'credential');
  for (const field of credentials) {
    assert.equal(field.editable, false, `${field.path} 必须是只读项`);
    assert.ok(field.reason, `${field.path} 只读就要写出原因`);
  }
});

/* ---------- 工具归属（tasks 3.1） ---------- */

test('每个字段的 tools 归属都指向真实存在的工具：写错就是永远空着的面板', async () => {
  const { kToolImplementations } = await import('../packages/openai/dist/tools/registry.js');
  const names = new Set(kToolImplementations.map((tool) => tool.name));

  const owned = kAllSettingFields.filter((field) => field.tools !== undefined);
  assert.ok(owned.length > 0, '至少应有一批字段登记了工具归属');

  for (const field of owned) {
    assert.ok(Array.isArray(field.tools), `${field.path} 的 tools 应为数组`);
    assert.ok(field.tools.length > 0, `${field.path} 的 tools 不该为空数组——平台项就别写这一项`);
    for (const name of field.tools) {
      assert.ok(
        names.has(name),
        `${field.path} 归属的工具「${name}」不存在，工具页永远不会有这个面板`,
      );
    }
  }
});

test('工具归属的覆盖范围：联网/高德/行情/设备都登记了，平台项不登记', () => {
  const amap = kAllSettingFields.filter((field) => field.path.startsWith('openai.amap.'));
  assert.ok(amap.length > 0);
  for (const field of amap) {
    assert.deepEqual(
      field.tools,
      ['search_places', 'search_weather', 'search_route'],
      `${field.path} 三条高德工具共用同一个值`,
    );
  }
  for (const prefix of ['openai.webSearch.', 'openai.market.', 'openai.homeDevice.']) {
    const fields = kAllSettingFields.filter((field) => field.path.startsWith(prefix));
    assert.ok(fields.length > 0);
    for (const field of fields) {
      assert.ok(field.tools && field.tools.length > 0, `${field.path} 应登记工具归属`);
    }
  }

  // 平台项不登记：端口、前缀、登录凭据、小米账号、词表
  for (const path of ['port', 'basePath', 'apiToken', 'mi.did', 'log.level']) {
    assert.equal(findSetting(path).tools, undefined, `${path} 是平台项，不该出现在工具面板`);
  }
});
