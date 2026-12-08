import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findButton, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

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
 * 页面在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用 `fixtures/dom-shim.mjs`。
 */

installDom();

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
    },
    {
      traceId: 't-bbbb',
      ts: kBase + 1000,
      outcome: 'failed',
      durationMs: 1700,
      tools: [],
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
  assert.match(text, /REQUESTS_RECORDS_ENABLED/, '开关名是唯一可照办的下一步');
  assert.match(text, /requests\.records\.enabled/, '页面里也要能照抄配置项');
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

/* ---------- 详情 ---------- */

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

test('详情：按固定顺序列出环节，工具环节带名称与缓存', async () => {
  stubDefault({ detail: () => ({ body: JSON.stringify(kDetail) }) });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  findButton(container, '查看').click();
  await flush();

  const text = textOf(container);
  assert.match(text, /链路分段（按发生顺序）/);
  assert.match(text, /收到请求/);
  assert.match(text, /规则判定/);
  assert.match(text, /weather（命中缓存）/);
  assert.match(text, /模型作答/);

  // 顺序断言只看详情卡片内部：整页文本里有「用了哪个工具」「工具调用记录」这些同名片段
  const detailCard = findAll(
    container,
    (el) => el.tagName === 'SECTION' && el.textContent.includes('链路分段（按发生顺序）'),
  )[0];
  assert.ok(detailCard, '详情卡片要能定位到');

  // 顺序：收到 → 规则 → 工具 → 模型 → 播报
  const detailText = textOf(detailCard);
  const order = ['收到请求', '规则判定', '工具调用', '模型作答', '播报'].map((label) =>
    detailText.indexOf(label),
  );
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    '环节要按发生顺序排，不能按记录顺序',
  );
});

test('详情：没有经过的环节标注未发生，而不是留空', async () => {
  stubDefault({ detail: () => ({ body: JSON.stringify(kDetail) }) });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = textOf(container);
  // kDetail 里没有 speak 这一段
  assert.match(text, /未发生/);
  assert.match(text, /这一次没有经过这个环节/);
});

test('详情 410：说详情已被清理，并保留列表里的摘要', async () => {
  stubDefault({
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

  const text = textOf(container);
  assert.match(text, /详情已被清理/);
  assert.match(text, /REQUESTS_MAX_ROWS/, '要给出能调大的上限项');
  assert.match(text, /t-aaaa/, '摘要来自列表，必须继续显示');
  assert.match(text, /412 ms/);
  assert.doesNotMatch(text, /读取链路详情失败/);
});

test('详情 404：说没有这条链路，与「已被清理」分开', async () => {
  stubDefault({
    detail: () => ({
      status: 404,
      body: JSON.stringify({
        ok: false,
        kind: 'not-found',
        error: '没有这个链路标识：它可能属于另一个进程，或格式不对。',
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = textOf(container);
  assert.match(text, /没有这条链路的记录/);
  assert.match(text, /没有这个链路标识/);
  assert.doesNotMatch(text, /详情已被清理/);
});

test('详情：存储中途不可用时说存储不可用，不说已被清理', async () => {
  stubDefault({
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

  const text = textOf(container);
  assert.match(text, /存储当前不可用/);
  assert.match(text, /记忆库打不开/);
  assert.doesNotMatch(text, /详情已被清理/, '去调保留上限解决不了存储故障');
  assert.match(text, /t-aaaa/, '摘要仍在列表里，继续显示');
});

test('详情失败不影响列表：列表仍可用并可重试', async () => {
  let detailCalls = 0;
  stubDefault({
    detail: () => {
      detailCalls += 1;
      if (detailCalls === 1) {
        return { status: 500, body: JSON.stringify({ ok: false, error: '内部错误' }) };
      }
      return { body: JSON.stringify(kDetail) };
    },
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  assert.match(textOf(container), /读取链路详情失败/);
  assert.match(textOf(container), /列表仍然可用/);
  assert.match(textOf(container), /weather/, '列表本身还在');

  findButton(container, '重试').click();
  await flush();
  assert.match(textOf(container), /链路分段（按发生顺序）/);
});

/* ---------- 工具调用视图 ---------- */

test('工具调用视图：列出时间、工具名、触发方式、耗时、结局与缓存', async () => {
  stubDefault();

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /工具调用记录/);
  assert.match(text, /weather/);
  assert.match(text, /规则命中/, '要标明是规则命中还是模型选择');
  assert.match(text, /120 ms/);
  assert.match(text, /命中缓存/, '缓存不是一次新请求，要标出来');
  assert.match(text, /成功/);
});

test('工具调用视图关闭：说明记录功能已关闭，与「没人调用过」分开', async () => {
  stubDefault({
    calls: () => ({
      body: JSON.stringify({
        ok: true,
        disabled: true,
        reason: 'TOOLS_RECORDS_ENABLED=0',
      }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /工具调用记录已关闭/);
  assert.match(text, /TOOLS_RECORDS_ENABLED/, '给开关名，否则不知道去哪开');
  assert.match(text, /tools\.records\.enabled/);
  assert.doesNotMatch(text, /还没有调用记录/);
});

test('工具调用视图为空：真的没有调用才说「还没有调用记录」', async () => {
  stubDefault({
    calls: () => ({
      body: JSON.stringify({ ok: true, limit: 50, offset: 0, total: 0, calls: [] }),
    }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /还没有调用记录/);
  assert.doesNotMatch(text, /工具调用记录已关闭/);
});

test('工具调用视图失败只影响自己：列表照常显示', async () => {
  stubDefault({
    calls: () => ({ status: 500, body: JSON.stringify({ ok: false, error: '内部错误' }) }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /读取工具调用记录失败/);
  assert.match(text, /weather/, '列表不该跟着消失');
  assert.match(text, /412 ms/);
});

/* ---------- 其它 ---------- */

test('列表接口失败：只影响列表，工具调用照常显示', async () => {
  stubDefault({
    list: () => ({ status: 500, body: JSON.stringify({ ok: false, error: '内部错误' }) }),
  });

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /读取请求记录失败/);
  assert.match(text, /规则命中/, '工具调用区域独立加载');
  assert.doesNotMatch(text, /还没有产生任何请求/);
});

test('网络层失败：说明请求没发出去，而不是「没有请求」', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /读取请求记录失败/);
  assert.match(text, /请求没有发出/);
  assert.doesNotMatch(text, /还没有产生任何请求/);
});

test('401：交给上层的 onUnauthorized', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));

  let called = 0;
  const container = makeContainer();
  await renderRequests(container, { onUnauthorized: () => (called += 1) });
  await flush();

  assert.ok(called >= 1, '两个区域各自撞上 401 都要交出去');
});
