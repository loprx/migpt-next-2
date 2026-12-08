import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import { findAll, findButton, findElement, installDom, isDrawerRoot, makeContainer, resetLocation, textOf } from './fixtures/dom-shim.mjs';

/**
 * 请求记录页（tasks 5.7）。
 *
 * 这一页的价值在于**把四种「没有」分开说**（spec: console-requests）：
 *
 * 1. 采集关着（`REQUESTS_RECORDS_ENABLED=0`）——要去开开关；
 * 2. 存储打不开——要去查目录权限与运行时；
 * 3. 当前筛选条件下没有记录——记录是有的，改筛选条件即可；
 * 4. 真的还没有任何请求——说过话才会有。
 *
 * 压成一句「暂无记录」，用户会照着错的那条去办。
 *
 * 另有三条硬要求，每条都对应一次「看错了」的风险：
 * - 结局必须用文字表达，且失败不能显示成成功；
 * - 没走到的环节要**明说未发生**，否则少一行会被读成「记录丢了一段」；
 * - 410（已被清理）与 404（标识不对）文案必须不同，且 410 仍要显示摘要。
 *
 * 详情在**右侧抽屉**里打开（两个页面共用 `trace-drawer.ts`），不再跳页：断言因此
 * 读 `document.body`，而容器里始终只有列表。
 *
 * 页面在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用 `fixtures/dom-shim.mjs`。
 */

installDom();

// 页签选中态写进 hash：上一例切到「工具调用记录」，下一例不该从那边起步
beforeEach(() => resetLocation());

const { renderRequests } = await import('../packages/console/dist/test/pages.js');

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
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 注意 `/requests/` 带斜杠：详情与列表必须分开路由 */
const isDetail = (path) => path.includes('/requests/');
const isList = (path) => path.includes('/requests') && !isDetail(path);
const isCalls = (path) => path.includes('/tools/calls');

const kBase = 1_700_000_000_000;

const kList = {
  ok: true,
  limit: 30,
  offset: 0,
  total: 2,
  requests: [
    {
      traceId: 't-aaaa',
      ts: kBase + 2000,
      outcome: 'ok',
      durationMs: 412,
      tools: ['weather'],
      source: 'voice',
      question: '合肥今天天气怎么样',
      answer: '今天晴，最高 18 度。',
    },
    {
      traceId: 't-bbbb',
      ts: kBase + 1000,
      outcome: 'failed',
      durationMs: 1700,
      tools: [],
      source: 'http',
      error: '播报失败：音箱不可达',
    },
  ],
};

const kCalls = {
  ok: true,
  limit: 50,
  offset: 0,
  total: 1,
  calls: [
    {
      ts: kBase + 1500,
      tool: 'weather',
      trigger: '规则命中',
      ok: true,
      cached: true,
      durationMs: 120,
      argsDigest: 'abc123',
    },
  ],
};

/** 常规启动：列表与工具调用都成功，详情给空对象 */
function stubDefault(over = {}) {
  return stubFetch((path) => {
    if (isDetail(path)) return over.detail ? over.detail(path) : { body: JSON.stringify({ ok: true }) };
    if (isList(path)) return over.list ? over.list(path) : { body: JSON.stringify(kList) };
    if (isCalls(path)) return over.calls ? over.calls(path) : { body: JSON.stringify(kCalls) };
    return { body: JSON.stringify({ ok: true }) };
  });
}

/* ---------- 列表 ---------- */

test('列表：显示时间、结局、耗时与工具；未使用工具要明说', async () => {
  stubDefault();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /成功/, '成功结局要用文字表达');
  assert.match(text, /失败/, '失败请求不能显示成成功');
  assert.match(text, /412 ms/, '耗时按人可读单位');
  assert.match(text, /1\.7 s/);
  assert.match(text, /weather/);
  assert.match(text, /未使用工具/, '留空会被读成「还没加载出来」');
  assert.match(text, /播报失败：音箱不可达/, '失败要说明发生在哪一步');
});

test('列表：消息列直接显示用户原话与最终回答', async () => {
  stubDefault();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /消息/, '列名要写清这一列是什么');
  assert.match(text, /合肥今天天气怎么样/, '不点开抽屉也要看到问了什么');
  assert.match(text, /今天晴，最高 18 度。/);
  assert.doesNotMatch(text, /undefined/);
});

test('列表：有提问但没有回答时明说，不把两种「没有」混成一句', async () => {
  stubDefault({
    list: () => ({
      body: JSON.stringify({
        ok: true,
        limit: 30,
        offset: 0,
        total: 1,
        // 被中断/失败的一轮：原话记下了，回答还没写出来
        requests: [
          {
            traceId: 't-half',
            ts: kBase,
            outcome: 'interrupted',
            durationMs: 900,
            tools: [],
            source: 'voice',
            question: '帮我查一下明天的天气',
          },
        ],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /帮我查一下明天的天气/);
  assert.match(text, /没有记录到回答/);
  // 「没记录到回答」与「整条旧记录没有内容」是两件事，文案不能混
  assert.doesNotMatch(text, /未记录内容/);
});

test('列表：旧记录没有原话字段时明说「未记录内容」，不显示成空', async () => {
  stubDefault({
    list: () => ({
      body: JSON.stringify({
        ok: true,
        limit: 30,
        offset: 0,
        total: 1,
        requests: [{ traceId: 't-old', ts: kBase, outcome: 'ok', durationMs: 100, tools: [] }],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /未记录内容/);
});

test('列表：语音与接口两个入口分得开', async () => {
  stubDefault();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /语音/, '对音箱说的那条要标出来');
  assert.match(text, /入口/, '列名要写清这一列是什么');
  // 老版本服务端没有 source：按「接口」显示，不能空着
  assert.match(text, /接口/);
});

test('列表：结局不靠颜色单独表达（带文字标记）', async () => {
  const calls = stubDefault();
  assert.equal(calls.length, 0, '起步前不该发请求');

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  // 结局单元格必须是带文字的元素，而不是只有一个色点
  const badges = findAll(
    container,
    (el) => typeof el.className === 'string' && el.className.includes('badge'),
  );
  const texts = badges.map((el) => el.textContent);
  assert.ok(texts.includes('成功'));
  assert.ok(texts.includes('失败'));
});

test('列表：真的没有请求才允许说「还没有产生任何请求」', async () => {
  stubDefault({
    list: () => ({
      body: JSON.stringify({ ok: true, limit: 30, offset: 0, total: 0, requests: [] }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /还没有产生任何请求/);
  assert.doesNotMatch(text, /该条件下没有记录/);
});

test('列表：采集关闭给开关名，且不显示为空列表', async () => {
  stubDefault({
    list: () => ({
      body: JSON.stringify({ ok: true, disabled: true, reason: 'REQUESTS_RECORDS_ENABLED=0' }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /请求记录采集已关闭/);
  assert.match(text, /请求记录/, '写中文项名，用户才知道去设置页改哪一项');
  assert.match(text, /保存即生效/, '这项是立即生效的，不能写成「重启」');
  assert.match(text, /对话、工具与播报完全不受影响/);
  assert.doesNotMatch(text, /还没有产生任何请求/);
});

test('列表：存储不可用说明原因，不显示为「还没有请求」', async () => {
  stubDefault({
    list: () => ({
      body: JSON.stringify({
        ok: true,
        disabled: true,
        reason: '请求记录存储不可用（记忆库打不开或目录不可写），本进程没有记录任何请求。',
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /请求记录存储不可用/);
  assert.match(text, /记忆库打不开或目录不可写/);
  assert.doesNotMatch(text, /请求记录采集已关闭/, '两种 disabled 的下一步相反，不能混');
  assert.doesNotMatch(text, /还没有产生任何请求/);
});

test('列表：筛选后无结果说的是「该条件下没有记录」', async () => {
  const calls = stubDefault({
    list: (path) =>
      path.includes('outcome=failed')
        ? { body: JSON.stringify({ ok: true, limit: 30, offset: 0, total: 0, requests: [] }) }
        : { body: JSON.stringify(kList) },
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const select = findAll(container, (el) => el.tagName === 'SELECT')[0];
  select.value = 'failed';
  select.fire('change');
  await flush();

  assert.ok(
    calls.some((call) => call.path.includes('outcome=failed')),
    '换筛选条件要真的重新查询',
  );
  assert.ok(
    calls.some((call) => call.path.includes('offset=0')),
    '换筛选后偏移必须归零，否则会落在空页上',
  );

  const text = textOf(container);
  assert.match(text, /该条件下没有记录/);
  assert.match(text, /记录是有的/, '要说清「不是采集没工作」');
  assert.doesNotMatch(text, /还没有产生任何请求/);
});

test('列表：按失败筛选时显示当前筛选条件', async () => {
  stubDefault({
    list: () => ({
      body: JSON.stringify({
        ok: true,
        limit: 30,
        offset: 0,
        total: 1,
        requests: [kList.requests[1]],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const select = findAll(container, (el) => el.tagName === 'SELECT')[0];
  select.value = 'failed';
  select.fire('change');
  await flush();

  assert.match(textOf(container), /已按结局筛选/);
  // 412 ms 只属于成功那条的耗时：失败那行是 1.7 s，筛掉后不该再出现
  assert.doesNotMatch(textOf(container), /412 ms/, '只剩失败那条，成功行不该还在');
  assert.match(textOf(container), /1\.7 s/);
});

test('翻页：给出下一页入口，到末尾明说已到末尾', async () => {
  const calls = stubFetch((path) => {
    if (isCalls(path)) return { body: JSON.stringify(kCalls) };
    const offset = Number(new URL(path, 'http://x').searchParams.get('offset') ?? 0);
    const total = 70;
    const page = Array.from(
      { length: Math.max(0, Math.min(30, total - offset)) },
      (_, i) => ({
        traceId: `t-${offset + i}`,
        ts: kBase + (offset + i) * 1000,
        outcome: 'ok',
        durationMs: 100,
        tools: [],
      }),
    );
    return {
      body: JSON.stringify({ ok: true, limit: 30, offset, total, requests: page }),
    };
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  assert.match(textOf(container), /第 1–30 条，共 70 条/);
  assert.equal(findButton(container, '上一页').disabled, true);

  findButton(container, '下一页').click();
  await flush();

  assert.match(textOf(container), /第 31–60 条，共 70 条/);
  assert.equal(
    calls.filter((call) => isList(call.path) && call.path.includes('offset=30')).length,
    1,
    '下一页要带正确偏移，否则永远停在第 1 页',
  );

  findButton(container, '下一页').click();
  await flush();

  assert.match(textOf(container), /第 61–70 条，共 70 条/);
  assert.match(textOf(container), /已到末尾/, '末页不能给一个点了没反应的按钮');
  assert.equal(findButton(container, '下一页'), undefined);
});

/* ---------- 详情：侧边抽屉（两个页面共用） ---------- */

/**
 * 详情不再跳页，而是在右侧抽屉里打开。断言因此要读 `document.body`：
 * 抽屉挂在 body 上（页面切走时也不跟着消失），容器里只有列表。
 */
const bodyText = () => textOf(document.body);

/** 清掉上一例留下的抽屉与打开期间的 Esc 监听 */
function resetDrawer() {
  document.body.replaceChildren();
  document.body.classList.remove('trace-drawer-open');
  globalThis.document.fire?.('keydown', {});
  document.body.replaceChildren();
}

const isContext = (path) => path.endsWith('/context');

const kDetail = {
  ok: true,
  request: {
    traceId: 't-aaaa',
    ts: kBase + 2000,
    outcome: 'ok',
    durationMs: 412,
    tools: ['weather'],
    steps: [
      { step: 'receive', ok: true, durationMs: 1 },
      { step: 'rule', ok: true, durationMs: 2 },
      { step: 'tool', ok: true, durationMs: 300, detail: 'weather（命中缓存）' },
      { step: 'model', ok: true, durationMs: 109 },
    ],
  },
};

/**
 * 一段「真正发给模型的请求 JSON」。
 *
 * 断言时用它证明抽屉里能读到模型名、messages 与 tools——这正是「提示词注入成没成」
 * 唯一的直接证据。
 */
const kInputSegment = {
  seq: 2,
  kind: 'input',
  label: '流式首轮',
  meta: {
    stage: 'stream-first',
    model: 'gpt-4o-mini',
    stream: true,
    tools: ['weather'],
    messages: 2,
    format: 'json',
    hasRequest: true,
  },
  chars: 260,
  truncated: false,
  body: JSON.stringify(
    {
      model: 'gpt-4o-mini',
      stream: true,
      messages: [
        { role: 'system', content: '你是小爱。今天是 2026年12月06日。' },
        { role: 'user', content: '合肥今天天气怎么样' },
      ],
      tools: [{ type: 'function', function: { name: 'weather' } }],
    },
    null,
    2,
  ),
  ts: kBase + 2,
};

const kOutputSegment = {
  seq: 3,
  kind: 'output',
  label: '流式首轮 · 模型输出',
  meta: {
    stage: 'stream-first',
    stream: true,
    toolCalls: [{ name: 'weather', arguments: '{"city":"合肥"}' }],
    finishReason: 'tool_calls',
  },
  chars: 24,
  truncated: false,
  body: '（要求调用工具：weather）',
  ts: kBase + 3,
};

const kToolSegment = {
  seq: 4,
  kind: 'tool',
  label: '工具调用：weather',
  meta: {
    tool: 'weather',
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
};

function stubDetail(over = {}) {
  return stubFetch((path) => {
    if (isContext(path)) {
      return (
        over.context?.() ?? {
          body: JSON.stringify({ ok: true, kind: 'ok', traceId: 't-aaaa', segments: [] }),
        }
      );
    }
    if (isDetail(path)) return over.detail?.() ?? { body: JSON.stringify(kDetail) };
    if (isList(path)) return over.list?.() ?? { body: JSON.stringify(kList) };
    if (isCalls(path)) return over.calls?.() ?? { body: JSON.stringify(kCalls) };
    return { body: JSON.stringify({ ok: true }) };
  });
}

test('点「查看」打开右侧抽屉，仍停在请求记录页（不跳转、不换 hash）', async () => {
  resetDrawer();
  stubDetail();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  assert.equal(globalThis.location.hash, '', '打开详情不该改地址');
  findButton(container, '查看').click();
  await flush();

  assert.equal(globalThis.location.hash, '', '抽屉不换 hash，跳页才会');
  // 列表还在原位：抽屉是盖上去的，不是替换
  assert.match(textOf(container), /请求记录/);
  assert.match(textOf(container), /t-aaaa|成功/);
  // 抽屉挂在 body 上，标题与摘要都要在
  assert.match(bodyText(), /本次调用/);
  assert.match(bodyText(), /t-aaaa/);
  assert.match(bodyText(), /412 ms/);
  resetDrawer();
});

test('抽屉里能看到实际发给模型的 JSON、模型名、messages 与 tools', async () => {
  resetDrawer();
  stubDetail({
    context: () => ({
      body: JSON.stringify({
        ok: true,
        kind: 'ok',
        traceId: 't-aaaa',
        segments: [kInputSegment],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /实际发给模型的 JSON/, '先给原始请求体，核对形状');
  assert.match(text, /gpt-4o-mini/, '调用的是哪个模型必须写出来');
  assert.match(text, /"tools"/, '工具定义要能读到');
  assert.match(text, /"stream": true/);
  assert.match(text, /系统提示词/);
  assert.match(text, /你是小爱。/, '提示词正文逐字可读');
  assert.match(text, /用户消息/);
  assert.match(text, /合肥今天天气怎么样/);
  resetDrawer();
});

test('抽屉里能看到模型输出、它要求的工具与原始 arguments、结束原因', async () => {
  resetDrawer();
  stubDetail({
    context: () => ({
      body: JSON.stringify({
        ok: true,
        kind: 'ok',
        traceId: 't-aaaa',
        segments: [kOutputSegment],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /模型要求调用工具/);
  // `arguments` 现在是 JSON 树（add-console-json-tree）：可读形式是「键 + 类型 + 值」，
  // 原文照样可达（工具栏「原文」）。断言语义而不是缩进空白——空白本来就不是契约。
  assert.match(text, /city/, 'arguments 要能看出具体的键');
  assert.match(text, /合肥/, 'arguments 的值要可读');
  assert.match(text, /结束原因：tool_calls/);
  resetDrawer();
});

test('抽屉里能看到工具调用的完整入参与交回模型的内容', async () => {
  resetDrawer();
  stubDetail({
    context: () => ({
      body: JSON.stringify({
        ok: true,
        kind: 'ok',
        traceId: 't-aaaa',
        segments: [kToolSegment],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /工具调用：weather/);
  assert.match(text, /"days": 2/);
  assert.match(text, /规则命中/);
  assert.match(text, /已作为参考资料注入模型/);
  assert.match(text, /合肥今天晴，19\/8℃/, '结果正文');
  resetDrawer();
});

test('抽屉的摘要：固定顺序列出环节，未走到的环节明说未发生', async () => {
  resetDrawer();
  stubDetail();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /链路分段（按发生顺序）/);
  // kDetail 里没有 speak 这一段
  assert.match(text, /未发生/);
  assert.match(text, /这一次没有经过这个环节/);

  const order = ['收到请求', '规则判定', '工具调用', '模型作答', '播报'].map((label) =>
    text.indexOf(label),
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    '环节要按发生顺序排，不能按记录顺序',
  );
  resetDrawer();
});

test('抽屉：410 说已被清理，并保留列表里那一行的摘要', async () => {
  resetDrawer();
  stubDetail({
    detail: () => ({
      status: 410,
      body: JSON.stringify({
        ok: false,
        kind: 'evicted',
        error: '这一条链路已超出请求记录的保留范围。',
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /已被清理/);
  assert.match(text, /请求记录保留条数/, '指向中文项名，而不是英文变量名');
  assert.match(text, /t-aaaa/, '摘要来自列表，必须继续显示');
  assert.match(text, /412 ms/);
  resetDrawer();
});

test('抽屉：404 说没有这条链路，与「已被清理」分开', async () => {
  resetDrawer();
  stubDetail({
    detail: () => ({
      status: 404,
      body: JSON.stringify({ ok: false, kind: 'not-found', error: '没有这个链路标识。' }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /没有这条链路的记录/);
  assert.doesNotMatch(text, /已被清理/);
  resetDrawer();
});

test('抽屉：存储中途不可用时说存储不可用，不说已被清理', async () => {
  resetDrawer();
  stubDetail({
    detail: () => ({
      body: JSON.stringify({
        ok: true,
        disabled: true,
        reason: '记忆库打不开，请求记录不可用。',
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /存储当前不可用/);
  assert.match(text, /记忆库打不开/);
  assert.doesNotMatch(text, /已被清理/, '去调保留上限解决不了存储故障');
  resetDrawer();
});

test('摘要失败不影响上下文：逐字提示词照常显示', async () => {
  resetDrawer();
  stubDetail({
    detail: () => ({ status: 500, body: JSON.stringify({ ok: false, error: '内部错误' }) }),
    context: () => ({
      body: JSON.stringify({
        ok: true,
        kind: 'ok',
        traceId: 't-aaaa',
        segments: [kInputSegment],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = bodyText();
  assert.match(text, /读取链路摘要失败/);
  assert.match(text, /摘要失败不影响它/);
  assert.match(text, /你是小爱。/, '摘要挂了，提示词仍要能看');
  resetDrawer();
});

test('抽屉的关闭按钮会真的摘掉抽屉，并把背景滚动锁释放', async () => {
  resetDrawer();
  stubDetail();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  assert.equal(document.body.classList.contains('trace-drawer-open'), true);
  findButton(document.body, '关闭').click();

  assert.doesNotMatch(bodyText(), /链路分段（按发生顺序）/);
  assert.equal(document.body.classList.contains('trace-drawer-open'), false);
  resetDrawer();
});

test('连点两条「查看」只留一只抽屉：不会叠成两层、关一次就到底', async () => {
  resetDrawer();
  stubDetail();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const views = findAll(container, (el) => el.tagName === 'BUTTON' && el.textContent === '查看');
  assert.ok(views.length >= 2, '列表里要有两条可点');
  views[0].click();
  await flush();
  views[1].click();
  await flush();

  const drawers = findAll(
    document.body,
    (el) => isDrawerRoot(el),
  );
  assert.equal(drawers.length, 1, '叠两个抽屉会让人以为看的是同一条');

  findButton(document.body, '关闭').click();
  assert.doesNotMatch(bodyText(), /本次调用/);
  resetDrawer();
});

test('抽屉打开时给 #app 加 inert，关闭后摘掉（模态语义）', async () => {
  resetDrawer();
  stubDetail();

  // 真实页面里 #app 是挂载点；测试桩的 document.querySelector 恒为 null，这里补一个
  const app = document.createElement('div');
  app.id = 'app';
  const originalQuery = document.querySelector;
  document.querySelector = (selector) => (selector === '#app' ? app : null);

  try {
    const container = makeContainer();
    await renderRequests(container, { onUnauthorized: () => {} });
    await flush();
    findButton(container, '查看').click();
    await flush();

    assert.equal(app.hasAttribute('inert'), true, '背景必须 inert，否则 Tab 会走到列表里');

    findButton(document.body, '关闭').click();
    assert.equal(app.hasAttribute('inert'), false, '关闭后必须复原');
  } finally {
    document.querySelector = originalQuery;
    resetDrawer();
  }
});

test('老版本服务端没有 source 字段：按「接口」显示，不空着也不报错', async () => {
  resetDrawer();
  stubDefault({
    list: () => ({
      body: JSON.stringify({
        ok: true,
        limit: 30,
        offset: 0,
        total: 1,
        requests: [
          { traceId: 't-old', ts: kBase, outcome: 'ok', durationMs: 100, tools: [] },
        ],
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /接口/);
  assert.doesNotMatch(text, /undefined/);
});

test('底部说明里的两项都可点，且不露出英文变量名', async () => {
  stubDefault();
  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const links = findAll(container, (el) => el.getAttribute('data-setting-link') !== null);
  const paths = links.map((el) => el.getAttribute('data-setting-link'));
  assert.ok(paths.includes('requests.maxRows'), '「请求记录保留条数」要可点');
  assert.ok(paths.includes('requests.context.maxTraces'), '「上下文保留次数」要可点');
  assert.doesNotMatch(textOf(container), /REQUESTS_MAX_ROWS|REQUESTS_CONTEXT_MAX_TRACES/, '页面不应再露出变量名');
});

/* ---------- 两个视图的页签（与调试页同一套 .tabs） ---------- */

/** 按文字找页签 */
function tabOf(root, label) {
  return findElement(
    root,
    (el) => el.getAttribute('role') === 'tab' && textOf(el).trim() === label,
  );
}

/** 某个视图的面板：两个面板都常驻 DOM，只能靠 `data-panel` 区分 */
function panelOf(root, id) {
  return findElement(root, (el) => el.getAttribute('data-panel') === id);
}

test('请求记录与工具调用记录是页签：首屏选中列表，一次只显示一个面板', async () => {
  stubDefault();
  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const listTab = tabOf(container, '请求记录');
  const callsTab = tabOf(container, '工具调用记录');
  assert.ok(listTab && callsTab, '两个视图都要有页签');
  assert.equal(
    listTab.parentNode?.getAttribute?.('role'),
    'tablist',
    '页签容器要带 tablist 语义',
  );
  assert.equal(listTab.getAttribute('aria-selected'), 'true');
  assert.equal(callsTab.getAttribute('aria-selected'), 'false');

  assert.equal(panelOf(container, 'list').hidden, false);
  assert.equal(panelOf(container, 'calls').hidden, true, '同一时刻只显示一个面板');
});

test('切到工具调用记录：面板与页签一起换；切回来数据还在且不重新请求', async () => {
  const calls = stubDefault();
  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  // 先翻一页、换个筛选：这些状态切走再切回都必须还在
  findAll(container, (el) => el.tagName === 'SELECT')[0].value = 'failed';
  findAll(container, (el) => el.tagName === 'SELECT')[0].fire('change');
  await flush();
  const before = calls.length;

  tabOf(container, '工具调用记录').fire('click');
  await flush(2);

  assert.equal(panelOf(container, 'calls').hidden, false);
  assert.equal(panelOf(container, 'list').hidden, true);
  assert.equal(tabOf(container, '工具调用记录').getAttribute('aria-selected'), 'true');
  assert.match(textOf(panelOf(container, 'calls')), /weather/, '调用记录要真的显示');
  assert.match(textOf(panelOf(container, 'calls')), /命中缓存/);

  tabOf(container, '请求记录').fire('click');
  await flush(2);

  assert.equal(panelOf(container, 'list').hidden, false);
  assert.equal(panelOf(container, 'calls').hidden, true);
  assert.match(textOf(panelOf(container, 'list')), /已按结局筛选/, '筛选状态不能因为切页签丢掉');
  assert.equal(calls.length, before, '切页签只翻 hidden，不该重新发请求');
});
