import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import { findAll, findElement, installDom, makeContainer, resetLocation, textOf } from './fixtures/dom-shim.mjs';

/**
 * 设置页（tasks 3.3 / 3.4 / 4.6 / 4.7）。
 *
 * 这一页的价值不在「把字段画出来」，而在**动手前就把四件事说清**，所以断言全部落在
 * 这四件事上：
 *
 * 1. 分组顺序照服务端下发的来（外加没有字段的「外观」组给占位，而不是空白卡片）；
 * 2. 三档生效时机各自出现在**正确的项**上——尤其 `instant-interrupts` 必须带出后果：
 *    后果收在标签旁的警示色 (i) 里，只写「立即生效」等于把「当前地址会失效」藏起来；
 * 3. 不能改的项要写明原因：被环境变量固定的与「结构化设计上不归页面」的解法完全不同；
 * 4. 保存的四条路径：成功、单项失败（其余项照样生效）、409 冲突、鉴权门拒绝。
 *
 * 5. 页面上没有直编入口：运行期配置只存在设置库里，字段清单是唯一写入面。
 *
 * 页面与导航清单都在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用
 * `fixtures/dom-shim.mjs`。
 */

installDom();

// 页签选中态写进 hash：用例之间必须互不影响，否则上一例点了「外观」，下一例就从外观起步
beforeEach(() => resetLocation());

const { renderSettings, navPlan, defineRoute } = await import(
  '../packages/console/dist/test/pages.js'
);

/**
 * 注册一条 `settings` 路由。
 *
 * `currentTarget()` 只在路由表里认得 `settings` 时才会解析子定位；不注册的话
 * `#/settings/x` 会被当成未知路由并丢掉 `x`——那样「按字段路径进入」这条路径
 * 在测试里根本走不到。主程序里这一步由 `main.ts` 完成，这里补上同样的前置条件。
 */
defineRoute({ id: 'settings', label: '设置', ready: true }, () => {});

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

/**
 * 按标签定位一个字段行：`.field` 是本页唯一的行容器。
 *
 * 按「class 列表包含 field」匹配而不是全等：整宽字段（多行文本）的根节点是
 * `field field--full`，全等会漏掉它们。
 */
function rowOf(root, label) {
  return findElement(
    root,
    (el) =>
      (el.className ?? '')
        .split(/\s+/)
        .includes('field') && textOf(el).includes(label),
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
  { id: 'model', title: '大模型' },
  { id: 'speaker', title: '音箱与设备' },
  { id: 'services', title: '联网与外部服务' },
  { id: 'memory', title: '记忆' },
  { id: 'records', title: '记录与缓存' },
  { id: 'prompt', title: '提示词与地区' },
  { id: 'appearance', title: '外观' },
];

/** 覆盖三档时机与「不可编辑」两种原因的字段集 */
function mkFields(over = {}) {
  return [
    mkField({}),
    /** 地址存密钥表但不是秘密：服务端回显明文，页面预填 */
    mkField({
      path: 'openai.baseURL',
      group: 'model',
      label: '模型请求地址',
      type: 'secret',
      revealValue: true,
      value: 'https://api.example.com/v1',
      configured: true,
      source: 'store',
    }),
    /** 真正的密钥：设了登录凭据时服务端回明文（门关着则只有 masked） */
    mkField({
      path: 'openai.apiKey',
      group: 'model',
      label: '模型 API Key',
      type: 'secret',
      value: 'sk-live-abcdef123456',
      configured: true,
      storage: 'store',
      source: 'store',
    }),
    /** 门关着的实例：服务端只给掩码，输入框留空 */
    mkField({
      path: 'MI_PASSWORD',
      group: 'speaker',
      label: '小米密码',
      type: 'secret',
      value: null,
      masked: '••••wxyz',
      configured: true,
      storage: 'store',
      source: 'store',
      needsChannelRestart: true,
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
    /** 立即生效但会中断：后果收进标签旁的警示 (i) */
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
      reason: '端口由容器与对外地址共同决定，改它要重建 Pod 并同步对外地址。',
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
    mkField({
      path: 'memory.historyRetention',
      group: 'memory',
      label: '历史对话保留',
      type: 'enum',
      value: '30d',
      source: 'store',
      options: ['7d', '30d', '60d', '90d', '180d', '365d', '730d', 'forever'],
      optionLabels: {
        '7d': '7 天',
        '30d': '30 天',
        '60d': '60 天',
        '90d': '90 天',
        '180d': '180 天',
        '365d': '1 年',
        '730d': '2 年',
        forever: '永久',
      },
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
  const credentials = new Map([['migpt.loggedIn', '1']]);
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
  assert.equal(credentials.get('migpt.loggedIn'), '1', '主题切换不该动登录状态');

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
  // 只说这一档此刻落在哪一档；「系统切换会跟着变」是按钮本身已经说明的事
  assert.match(textOf(container), /跟随系统：系统当前是浅色/);
  assert.equal(document.documentElement.classList.contains('dark'), false);
});

/* ---------- 3.3 三档生效时机各自出现在正确的项上 ---------- */

test('三档标记落在正确的项上，且「会中断」的那档把后果收进警示提示', async () => {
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

  // 立即但中断：代价收在标签旁的警示 (i) 里，不许只标一个「立即生效」就把后果藏起来。
  // 收进提示而不是排在项下，是因为这行字每项都有、都醒目，反而把控件挤远了；
  // 但颜色要跟普通 (i) 分开：会中断是代价，不是说明。
  const interruptRow = rowOf(container, '控制台挂载前缀');
  assert.match(textOf(interruptRow), /立即生效，但会中断/);
  assert.doesNotMatch(
    textOf(interruptRow),
    /当前地址当场失效/,
    '后果不该再排在项下：那是提示里的内容',
  );
  const interruptTip = findElement(
    interruptRow,
    (el) => (el.className ?? '').split(/\s+/).includes('tip'),
  );
  assert.ok(interruptTip, '中断档要有一枚提示图标');
  assert.match(interruptTip.getAttribute('title') ?? '', /当前地址当场失效/);
  assert.match(interruptTip.getAttribute('aria-label') ?? '', /当前地址当场失效/);
  assert.match(
    interruptTip.className ?? '',
    /tip--warn/,
    '代价用警示色，别跟普通说明一样',
  );

  // 需重启：同样要给出「为什么要重启」，而不是只给一个灰色标记
  const restartRow = rowOf(container, '控制台端口');
  assert.match(textOf(restartRow), /需重启/);
  assert.match(textOf(restartRow), /重建 Pod/);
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
  // 不可编辑项的原因只该出现一次：`lockedReason` 与「需重启」那段是同一句话
  const occurrences = textOf(row).split('指向两个不同的库').length - 1;
  assert.equal(occurrences, 1, `同一段原因不许连续出现两遍：${textOf(row)}`);
});

/* ---------- 解释性文字统一在控件上方 ---------- */

/**
 * 「这一项是干什么的」「为什么此刻改不了」「硬上限多少」是同一类东西：都是看输入框
 * 之前该知道的前提，所以位置和样式也必须一样——控件上方、`.field__hint`。
 *
 * 曾经「为什么不能改」和「硬上限」排在控件下方、用 `.small muted`，读起来像操作之后
 * 的结论（你填错了 / 这行出事了），与真正的无效值、保存失败混成一个意思。这几条断言
 * 把顺序固定住，防止哪天有人「顺手」把它们挪回控件下面。
 */
test('解释性文字都在控件上方，位置与样式一致', async () => {
  stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  /** 字段行里 `.field__control` 的下标：它之前是前提，之后是动作反馈 */
  const controlIndex = (row) =>
    row.children.findIndex((el) => (el.className ?? '').split(/\s+/).includes('field__control'));

  // 不可编辑的原因（控制台端口）：不是 `.small muted`
  await openGroup(container, '联网与外部服务');
  const port = rowOf(container, '控制台端口');
  const portControl = controlIndex(port);
  assert.ok(portControl > 0, '要找到控件行');
  const portReason = port.children.findIndex((el) =>
    textOf(el).includes('重建 Pod'),
  );
  assert.ok(portReason >= 0, '原因要写出来');
  assert.ok(portReason < portControl, '原因排在控件之前，不是控件下方');
  assert.match(
    port.children[portReason].className ?? '',
    /field__hint/,
    '与说明同一档样式，不用 `.small muted`',
  );
  assert.doesNotMatch(port.children[portReason].className ?? '', /small/);

  // 硬上限（请求记录保留条数）：同样在上方
  await openGroup(container, '记录与缓存');
  const maxRows = rowOf(container, '请求记录保留条数');
  const maxRowsControl = controlIndex(maxRows);
  const cap = maxRows.children.findIndex((el) => textOf(el).includes('硬上限 5000'));
  assert.ok(cap >= 0, '硬上限要写出来');
  assert.ok(cap < maxRowsControl, '硬上限排在控件之前');
  assert.match(maxRows.children[cap].className ?? '', /field__hint/);
});

test('动作反馈仍在控件下方：保存失败不挤进前提区', async () => {
  const payload = mkPayload();
  stubSettings(payload, () => ({
    status: 207,
    body: JSON.stringify({
      ...payload,
      ok: false,
      results: [{ path: 'prompt.system', ok: false, error: '服务内部错误' }],
      changed: { config: false, secrets: [] },
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '提示词与地区');
  const input = inputOf(rowOf(container, '系统提示词'));
  input.value = '改一句';
  input.fire('input');

  button(container, '保存 1 项改动').click();
  await flush();

  const row = rowOf(container, '系统提示词');
  const control = row.children.findIndex((el) =>
    (el.className ?? '').split(/\s+/).includes('field__control'),
  );
  const failure = row.children.findIndex((el) => textOf(el).includes('保存失败'));
  assert.ok(failure > control, '保存失败是操作之后的结论，必须在控件下方');
});

test('历史对话保留：下拉框显示中文档位，存进库里的仍是稳定 token', async () => {
  const calls = stubSettings();

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '记忆');
  const row = rowOf(container, '历史对话保留');
  const select = findAll(row, (el) => el.tagName === 'SELECT')[0];
  assert.ok(select, '这一项是下拉框');

  // 给人看的是中文：值本身是 `7d` / `forever` 这种稳定 token
  const options = findAll(select, (el) => el.tagName === 'OPTION');
  assert.deepEqual(
    options.map((el) => textOf(el)),
    ['7 天', '30 天', '60 天', '90 天', '180 天', '1 年', '2 年', '永久'],
  );
  const permanent = options.find((el) => textOf(el) === '永久');
  assert.equal(permanent.getAttribute('value'), 'forever', '提交给服务端的必须是 token');

  // 选「永久」后提交的是 `forever`，不是中文显示名
  select.value = 'forever';
  select.fire('change');
  button(container, '保存 1 项改动').click();
  await flush();

  const post = calls.find((call) => call.init.method === 'POST');
  assert.ok(post, '要发出 POST /settings');
  assert.deepEqual(JSON.parse(post.init.body).set, {
    'memory.historyRetention': 'forever',
  });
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
  assert.equal(body.unset, undefined, '页面已无单项重置入口，保存只发 set');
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

test('未设登录密码：整页提示 + 密钥与模型地址不可写并说明怎么解封', async () => {
  stubSettings(
    mkPayload({
      auth: { gateOpen: false },
      fields: mkFields({
        'openai.baseURL': {
          editableNow: false,
          lockedReason:
            '服务未设置控制台登录密码，此时不允许改写密钥与模型地址：任何知道地址的人都能把对话引到自己服务器上。请先设置登录密码。',
        },
      }),
    }),
  );

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /还没有设置控制台登录密码/, '整页要先说明这道门存在');
  assert.match(text, /先给「控制台登录密码」填一个值并保存/, '要给出解封的具体动作');

  const row = rowOf(container, '模型请求地址');
  assert.ok(inputOf(row).disabled === true, '门关着时模型地址不能改');
  assert.match(textOf(row), /不允许改写密钥与模型地址/, '原因要原样显示，不能只置灰');
});

test('模型地址回显当前值：输入框预填明文，不是掩码占位', async () => {
  stubSettings(mkPayload());
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const row = rowOf(container, '模型请求地址');
  const input = inputOf(row);
  assert.equal(input.value, 'https://api.example.com/v1', '地址要预填，用户才能核对连的是哪台主机');
  assert.notEqual(input.type, 'password', '地址不该画成密码框');
  assert.doesNotMatch(textOf(row), /••••abcd/, '地址行不该再出现掩码');
});

test('密钥输入框带「显示 / 隐藏」小眼睛，且默认遮住', async () => {
  stubSettings(mkPayload());
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const row = rowOf(container, '模型 API Key');
  const input = inputOf(row);
  assert.equal(input.getAttribute('type'), 'password', '默认必须是密码框');
  assert.equal(input.value, 'sk-live-abcdef123456', '门开着时预填当前值，用户才能核对');

  const toggle = findElement(
    row,
    (el) => el.tagName === 'BUTTON' && el.getAttribute('aria-label') === '显示取值',
  );
  assert.ok(toggle, '密钥框右侧要有「显示取值」按钮');

  toggle.fire('click');
  assert.equal(input.getAttribute('type'), 'text', '点一次要能看明文，便于核对有没有打错');
  assert.equal(toggle.getAttribute('aria-label'), '隐藏取值', '按钮动作要跟着反过来');

  toggle.fire('click');
  assert.equal(input.getAttribute('type'), 'password', '再点一次遮回去');
});

test('预填的密钥不算改动：没改过就不进草稿，点不动「保存」', async () => {
  // 预填值若被当成新值，用户只改别的项、点保存时会把 apiToken 这类中断项再写一遍，
  // 结果是全体掉登录。所以「输入没变」必须等价于「这一项没改」。
  stubSettings(mkPayload());
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  const input = inputOf(rowOf(container, '模型 API Key'));
  input.fire('input');
  assert.match(textOf(container), /没有待保存的改动/, '只触发一次 input 不该产生草稿');

  input.value = 'sk-rotated-9999';
  input.fire('input');
  assert.match(textOf(container), /保存 1 项改动/, '真的改了才进草稿');
});

test('门关着时密钥只回掩码：输入框留空、占位说明已配置', async () => {
  stubSettings(mkPayload());
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '音箱与设备');
  const row = rowOf(container, '小米密码');
  const input = inputOf(row);
  assert.equal(input.value, '', '没有明文可预填');
  assert.equal(input.getAttribute('placeholder'), '已配置（••••wxyz），留空表示不改');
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

/** 定位某个词表编辑块（根节点是 `.field`，按标签找） */
function wordlistOf(root, label) {
  return findElement(
    root,
    (el) =>
      (el.className ?? '')
        .split(/\s+/)
        .includes('field') && textOf(el).includes(label),
  );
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

test('词表：不再有「改为默认」，只保留逐条增删与「清空并关闭该类」', async () => {
  const container = await openServices(
    mkPayload({
      fields: [mkWordlist({ source: 'store', value: ['狗粮'], defaults: ['药店'] })],
    }),
  );

  const row = wordlistOf(container, '地点设施词');
  assert.ok(textOf(row).includes('狗粮'), '库里存的值要显示');
  assert.equal(button(row, '改为默认'), undefined, '重置入口已去掉：改词表就逐条改');
  assert.ok(button(row, '清空并关闭该类'), '破坏性动作仍要有，且必须经过确认');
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

/* ---------- 工具归属（tasks 6.1） ---------- */

test('services 组：带 tools 的字段不在设置页出现，也不再多一条点名清单', async () => {
  stubSettings(
    mkPayload({
      fields: [
        ...mkFields(),
        mkField({
          path: 'openai.amap.apiKey',
          group: 'services',
          label: '高德 Key',
          type: 'secret',
          storage: 'store',
          tools: ['search_places', 'search_weather', 'search_route'],
          value: null,
          masked: '****1234',
          configured: true,
          source: 'store',
        }),
      ],
    }),
  );
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();
  await openGroup(container, '联网与外部服务');

  const text = textOf(container);
  // 迁移早已完成：常驻一条「以下配置已移到工具页 + 二十多项清单」只是噪声，且会过时
  assert.doesNotMatch(text, /以下配置已随对应工具移到工具页/);
  assert.doesNotMatch(text, /高德 Key/, '已迁走的项连名字都不该出现在设置页');
  assert.equal(rowOf(container, '高德 Key'), undefined, '高德 Key 不该作为可编辑字段出现');
  // 平台项仍在（端口那一行）
  assert.ok(rowOf(container, '控制台端口'), '端口不归工具，仍留在设置页');
});

test('services 组：只剩工具项的组给一句去处，而不是空白卡片', async () => {
  stubSettings(
    mkPayload({
      fields: [
        mkField({
          path: 'openai.amap.apiKey',
          group: 'services',
          label: '高德 Key',
          type: 'secret',
          storage: 'store',
          tools: ['search_places'],
          value: null,
        }),
      ],
      groups: [{ id: 'services', title: '联网与外部服务' }],
    }),
  );
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /这一组的配置在「工具」页/, '整组都归工具时要指一个去处');
  assert.doesNotMatch(text, /高德 Key/);
});

test('小米账号字段：可填输入框，并写明点启动通道后生效', async () => {
  stubSettings(
    mkPayload({
      fields: [
        ...mkFields(),
        mkField({
          path: 'MI_USER_ID',
          group: 'speaker',
          label: '小米账号',
          type: 'secret',
          level: 'restart',
          storage: 'store',
          source: 'missing',
          value: null,
          configured: false,
          editable: true,
          editableNow: true,
          needsChannelRestart: true,
          tools: [],
        }),
      ],
    }),
  );
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();
  await openGroup(container, '音箱与设备');

  const row = rowOf(container, '小米账号');
  assert.ok(row, '小米账号要留在设置页');
  const input = inputOf(row);
  assert.ok(input, '小米账号要能填（不再是只读的环境变量项）');
  assert.notEqual(String(input.getAttribute('disabled')), 'true', '可编辑项不该禁用');
  // 提示从一整条 notice 收进了标签旁的 (i)：title/aria-label 里必须写着下一步
  const tip = findElement(row, (el) => (el.className ?? '').split(/\s+/).includes('tip'));
  assert.ok(tip, '要有一枚提示图标');
  assert.match(tip.getAttribute('title') ?? '', /启动通道/, '要说明保存后还得点启动通道');
  assert.equal((tip.getAttribute('aria-label') ?? '').includes('启动通道'), true);
});

/* ---------- 换登录凭据：保存者不被自己的操作踢出去 ---------- */

/**
 * 换凭据是一次「立即生效但会中断」的保存：服务端存完，下一次请求就按新值比对。
 * 如果页面只把响应渲染出来、不更新会话凭据，保存者本人会在下一次请求就 401，
 * 被自己刚做的操作踢回登录页，还得再输一遍刚设的值。
 *
 * 这两条断言的是「会话凭据取响应回显」：`secrets.set` 会 trim 后存库，用输入框
 * 原值当会话凭据，带空格时就对不上。清除（unset）后回显 `null`，会话凭据随之清空。
 */

/** 带 apiToken 字段的负载（真实清单里它在「联网与外部服务」组） */
function withTokenField(value) {
  return mkPayload({
    fields: [
      ...mkFields(),
      mkField({
        path: 'apiToken',
        group: 'services',
        label: '控制台登录密码',
        type: 'secret',
        level: 'instant-interrupts',
        storage: 'store',
        env: 'API_TOKEN',
        value,
        configured: typeof value === 'string',
        source: typeof value === 'string' ? 'store' : 'missing',
        interrupt:
          '改完立即生效，但除当前这个浏览器外，其它已登录的浏览器会立刻被退回登录页。',
      }),
    ],
  });
}

/**
 * 凭据相关的起点。
 *
 * 换凭据后页面会调 `/auth/login` 重种 Cookie、清除时调 `/auth/logout`，所以存储里
 * 只需要「已登录」标记——凭据值本身不在浏览器里。
 */
function seedSession(token) {
  const map = new Map(token ? [['migpt.loggedIn', '1']] : []);
  globalThis.sessionStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  return map;
}

test('换凭据保存成功：用回显值重新登录，Cookie 换成新凭据', async () => {
  seedSession('old-token-123');
  const calls = stubSettings(withTokenField('old-token-123'), () => ({
    body: JSON.stringify({
      ...withTokenField('new-token-456'),
      results: [{ path: 'apiToken', ok: true }],
      changed: { config: false, secrets: ['apiToken'] },
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '联网与外部服务');
  const input = inputOf(rowOf(container, '控制台登录密码'));
  input.value = 'new-token-456';
  input.fire('input');

  button(container, '保存 1 项改动').click();
  await flush();

  const loginCall = calls.find((call) => call.path.endsWith('/auth/login'));
  assert.ok(loginCall, '保存者自己的会话要接上新凭据，否则下一次请求就 401');
  assert.deepEqual(JSON.parse(loginCall.init.body), { token: 'new-token-456' });
  assert.equal(
    globalThis.sessionStorage.getItem('migpt.loggedIn'),
    '1',
    '仍处于已登录状态',
  );
});

test('密钥类不再提供「清除库内值」按钮：换值就直接填新值保存', async () => {
  seedSession('old-token-123');
  stubSettings(withTokenField('old-token-123'));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '联网与外部服务');
  const row = rowOf(container, '控制台登录密码');
  const reset = findElement(
    row,
    (el) => el.tagName === 'BUTTON' && /清除|恢复默认值/.test(textOf(el)),
  );
  assert.equal(reset, undefined, '单项重置入口已去掉：改一项就填一项，两种心智不混在一起');
});

test('控制台登录密码：只按「页面设过没有」标注，不出现环境变量', async () => {
  seedSession('old-token-123');
  // 服务端如实报 source: env（老部署注入的初始值），页面也不该把它摆出来
  stubSettings(
    mkPayload({
      fields: [
        ...mkFields(),
        mkField({
          path: 'apiToken',
          group: 'services',
          label: '控制台登录密码',
          type: 'secret',
          level: 'instant-interrupts',
          storage: 'store',
          env: 'API_TOKEN',
          value: null,
          configured: true,
          source: 'env',
          editableNow: true,
        }),
      ],
    }),
  );

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await openGroup(container, '联网与外部服务');

  const row = rowOf(container, '控制台登录密码');
  const text = textOf(row);
  assert.equal(text.includes('API_TOKEN'), false, text);
  assert.match(text, /已设置/, '要回答「设过没有」，而不是「从哪来」');
  assert.equal(inputOf(row).disabled, false, '密码永远可以在这里改');
});

test('凭据那一项保存失败：不发登录请求、不动已登录状态', async () => {
  seedSession('old-token-123');
  const calls = stubSettings(withTokenField('old-token-123'), () => ({
    status: 207,
    body: JSON.stringify({
      ...withTokenField('old-token-123'),
      results: [{ path: 'apiToken', ok: false, error: '设置库不可用' }],
      changed: { config: false, secrets: [] },
    }),
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '联网与外部服务');
  const input = inputOf(rowOf(container, '控制台登录密码'));
  input.value = 'new-token-456';
  input.fire('input');

  button(container, '保存 1 项改动').click();
  await flush();

  assert.equal(
    calls.some((call) => call.path.endsWith('/auth/login')),
    false,
    '没写进去就不能换 Cookie，否则用户会被踢出且新值并未生效',
  );
  assert.equal(globalThis.sessionStorage.getItem('migpt.loggedIn'), '1');
});

/* ---------- 字段网格（宽屏两列 / 窄屏一列） ---------- */

/** 网格容器：字段行都在它里面，空态与提示不在 */
function gridOf(root) {
  return findElement(root, (el) => (el.className ?? '') === 'settings-fields');
}

/** 网格里直接子级中的字段行，按 DOM 顺序 */
function gridRows(root) {
  const grid = gridOf(root);
  if (!grid) return [];
  return findAll(
    grid,
    (el) =>
      (el.className ?? '')
        .split(/\s+/)
        .includes('field') && el.parentNode === grid,
  );
}

test('字段行包在网格容器里，顺序与数量跟服务端下发一致', async () => {
  const rows = [
    mkField({ path: 'a.num', group: 'services', label: '甲数字', type: 'number', value: 1 }),
    mkField({ path: 'b.bool', group: 'services', label: '乙开关', type: 'boolean', value: true }),
    mkField({ path: 'c.text', group: 'services', label: '丙多行', type: 'text' }),
  ];
  const container = await openServices(mkPayload({ fields: rows }));

  const grid = gridOf(container);
  assert.ok(grid, '该组字段要包在 .settings-fields 里，宽屏才能排两列');

  // textContent 不带分隔符，所以按「以哪一项的标签开头」取顺序，而不是切行
  const labels = gridRows(container).map((row) =>
    ['甲数字', '乙开关', '丙多行'].find((label) => textOf(row).startsWith(label)),
  );
  assert.deepEqual(labels, ['甲数字', '乙开关', '丙多行'], '网格内顺序必须照服务端下发');

  // 空态不能进网格：进了网格就会与字段并排
  assert.equal(
    findAll(container, (el) => (el.className ?? '') === 'empty' && el.parentNode === grid).length,
    0,
    '空态与提示不该成为网格项',
  );
});

test('整宽标记：只有多行文本占满一行，词表与数字、开关都留在半宽列', async () => {
  const container = await openServices(
    mkPayload({
      fields: [
        mkWordlist(),
        mkField({ path: 'c.text', group: 'services', label: '丙多行', type: 'text' }),
        mkField({ path: 'a.num', group: 'services', label: '甲数字', type: 'number', value: 1 }),
        mkField({ path: 'b.bool', group: 'services', label: '乙开关', type: 'boolean', value: true }),
      ],
    }),
  );

  const classesOf = (label) =>
    (rowOf(container, label)?.className ?? '').split(/\s+/);

  assert.ok(!classesOf('地点设施词').includes('field--full'), '词表要和别的字段一样两两并排');
  assert.ok(classesOf('丙多行').includes('field--full'), '多行文本要占满整行');
  assert.ok(!classesOf('甲数字').includes('field--full'), '数字输入留在半宽列里');
  assert.ok(!classesOf('乙开关').includes('field--full'), '开关留在半宽列里');
});

/* ---------- 字段级子定位 ---------- */

test('字段行带 data-path，供别处按项跳转定位', async () => {
  stubSettings();
  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });

  await openGroup(container, '记录与缓存');
  const row = findElement(container, (el) => el.getAttribute('data-path') === 'requests.maxRows');
  assert.ok(row, '字段行必须带 data-path');
  assert.match(textOf(row), /请求记录保留条数/);
});

test('按字段路径进入：切到该项所在分组并高亮', async () => {
  stubSettings();
  globalThis.location.hash = `#/settings/${encodeURIComponent('requests.maxRows')}`;

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush(6);

  assert.equal(selectedTab(container), '记录与缓存', '要切到字段所在的组');
  const row = findElement(container, (el) => el.getAttribute('data-path') === 'requests.maxRows');
  assert.ok(row, '目标行要渲染出来');
  assert.ok(
    row.className.includes('settings-field--flash'),
    '跳过来要短暂高亮，不然用户还得自己找那一眼',
  );
  globalThis.location.hash = '';
});

test('分组级子定位仍然可用（字段路径优先，但组名不被当成路径）', async () => {
  stubSettings();
  globalThis.location.hash = `#/settings/${encodeURIComponent('记忆')}`;

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush(4);

  assert.equal(selectedTab(container), '记忆', '组标题仍要能直接选中');
  const flashed = findAll(container, (el) => el.className.includes('settings-field--flash'));
  assert.equal(flashed.length, 0, '只给组名时不定位到任何具体项');
  globalThis.location.hash = '';
});

test('未知子定位回落到第一个组，不报错', async () => {
  stubSettings();
  globalThis.location.hash = `#/settings/${encodeURIComponent('nope.gone')}`;

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush(4);

  assert.equal(selectedTab(container), kGroups[0].title);
  globalThis.location.hash = '';
});
