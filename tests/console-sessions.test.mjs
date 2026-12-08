import assert from 'node:assert/strict';
import test from 'node:test';

import { findButton, findAll, installDom, isDrawerRoot, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 会话页（tasks 4.4）。
 *
 * 这一页的价值不在于「把行画出来」，而在于**几种「没有」不被混成一种**：
 *
 * 1. 记忆关着（要去开 `MEMORY_ENABLED`）
 * 2. 存储打不开（要去查目录权限与运行时）
 * 3. 真的还没有会话（多用几次就有）
 * 4. 会话的轮次已被保留窗口清理（410：摘要还在，正文没了）
 * 5. 会话标识本来就不对（404：地址错了）
 *
 * 全压成一句「暂无会话」或「加载失败」，用户就会照着错的那条去办。所以每条断言都盯
 * 着一句能照办的话。
 *
 * 另外两条来自 spec 的硬要求：
 * - 列表按开始时间倒序、每行有轮次与跨度；没有工具调用时要**明说**而不是留空；
 * - 列表与详情独立失败：详情挂了列表仍然可用。
 *
 * 页面在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用 `fixtures/dom-shim.mjs`。
 */

installDom();

const { renderSessions } = await import('../packages/console/dist/test/pages.js');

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

const kBase = 1_700_000_000_000;

/** 两段会话：新的在前（服务端已倒序），一段有工具、一段没有 */
const kList = {
  ok: true,
  scope: 'did-a',
  limit: 20,
  offset: 0,
  total: 2,
  sessions: [
    {
      id: 'c2NvcGU',
      scope: 'did-a',
      start: kBase + 3600_000,
      end: kBase + 3720_000,
      turns: 4,
      failed: 0,
      tools: ['weather'],
    },
    {
      id: 'c2NvcGX',
      scope: 'did-a',
      start: kBase,
      end: kBase + 60_000,
      turns: 2,
      failed: 1,
      tools: [],
    },
  ],
};

/** 默认桩：列表成功，其他路径给空对象 */
function stubList(list = kList) {
  return stubFetch((path) => {
    if (path.includes('/sessions?') || path.endsWith('/sessions')) {
      return { body: JSON.stringify(list) };
    }
    return { body: JSON.stringify({ ok: true }) };
  });
}

test('列表：倒序显示开始时间、轮次、跨度，未使用工具要明说', async () => {
  stubList();

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  // 轮次与跨度：spec 要求每行至少这三项，不能只给一个编号
  assert.match(text, /4 条/);
  assert.match(text, /2 分钟/, '跨度要用人能读的单位');
  // 有工具就显示工具名，没有就必须明说
  assert.match(text, /weather/);
  assert.match(text, /未使用工具/, '留空会被读成「还没加载出来」');

  // 倒序：第一条的时间要晚于第二条（客户端不重排，按服务端顺序渲染）
  const rows = findAll(container, (el) => el.tagName === 'TR');
  // rows[0] 是表头行
  assert.ok(rows.length >= 3);
  assert.match(rows[1].textContent, /4 条/);
  assert.match(rows[2].textContent, /2 条/);
});

test('列表：失败轮次要标注条数', async () => {
  stubList();

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /1 轮失败/);
  assert.match(text, /无失败/, '没有失败也要给一个明确结论');
});

test('列表：真的没有会话才允许说「还没有」', async () => {
  stubList({ ok: true, scope: 'did-a', limit: 20, offset: 0, total: 0, sessions: [] });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /还没有产生任何会话/);
  assert.match(text, /静默间隔/);
});

test('记忆关闭：给开关名，且不显示为空列表', async () => {
  stubList({ ok: true, disabled: true, reason: 'MEMORY_ENABLED=0' });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /记忆未启用/);
  assert.match(text, /MEMORY_ENABLED/, '开关名是唯一可照办的下一步');
  assert.match(text, /对话本身不受影响/);
  assert.doesNotMatch(text, /还没有产生任何会话/);
});

test('存储不可用：说明原因，不显示为「还没有会话」', async () => {
  stubList({
    ok: true,
    disabled: true,
    reason: '记忆库打不开，会话记录不可用（对话本身不受影响）。',
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /会话存储不可用/);
  assert.match(text, /记忆库打不开/);
  assert.doesNotMatch(text, /还没有产生任何会话/);
});

/** 详情在右侧抽屉里打开，断言因此读 `document.body`；容器里始终只有列表 */
function resetDrawer() {
  document.body.replaceChildren();
  document.body.classList.remove('trace-drawer-open');
}

test('详情：抽屉里给出正序轮次 + 真实工具调用，列表留在原位', async () => {
  resetDrawer();
  stubFetch((path) => {
    if (path.includes('/sessions/')) {
      return {
        body: JSON.stringify({
          ok: true,
          session: kList.sessions[0],
          turns: [
            { ts: kBase + 3600_000, role: 'user', text: '今天天气怎么样', failed: false },
            { ts: kBase + 3601_000, role: 'assistant', text: '晴，26 度', failed: false },
          ],
          calls: [
            {
              ts: kBase + 3600_500,
              tool: 'weather',
              trigger: '规则命中',
              ok: true,
              cached: false,
              durationMs: 120,
            },
          ],
        }),
      };
    }
    return { body: JSON.stringify(kList) };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  findButton(container, '查看').click();
  await flush();

  assert.ok(findButton(container, '查看'), '列表要留在原位——详情不再挤在它下面');
  const text = textOf(document.body);
  assert.match(text, /会话详情/);
  assert.match(text, /今天天气怎么样/);
  assert.match(text, /晴，26 度/);
  assert.match(text, /用户/);
  // 工具来自真实记录，列表里已提到 weather，详情要给出结局与耗时
  assert.match(text, /成功/);
  assert.match(text, /120 ms/);
  assert.match(text, /规则命中/);
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('详情：没有工具调用时明说由模型直接作答', async () => {
  resetDrawer();
  stubFetch((path) => {
    if (path.includes('/sessions/')) {
      return {
        body: JSON.stringify({
          ok: true,
          session: kList.sessions[1],
          turns: [{ ts: kBase, role: 'user', text: '你好', failed: false }],
          calls: [],
        }),
      };
    }
    return { body: JSON.stringify(kList) };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();
  // 点第二行的「查看」
  const buttons = findAll(container, (el) => el.tagName === 'BUTTON' && el.textContent === '查看');
  buttons[1].click();
  await flush();

  assert.match(textOf(document.body), /没有工具调用/);
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('详情 410：说内容已被清理，并保留摘要', async () => {
  resetDrawer();
  stubFetch((path) => {
    if (path.includes('/sessions/')) {
      return {
        status: 410,
        body: JSON.stringify({
          ok: false,
          kind: 'evicted',
          error: '这个会话已超出记忆保留范围，轮次内容已被清理。',
        }),
      };
    }
    return { body: JSON.stringify(kList) };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /轮次内容已被清理/);
  // 指向用户能改的那一项，而不是一个笼统的「保留窗口」
  assert.match(text, /历史对话保留/);
  // 摘要要还在：否则用户会以为整段记录都没了
  assert.match(text, /4 条（失败 0 条）/);
  assert.doesNotMatch(text, /读取会话详情失败/);
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('详情 404：说地址不对，与「已清理」分开', async () => {
  resetDrawer();
  stubFetch((path) => {
    if (path.includes('/sessions/')) {
      return {
        status: 404,
        body: JSON.stringify({
          ok: false,
          kind: 'not-found',
          error: '没有这个会话：它可能属于另一个作用域，或轮次已被清理。',
        }),
      };
    }
    return { body: JSON.stringify(kList) };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /没有这个会话/);
  assert.doesNotMatch(text, /轮次内容已被清理/);
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('详情失败不影响列表：列表仍可用，抽屉里给重试', async () => {
  resetDrawer();
  let detailCalls = 0;
  stubFetch((path) => {
    if (path.includes('/sessions/')) {
      detailCalls += 1;
      if (detailCalls === 1) {
        return { status: 500, body: JSON.stringify({ ok: false, error: '内部错误' }) };
      }
      return {
        body: JSON.stringify({
          ok: true,
          session: kList.sessions[0],
          turns: [{ ts: kBase + 3600_000, role: 'user', text: '重试后拿到的轮次', failed: false }],
          calls: [],
        }),
      };
    }
    return { body: JSON.stringify(kList) };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();
  findButton(container, '查看').click();
  await flush();

  const text = textOf(document.body);
  assert.match(text, /读取会话详情失败/);
  assert.match(text, /列表仍然可用/, '分区独立失败：不能让人以为整页坏了');
  // 列表本身还在
  assert.match(textOf(container), /weather/);

  // 重试要能真的重新请求，并且结果写回同一只抽屉
  findButton(document.body, '重试').click();
  await flush();
  assert.match(textOf(document.body), /重试后拿到的轮次/);
  findButton(document.body, '关闭').click();
  await flush();
  resetDrawer();
});

test('连点两行：只留后一只抽屉，关闭不会露出前一只', async () => {
  resetDrawer();
  stubFetch((path) => {
    if (path.includes('/sessions/')) {
      return {
        body: JSON.stringify({
          ok: true,
          session: kList.sessions[0],
          turns: [{ ts: kBase + 3600_000, role: 'user', text: '后一只抽屉', failed: false }],
          calls: [],
        }),
      };
    }
    return { body: JSON.stringify(kList) };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();
  const buttons = findAll(container, (el) => el.tagName === 'BUTTON' && el.textContent === '查看');
  buttons[0].click();
  await flush();
  buttons[1].click();
  await flush();

  const drawers = findAll(document.body, (el) => isDrawerRoot(el));
  assert.equal(drawers.length, 1, '同一时刻只开一只');
  findButton(document.body, '关闭').click();
  await flush();
  assert.equal(findAll(document.body, (el) => isDrawerRoot(el)).length, 0);
  resetDrawer();
});

test('翻页：给下一页入口，到末尾明说已到末尾', async () => {
  const calls = stubFetch((path) => {
    const offset = Number(new URL(path, 'http://x').searchParams.get('offset') ?? 0);
    // 共 45 条：第 1 页（0 起）、第 2 页（20 起）、第 3 页（40 起，只剩 5 条）
    const total = 45;
    const page = Array.from({ length: Math.max(0, Math.min(20, total - offset)) }, (_, i) => ({
      id: `id-${offset + i}`,
      scope: 'did-a',
      start: kBase + (offset + i) * 1000,
      end: kBase + (offset + i) * 1000 + 500,
      turns: 2,
      failed: 0,
      tools: [],
    }));
    return {
      body: JSON.stringify({ ok: true, scope: 'did-a', limit: 20, offset, total, sessions: page }),
    };
  });

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  assert.match(textOf(container), /第 1–20 条，共 45 条/);
  // 第一页没有「上一页」可用
  assert.equal(findButton(container, '上一页').disabled, true);

  findButton(container, '下一页').click();
  await flush();
  assert.match(textOf(container), /第 21–40 条，共 45 条/);
  assert.equal(
    calls.filter((call) => call.path.includes('offset=20')).length,
    1,
    '下一页要带上正确的偏移，否则永远在第一页',
  );

  findButton(container, '下一页').click();
  await flush();
  assert.match(textOf(container), /第 41–45 条，共 45 条/);
  // 末页不能给一个点了没反应的按钮
  assert.match(textOf(container), /已到末尾/);
  assert.equal(findButton(container, '下一页'), undefined);
});

test('401：交给上层的 onUnauthorized', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));

  let called = 0;
  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => (called += 1) });
  await flush();

  assert.equal(called, 1);
});

test('网络层失败：说明请求没发出去，而不是「没有会话」', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  const container = makeContainer();
  await renderSessions(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /读取会话列表失败/);
  assert.match(text, /请求没有发出/);
  assert.doesNotMatch(text, /还没有产生任何会话/);
});
