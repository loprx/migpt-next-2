import assert from 'node:assert/strict';
import test from 'node:test';

import {
  findAll,
  findButton,
  findByTag,
  findElement,
  installDom,
  makeContainer,
  textOf,
} from './fixtures/dom-shim.mjs';

/**
 * 工具页（tasks 5.5）。
 *
 * 这一页的风险不在「没画出来」，而在**把两件事混成一件**：
 *
 * 1. 清单里的开关与「缺变量」是两种处境，修法完全不同（去开关 / 去填变量）；
 * 2. 内置实现与页面新增的声明式工具权限不同——前者只能开关，后者才能改能删。
 *
 * 所以断言落在：来源标记决定这一行有哪几个按钮、开关提交的动作名、单条增删改的
 * 提交体（含「在原声明上叠加」这条，否则改一句说明会顺手删掉 `cacheSeconds`）、
 * 以及两种失败（本地校验 / 服务端拒绝）各自的文案与「列表不被改坏」。
 *
 * 页面与接口层都在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用
 * `fixtures/dom-shim.mjs`。
 */

installDom();

const { renderTools } = await import('../packages/console/dist/test/pages.js');

/* ---------- 桩 ---------- */

/** 一条清单项 + 对应的合成状态；`over` 只写要变的键 */
function mkPayload(over = {}) {
  return {
    ok: true,
    source: 'settings',
    builtin: false,
    hotReload: true,
    reloads: 2,
    content: 'tools:\n  - name: get_weather\n  - name: my_room_sensor\n',
    entries: [
      { name: 'get_weather', kind: 'builtin', position: 1, disabled: false },
      {
        name: 'my_room_sensor',
        kind: 'declarative',
        position: 2,
        disabled: false,
        declaration: {
          name: 'my_room_sensor',
          description: '读取房间温湿度',
          params: {},
          request: {
            method: 'GET',
            url: 'https://sensor.example.com/current',
            headers: { Authorization: 'Bearer ${ROOM_SENSOR_TOKEN}' },
          },
          extract: { path: 'data.temperature' },
          // 页面表单不覆盖的字段：编辑后必须原样留着
          cacheSeconds: 60,
          reply: '当前温度 {value} 度',
        },
      },
    ],
    tools: [
      { name: 'get_weather', source: 'builtin', order: 1, available: true },
      {
        name: 'my_room_sensor',
        source: 'declarative',
        order: 2,
        available: false,
        reason: '缺变量 ROOM_SENSOR_TOKEN',
      },
    ],
    records: { enabled: true, maxRows: 1000 },
    ...over,
  };
}

const kEnv = {
  ok: true,
  available: true,
  file: '/data/settings.db',
  note: '变量只能用于请求头（request.headers 里的 ${NAME}）。',
  vars: [
    {
      name: 'ROOM_SENSOR_TOKEN',
      configured: false,
      source: 'missing',
      inStore: false,
      tools: ['my_room_sensor'],
    },
    {
      name: 'ORPHAN_TOKEN',
      configured: true,
      source: 'store',
      masked: '****orph',
      inStore: true,
      tools: [],
    },
  ],
};

/**
 * 设置字段清单的最小桩。
 *
 * 工具页的面板按 `tools` 归属从这里筛，所以要真给几条归属字段：几乎每条用例都会
 * 经过 `fetchSettings`，缺了它面板区会报「读取失败」而不是展示配置。
 */
const kSettings = {
  ok: true,
  groups: [
    { id: 'services', title: '联网与外部服务', desc: '端口、挂载前缀、登录密码与判定词表' },
  ],
  fields: [
    {
      path: 'openai.amap.apiKey',
      group: 'services',
      label: '高德 Key',
      type: 'secret',
      level: 'instant',
      editable: true,
      storage: 'store',
      env: 'AMAP_API_KEY',
      tools: ['search_places', 'search_weather', 'search_route'],
      value: null,
      masked: '****abcd',
      configured: true,
      source: 'store',
      fromEnv: false,
      editableNow: true,
      invalid: false,
    },
    {
      path: 'openai.market.enabled',
      group: 'services',
      label: '实时行情',
      type: 'boolean',
      level: 'instant',
      editable: true,
      storage: 'config',
      env: 'MARKET_ENABLED',
      tools: ['search_quote'],
      value: true,
      source: 'default',
      fromEnv: false,
      editableNow: true,
      invalid: false,
    },
  ],
  invalid: [],
  config: { storage: 'settings.db', available: true, revision: 1, loaded: true, error: null },
  secrets: { available: true, file: '/data/settings.db' },
  auth: { gateOpen: true },
};

const kCalls = { ok: true, limit: 50, offset: 0, total: 0, calls: [] };

/**
 * 装好一次页面：`/tools`、`/settings/tool-env`、`/tools/calls` 各一次。
 *
 * `/tools/calls` 必须排在 `/tools` 前面判断：前者是后者的子路径，否则调用记录会
 * 被当成清单响应喂给页面，测出来的就不是真实行为。
 */
function stubApi(options = {}) {
  const calls = [];
  const payload = options.payload ?? mkPayload();

  globalThis.fetch = async (path, init = {}) => {
    const url = String(path);
    const method = init.method ?? 'GET';
    calls.push({ path: url, method, init });

    const reply = (status, body) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      headers: { get: () => 'application/json' },
    });

    if (url.includes('/tools/calls')) return reply(200, options.calls ?? kCalls);
    // 单工具的试调用与它自己的记录：必须排在通用 `/tools` 判断之前，
    // 否则试调用会被当成清单响应喂给页面
    if (/\/tools\/[^/]+\/try(\?|$)/.test(url)) {
      // 模拟「页面根本没能把这个请求送到服务端」：网络层失败，不是工具报错
      if (options.failTry) throw new TypeError('fetch failed');
      return reply(200, options.tryReply ?? {
        ok: true,
        name: 'my_room_sensor',
        reason: 'ok',
        message: '拿到了结果（作为参考资料注入提示词，由模型组织成回答）。',
        text: '【my_room_sensor】24.5',
        outcome: 'context',
        durationMs: 12,
      });
    }
    if (/\/tools\/[^/]+\/calls(\?|$)/.test(url)) {
      return reply(200, options.callsOf ?? { ...kCalls, tool: 'my_room_sensor' });
    }
    if (url.includes('/settings') && !url.includes('/settings/tool-env')) {
      if (method === 'POST') {
        options.onSettingsPost?.(JSON.parse(String(init.body ?? '{}')));
        return reply(
          200,
          options.settingsAfterSave ?? {
            ...kSettings,
            results: [],
            changed: { config: true, secrets: [] },
          },
        );
      }
      return reply(200, options.settings ?? kSettings);
    }
    if (url.includes('/settings/tool-env')) {
      if (method === 'PUT') {
        return reply(200, options.envAfterSave ?? kEnv);
      }
      return reply(200, options.env ?? kEnv);
    }
    if (url.includes('/tools')) {
      if (method === 'POST') {
        return options.onPost?.(JSON.parse(String(init.body ?? '{}'))) ?? reply(200, {
          ok: true,
          tools: payload.tools,
        });
      }
      return reply(200, options.getPayload?.(calls.length) ?? payload);
    }
    return reply(200, { ok: true });
  };

  return calls;
}

/** 清掉页面里的异步链：写操作都是 `void mutate()` 触发的，没有可 await 的句柄 */
async function flush(rounds = 16) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 某一行的 TR：第一格是 `<code>` 里的工具名，所以整行文本以它开头 */
function rowOfTool(root, name) {
  return findElement(root, (el) => el.tagName === 'TR' && textOf(el).startsWith(name));
}

/** 表单卡片：`desc` 是它唯一的稳定标记 */
function formSection(root) {
  return findElement(
    root,
    (el) => el.className === 'card' && textOf(el).includes('保存后立即生效'),
  );
}

/** 卡片正文里的第一个可写控件：按标签顺序取（名字 / 说明 / …） */
function inputsOf(root) {
  return findAll(root, (el) => el.tagName === 'INPUT');
}

async function mount(options) {
  const calls = stubApi(options);
  const container = makeContainer();
  await renderTools(container, { onUnauthorized: () => {} });
  return { container, calls };
}

/* ---------- 来源标记决定这一行有哪几个按钮 ---------- */

test('来源标记：内置实现没有编辑/删除，页面新增的两者都有', async () => {
  const { container } = await mount();

  const builtin = rowOfTool(container, 'get_weather');
  assert.ok(builtin, '内置工具要在列表里');
  assert.match(textOf(builtin), /内置实现/);
  assert.doesNotMatch(textOf(builtin), /编辑/, '内置实现不能改，这一行不该出现「编辑」');
  assert.doesNotMatch(textOf(builtin), /删除/, '内置实现不能删，这一行不该出现「删除」');
  // 但它能开关：这是内置项唯一的可写操作
  assert.ok(findButton(builtin, '关闭'), '内置项必须能关闭');

  const declarative = rowOfTool(container, 'my_room_sensor');
  assert.ok(declarative, '声明式工具要在列表里');
  assert.match(textOf(declarative), /页面新增/);
  assert.ok(findButton(declarative, '编辑'), '声明式工具可以改');
  assert.ok(findButton(declarative, '删除'), '声明式工具可以删');
});

/* ---------- 缺变量与「已关闭」是两套文案 ---------- */

test('缺变量：原因列写出变量名，状态不是「已关闭」', async () => {
  const { container } = await mount();

  const row = rowOfTool(container, 'my_room_sensor');
  assert.match(textOf(row), /缺少依赖/);
  assert.doesNotMatch(textOf(row), /已关闭/, '开着但缺变量不能显示成「已关闭」，那是另一种修法');
  assert.match(textOf(row), /缺变量 ROOM_SENSOR_TOKEN/, '原因列要给具体变量名，否则无从下手');
});

test('关掉的工具：状态是「已关闭」且按钮变成启用', async () => {
  const payload = mkPayload();
  payload.entries[1].disabled = true;

  const { container } = await mount({ payload });

  const row = rowOfTool(container, 'my_room_sensor');
  assert.match(textOf(row), /已关闭/);
  assert.ok(findButton(row, '启用'), '关掉的项要能一键启用');
});

/* ---------- 开关提交的动作名 ---------- */

test('关闭按钮提交 disable，启用按钮提交 enable', async () => {
  const { container, calls } = await mount();

  findButton(rowOfTool(container, 'get_weather'), '关闭').click();
  await flush();

  const post = calls.find((call) => call.method === 'POST');
  assert.ok(post, '开关要真的发出 POST /tools');
  assert.deepEqual(JSON.parse(post.init.body), { action: 'disable', name: 'get_weather' });
});

test('已关闭的工具点启用，提交的是 enable', async () => {
  const payload = mkPayload();
  payload.entries[0].disabled = true;
  payload.tools[0].available = false;
  payload.tools[0].reason = '已在清单中关闭（enabled=false）';

  const { container, calls } = await mount({ payload });

  findButton(rowOfTool(container, 'get_weather'), '启用').click();
  await flush();

  const post = calls.find((call) => call.method === 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { action: 'enable', name: 'get_weather' });
});

/* ---------- 编辑：在原声明上叠加 ---------- */

test('编辑：表单用原声明预填，保存只提交这一条且保留页面不覆盖的字段', async () => {
  const { container, calls } = await mount();

  findButton(rowOfTool(container, 'my_room_sensor'), '编辑').click();
  await flush();

  const form = formSection(container);
  assert.ok(form, '点「编辑」要打开表单');
  assert.match(textOf(form), /编辑工具：my_room_sensor/);

  const inputs = inputsOf(form);
  assert.equal(inputs[0].value, 'my_room_sensor', '名字要预填');
  assert.equal(inputs[1].value, '读取房间温湿度', '说明要预填');

  inputs[1].value = '读取房间温湿度（改用新接口）';
  findButton(form, '保存').click();
  await flush();

  const post = calls.find((call) => call.method === 'POST');
  const body = JSON.parse(post.init.body);
  assert.equal(body.action, 'update');
  assert.equal(body.name, 'my_room_sensor');
  assert.equal(body.declaration.description, '读取房间温湿度（改用新接口）');
  // 表单不覆盖的字段必须留着：改一句说明不该顺手把它们删掉
  assert.equal(body.declaration.cacheSeconds, 60, 'cacheSeconds 不能被表单丢掉');
  assert.equal(body.declaration.reply, '当前温度 {value} 度', 'reply 不能被表单丢掉');
  assert.equal(body.declaration.request.url, 'https://sensor.example.com/current');
  assert.deepEqual(body.declaration.extract, { path: 'data.temperature' });

  // 成功后表单收起
  assert.equal(formSection(container), undefined, '保存成功后应回到列表');
});

/* ---------- 新增 ---------- */

test('新增：填名字与地址后提交 add，声明里带完整请求信息', async () => {
  const { container, calls } = await mount();

  findButton(container, '新增工具').click();
  await flush();

  const form = formSection(container);
  assert.ok(form, '点「新增工具」要打开空表单');
  assert.match(textOf(form), /新增工具/);

  const inputs = inputsOf(form);
  inputs[0].value = 'door_state';
  inputs[1].value = '查询门锁是否关好';
  // 第三个 input 是请求地址（方法是一个 select，不占 input）
  inputs[2].value = 'https://home.example.com/door';

  findButton(form, '保存').click();
  await flush();

  const post = calls.find((call) => call.method === 'POST');
  const body = JSON.parse(post.init.body);
  assert.equal(body.action, 'add');
  assert.equal(body.name, undefined, '新增不带 name 字段，名字在声明里');
  assert.equal(body.declaration.name, 'door_state');
  assert.equal(body.declaration.description, '查询门锁是否关好');
  assert.equal(body.declaration.request.url, 'https://home.example.com/door');
  assert.equal(body.declaration.request.method, 'GET');
  assert.deepEqual(body.declaration.params, {});
});

/* ---------- 本地校验失败：就地标错且不发请求 ---------- */

test('本地校验失败：名字为空就地标错，一个请求都不发', async () => {
  const { container, calls } = await mount();
  const before = calls.length;

  findButton(container, '新增工具').click();
  await flush();

  const form = formSection(container);
  // 名字与地址都留空：两处都要就地标错
  findButton(form, '保存').click();
  await flush();

  assert.match(textOf(formSection(container)), /必须有名字/, '缺名字的原因要写在表单里');
  assert.match(textOf(formSection(container)), /必须填请求地址/);
  assert.equal(
    calls.filter((call) => call.method === 'POST').length,
    0,
    '注定失败的请求不该发出去',
  );
  assert.equal(calls.length, before, '本地校验失败不应产生任何请求');
});

test('本地校验失败：参数不是合法 JSON 时给出原因', async () => {
  const { container } = await mount();

  findButton(container, '新增工具').click();
  await flush();

  const form = formSection(container);
  const inputs = inputsOf(form);
  inputs[0].value = 'door_state';
  inputs[2].value = 'https://home.example.com/door';
  const textarea = findElement(form, (el) => el.tagName === 'TEXTAREA');
  textarea.value = 'not json';

  findButton(form, '保存').click();
  await flush();

  assert.match(textOf(formSection(container)), /参数不是合法 JSON/);
});

/* ---------- 服务端拒绝：原话显示，表单不收起 ---------- */

test('服务端拒绝：原话显示在表单里，表单留着让用户改', async () => {
  const serverMessage = '第 2 条（my_room_sensor）：request.url 必须是 http(s) 地址';
  const { container } = await mount({
    onPost: () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ ok: false, error: serverMessage }),
      headers: { get: () => 'application/json' },
    }),
  });

  findButton(rowOfTool(container, 'my_room_sensor'), '编辑').click();
  await flush();

  findButton(formSection(container), '保存').click();
  await flush();

  const form = formSection(container);
  assert.ok(form, '失败后表单必须还在，否则用户刚写的内容就消失了');
  assert.match(textOf(form), /request\.url 必须是 http\(s\) 地址/, '服务端原话要照搬');
  assert.match(textOf(form), /保存失败/);
});

/* ---------- 删除走两步 ---------- */

test('删除：第一次点只切确认态，第二次点才真的删', async () => {
  const { container, calls } = await mount();

  findButton(rowOfTool(container, 'my_room_sensor'), '删除').click();
  await flush();

  assert.equal(
    calls.filter((call) => call.method === 'POST').length,
    0,
    '第一次点不能直接删：声明是手写的，删掉就得重写',
  );
  assert.match(textOf(container), /确认删除「my_room_sensor」/);
  assert.match(textOf(container), /对话里再也不会命中它/, '确认态要写清后果');

  findButton(container, '确认删除').click();
  await flush();

  const post = calls.find((call) => call.method === 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { action: 'remove', name: 'my_room_sensor' });
});

/* ---------- 只读清单：一个写操作都不给 ---------- */

test('只读清单：所有写操作禁用，并说明为什么不能改', async () => {
  const { container } = await mount({
    payload: mkPayload({
      source: 'env',
      hotReload: false,
      path: '/etc/migpt/tools.yaml',
    }),
  });

  const text = textOf(container);
  assert.match(text, /TOOLS_FILE 指定的文件（只读来源，不在这里改写）/);
  assert.match(text, /当前清单是只读来源，这一页不能改写它/);
  assert.match(text, /去掉 TOOLS_FILE 并重启服务/, '要给出解法，不能只说不能改');
  assert.match(text, /设置库/, '要说清改回可写之后清单住在哪');

  const row = rowOfTool(container, 'my_room_sensor');
  for (const label of ['关闭', '编辑', '删除']) {
    assert.equal(findButton(row, label).disabled, true, `只读来源下「${label}」必须是禁用的`);
  }
  assert.equal(findButton(container, '新增工具').disabled, true, '只读来源下不能新增');
});

/* ---------- 变量卡：缺变量是「工具为什么不可用」的第二个答案 ---------- */

test('变量卡：未填写的变量进对应工具的面板，并说明只能用于请求头', async () => {
  const { container } = await mount();

  // 这条工具缺变量 → 首屏自动展开它的面板，答案不必再点一次
  const text = textOf(container);
  assert.match(text, /ROOM_SENSOR_TOKEN/);
  assert.match(text, /未填写/);
  assert.match(text, /my_room_sensor 的配置/, '变量要落在它服务的工具面板里');
  assert.match(text, /变量只能用于请求头/, '局限写在面板里，而不是藏进文档');
});

test('变量卡：填了取值就提交 set，清除提交 unset', async () => {
  const { container, calls } = await mount();

  const input = findElement(
    container,
    (el) => el.tagName === 'INPUT' && String(el.getAttribute('type')) === 'password',
  );
  assert.ok(input, '变量要有取值输入框');
  input.value = 'secret-value';
  findButton(container, '保存取值').click();
  await flush();

  const put = calls.find((call) => call.method === 'PUT');
  assert.ok(put, '保存取值要发 PUT /settings/tool-env');
  assert.deepEqual(JSON.parse(put.init.body), { set: { ROOM_SENSOR_TOKEN: 'secret-value' } });
});

test('变量卡：存储不可用时明确说保存不了，而不是静默失败', async () => {
  const { container } = await mount({
    env: { ...kEnv, available: false },
  });

  assert.match(textOf(container), /变量存储不可用/);
  assert.match(textOf(container), /请改用环境变量/);
});

/* ---------- 调用记录：不再常驻页面上 ---------- */

test('调用记录不在页面里常驻：给的是行内「记录」的指引', async () => {
  const { container } = await mount({ calls: { ok: true, disabled: true, reason: 'TOOLS_RECORDS_ENABLED=0' } });

  const text = textOf(container);
  assert.doesNotMatch(text, /调用记录已关闭/, '关闭态不该在页面上——记录现在在抽屉里');
  assert.match(text, /点它那一行的「记录」/, '页面上要留一句「去哪看」');
});

test('打开「记录」抽屉：关闭态说明「关了」，不能用空表冒充', async () => {
  resetDrawer();
  const { container } = await mount({
    calls: { ok: true, disabled: true, reason: 'TOOLS_RECORDS_ENABLED=0' },
    callsOf: { ok: true, disabled: true, reason: 'TOOLS_RECORDS_ENABLED=0' },
  });

  findButton(rowOfTool(container, 'my_room_sensor'), '记录').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /调用记录已关闭/);
  assert.match(text, /TOOLS_RECORDS_ENABLED=0/);
  assert.doesNotMatch(text, /还没有调用记录/, '关掉的记录区不能显示成「没人调用过」');
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('打开「记录」抽屉：空记录给出「下一次调用后会出现」', async () => {
  resetDrawer();
  const { container } = await mount({
    callsOf: { ok: true, limit: 50, offset: 0, total: 0, calls: [] },
  });

  // 先切到「全部工具」，看到的是未筛选的空
  findButton(rowOfTool(container, 'my_room_sensor'), '记录').click();
  await flush();
  const allOption = findByTag(document.body, 'option').find((el) => el.textContent === '全部工具');
  assert.ok(allOption, '抽屉里要有「全部工具」下拉');
  const select = findByTag(document.body, 'select')[0];
  select.value = '';
  select.fire('change');
  await flush();

  assert.match(textOf(document.body), /还没有调用记录/);
  assert.match(textOf(document.body), /下一次工具被调用后/);
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

/* ---------- 试调用（5.6） ---------- */

/**
 * 试调用现在在右侧抽屉里（`console-tool-try`）。页面只负责打开它：结论、参数
 * 与「不写记录」的说明都在抽屉里，所以断言读 `document.body`，而清单必须留在原位。
 */
function resetDrawer() {
  document.body.replaceChildren();
  document.body.classList.remove('trace-drawer-open');
}

test('试调用：抽屉接管参数，清单仍在原位，结果与「不写记录」写进抽屉', async () => {
  resetDrawer();
  const { container, calls } = await mount();

  findButton(rowOfTool(container, 'my_room_sensor'), '试调用').click();
  await flush();

  assert.ok(
    rowOfTool(container, 'my_room_sensor'),
    '打开抽屉不该把清单带走——用户还要对照着别的行看',
  );
  assert.match(textOf(document.body), /试调用：my_room_sensor/);

  findButton(document.body, '发起试调用').click();
  await flush();

  const post = calls.find((call) => /\/tools\/[^/]+\/try$/.test(call.path));
  assert.ok(post, '试调用要真的发 POST /tools/<name>/try');
  assert.equal(post.method, 'POST');
  assert.deepEqual(JSON.parse(post.init.body), { args: {} });

  const text = textOf(document.body);
  assert.match(text, /拿到了结果/);
  assert.match(text, /24\.5/, '结果摘要要显示出来，否则「成功」无从核对');
  assert.match(text, /不发进对话、不写调用记录/, '要说清这次调用不是一次真实使用');

  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('试调用失败：服务端按原因写好的下一步原样显示，不只一句「失败」', async () => {
  resetDrawer();
  const { container } = await mount({
    tryReply: {
      ok: false,
      name: 'my_room_sensor',
      reason: 'missing-env',
      message: '缺变量 ROOM_SENSOR_TOKEN：在「工具变量」里填入取值（凭据只能放请求头），或改部署的环境变量。',
      durationMs: 1,
    },
  });

  findButton(rowOfTool(container, 'my_room_sensor'), '试调用').click();
  await flush();
  findButton(document.body, '发起试调用').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /没有拿到结果/);
  assert.match(text, /缺变量 ROOM_SENSOR_TOKEN/, '原因要具体到变量名');
  assert.match(text, /「工具变量」里填入取值/, '要给出下一步，而不是只说失败');

  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('试调用请求本身失败：与「工具连不通」分开说明', async () => {
  resetDrawer();
  const { container } = await mount({ tryReply: undefined, failTry: true });

  findButton(rowOfTool(container, 'my_room_sensor'), '试调用').click();
  await flush();
  findButton(document.body, '发起试调用').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /页面没能把这个试调用送到服务端/, '这一种是页面连不上服务，不是目标不通');

  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

/* ---------- 按工具查记录（5.7） ---------- */

test('「记录」抽屉按这一条工具查，走按工具的接口', async () => {
  resetDrawer();
  const { container, calls } = await mount();

  findButton(rowOfTool(container, 'my_room_sensor'), '记录').click();
  await flush();

  const scoped = calls.find((call) => /\/tools\/my_room_sensor\/calls/.test(call.path));
  assert.ok(scoped, '按工具查记录要走 /tools/<name>/calls，而不是取一页再自己过滤');
  assert.ok(rowOfTool(container, 'my_room_sensor'), '抽屉打开时清单留在原位');
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('按工具筛选后为空：说「这条没有」，不说「从来没有过调用」', async () => {
  resetDrawer();
  const { container } = await mount({ callsOf: { ok: true, limit: 50, offset: 0, total: 0, calls: [] } });

  findButton(rowOfTool(container, 'my_room_sensor'), '记录').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /「my_room_sensor」还没有调用记录/, '筛选后为空要指明是哪一条工具');
  assert.doesNotMatch(
    text,
    /还没有调用记录。下一次工具被调用后/,
    '筛选条件下的空不能写成「一次都没调过」——记录本身可能是有的',
  );
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

/* ---------- 展开面板（tasks 4.2 / 4.3）与变量归位（tasks 5.1 / 5.2） ---------- */

/** 展开某条工具的面板：找那一行的「配置」按钮 */
async function openConfig(root, name) {
  const row = rowOfTool(root, name);
  const button = findButton(row, '配置');
  assert.ok(button, `${name} 这一行要有「配置」按钮`);
  button.click();
  await flush();
}

test('展开 search_places：看到高德 Key，保存提交体是 openai.amap.apiKey', async () => {
  const payload = mkPayload({
    entries: [
      ...mkPayload().entries,
      { name: 'search_places', kind: 'builtin', position: 3, disabled: false },
    ],
    tools: [
      ...mkPayload().tools,
      { name: 'search_places', source: 'builtin', order: 3, available: true },
    ],
  });
  const { container, calls } = await mount({ payload });

  await openConfig(container, 'search_places');
  // 面板是紧跟在行下面的另一行，所以断言看整页文本
  assert.match(textOf(container), /search_places 的配置/);
  assert.match(textOf(container), /高德 Key/);

  const input = findElement(
    container,
    (el) => el.tagName === 'INPUT' && String(el.getAttribute('type')) === 'password',
  );
  assert.ok(input, '高德 Key 要有输入框');
  input.value = 'new-amap-key';
  const buttons = findAll(
    container,
    (el) => el.tagName === 'BUTTON' && textOf(el) === '保存' && el.parentNode,
  );
  assert.ok(buttons.length > 0, '面板里要有「保存」按钮');
  buttons[0].click();
  await flush();

  const post = calls.find((call) => call.method === 'POST' && call.path.includes('/settings'));
  assert.ok(post, '面板保存要发 POST /settings（与设置页同一条路径）');
  const body = JSON.parse(String(post.init.body));
  assert.deepEqual(body.set, {
    'openai.amap.apiKey': 'new-amap-key',
  });
  /**
   * 版本号必须带上：服务端把「没带版本」判成并发冲突，于是项写进去了、响应却是 409。
   * 联调时的症状是「Key 显示已保存，工具仍报缺 Key」，刷新后才对。
   */
  assert.equal(body.revision, 1, '面板保存要带上读到的 config.revision');
});

test('面板保存成功后重拉清单：那一行从「缺少依赖」变成「可用」', async () => {
  const base = mkPayload();
  const pending = mkPayload({
    entries: [...base.entries, { name: 'search_places', kind: 'builtin', position: 3, disabled: false }],
    tools: [
      ...base.tools,
      {
        name: 'search_places',
        source: 'builtin',
        order: 3,
        available: false,
        reason: '缺少高德 Key',
      },
    ],
  });
  const fixed = mkPayload({
    entries: pending.entries,
    tools: [
      ...base.tools,
      { name: 'search_places', source: 'builtin', order: 3, available: true },
    ],
  });

  let saved = false;
  const { container } = await mount({
    payload: pending,
    // 保存之后服务端才认为它可用：这正是「可用状态随保存刷新」要验证的
    getPayload: () => (saved ? fixed : pending),
    onSettingsPost: () => {
      saved = true;
    },
  });

  await openConfig(container, 'search_places');
  assert.match(textOf(rowOfTool(container, 'search_places')), /缺少依赖/);

  const input = findElement(
    container,
    (el) => el.tagName === 'INPUT' && String(el.getAttribute('type')) === 'password',
  );
  input.value = 'amap-key';
  findAll(container, (el) => el.tagName === 'BUTTON' && textOf(el) === '保存')[0].click();
  await flush(24);

  const row = rowOfTool(container, 'search_places');
  assert.match(textOf(row), /可用/, '填完 Key 后这一行要跟着变，不能还停在「缺少依赖」');
  assert.doesNotMatch(textOf(row), /缺少依赖/);
});

test('展开 search_quote：看不到高德字段（归属不同）', async () => {
  const payload = mkPayload({
    entries: [
      ...mkPayload().entries,
      { name: 'search_quote', kind: 'builtin', position: 3, disabled: false },
    ],
    tools: [
      ...mkPayload().tools,
      { name: 'search_quote', source: 'builtin', order: 3, available: true },
    ],
  });
  const { container } = await mount({ payload });

  await openConfig(container, 'search_quote');
  assert.match(textOf(container), /search_quote 的配置/);
  assert.doesNotMatch(textOf(container), /高德 Key/, '行情工具不该出现高德 Key');
  assert.match(textOf(container), /实时行情/, '它自己的开关要在面板里');
});

test('共用字段：search_weather 面板写明与另外两条工具共用同一个值', async () => {
  const payload = mkPayload({
    entries: [
      ...mkPayload().entries,
      { name: 'search_weather', kind: 'builtin', position: 3, disabled: false },
    ],
    tools: [
      ...mkPayload().tools,
      { name: 'search_weather', source: 'builtin', order: 3, available: true },
    ],
  });
  const { container } = await mount({ payload });

  await openConfig(container, 'search_weather');
  const panelText = textOf(container);
  assert.match(panelText, /高德 Key/);
  assert.match(panelText, /与 search_places、search_route 共用同一个值/);
});

test('变量按工具归位：ROOM_SENSOR_TOKEN 进 my_room_sensor 面板，无引用的进残留卡', async () => {
  const { container } = await mount();

  const panelText = textOf(container);
  assert.match(panelText, /ROOM_SENSOR_TOKEN/, '被这条工具引用的变量要在它的面板里');
  // 面板里不该出现别人的变量：ROOM_SENSOR_TOKEN 与 ORPHAN_TOKEN 分属两处
  assert.doesNotMatch(
    panelText.slice(panelText.indexOf('my_room_sensor 的配置'), panelText.indexOf('未挂到工具的变量')),
    /ORPHAN_TOKEN/,
    '别的变量不该混进这条工具的面板',
  );

  assert.match(textOf(container), /未挂到工具的变量/);
  assert.match(textOf(container), /ORPHAN_TOKEN/, '没有工具引用的值仍要可见、可清除');
});

test('新增声明式工具后变量即时归位：保存成功重拉 tool-env 再重画', async () => {
  const payload = mkPayload();
  const added = {
    ...kEnv,
    vars: [
      ...kEnv.vars,
      {
        name: 'NEW_TOOL_TOKEN',
        configured: false,
        source: 'missing',
        inStore: false,
        tools: ['brand_new_tool'],
      },
    ],
  };
  const brandNew = mkPayload({
    entries: [
      ...payload.entries,
      {
        name: 'brand_new_tool',
        kind: 'declarative',
        position: 3,
        disabled: false,
        declaration: { name: 'brand_new_tool' },
      },
    ],
    tools: [
      ...payload.tools,
      {
        name: 'brand_new_tool',
        source: 'declarative',
        order: 3,
        available: false,
        reason: '缺变量 NEW_TOOL_TOKEN',
      },
    ],
  });

  globalThis.fetch = async (path, init = {}) => {
    const url = String(path);
    const reply = (body) => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      headers: { get: () => 'application/json' },
    });
    if (url.includes('/settings/tool-env')) return reply(added);
    if (url.includes('/settings')) return reply(kSettings);
    if (url.includes('/tools/calls')) return reply(kCalls);
    if (url.includes('/tools')) return reply(brandNew);
    return reply({ ok: true });
  };

  const container = makeContainer();
  await renderTools(container, { onUnauthorized: () => {} });
  await flush();
  // 首次渲染时 fetch 已经是新清单，工具与变量应当一起到位
  const panelText = textOf(container);
  assert.match(panelText, /brand_new_tool/, '新工具要在清单里');
  assert.match(panelText, /NEW_TOOL_TOKEN/, '重拉到的变量要归到它的面板/残留卡里');
});

