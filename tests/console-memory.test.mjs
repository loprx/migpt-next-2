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
 * 记忆页。
 *
 * 这一页的价值全在**区分三种「没有内容」**上，所以测试的重点不是「表格画出来了」，
 * 而是：
 *
 * 1. 关了（`disabled: true` + `reason`）必须说「已关闭 + 开关名」，**不能**显示 0 条；
 * 2. 某一层没开（`layers.facts === false`）同样要给出它自己的开关名；
 * 3. 真开着但为空，才允许说「0 条（还没有内容）」。
 *
 * 另外三处必须断言的后果：删除是**不可撤销**的（要二次确认、409 不能当成已删除）、
 * 清除的两档范围靠 `keepTurns` 区分、以及空输入不发出注定 400 的请求。
 *
 * 页面在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用 `fixtures/dom-shim.mjs`。
 * 断言只读文本与属性——页面本来也不靠样式表达语义。
 */

installDom();

const { renderMemory } = await import('../packages/console/dist/test/pages.js');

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

/** 按可见文字**精确**找按钮：页面上同时有「删除」与「确认删除」 */
function button(root, label) {
  return findElement(root, (el) => el.tagName === 'BUTTON' && el.textContent === label);
}

/**
 * 走一次片段预览。
 *
 * 必须在每次预览前**重新查找**输入框：预览状态一变就整块重绘，上一次拿到的
 * input/button 已经不在树上了（旧按钮的闭包还指向旧输入框，点它读到的永远是最初的值）。
 */
async function preview(root, textValue) {
  const [input] = findByTag(root, 'input');
  assert.ok(input, '要有输入框');
  input.value = textValue;
  button(root, '预览').click();
  await flush();
}

const statsBody = (over = {}) =>
  JSON.stringify({
    ok: true,
    turns: 12,
    episodes: 2,
    facts: 1,
    negatives: 1,
    distill: { enabled: true, usedToday: 3, dailyBudget: 20 },
    dir: '/data/memory',
    // 「重启后接回的静默窗口」由服务端下发（`memory.ttlSeconds`），页面不写死
    ttlSeconds: 600,
    ...over,
  });

const factsBody = (over = {}) =>
  JSON.stringify({
    ok: true,
    count: 1,
    facts: [
      {
        key: 'pet.cat.name',
        value: '豆豆',
        confidence: 0.9,
        firstSeen: 1700000000000,
        lastSeen: 1700000100000,
        history: [{ value: '咪咪', at: 1699999999000 }],
      },
    ],
    negatives: [{ key: 'pet.cat.name', value: '咪咪', at: 1700000200000 }],
    ...over,
  });

const emptyFactsBody = JSON.stringify({ ok: true, count: 0, facts: [], negatives: [] });

/** 常规启动：统计与事实都成功 */
function stubHealthy(stats = statsBody(), facts = factsBody()) {
  return stubFetch((path) => {
    if (path.endsWith('/memory/stats')) return { body: stats };
    if (path.endsWith('/memory/facts')) return { body: facts };
    return { body: JSON.stringify({ ok: true }) };
  });
}

/* ---------- 三类「没有内容」必须分得开 ---------- */

test('记忆关闭：说已关闭并给开关名，绝不显示 0 条', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, disabled: true, reason: 'MEMORY_ENABLED=0' }),
  }));

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /记忆已被关闭/, '要说清是哪一种不可用');
  assert.match(text, /MEMORY_ENABLED/, '开关名是唯一可照办的下一步');
  assert.match(text, /其余功能不受影响/, '关闭记忆不影响对话，这一句不能省');
  // 关键：关闭时后端不返回条数，页面若画成 0 条，用户会去翻库找一个并不存在的 bug
  assert.doesNotMatch(text, /0 条/, `关闭态不该出现「0 条」：${text}`);
});

test('存储不可用：与「关闭」用不同文案', async () => {
  stubFetch(() => ({
    body: JSON.stringify({ ok: true, disabled: true, reason: 'memory.db 无法打开：EACCES' }),
  }));

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /记忆存储不可用/);
  assert.match(text, /EACCES/, '服务端给的原因要原样带出来');
  assert.match(text, /不会带上任何记忆/, '要说清当下的实际后果');
});

test('某层未启用：给该层自己的开关项名（可点），不显示 0 条', async () => {
  stubHealthy(
    statsBody({ episodes: 0, facts: 0, layers: { turns: true, episode: false, facts: false } }),
    emptyFactsBody,
  );

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /未启用（情节检索）/);
  assert.match(text, /未启用（长期事实）/);
  assert.doesNotMatch(text, /MEMORY_EPISODE_ENABLED|MEMORY_FACTS_ENABLED/, '不要露变量名');
  const links = findAll(container, (el) => el.getAttribute('data-setting-link') !== null);
  const paths = links.map((el) => el.getAttribute('data-setting-link'));
  assert.ok(paths.includes('memory.episode.enabled'), '「情节检索」要可点，落到设置页那一项');
  assert.ok(paths.includes('memory.facts.enabled'), '「长期事实」要可点');
  // 工作记忆是开着的，且确实有内容：它照常显示条数
  assert.match(text, /12 条/);
  // 情节为 0 是因为没开，不能落成「0 条（还没有内容）」
  assert.doesNotMatch(text, /情节[^]{0,40}0 条（还没有内容）/, text);
});

test('开着但为空：才允许说「0 条（还没有内容）」', async () => {
  stubHealthy(
    statsBody({ turns: 0, episodes: 0, facts: 0, negatives: 0, layers: { turns: true, episode: true, facts: true } }),
    emptyFactsBody,
  );

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /0 条（还没有内容）/);
  assert.match(text, /还没有抽取到任何事实/);
});

/* ---------- 四类内容各自成区 ---------- */

test('四类内容各自成区，不合并成一个「记忆条数」', async () => {
  stubHealthy();

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  for (const label of ['工作记忆', '情节', '长期事实', '否定样本']) {
    assert.ok(text.includes(label), `缺少「${label}」分区：${text}`);
  }
  // 保留语义各不相同，每类都要说明自己的那一句
  assert.match(text, /静默窗口/, '工作记忆要说明「重启只接回一小段」的语义');
  // 窗口来自服务端 `ttlSeconds`，不是写死的「默认 10 分钟」：600 秒要显示成「10 分钟」
  assert.match(text, /静默窗口（10 分钟）/, '窗口数字要跟随服务端下发的 ttlSeconds');
  assert.match(text, /历史对话保留/, '情节要说明保留期跟随统一设置');
  assert.match(text, /不过期/, '事实要说明自己不过期');
});

test('事实行显示键、值、可信度、最近确认与旧值数量', async () => {
  stubHealthy();

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /pet\.cat\.name/);
  assert.match(text, /豆豆/);
  assert.match(text, /90%/, '可信度按百分比显示，0.6 与 0.9 的差别要看得出来');
  assert.match(text, /1 条/, '旧值数量要显式给出来');
  assert.match(text, /咪咪/, '旧值本身也要看得到，否则「以前记成什么」无从判断');
});

/* ---------- 删除：二次确认 + 409 不是已删除 ---------- */

test('删除：先确认，确认后才发 DELETE，且带 key 与 value', async () => {
  const calls = stubHealthy();
  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  button(container, '删除').click();
  await flush(2);
  // 点「删除」还不该发请求：删错了它就记错事了
  assert.equal(
    calls.filter((call) => call.init.method === 'DELETE').length,
    0,
    '确认前不得发出删除请求',
  );
  assert.match(textOf(container), /删除后这个值会被记为否定样本/, '要说明后果');

  button(container, '确认删除').click();
  await flush();

  const del = calls.find((call) => call.init.method === 'DELETE');
  assert.ok(del, '确认后必须发出 DELETE');
  const url = del.path;
  const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
  assert.equal(query.get('key'), 'pet.cat.name');
  assert.equal(query.get('value'), '豆豆', '不带 value 时服务端只能按 key 删，会删错值');
});

test('删除：409（值已变化）显示服务端原因并刷新当前值，不当成已删除', async () => {
  let deleteAttempts = 0;
  stubFetch((path, init) => {
    if (path.endsWith('/memory/stats')) return { body: statsBody() };
    if (path.endsWith('/memory/facts')) {
      // 删除后重新拉取：服务端说当前值已经是「豆豆」了
      return { body: factsBody() };
    }
    if (init.method === 'DELETE') {
      deleteAttempts += 1;
      return {
        status: 409,
        body: JSON.stringify({ ok: false, error: '键对上了但值不匹配，未删除（当前值：豆豆）' }),
      };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  button(container, '删除').click();
  await flush(2);
  button(container, '确认删除').click();
  await flush();

  const text = textOf(container);
  assert.equal(deleteAttempts, 1);
  assert.match(text, /删除失败/);
  assert.match(text, /当前值：豆豆/, '服务端给了当前值，要原样带给用户');
  // 这条事实仍在列表里：它没有被删掉
  assert.match(text, /pet\.cat\.name/);
});

test('删除失败：列表回到原状并给出可读原因', async () => {
  const calls = stubFetch((path, init) => {
    if (path.endsWith('/memory/stats')) return { body: statsBody() };
    if (path.endsWith('/memory/facts')) return { body: factsBody() };
    if (init.method === 'DELETE') {
      return { status: 500, body: JSON.stringify({ ok: false, error: '写入否定样本失败' }) };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  button(container, '删除').click();
  await flush(2);
  button(container, '确认删除').click();
  await flush();

  const text = textOf(container);
  assert.match(text, /删除失败/);
  assert.match(text, /写入否定样本失败/);
  assert.match(text, /pet\.cat\.name/, '失败后这条事实不能被从列表里抹掉');
  assert.ok(calls.some((call) => call.init.method === 'DELETE'));
});

/* ---------- 片段预览 ---------- */

test('预览：没输入就点，不发请求并说明原因', async () => {
  const calls = stubHealthy();
  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const [input] = findByTag(container, 'input');
  assert.ok(input, '要有输入框');
  input.value = '   ';

  button(container, '预览').click();
  await flush(4);

  assert.equal(
    calls.filter((call) => call.path.includes('/memory/fragment')).length,
    0,
    '空查询服务端会 400，一条注定失败的请求不该发',
  );
  assert.match(textOf(container), /请先输入一句话再预览/);
});

test('预览：显示片段原文与字符数；片段为空时说明原因而不是「加载失败」', async () => {
  let mode = 'hit';
  stubFetch((path) => {
    if (path.endsWith('/memory/stats')) return { body: statsBody() };
    if (path.endsWith('/memory/facts')) return { body: factsBody() };
    if (path.includes('/memory/fragment')) {
      return {
        body:
          mode === 'hit'
            ? JSON.stringify({ ok: true, query: '我家猫叫什么', chars: 18, fragment: '【记忆】猫叫豆豆' })
            : JSON.stringify({ ok: true, query: '今天天气', chars: 0, fragment: '' }),
      };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  await preview(container, '我家猫叫什么');

  let text = textOf(container);
  assert.match(text, /【记忆】猫叫豆豆/, '片段原文要看得见');
  assert.match(text, /18 字/);

  mode = 'empty';
  await preview(container, '今天天气');

  text = textOf(container);
  assert.match(text, /不会带上任何记忆/);
  assert.match(text, /常见原因/, '空片段要给原因，不能显示成失败');
  assert.doesNotMatch(text, /预览失败/);
});

/* ---------- 清除：两档范围靠 keepTurns 区分 ---------- */

test('清除全部：keepTurns=false，且用响应里的实况条数刷新', async () => {
  const calls = stubFetch((path, init) => {
    if (path.endsWith('/memory/stats')) return { body: statsBody() };
    if (path.endsWith('/memory/facts')) return { body: factsBody() };
    if (path.endsWith('/memory/clear')) {
      // 清除后：工作记忆也被清掉
      return {
        body: JSON.stringify({ ok: true, keepTurns: false, turns: 0, episodes: 0, facts: 0, negatives: 1 }),
      };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  button(container, '清除全部').click();
  await flush(2);
  assert.match(textOf(container), /无法撤销/, '清除不可撤销，确认区要说清');
  button(container, '确认清除').click();
  await flush();

  const clear = calls.find((call) => call.path.endsWith('/memory/clear'));
  assert.ok(clear, '确认后必须发出清除请求');
  assert.deepEqual(JSON.parse(clear.init.body), { keepTurns: false });
  // 页面直接采用响应里的实况，而不是自己减一减
  assert.match(textOf(container), /0 条（还没有内容）/);
});

test('清除摘要与事实：keepTurns=true，工作记忆条数保持不变', async () => {
  const calls = stubFetch((path) => {
    if (path.endsWith('/memory/stats')) return { body: statsBody() };
    if (path.endsWith('/memory/facts')) return { body: factsBody() };
    if (path.endsWith('/memory/clear')) {
      return { body: JSON.stringify({ ok: true, keepTurns: true, turns: 12, episodes: 0, facts: 0, negatives: 1 }) };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  button(container, '清除摘要与事实').click();
  await flush(2);
  button(container, '确认清除').click();
  await flush();

  const clear = calls.find((call) => call.path.endsWith('/memory/clear'));
  assert.deepEqual(JSON.parse(clear.init.body), { keepTurns: true });
  assert.match(textOf(container), /12 条/, '这一档不动工作记忆，条数必须还是 12');
});

test('清除：取消不发请求，条数不变', async () => {
  const calls = stubHealthy();
  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  button(container, '清除全部').click();
  await flush(2);
  button(container, '取消').click();
  await flush(4);

  assert.equal(
    calls.filter((call) => call.path.endsWith('/memory/clear')).length,
    0,
    '取消不得发出清除请求',
  );
  assert.match(textOf(container), /12 条/);
  // 确认区关掉后不该继续占着位置
  assert.equal(button(container, '确认清除'), undefined);
});

/* ---------- 分区独立失败 ---------- */

test('事实接口失败：只有事实区报错，统计照常显示', async () => {
  stubFetch((path) => {
    if (path.endsWith('/memory/stats')) return { body: statsBody() };
    if (path.endsWith('/memory/facts')) {
      return { status: 500, body: JSON.stringify({ ok: false, error: 'facts 表读失败' }) };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /读取长期事实失败/);
  assert.match(text, /facts 表读失败/);
  assert.match(text, /12 条/, '统计区不该被事实区的失败带走');
});

test('401：交给上层的 onUnauthorized，页面不再自行处理', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));

  let called = 0;
  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => (called += 1) });

  assert.equal(called, 1, '401 必须上抛：散在页面里处理迟早有一页会漏');
});

test('网络层失败：说明请求没发出去，而不是「没有记忆」', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  const container = makeContainer();
  await renderMemory(container, { onUnauthorized: () => {} });

  const text = textOf(container);
  assert.match(text, /读取记忆统计失败/);
  assert.match(text, /请求没有发出/);
  assert.match(text, /刷新/, '要给下一步：怎么重试');
});
