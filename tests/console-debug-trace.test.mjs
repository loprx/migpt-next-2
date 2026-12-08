import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findButton, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 调试页 → 本次调用的抽屉（tasks 6.1 – 6.3）。
 *
 * 这一页的价值是「问完一句、马上看它到底发了什么」。缺了这一步，用户只能去请求记录页
 * 按时间翻一条，而记录一多就翻不到了。四条硬要求：
 *
 * 1. 成功与失败都给出入口——失败那次恰恰最需要看；
 * 2. 拿不到链路标识时**不渲染**按钮，而不是渲染一个点了没反应的；
 * 3. 点开后是**右侧抽屉**，不跳页、不改 hash：输入框与刚出的结果都还在原位；
 * 4. 抽屉里要能看到实际发给模型的 JSON、模型名、messages、工具调用与输出。
 */

installDom();

const { renderDebug } = await import('../packages/console/dist/test/pages.js');

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), init, body: init.body });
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

async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function submitWith(root, text) {
  const textarea = findAll(root, (el) => el.tagName === 'TEXTAREA')[0];
  assert.ok(textarea, '要有提问输入框');
  textarea.value = text;
  const form = findAll(root, (el) => el.tagName === 'FORM')[0];
  assert.ok(form, '要有提问表单');
  form.fire('submit', { preventDefault() {} });
}

/** 每条用例都从干净的 hash 出发：上一例的跳转不能串进来 */
function resetHash() {
  globalThis.location.hash = '';
}

/** 清掉上一例留下的抽屉（它挂在 body 上，不会随容器一起消失） */
function resetDrawer() {
  document.body.replaceChildren();
  document.body.classList.remove('trace-drawer-open');
}
const bodyText = () => textOf(document.body);

const kInputSegment = {
  seq: 1,
  kind: 'input',
  label: '流式首轮',
  meta: { stage: 'stream-first', model: 'gpt-4o-mini', stream: true, tools: ['weather'] },
  chars: 200,
  truncated: false,
  body: JSON.stringify(
    {
      model: 'gpt-4o-mini',
      messages: [{ role: 'system', content: '你是小爱。' }],
    },
    null,
    2,
  ),
  ts: 1,
};

test('提问成功：记录带 traceId，并渲染「查看本次调用」', async () => {
  resetHash();
  resetDrawer();
  stubFetch((path) => {
    if (path.endsWith('/api/ask')) {
      return {
        body: JSON.stringify({
          ok: true,
          question: '今天几号',
          answer: '12 月 6 日',
          spoke: false,
          traceId: 't-ok-1',
        }),
      };
    }
    return { body: '{}' };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();
  submitWith(container, '今天几号');
  await flush();

  const text = textOf(container);
  assert.match(text, /查看本次调用/);
  assert.match(text, /t-ok-1/, '标识要显示出来，方便对照日志');
});

test('点「查看本次调用」打开侧边抽屉，不跳页、不改 hash', async () => {
  resetHash();
  resetDrawer();
  const calls = stubFetch((path) => {
    if (path.includes('/requests/t-ok-2') && path.endsWith('/context')) {
      return {
        body: JSON.stringify({
          ok: true,
          kind: 'ok',
          traceId: 't-ok-2',
          segments: [kInputSegment],
        }),
      };
    }
    if (path.endsWith('/api/ask')) {
      return {
        body: JSON.stringify({ ok: true, question: 'q', answer: 'a', spoke: false, traceId: 't-ok-2' }),
      };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();
  submitWith(container, 'q');
  await flush();

  findButton(container, '查看本次调用').click();
  await flush();

  assert.equal(globalThis.location.hash, '', '抽屉不该跳页');
  assert.ok(
    calls.some((call) => call.path.endsWith('/requests/t-ok-2/context')),
    '抽屉里要真的拉这一次的上下文',
  );
  const text = bodyText();
  assert.match(text, /本次调用/);
  assert.match(text, /t-ok-2/);
  assert.match(text, /gpt-4o-mini/, '用的是哪个模型');
  assert.match(text, /实际发给模型的 JSON/);
  assert.match(text, /你是小爱。/, '逐字提示词');
  resetDrawer();
});

test('提问失败：错误响应里的 traceId 同样渲染入口（失败最需要看）', async () => {
  resetHash();
  resetDrawer();
  stubFetch((path) => {
    if (path.endsWith('/api/ask')) {
      return {
        status: 502,
        body: JSON.stringify({
          ok: false,
          error: '模型没有返回内容',
          question: '今天几号',
          traceId: 't-fail-1',
        }),
      };
    }
    return { body: '{}' };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();
  submitWith(container, '今天几号');
  await flush();

  const text = textOf(container);
  assert.match(text, /失败原因/);
  assert.match(text, /查看本次调用/);
  assert.match(text, /t-fail-1/);
});

test('没有 traceId（老版本服务端）：不渲染入口按钮', async () => {
  resetHash();
  resetDrawer();
  stubFetch((path) => {
    if (path.endsWith('/api/ask')) {
      return {
        body: JSON.stringify({ ok: true, question: 'q', answer: 'a', spoke: false }),
      };
    }
    return { body: '{}' };
  });

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();
  // 记录是模块级的，前面的用例已经留下带标识的条目：只断言**这一条**没有入口
  const before = findAll(
    container,
    (el) => el.tagName === 'BUTTON' && el.textContent.includes('查看本次调用'),
  ).length;
  submitWith(container, 'q');
  await flush();
  const after = findAll(
    container,
    (el) => el.tagName === 'BUTTON' && el.textContent.includes('查看本次调用'),
  ).length;

  assert.equal(after, before, '点了没反应的按钮比没有更糟');
  assert.equal(globalThis.location.hash, '');
});

test('旧文案「调用链属于后续变更」已删除，改为说明抽屉里能看到什么', async () => {
  resetHash();
  resetDrawer();
  stubFetch(() => ({ body: '{}' }));

  const container = makeContainer();
  await renderDebug(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.doesNotMatch(text, /后续变更/, '功能已上线，这句话现在是错的');
  assert.match(text, /本次调用/);
  assert.match(text, /实际发给模型的 JSON/, '要说清点开能看到什么');
  assert.match(text, /工具调用/, '工具入参与结果也要点到');
});
