import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 设置页（tasks 3.3 / 3.4 / 4.6 / 4.7）。
 *
 * 这一页的价值不在「把字段画出来」，而在**动手前就把四件事说清**，所以断言全部落在
 * 这四件事上：
 *
 * 1. 分组顺序照服务端下发的来（外加没有字段的「外观」组给占位，而不是空白卡片）；
 * 2. 三档生效时机各自出现在**正确的项**上——尤其 `instant-interrupts` 必须带出后果，
 *    只写「立即生效」等于把「当前地址会失效」藏起来；
 * 3. 不能改的项要写明原因：被环境变量固定的与「结构化设计上不归页面」的解法完全不同；
 * 4. 保存的四条路径：成功、单项失败（其余项照样生效）、409 冲突、鉴权门拒绝。
 *
 * 5. 页面上没有直编入口：运行期配置只存在设置库里，字段清单是唯一写入面。
 *
 * 页面与导航清单都在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用
 * `fixtures/dom-shim.mjs`。
 */

installDom();

const { renderSettings, navPlan } = await import('../packages/console/dist/test/pages.js');

/** 把一次请求替换成给定状态与响应体；返回被调用记录 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), init });
    const { status = 200, body = '{}' } = await handler(String(path), init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      headers: { get: () => 'application/json' },
    };
  };
  return calls;
}

/** 清掉页面里的异步链：页面用 `void fn()` 触发，没有可 await 的句柄 */
async function flush(rounds = 14) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function button(root, label) {
  return findElement(root, (el) => el.className.includes('btn') && el.textContent.includes(label));
}

/**
 * 切到某个分组页签。
 *
 * 设置页改成页签之后一次只渲染当前组，而下面每条用例都只关心「某一项在不在、写得对不对」。
 * 让它们各自先切到目标组，比让用例记住「默认落在第一组」更稳：默认组哪天变了，这些
 * 断言不会集体失效。
 */
async function openGroup(root, title) {
  const tab = findElement(
    root,
    (el) => el.getAttribute('role') === 'tab' && textOf(el).includes(title),
  );
  assert.ok(tab, `要有「${title}」页签`);
  tab.fire('click');
  await flush(4);
}

/** 当前选中的页签标题；用来断言「切页签只换内容、不换选中态之外的东西」 */
function selectedTab(root) {
  const tab = findElement(root, (el) => el.getAttribute('aria-selected') === 'true');
  return tab ? textOf(tab) : undefined;
}

/** 按标签定位一个字段行：`.field` 是本页唯一的行容器 */
function rowOf(root, label) {
  return findElement(
    root,
    (el) => el.className === 'field' && textOf(el).includes(label),
  );
}

function inputOf(row) {
  return findAll(row, (el) => el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')[0];
}

/** 一项字段的默认形状；只写要变化的键 */
function mkField(over) {
  return {
    path: 'prompt.system',
    group: 'prompt',
    label: '系统提示词',
    type: 'text',
    level: 'instant',
    editable: true,
    storage: 'config',
    value: '你是小爱同学',
    source: 'store',
    fromEnv: false,
    editableNow: true,
    invalid: false,
    ...over,
  };
}

const kGroups = [
  { id: 'model', title: '大模型', desc: '模型地址、密钥与请求开销' },
  { id: 'services', title: '联网与外部服务', desc: '联网搜索、高德、行情、设备与访问控制' },
  { id: 'memory', title: '记忆', desc: '工作记忆、情节检索、长期事实与蒸馏' },
  { id: 'records', title: '记录与缓存', desc: '请求记录、工具调用记录、日志与缓存' },
  { id: 'prompt', title: '提示词与地区', desc: '系统提示词、地区与唤醒词' },
  { id: 'appearance', title: '外观', desc: '浅色 / 深色 / 跟随系统' },
];

/** 覆盖三档时机与「不可编辑」两种原因的字段集 */
function mkFields(over = {}) {
  return [
    mkField({}),
    mkField({
      path: 'openai.baseURL',
      group: 'model',
      label: '模型请求地址',
      type: 'secret',
      value: null,
      masked: '••••abcd',
      configured: true,
      source: 'store',
    }),
    /** 被环境变量固定：`editable` 为真，但此刻不能改 */
    mkField({
      path: 'openai.model',
      group: 'model',
      label: '模型名称',
      type: 'string',
      value: 'gpt-4o-mini',
      source: 'env',
      env: 'OPENAI_MODEL',
      fromEnv: true,
      editableNow: false,
      lockedReason:
        '当前取值来自环境变量 OPENAI_MODEL，改它要改部署配置并重启；页面无法覆盖环境变量。',
    }),
    /** 立即生效但会中断：后果必须写在项下 */
    mkField({
      path: 'basePath',
      group: 'services',
      label: '控制台挂载前缀',
      type: 'string',
      level: 'instant-interrupts',
      value: '/migpt',
      interrupt: '改完立即生效，但当前地址当场失效：请用新地址重新打开页面。',
    }),
    /** 设计上不归页面：有结构性原因 */
    mkField({
      path: 'port',
      group: 'services',
      label: '控制台端口',
      type: 'number',
      level: 'restart',
      value: 3000,
      editable: false,
      editableNow: false,
      reason: '端口由容器与对外地址共同决定，改它要重建 Pod 并同步对外地址，不能在页面里改。',
    }),
    mkField({
      path: 'memory.dir',
      group: 'memory',
      label: '记忆库目录',
      type: 'string',
      level: 'restart',
      value: '/data/memory',
      editable: false,
      editableNow: false,
      reason:
        '改它会让记忆与请求记录指向两个不同的库：对话侧会跟着热加载重建，而请求记录存储只在进程启动时构造一次，之后两边的时间线就对不上了。',
    }),
    mkField({ path: 'requests.maxRows', group: 'records', label: '请求记录保留条数', type: 'number', value: 1000, cappedBy: 5000 }),
  ].map((field) => ({ ...field, ...(over[field.path] ?? {}) }));
}

function mkPayload(over = {}) {
  return {
    ok: true,
    groups: kGroups,
    fields: mkFields(),
    invalid: [],
    config: {
      storage: 'settings.db',
      available: true,
      revision: 1,
      loaded: true,
      error: null,
    },
    secrets: { available: true, file: '/data/settings.db' },
    auth: { gateOpen: true },
    ...over,
  };
}

/** 常规启动：GET /settings 成功 */
function stubSettings(payload = mkPayload(), onPost) {
  return stubFetch((path, init) => {
    if (path.endsWith('/settings') && (init.method ?? 'GET') === 'GET') {
      return { body: JSON.stringify(payload) };
    }
    if (path.endsWith('/settings')) return onPost?.(payload) ?? { body: JSON.stringify(payload) };
    return { body: JSON.stringify({ ok: true }) };
  });
}

/* ---------- 3.3 分组顺序与占位 ---------- */

test('分组按服务端下发的顺序渲染，没有字段的组给占位而不是空白卡片', async () => {
  stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  // 页签顺序即分组顺序：六个组必须都在，且按服务端下发的次序排
  const tabs = findAll(container, (el) => el.getAttribute('role') === 'tab');
  assert.deepEqual(
    tabs.map((tab) => textOf(tab).replace(/未保存|失败/g, '').trim()),
    kGroups.map((group) => group.title),
    '页签顺序必须照服务端下发',
  );

  // 一次只渲染当前组：默认落在第一组，其余组的字段不在 DOM 里
  assert.equal(selectedTab(container), kGroups[0].title, '默认选中第一组');
  assert.ok(rowOf(container, '系统提示词') === undefined, '非当前组的字段不该被渲染');

  // 外观组没有服务端字段，但**不能**是空白卡片：它的内容由前端自己填（6.4 的档位切换）
  await openGroup(container, '外观');
  const appearance = findElement(container, (el) => el.className === 'card' && textOf(el).includes('外观'));
  assert.ok(appearance, '外观组要渲染出来');
  assert.match(textOf(appearance), /跟随系统/, '外观组里要有三档切换入口');
  assert.doesNotMatch(
    textOf(appearance),
    /这一组暂时没有可改的项/,
    '外观组已经有内容了，不该再显示「暂时没有」的占位',
  );
});

test('切页签只换内容，不丢草稿', async () => {
  stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  // 用明文项验证：密钥类控件按 spec 恒为空（不回显取值），读不出草稿是设计使然
  await openGroup(container, '提示词与地区');
  const row = rowOf(container, '系统提示词');
  assert.ok(row, '提示词组要有这一项');
  const input = inputOf(row);
  input.value = '切页签也不该丢掉的提示词';
  input.fire('input');

  // 切到别的组再切回来：值必须还在
  await openGroup(container, '记忆');
  assert.equal(rowOf(container, '系统提示词'), undefined, '切走后上一组的字段不该还在');
  await openGroup(container, '提示词与地区');

  const again = inputOf(rowOf(container, '系统提示词'));
  assert.equal(again.value, '切页签也不该丢掉的提示词', '切页签不能把草稿丢掉');
  assert.match(textOf(button(container, '保存') ?? container), /保存 1 项改动/);
});

/* ---------- 6.4 外观档位切换 ---------- */

test('外观档位：三档可切、立即生效、只写主题键不碰凭据键', async () => {
  stubSettings();

  // 主题模块要读写 localStorage 与 matchMedia；这里给最小实现
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  const credentials = new Map([['migpt.apiToken', 'keep-me']]);
  globalThis.sessionStorage = {
    getItem: (key) => credentials.get(key) ?? null,
    setItem: (key, value) => credentials.set(key, value),
    removeItem: (key) => credentials.delete(key),
  };
  globalThis.window = { matchMedia: () => ({ matches: false }) };

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  // 外观是一个分组页签，先切过去
  await openGroup(container, '外观');
  const card = findElement(container, (el) => el.className === 'card' && textOf(el).includes('外观'));
  assert.ok(card, '外观卡片要渲染');

  const darkTab = findElement(
    card,
    (el) => el.tagName === 'BUTTON' && el.textContent === '深色',
  );
  assert.ok(darkTab, '要有「深色」这一档');
  assert.equal(darkTab.getAttribute('aria-selected'), 'false', '默认跟随系统，深色不是选中态');

  darkTab.click();

  assert.equal(store.get('migpt.theme'), 'dark', '选深色要落在 localStorage 的主题键上');
  assert.equal(
    document.documentElement.classList.contains('dark'),
    true,
    '点击后要立即生效，不需要刷新',
  );
  assert.equal(credentials.get('migpt.apiToken'), 'keep-me', '主题切换不该动凭据');

  const repainted = findElement(
    container,
    (el) => el.tagName === 'BUTTON' && el.textContent === '深色',
  );
  assert.equal(repainted.getAttribute('aria-selected'), 'true', '选中态要跟着切换');

  // 跟随系统档要写出它此刻落在哪一档，否则用户会以为没生效
  const autoTab = findElement(
    container,
    (el) => el.tagName === 'BUTTON' && el.textContent === '跟随系统',
  );
  autoTab.click();
  assert.match(textOf(container), /跟随系统：操作系统现在是浅色/);
  assert.equal(document.documentElement.classList.contains('dark'), false);
});

/* ---------- 3.3 三档生效时机各自出现在正确的项上 ---------- */

test('三档标记落在正确的项上，且「会中断」的那档写出后果', async () => {
  stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  // 立即生效：模型地址这一项只标「立即生效」，不该出现另外两档
  const instantRow = rowOf(container, '模型请求地址');
  assert.ok(instantRow, '要找到模型地址这一行');
  assert.match(textOf(instantRow), /立即生效/);
  assert.doesNotMatch(textOf(instantRow), /需重启/);
  assert.doesNotMatch(textOf(instantRow), /会中断/);

  // 另外两档在「联网与外部服务」组里
  await openGroup(container, '联网与外部服务');

  // 立即但中断：标题之外必须带出服务端给的后果，否则等于把代价藏起来
  const interruptRow = rowOf(container, '控制台挂载前缀');
  assert.match(textOf(interruptRow), /立即生效，但会中断/);
  assert.match(
    textOf(interruptRow),
    /当前地址当场失效/,
    '中断档必须写出后果，不能只写「立即生效」',
  );

  // 需重启：同样要给出「为什么要重启」，而不是只给一个灰色标记
  const restartRow = rowOf(container, '控制台端口');
  assert.match(textOf(restartRow), /需重启/);
  assert.match(textOf(restartRow), /不能在页面里改/);
});

/* ---------- 3.3 不可编辑的两种原因要分得开 ---------- */

test('被环境变量固定的项：控件置灰并把环境变量名写出来', async () => {
  stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const row = rowOf(container, '模型名称');
  assert.match(textOf(row), /OPENAI_MODEL/, '要说清是谁压过了页面上的改动');
  assert.ok(inputOf(row).disabled === true, '这一项此刻不能编辑，控件必须是禁用的');
});

test('memory.dir 旁写明「改它会让记忆与请求记录指向两个库」', async () => {
  stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '记忆');
  const row = rowOf(container, '记忆库目录');
  assert.match(textOf(row), /指向两个不同的库/, '这条是用户唯一能看懂「为什么不能改」的解释');
  assert.match(textOf(row), /需重启/);
});

/* ---------- 4.6 保存成功：按响应回显 ---------- */

test('保存成功：只提交改动项，带上 revision，并按响应回显新值', async () => {
  const saved = mkPayload({
    fields: mkFields({ 'prompt.system': { value: '新的提示词', source: 'store' } }),
    config: { ...mkPayload().config, revision: 2 },
  });

  const calls = stubSettings(mkPayload(), () => ({
    body: JSON.stringify({
      ...saved,
      ok: true,
      results: [{ path: 'prompt.system', ok: true }],
      changed: { config: true, secrets: [] },
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '提示词与地区');
  const row = rowOf(container, '系统提示词');
  const textarea = inputOf(row);
  textarea.value = '新的提示词';
  textarea.fire('input');

  // 编辑后底部立刻反映「有改动待保存」，但不会整页重绘（那会丢焦点）
  assert.match(textOf(container), /保存 1 项改动/);

  button(container, '保存 1 项改动').click();
  await flush();

  const post = calls.find((call) => call.init.method === 'POST');
  assert.ok(post, '要真的发出 POST /settings');
  const body = JSON.parse(post.init.body);
  assert.deepEqual(body.set, { 'prompt.system': '新的提示词' });
  assert.equal(body.unset, undefined, '没有恢复默认值的项时不该发 unset');
  assert.equal(body.revision, 1, 'revision 必须原样带回，服务端靠它做并发判据');

  assert.match(textOf(container), /已保存 1 项/);
  // 回显的是响应里的值，不是页面自己猜的
  assert.match(inputOf(rowOf(container, '系统提示词')).value, /新的提示词/);
});

/* ---------- 4.6 单项失败：其余项照样生效，输入保留 ---------- */

test('单项失败：标在那一项下，改动保留，其余项不回滚', async () => {
  const payload = mkPayload();
  stubSettings(payload, () => ({
    status: 207,
    body: JSON.stringify({
      ...payload,
      ok: false,
      results: [
        { path: 'prompt.system', ok: true },
        { path: 'requests.maxRows', ok: false, error: '不能超过硬上限 5000' },
      ],
      changed: { config: true, secrets: [] },
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '提示词与地区');
  const prompt = inputOf(rowOf(container, '系统提示词'));
  prompt.value = '第一次改';
  prompt.fire('input');

  // 两项跨组：页签一次只渲染一组，各自改完再切
  await openGroup(container, '记录与缓存');
  const maxRows = inputOf(rowOf(container, '请求记录保留条数'));
  maxRows.value = '99999';
  maxRows.fire('input');

  button(container, '保存 2 项改动').click();
  await flush();

  // 失败原因标在对应项下，原文来自服务端（可以直接照改）
  assert.match(textOf(rowOf(container, '请求记录保留条数')), /不能超过硬上限 5000/);

  // 只有失败的那一项留在草稿里：成功的再提交一次，对中断类项就是二次伤害
  assert.match(textOf(container), /保存 1 项改动/);
  assert.match(
    inputOf(rowOf(container, '请求记录保留条数')).value,
    /99999/,
    '失败项的用户输入要保留，不能让他重打一遍',
  );
  assert.match(textOf(container), /已保存 1 项，1 项失败/);
});

/* ---------- 4.6 409 冲突：提示刷新，不自动重试 ---------- */

test('409 冲突：提示文件被别人改过并给刷新入口，不自动重试', async () => {
  stubSettings(mkPayload(), () => ({
    status: 409,
    body: JSON.stringify({
      ok: false,
      results: [],
      conflict: true,
      revision: 9,
      error: '设置在此期间被改动过（可能来自另一个页面或密钥改动）：请刷新确认最新值后再保存。',
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '提示词与地区');
  const prompt = inputOf(rowOf(container, '系统提示词'));
  prompt.value = '冲突时写的东西';
  prompt.fire('input');
  button(container, '保存 1 项改动').click();
  await flush();

  const text = textOf(container);
  assert.match(text, /被改动过/);
  assert.match(text, /刷新后重新确认值再保存/, '必须给下一步，而不是只说「失败」');
  assert.ok(button(container, '刷新并放弃改动'), '冲突必须提供刷新入口');
  // 改动留着：刷新是用户的决定，页面不替他丢弃输入
  assert.match(text, /保存 1 项改动/);
});

/* ---------- 4.6 鉴权门拒绝 ---------- */

test('未设登录凭据：整页提示 + 密钥与模型地址不可写并说明怎么解封', async () => {
  stubSettings(
    mkPayload({
      auth: { gateOpen: false },
      fields: mkFields({
        'openai.baseURL': {
          editableNow: false,
          lockedReason:
            '服务未设置控制台登录凭据（API_TOKEN），此时不允许改写密钥与模型地址：任何知道地址的人都能把对话引到自己服务器上。请先设置登录凭据。',
        },
      }),
    }),
  );

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /还没有设置控制台登录凭据/, '整页要先说明这道门存在');
  assert.match(text, /先给「控制台登录凭据」填一个值并保存/, '要给出解封的具体动作');

  const row = rowOf(container, '模型请求地址');
  assert.ok(inputOf(row).disabled === true, '门关着时模型地址不能改');
  assert.match(textOf(row), /不允许改写密钥与模型地址/, '原因要原样显示，不能只置灰');
});

test('鉴权门拒绝时的提交：把服务端原因显示在对应项上', async () => {
  const payload = mkPayload();
  stubSettings(payload, () => ({
    status: 207,
    body: JSON.stringify({
      ...payload,
      ok: false,
      results: [{ path: 'prompt.system', ok: false, error: '未授权：写密钥需要登录凭据' }],
      changed: { config: false, secrets: [] },
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '提示词与地区');
  const prompt = inputOf(rowOf(container, '系统提示词'));
  prompt.value = '试试';
  prompt.fire('input');
  button(container, '保存 1 项改动').click();
  await flush();

  assert.match(textOf(rowOf(container, '系统提示词')), /未授权/);
});

/* ---------- 3.4 导航注册 ---------- */

test('设置页已接进导航，且排在最后一项', async () => {
  const plan = navPlan(() => {});

  const ids = plan.map((entry) => entry.id);
  assert.ok(ids.includes('settings'), `导航里要有 settings：${ids.join(',')}`);
  assert.equal(ids[ids.length - 1], 'settings', '设置是新加的一项，排在末尾');

  const settings = plan.find((entry) => entry.id === 'settings');
  assert.equal(settings.label, '设置');
  assert.equal(typeof settings.handler, 'function');
});

/* ---------- 5.5 词表编辑器 ---------- */

/** 一个词表字段：默认 3 条内置、从没改过 */
function mkWordlist(over = {}) {
  return mkField({
    path: 'wordlists.facilities',
    group: 'services',
    label: '地点设施词',
    type: 'wordlist',
    value: null,
    defaults: ['药店', '医院', '超市'],
    source: 'default',
    ...over,
  });
}

/** 切到「联网与外部服务」组并返回容器 */
async function openServices(payload) {
  stubSettings(payload);
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await openGroup(container, '联网与外部服务');
  return container;
}

/** 定位某个词表编辑块 */
function wordlistOf(root, label) {
  return findElement(root, (el) => el.className === 'field' && textOf(el).includes(label));
}

test('词表：从未改过时回填内置清单并标注来源为默认', async () => {
  const container = await openServices(mkPayload({ fields: [mkWordlist()] }));

  const block = wordlistOf(container, '地点设施词');
  assert.ok(block, '词表编辑器要渲染出来');
  const text = textOf(block);
  assert.match(text, /代码默认值/, '来源要标成代码默认值');
  assert.match(text, /3 条/, '要显示当前条数');
  for (const word of ['药店', '医院', '超市']) {
    assert.ok(text.includes(word), `内置词「${word}」应当可见`);
  }
});

test('词表：新增一个条目后进入草稿，底栏显示未保存', async () => {
  const container = await openServices(mkPayload({ fields: [mkWordlist()] }));

  const block = wordlistOf(container, '地点设施词');
  const input = findElement(block, (el) => el.tagName === 'INPUT');
  input.value = '社区食堂';
  input.fire('input');
  button(block, '添加').click();
  await flush(2);

  const text = textOf(wordlistOf(container, '地点设施词'));
  assert.ok(text.includes('社区食堂'), '新增的条目要出现');
  assert.match(text, /4 条/, '条数要跟着变');
  assert.match(textOf(container), /保存 1 项改动/, '底栏要显示有一项待保存');
});

test('词表：删除条目后条数减少；删到空不静默关闭而是要求确认', async () => {
  const container = await openServices(
    mkPayload({ fields: [mkWordlist({ defaults: ['药店'], value: null })] }),
  );

  const row = wordlistOf(container, '地点设施词');
  button(row, '删除').click();
  await flush(2);

  const text = textOf(wordlistOf(container, '地点设施词'));
  assert.match(text, /关闭这一类判断/, '删掉最后一条要走确认，不能直接提交空数组');
  assert.ok(button(container, '取消'), '确认条要能取消');
});

test('词表：改为默认把该类标记为待恢复默认值', async () => {
  const container = await openServices(
    mkPayload({
      fields: [mkWordlist({ source: 'store', value: ['狗粮'], defaults: ['药店'] })],
    }),
  );

  const row = wordlistOf(container, '地点设施词');
  assert.ok(textOf(row).includes('狗粮'), '库里存的值要显示');
  button(row, '改为默认').click();
  await flush(2);

  const after = textOf(wordlistOf(container, '地点设施词'));
  assert.match(after, /待恢复默认值/);
  assert.ok(after.includes('药店'), '改为默认后回填内置清单');
  assert.ok(!after.includes('狗粮'), '覆盖值应当被默认值替换');
});

test('词表：显式空数组显示为「已关闭该类」而不是「还没配置」', async () => {
  const container = await openServices(
    mkPayload({ fields: [mkWordlist({ source: 'store', value: [], defaults: ['药店'] })] }),
  );

  const text = textOf(wordlistOf(container, '地点设施词'));
  assert.match(text, /已关闭该类/);
  assert.match(text, /「关闭」/);
});

test('词表：清空并关闭需要显式确认，确认后才提交空数组', async () => {
  const payload = mkPayload({
    fields: [mkWordlist({ source: 'store', value: ['狗粮'], defaults: ['药店'] })],
  });
  const posts = [];
  stubFetch((path, init) => {
    if (path.endsWith('/settings') && (init.method ?? 'GET') === 'GET') {
      return { body: JSON.stringify(payload) };
    }
    if (path.endsWith('/settings')) {
      posts.push(init.body);
      return { body: JSON.stringify(payload) };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await openGroup(container, '联网与外部服务');

  button(wordlistOf(container, '地点设施词'), '清空并关闭该类').click();
  await flush(2);
  assert.ok(button(container, '确认关闭该类'), '要先出现确认按钮');

  button(container, '确认关闭该类').click();
  await flush(2);
  button(container, '保存 1 项改动').click();
  await flush();

  assert.equal(posts.length, 1, '只应提交一次');
  const sent = JSON.parse(String(posts[0]));
  assert.deepEqual(sent.set['wordlists.facilities'], [], '清空后提交的是空数组');
});

/* ---------- 6.2 地区未设置提示 ---------- */

test('地区为空时首屏给常驻提示与入口，填上后消失', async () => {
  const empty = mkField({
    path: 'profile.location',
    group: 'prompt',
    label: '所在地区',
    type: 'string',
    value: '',
    source: 'default',
  });
  stubSettings(mkPayload({ fields: [empty] }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  assert.match(textOf(container), /还没有设置所在地区/, '空地区要给提示');
  const jump = button(container, '去填写地区');
  assert.ok(jump, '提示里要有入口');

  // 点入口直接切到「提示词与地区」
  jump.click();
  await flush(4);
  assert.equal(selectedTab(container), '提示词与地区');

  // 填上后提示消失
  stubSettings(mkPayload({ fields: [{ ...empty, value: '合肥', source: 'store' }] }));
  const filled = makeContainer();
  await renderSettings(filled, { onUnauthorized: () => {} });
  assert.doesNotMatch(textOf(filled), /还没有设置所在地区/);
});

/* ---------- 库不可用与来源标注 ---------- */

/**
 * 设置库不可用是「整页的前提坏了」：所有写入口都会失败，页面必须先说明，而不是
 * 让用户填完再吃一次 409。这条分支以前只有代码没有测试（`mkPayload` 的
 * `available` 恒为 true），所以「库坏了页面还显示可保存」这类回归查不出来。
 */
test('设置库不可用：配置卡说明只能读默认值与环境变量，保存会被拒', async () => {
  stubSettings(
    mkPayload({
      config: {
        storage: 'settings.db',
        available: false,
        revision: 0,
        loaded: true,
        error: '设置库文件损坏，无法打开',
      },
    }),
  );

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /库不可用/, '状态徽标要说清不可写');
  assert.match(text, /只 .*默认值.*环境变量|只能读默认值与环境变量/, '要给出替代路径');
  assert.match(text, /保存会被拒绝/);
  assert.match(text, /设置库文件损坏/, '有具体错误时原样带出来，便于排障');
});

test('词表来源标注：页面配置与代码默认值要能分开', async () => {
  const container = await openServices(
    mkPayload({
      fields: [
        mkWordlist({ path: 'wordlists.facilities', label: '地点设施词', value: null, source: 'default' }),
        mkWordlist({
          path: 'wordlists.fresh',
          label: '联网触发词',
          value: ['股价'],
          defaults: ['股价', '汇率'],
          source: 'store',
        }),
      ],
    }),
  );

  const facilities = wordlistOf(container, '地点设施词');
  assert.match(textOf(facilities), /代码默认值/);

  const fresh = wordlistOf(container, '联网触发词');
  assert.match(textOf(fresh), /页面配置/, '改过的那一类要标页面配置');
  assert.doesNotMatch(textOf(fresh), /代码默认值/);
});
