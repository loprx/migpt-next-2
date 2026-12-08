import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findButton, findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 请求详情里的「本次上下文」区（tasks 5.2 – 5.5）。
 *
 * 这一块的验收标准是「排查时能不能一眼看到证据」，所以每条用例都盯着一件会让人看错的事：
 *
 * 1. 六类段落（原话 / 规则 / 输入 / 输出 / 工具 / 回答）各自可辨，不能糊成一坨；
 * 2. 模型输入里系统提示词与用户消息分开显示——「提示词到底注入了吗」就靠这个判断；
 * 3. 截断要写出原长度，否则会以为提示词本来就这么短；
 * 4. 长文本默认折叠，否则一段系统提示词把工具入参挤出屏幕；
 * 5. 四种「没有」文案互不相同且各指对去处；
 * 6. 删除与清空说清后果，失败回拉真实状态。
 */

installDom();

const { mountRequestContext, splitMessages, kNoContextReasons } = await import(
  '../packages/console/dist/test/pages.js'
);

/** 把一次请求替换成给定状态与响应体；按「路径 + 方法」分流 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ path: String(path), method, init });
    const { status = 200, body = '{}' } = await handler(String(path), method, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      headers: { get: () => 'application/json' },
    };
  };
  return calls;
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const kBase = 1_700_000_000_000;

const kSegments = [
  {
    seq: 1,
    kind: 'question',
    label: '用户原话',
    meta: {},
    chars: 12,
    truncated: false,
    body: '合肥今天天气怎么样',
    ts: kBase,
  },
  {
    seq: 2,
    kind: 'rule',
    label: '规则判定',
    meta: { stage: 'rule', hit: 'search_weather' },
    chars: 30,
    truncated: false,
    body: '规则命中：search_weather',
    ts: kBase + 1,
  },
  {
    seq: 3,
    kind: 'input',
    label: '流式首轮',
    meta: { stage: 'stream-first', stream: true, tools: ['search_weather'], messages: 2 },
    chars: 220,
    truncated: false,
    body: '── [system] ──\n你是小爱。今天是 2026年12月06日。\n\n── [user] ──\n合肥今天天气怎么样',
    ts: kBase + 2,
  },
  {
    seq: 4,
    kind: 'output',
    label: '流式首轮 · 模型输出',
    meta: { stage: 'stream-first', stream: true },
    chars: 24,
    truncated: false,
    body: '（要求调用工具：search_weather）',
    ts: kBase + 3,
  },
  {
    seq: 5,
    kind: 'tool',
    label: '工具调用：search_weather',
    meta: {
      tool: 'search_weather',
      trigger: '规则命中',
      ok: true,
      durationMs: 320,
      resultKind: 'context',
      args: { city: '合肥', days: 2 },
    },
    chars: 30,
    truncated: false,
    body: '合肥今天晴，19/8℃',
    ts: kBase + 4,
  },
  {
    seq: 6,
    kind: 'answer',
    label: '最终回答',
    meta: { by: 'model' },
    chars: 18,
    truncated: false,
    body: '合肥今天晴，19 到 8 度。',
    ts: kBase + 5,
  },
];

function mount(options = {}) {
  const container = makeContainer();
  const handle = mountRequestContext(container, {
    traceId: options.traceId ?? 't-ctx-1',
    onUnauthorized: options.onUnauthorized ?? (() => {}),
  });
  return { container, handle };
}

test('六类段落按 seq 渲染，中文名可辨', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, kind: 'ok', traceId: 't-ctx-1', segments: kSegments }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /用户原话/);
  assert.match(text, /规则判定/);
  assert.match(text, /模型输入/);
  assert.match(text, /模型输出/);
  assert.match(text, /工具调用/);
  assert.match(text, /最终回答/);
  // 顺序即 seq：原话在第一段，回答在最后
  assert.ok(text.indexOf('合肥今天天气怎么样') < text.indexOf('合肥今天晴，19 到 8 度。'));
});

test('模型输入里系统提示词与用户消息分开显示，不混成一个文本块', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, kind: 'ok', segments: kSegments }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /系统提示词/);
  assert.match(text, /用户消息/);
  // 角色标签必须与内容相邻而不是纯文本拼在一起：用元素的文本定位
  const labels = findAll(
    container,
    (el) => typeof el.className === 'string' && el.className.includes('record__label'),
  ).map((el) => el.textContent);
  assert.ok(labels.includes('系统提示词'), `实际标签：${labels.join(' / ')}`);
  assert.ok(labels.includes('用户消息'));
});

test('工具段显示完整入参、耗时、触发方式与注入标记', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, kind: 'ok', segments: kSegments }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /search_weather/, '工具名');
  assert.match(text, /"city": "合肥"/, '完整入参要能读到字段值');
  assert.match(text, /320 ms/, '耗时');
  assert.match(text, /规则命中/, '触发方式');
  assert.match(text, /已作为参考资料注入模型/, '要说清结果去了哪里');
  assert.match(text, /合肥今天晴，19\/8℃/, '结果正文');
});

test('截断的段落标注「已截断」并写出原长度与调大哪一项', async () => {
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      segments: [
        {
          ...kSegments[2],
          chars: 90000,
          truncated: true,
          body: '── [system] ──\n很短的一段',
        },
      ],
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /已截断/);
  assert.match(text, /90000/, '原长度必须写出来，否则会以为提示词就这么短');
  assert.match(text, /单段上下文上限/, '要给出能调大的中文项名，而不是英文变量名');
});

test('长文本默认折叠，展开后才显示全文', async () => {
  const long = `开头${'甲'.repeat(2000)}结尾`;
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      segments: [{ ...kSegments[5], body: long, chars: long.length }],
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  // 折叠时页面上只有预览（前 200 字）与「展开全文」，全文元素 hidden
  const text = textOf(container);
  assert.match(text, /已折叠/);
  const toggle = findButton(container, '展开全文');
  assert.ok(toggle, '长文本要给展开入口');

  const hiddenBodies = findAll(
    container,
    (el) => typeof el.className === 'string' && el.className.includes('record__body') && el.hidden,
  );
  assert.ok(hiddenBodies.length >= 1, '全文一开始必须是隐藏的');
  assert.ok(
    hiddenBodies.some((el) => el.textContent === long),
    '隐藏的是完整原文，不是预览',
  );

  toggle.click();
  assert.match(toggle.textContent, /收起/);
  const fullAfter = findAll(container, (el) => el.textContent === long)[0];
  assert.ok(fullAfter, '展开后完整原文仍在页面上');
  assert.equal(fullAfter.hidden, false, '展开后全文不再隐藏');
});

test('复制按钮不依赖剪贴板权限：不可用时如实提示', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, kind: 'ok', segments: [kSegments[0]] }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const copy = findButton(container, '复制');
  assert.ok(copy, '每段都要有复制入口');
  // Node 22 的 `navigator` 只有 getter：用 defineProperty 覆盖，测完还原
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  try {
    copy.click();
    await flush(2);
    assert.match(copy.textContent, /无法访问剪贴板/);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
    else delete globalThis.navigator;
  }
});

/* ---------- 四种「没有」 ---------- */

test('四种「没有」的文案互不相同，且各指对去处', () => {
  // `hint` 现在是节点（里面带可点项名），比对与断言都取它的文字
  const hintOf = (item) => textOf(item.hint);
  const texts = Object.values(kNoContextReasons).map((item) => `${item.title}${hintOf(item)}`);
  assert.equal(new Set(texts).size, 4, '四句压成一句，用户只会照着错的那条去办');

  assert.match(hintOf(kNoContextReasons.disabled), /请求上下文/);
  assert.match(hintOf(kNoContextReasons.unavailable), /node:sqlite/);
  assert.match(hintOf(kNoContextReasons.evicted), /上下文保留次数/);
  assert.match(hintOf(kNoContextReasons.none), /上线之前/);
});

test('采集关闭：给开关名，不说成「没有记录」', async () => {
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      disabled: true,
      reason: 'REQUESTS_CONTEXT_ENABLED=0',
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /上下文采集已关闭/);
  assert.match(text, /请求上下文/, '写中文项名，用户才知道去设置页改哪一项');
  assert.doesNotMatch(text, /没有上下文记录/, '关着不等于没记过');
});

test('存储不可用与「已清理」分开：前者查目录，后者调保留次数', async () => {
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      disabled: true,
      reason: '上下文存储不可用（记忆库打不开或目录不可写）。',
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /存储不可用/);
  assert.match(text, /node:sqlite/);
  assert.doesNotMatch(text, /已被清理/);
  assert.doesNotMatch(text, /上下文保留次数/, '调大保留上限解决不了存储故障');
});

test('410：说已被清理并指向保留链路数', async () => {
  stubFetch(() => ({
    status: 410,
    body: JSON.stringify({ ok: false, kind: 'evicted', error: '这条的上下文已超出保留范围。' }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /已被清理/);
  assert.match(text, /上下文保留次数/);
  assert.doesNotMatch(text, /上下文采集已关闭/);
});

test('kind: none：说这条本来就还没有，不指向任何开关', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, kind: 'none', segments: [] }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  const text = textOf(container);
  assert.match(text, /没有上下文记录/);
  assert.match(text, /上线之前/);
  assert.doesNotMatch(text, /请求上下文/, '开关是好的，别让人去改它');
  assert.doesNotMatch(text, /上下文保留次数/);
});

test('读取失败：给重试，且不让这一块影响别的', async () => {
  let attempt = 0;
  stubFetch(() => {
    attempt += 1;
    if (attempt === 1) {
      return { status: 500, body: JSON.stringify({ ok: false, error: '内部错误' }) };
    }
    return { body: JSON.stringify({ ok: true, kind: 'ok', segments: kSegments }) };
  });

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  assert.match(textOf(container), /读取本次上下文失败/);
  assert.match(textOf(container), /摘要仍显示在上方/);

  findButton(container, '重试').click();
  await flush();
  assert.match(textOf(container), /用户原话/);
});

/* ---------- 删除与清空 ---------- */

test('删除单条：先说明后果，确认后才发 DELETE，成功后换成空态', async () => {
  const calls = stubFetch((_path, method) => {
    if (method === 'DELETE') return { body: JSON.stringify({ ok: true, removed: 6 }) };
    return { body: JSON.stringify({ ok: true, kind: 'ok', segments: kSegments }) };
  });

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  findButton(container, '删除本条上下文').click();
  // 第一次点击只进入确认态：说明后果，且此时还没有发删除请求
  const text = textOf(container);
  assert.match(text, /链路摘要（时间、结局、耗时）不受影响/);
  assert.equal(calls.some((call) => call.method === 'DELETE'), false, '一点即删的代价太高');

  findButton(container, '确认删除').click();
  await flush();

  assert.ok(
    calls.some((call) => call.method === 'DELETE' && call.path.endsWith('/requests/t-ctx-1/context')),
    '确认后要真的发删除',
  );
  assert.match(textOf(container), /已删除这条链路的 6 段上下文/);
  assert.match(textOf(container), /上下文已删除/);
});

test('删除失败：显示服务端原因并回拉真实状态', async () => {
  let deleted = false;
  const calls = stubFetch((_path, method) => {
    if (method === 'DELETE') {
      deleted = true;
      return { status: 500, body: JSON.stringify({ ok: false, error: '库只读' }) };
    }
    // 删除失败后应重新 GET：内容照旧在，页面不能显示成已删
    return { body: JSON.stringify({ ok: true, kind: 'ok', segments: kSegments }) };
  });

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  findButton(container, '删除本条上下文').click();
  findButton(container, '确认删除').click();
  await flush();

  assert.equal(deleted, true);
  assert.ok(
    calls.filter((call) => call.method === 'GET').length >= 2,
    '失败后必须重新拉一次，不能留下「页面说删了、实际还在」',
  );
  const text = textOf(container);
  assert.match(text, /删除失败/);
  assert.match(text, /库只读/);
  assert.match(text, /已重新读取真实状态/);
  assert.match(text, /用户原话/, '回拉后内容仍在');
});

test('清空全部：先查条数并在确认里写明，完成后回报实际清掉的链路数', async () => {
  const calls = stubFetch((_path, method) => {
    if (method === 'DELETE') return { body: JSON.stringify({ ok: true, removed: 3 }) };
    return { body: JSON.stringify({ ok: true, traces: 3 }) };
  });

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  findButton(container, '清空全部上下文').click();
  await flush();

  assert.ok(
    calls.some((call) => call.path.endsWith('/requests/contexts') && call.method === 'GET'),
    '清空前要先问当前有多少条',
  );
  assert.match(textOf(container), /将清空全部 3 条链路/);
  assert.match(textOf(container), /链路摘要不受影响/);

  findButton(container, '确认清空全部').click();
  await flush();

  assert.ok(
    calls.some((call) => call.path.endsWith('/requests/contexts') && call.method === 'DELETE'),
    '确认后发 DELETE',
  );
  assert.match(textOf(container), /已清空 3 条链路/);
});

test('清空取消：不发 DELETE，回到普通状态', async () => {
  const calls = stubFetch(() => ({ body: JSON.stringify({ ok: true, traces: 2 }) }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  findButton(container, '清空全部上下文').click();
  await flush();
  findButton(container, '取消').click();

  assert.equal(calls.some((call) => call.method === 'DELETE'), false);
  assert.equal(findButton(container, '确认清空全部'), undefined);
});

test('splitMessages：按角色切开，没有标记的整段返回', () => {
  const parts = splitMessages('── [system] ──\n系统\n\n── [user] ──\n用户原话');
  assert.deepEqual(
    parts.map((part) => part.role),
    ['system', 'user'],
  );
  assert.equal(parts[0].text, '系统');
  assert.equal(parts[1].text, '用户原话');

  assert.deepEqual(splitMessages('一段没有标记的文本'), [
    { role: '', text: '一段没有标记的文本' },
  ]);
});

/* ---------- JSON 树视图接入（add-console-json-tree §2） ---------- */

/** 找树节点：按 `data-json-kind` 认，不看样式类 */
function jsonNodes(root, kind) {
  return findAll(root, (el) => el.dataset?.jsonKind === kind);
}

/** 找某个顶层键的行 */
function keyRow(root, key) {
  return findElement(
    root,
    (el) =>
      typeof el.className === 'string' &&
      el.className.includes('json-tree__key') &&
      el.textContent === key,
  );
}

test('请求体给树，model 与 stream 顶层键一眼可见，复制得到完整请求体', async () => {
  const requestBody = JSON.stringify({
    model: 'gpt-4o-mini',
    messages: [{ role: 'user', content: '合肥今天天气怎么样' }],
    stream: true,
    tools: [{ type: 'function', function: { name: 'search_weather' } }],
  });
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      segments: [
        {
          seq: 3,
          kind: 'input',
          label: '流式首轮',
          meta: { model: 'gpt-4o-mini', stream: true },
          chars: requestBody.length,
          truncated: false,
          body: requestBody,
          ts: kBase,
        },
      ],
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  // 树：顶层键直接铺开，不需要先点开根节点
  assert.ok(keyRow(container, 'model'), 'model 顶层键应直接可见');
  assert.ok(keyRow(container, 'stream'), 'stream 顶层键应直接可见');
  assert.ok(keyRow(container, 'tools'), 'tools 顶层键应直接可见');
  assert.ok(jsonNodes(container, 'array').length > 0, '数组应被识别');

  // 工具栏有「原文」切换
  assert.ok(findButton(container, '原文'), '应可在树与原文之间切换');

  // 复制的是逐字请求体，能直接解析
  let copied;
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async (text) => void (copied = text) } },
    configurable: true,
    writable: true,
  });
  findButton(container, '复制').fire('click');
  await flush();
  assert.equal(copied, requestBody, '复制内容必须是原样的请求体');
  assert.equal(JSON.parse(copied).model, 'gpt-4o-mini');
  delete globalThis.navigator;
});

test('模型要求的 arguments 可按树展开，键集合与工具段入参一致', async () => {
  const args = JSON.stringify({ city: '合肥', days: 2 });
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      segments: [
        {
          seq: 4,
          kind: 'output',
          label: '流式首轮 · 模型输出',
          meta: { stage: 'stream-first', toolCalls: [{ name: 'search_weather', arguments: args }] },
          chars: 10,
          truncated: false,
          body: '（要求调用工具：search_weather）',
          ts: kBase,
        },
        kSegments[4],
      ],
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  // arguments 与工具段入参都渲染出树，且 city / days 两个键都在
  assert.ok(keyRow(container, 'city'), 'arguments 的 city 键应可见');
  assert.ok(keyRow(container, 'days'), 'arguments 的 days 键应可见');
  // 工具段的入参来自 meta.args 对象，同样走树
  const trees = findAll(
    container,
    (el) => typeof el.className === 'string' && el.className === 'json-tree',
  );
  assert.equal(trees.length, 2, '两处（模型 arguments 与工具入参）各有一棵树');
});

test('arguments 是「JSON 字符串套 JSON」时如实注明，不自动二次解析', async () => {
  const inner = JSON.stringify({ city: '合肥' });
  const wrapped = JSON.stringify(inner); // 字符串里再包一层
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      segments: [
        {
          seq: 4,
          kind: 'output',
          label: '模型输出',
          meta: { toolCalls: [{ name: 'search_weather', arguments: wrapped }] },
          chars: 10,
          truncated: false,
          body: '（要求调用工具）',
          ts: kBase,
        },
      ],
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  assert.match(textOf(container), /这是 JSON 字符串/, '要写明它是一层字符串');
});

test('工具结果本身是合法 JSON 时给树，自然语言结果不出现树', async () => {
  stubFetch(() => ({
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      segments: [
        {
          seq: 5,
          kind: 'tool',
          label: '工具调用：weather',
          meta: { tool: 'weather', ok: true, resultKind: 'context', args: { city: '合肥' } },
          chars: 40,
          truncated: false,
          body: JSON.stringify({ temp: 19, text: '晴' }),
          ts: kBase,
        },
        {
          seq: 6,
          kind: 'tool',
          label: '工具调用：reply',
          meta: { tool: 'reply', ok: true, resultKind: 'reply', args: { text: 'hi' } },
          chars: 10,
          truncated: false,
          body: '合肥今天晴，19/8℃',
          ts: kBase + 1,
        },
      ],
    }),
  }));

  const { container, handle } = mount();
  await handle.reload();
  await flush();

  // JSON 结果：出现 temp 键
  assert.ok(keyRow(container, 'temp'), 'JSON 结果按树展开');
  // 自然语言结果：不进树，仍按正文
  const text = textOf(container);
  assert.match(text, /合肥今天晴，19\/8℃/);
});
