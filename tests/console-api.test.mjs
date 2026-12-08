import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ApiError,
  UnauthorizedError,
  ask,
  clearMemory,
  clearRequestContexts,
  deleteMemoryFact,
  deleteRequestContext,
  fetchAuthSession,
  fetchRequestContext,
  fetchSettings,
  fetchHealth,
  fetchMemoryFacts,
  fetchModels,
  fetchMemoryStats,
  fetchToolCalls,
  fetchTools,
  login,
  logout,
  previewMemoryFragment,
  resetTools,
  saveTools,
} from '../packages/console/dist/test/api.js';
/**
 * 控制台接口访问层。
 *
 * 这一层承担两件容易被低估的事，所以值得单独覆盖：
 *
 * 1. **把 401 变成可识别的类型**。页面靠它决定「清凭据 + 回登录页」还是「在本页显示
 *    失败」。如果 401 只是又一个普通错误，用户会在凭据失效后卡在一个空页面上。
 * 2. **保住服务端的具体说明**。这个服务的错误也是 JSON（`{ok:false,error}`），若
 *    只报「请求失败」，排障就无从下手；非 JSON（反向代理的 HTML 错误页）时也不能
 *    假装解析成功。
 *
 * 测试直接打桩 `globalThis.fetch`：被测的是「怎么解释响应」，不是网络本身。
 */

/** 把一次响应替换成给定的状态码与响应体 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init) => {
    calls.push({ path, init });
    const { status, body, contentType = 'application/json' } = await handler(path, init);
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      headers: { get: () => contentType },
    };
  };
  return calls;
}

test('200：解析 JSON 并把数据原样返回', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, configured: false, missingEnv: ['OPENAI_API_KEY'] }),
  }));

  const health = await fetchHealth();

  assert.equal(health.configured, false);
  assert.deepEqual(health.missingEnv, ['OPENAI_API_KEY']);
  // 接口统一挂在 `/api` 下：断言写完整地址，前缀漏拼时必须在这里失败
  assert.equal(calls[0].path, '/api/health');
  // /api/health 免鉴权，绝不能带凭据（带了也不会错，但语义上不该有）
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('401：抛 UnauthorizedError，并保留服务端说明', async () => {
  stubFetch(() => ({
    status: 401,
    body: JSON.stringify({ ok: false, error: '未授权：请先登录控制台，或提供 Authorization: Bearer <API_TOKEN> / 登录 Cookie' }),
  }));

  // 用 fetchSettings 而不是 /health：后者免鉴权，401 只可能出现在受保护接口上
  await assert.rejects(fetchSettings, (error) => {
    assert.ok(error instanceof UnauthorizedError);
    assert.ok(error.message.includes('未授权'), `实际消息：${error.message}`);
    return true;
  });
});

test('非 JSON 响应：不假装解析成功，状态码仍如实上报', async () => {
  stubFetch(() => ({
    status: 502,
    body: '<html><body>Bad Gateway</body></html>',
    contentType: 'text/html',
  }));

  await assert.rejects(fetchSettings, (error) => {
    // 502 不是 401，不能误判成「凭据失效」把人踢回登录页
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 502);
    assert.equal(error instanceof UnauthorizedError, false);
    return true;
  });
});

test('非 JSON 但 200：返回原文而不是抛错', async () => {
  stubFetch(() => ({ status: 200, body: 'plain text', contentType: 'text/plain' }));

  const data = await fetchSettings();
  assert.equal(data.raw, 'plain text');
});

test('网络层失败：status 0，与 HTTP 错误分开表达', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  await assert.rejects(fetchHealth, (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 0);
    assert.ok(error.message.includes('请求未能发出'));
    return true;
  });
});

test('ask：speak 显式传出，关闭时不依赖服务端默认值', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, question: '你好', answer: '你好呀', spoke: false }),
  }));

  const result = await ask('你好', false);

  assert.equal(result.answer, '你好呀');
  const body = JSON.parse(calls[0].init.body);
  // 关键：字段必须真的在请求体里。若省略，服务端 `body.speak !== false` 会当成 true，
  // 界面显示「未朗读」而音箱真的响了——开关就成了摆设。
  assert.equal(body.speak, false);
  assert.equal(body.text, '你好');
});

test('请求不再携带 Authorization：凭据由同源 Cookie 自动带上', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, groups: [], fields: [] }),
  }));

  await fetchSettings();

  assert.equal(calls[0].init.headers.Authorization, undefined, '页面里没有凭据，也就不该发头');
  // 同源 Cookie 只有显式声明 credentials 才会被带上
  assert.equal(calls[0].init.credentials, 'same-origin');
});

/* ---------- /auth/*：登录状态与 Cookie ---------- */

/** `/auth/session`：一次请求分清「没开鉴权 / 已登录 / 未登录」 */
test('fetchAuthSession：解析服务端给出的登录状态', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, enabled: true, authenticated: true, days: 7 }),
  }));

  const session = await fetchAuthSession();

  assert.equal(session.enabled, true);
  assert.equal(session.authenticated, true);
  assert.equal(session.days, 7);
  assert.equal(calls[0].path, '/api/auth/session');
  assert.equal(calls[0].init.method ?? 'GET', 'GET');
});

test('fetchAuthSession：服务端没开鉴权时 enabled=false 且 authenticated=false', async () => {
  // 服务端现在对未设置的实例一律拒绝（只有「写密码」一发被豁免），所以
  // 「没密码」必须同时意味着「没登录」——页面据此转首次设置页，而不是直接进控制台。
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, enabled: false, authenticated: false }),
  }));

  const session = await fetchAuthSession();
  assert.equal(session.enabled, false, '页面据此转首次设置页而不是登录页');
  assert.equal(session.authenticated, false, '未设置密码的实例没有已登录状态');
});

test('login：把候选凭据 POST 给 /auth/login，成功后由服务端种 Cookie', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, enabled: true, days: 7 }),
  }));

  const result = await login('  real-token  ');

  assert.equal(result.enabled, true);
  assert.equal(calls[0].path, '/api/auth/login');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { token: '  real-token  ' });
  // 不比对本地的凭据对象：Cookie 的写与读都在服务端
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('login：401 翻成 UnauthorizedError，调用方据此显示「凭据无效」', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));

  await assert.rejects(
    () => login('wrong'),
    (error) => error instanceof UnauthorizedError,
  );
});

test('login：服务端没开鉴权时不种 Cookie，返回 authDisabled', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, authDisabled: true, enabled: false }),
  }));

  const result = await login('anything');
  assert.equal(result.authDisabled, true, '任何输入都能「成功」，不能据此放行');
  assert.equal(calls.length, 1);
});

test('logout：POST /auth/logout，请服务端清 Cookie', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  await logout();

  assert.equal(calls[0].path, '/api/auth/logout');
  assert.equal(calls[0].init.method, 'POST');
});

/* ---------- /tools（tasks 6.1） ---------- */

/**
 * 工具页的四个接口。
 *
 * 它们比其它接口多一层负担：页面要靠响应里的字段**决定能不能改**（`hotReload`）、
 * 靠 `content` 预填编辑抽屉、靠 `disabled` 区分「没记录」与「记录关着」。所以这里
 * 除了常规的解析/401/非 JSON，还专门断言查询参数真的进了 URL、请求体形状正确。
 */

test('fetchTools：解析清单状态与 content', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({
      ok: true,
      source: 'runtime',
      path: '/data/tools.yaml',
      hotReload: true,
      reloads: 2,
      content: 'tools:\n  - web_search\n',
      tools: [
        { name: 'web_search', source: 'builtin', order: 1, available: false, reason: '已关闭（openWebSearch=false）' },
      ],
      records: { enabled: true, maxRows: 5000 },
    }),
  }));

  const data = await fetchTools();

  assert.equal(calls[0].path, '/api/tools', 'GET /api/tools，不带多余参数');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(data.hotReload, true);
  assert.equal(data.content, 'tools:\n  - web_search\n', '编辑抽屉要靠它预填');
  assert.equal(data.tools.length, 1);
  assert.equal(data.tools[0].available, false);
  assert.match(data.tools[0].reason, /已关闭/, '不可用必须带原因');
  assert.deepEqual(data.records, { enabled: true, maxRows: 5000 });
});

test('saveTools：整份 content 与 ops 两种提交都走 POST /api/tools', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  await saveTools({ content: 'tools: []\n', reason: 'console' });
  assert.equal(calls[0].path, '/api/tools');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { content: 'tools: []\n', reason: 'console' });

  await saveTools({ ops: [{ op: 'move', name: 'web_search', to: 1 }] });
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    ops: [{ op: 'move', name: 'web_search', to: 1 }],
  });
});

test('saveTools：校验失败原样带出服务端原因（400）', async () => {
  stubFetch(() => ({
    status: 400,
    body: JSON.stringify({
      ok: false,
      error: 'tools 第 2 项 登记了未实现的工具「search_nowhere」',
    }),
  }));

  await assert.rejects(
    () => saveTools({ content: 'tools:\n  - search_nowhere\n' }),
    (error) => {
      assert.ok(error instanceof ApiError, '非 2xx 必须抛 ApiError');
      assert.equal(error.status, 400);
      assert.match(error.message, /第 2 项/, '条目序位是照着改的关键线索');
      return true;
    },
  );
});

test('resetTools：DELETE /api/tools', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true, source: 'runtime' }) }));

  await resetTools();
  assert.equal(calls[0].path, '/api/tools');
  assert.equal(calls[0].init.method, 'DELETE');
});

test('fetchToolCalls：查询参数拼进 URL，省略时不带问号', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, limit: 50, offset: 0, total: 0, calls: [] }),
  }));

  await fetchToolCalls();
  assert.equal(calls[0].path, '/api/tools/calls', '没有参数时不该出现裸问号');

  await fetchToolCalls({ tool: 'search_weather', limit: 20, offset: 40 });
  const url = String(calls[1].path);
  assert.ok(url.startsWith('/api/tools/calls?'), url);
  const query = new URLSearchParams(url.slice('/api/tools/calls?'.length));
  assert.equal(query.get('tool'), 'search_weather');
  assert.equal(query.get('limit'), '20');
  assert.equal(query.get('offset'), '40');
});

test('fetchToolCalls：记录关闭时返回 disabled 与原因，不是空列表', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, disabled: true, reason: 'TOOLS_RECORDS_ENABLED=0' }),
  }));

  const page = await fetchToolCalls();
  assert.equal(page.disabled, true);
  assert.match(page.reason, /TOOLS_RECORDS_ENABLED=0/, '界面要能照着这一句去改配置');
});

test('工具接口：401 抛 UnauthorizedError，非 JSON 抛 ApiError', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));
  await assert.rejects(() => fetchTools(), (error) => error instanceof UnauthorizedError);

  stubFetch(() => ({ status: 502, body: '<html>Bad Gateway</html>', contentType: 'text/html' }));
  await assert.rejects(
    () => fetchTools(),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      assert.match(error.message, /502/, '非 JSON 也要报状态码，不能假装解析成功');
      return true;
    },
  );
});

/* ---------- /memory（tasks 2.1） ---------- */

/**
 * 记忆页的五个接口。
 *
 * 这一层的难点全在**「不可用」的三种含义**上，它们各自对应不同的下一步：
 * 开关关了（`MEMORY_ENABLED=0`）、存储打不开（目录不可写）、以及「确实还没有记忆」。
 * 后端用 `disabled: true` + `reason` 表达前两种，页面据此分色分文案；若这一层
 * 把它们压成一个空对象，页面就再也分不出「没聊过」和「没开着」。
 *
 * 另外两处必须断言：删除时 `value` 真的进了查询串（否则服务端只能按 key 删，
 * 用户否定的具体旧值就保不住），以及 409（值不匹配）**不是** 401。
 */

test('fetchMemoryStats：解析四类条数与蒸馏预算', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({
      ok: true,
      turns: 12,
      episodes: 2,
      facts: 5,
      negatives: 1,
      distill: { enabled: true, usedToday: 3, dailyBudget: 20 },
      dir: '/data/memory',
    }),
  }));

  const stats = await fetchMemoryStats();

  assert.equal(calls[0].path, '/api/memory/stats');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(stats.turns, 12);
  assert.equal(stats.episodes, 2);
  assert.equal(stats.distill.dailyBudget, 20);
  assert.equal(stats.dir, '/data/memory');
});

test('fetchMemoryStats：关闭时给 disabled 与开关名，不是「0 条」', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, disabled: true, reason: 'MEMORY_ENABLED=0' }),
  }));

  const stats = await fetchMemoryStats();

  assert.equal(stats.disabled, true);
  assert.match(stats.reason, /MEMORY_ENABLED=0/, '页面要能照着这一句去改配置');
  // 关闭时后端不返回这些字段：页面必须靠 disabled 判断，不能把它读成 0
  assert.equal(stats.turns, undefined);
  assert.equal(stats.facts, undefined);
});

test('fetchMemoryFacts：事实与否定样本一起返回', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({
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
    }),
  }));

  const data = await fetchMemoryFacts();

  assert.equal(data.count, 1);
  assert.equal(data.facts[0].history.length, 1, '旧值数量要在页面上显示出来');
  assert.equal(data.negatives[0].value, '咪咪');
});

test('deleteMemoryFact：key 与 value 都进查询串', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, removed: { key: 'pet.cat.name', value: '豆豆' }, facts: 4 }),
  }));

  const result = await deleteMemoryFact({ key: 'pet.cat.name', value: '豆豆' });

  assert.equal(calls[0].init.method, 'DELETE');
  const url = String(calls[0].path);
  const query = new URLSearchParams(url.slice(url.indexOf('?') + 1));
  assert.equal(query.get('key'), 'pet.cat.name');
  assert.equal(query.get('value'), '豆豆', '不带 value 时服务端只能按 key 删，会删错值');
  assert.equal(result.facts, 4);
});

test('deleteMemoryFact：省略 value 时不拼空参数', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  await deleteMemoryFact({ key: 'user.city' });

  const url = String(calls[0].path);
  assert.equal(url, '/api/memory/facts?key=user.city');
  assert.equal(url.includes('value='), false);
});

test('deleteMemoryFact：409 是业务失败，不能当成凭据失效', async () => {
  stubFetch(() => ({
    status: 409,
    body: JSON.stringify({ ok: false, error: '键对上了但值不匹配，未删除（当前值：豆豆）' }),
  }));

  await assert.rejects(
    () => deleteMemoryFact({ key: 'pet.cat.name', value: '咪咪' }),
    (error) => {
      // 关键：409 若被误判成 401，用户会被踢回登录页，而他只是删了一个旧值
      assert.equal(error instanceof UnauthorizedError, false);
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 409);
      assert.match(error.message, /当前值：豆豆/, '服务端给了当前值，要原样带给用户');
      return true;
    },
  );
});

test('previewMemoryFragment：q 进查询串并解析片段', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, query: '我家猫叫什么', chars: 18, fragment: '【记忆】猫叫豆豆' }),
  }));

  const data = await previewMemoryFragment('我家猫叫什么');

  const url = String(calls[0].path);
  assert.ok(url.startsWith('/api/memory/fragment?'), url);
  assert.equal(new URLSearchParams(url.slice(url.indexOf('?') + 1)).get('q'), '我家猫叫什么');
  assert.equal(data.chars, 18);
  assert.equal(data.fragment, '【记忆】猫叫豆豆');
});

test('clearMemory：keepTurns 显式放进请求体', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, keepTurns: true, turns: 12, episodes: 0, facts: 0, negatives: 1 }),
  }));

  const result = await clearMemory({ keepTurns: true });

  assert.equal(calls[0].path, '/api/memory/clear');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { keepTurns: true });
  // 返回的是清除**之后**的实况：页面直接用它刷新，不必再查一次
  assert.equal(result.episodes, 0);
  assert.equal(result.turns, 12);
});

test('clearMemory：默认不保留工作记忆', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  await clearMemory();
  assert.deepEqual(JSON.parse(calls[0].init.body), { keepTurns: false });
});

test('记忆接口：401 抛 UnauthorizedError', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));
  await assert.rejects(() => fetchMemoryStats(), (error) => error instanceof UnauthorizedError);
});

/* ---------- /requests/:traceId/context（tasks 5.1） ---------- */

/**
 * 请求上下文的三个接口。
 *
 * 难点不在解析，而在**什么算「业务结果」、什么算「失败」**：
 * - `disabled: true`（采集关闭 / 存储不可用）是 200，页面要按原因给下一步；
 * - `kind: 'none'` 是 200，表示这条链路本来就没有上下文，不是故障；
 * - 410（已超出保留范围）与 404（没有这条链路）**必须**抛出来按状态码区分，
 *   否则用户会拿着一个拼错的标识去反复"调大保留次数"。
 */

test('fetchRequestContext：路径带 traceId，段落原样解析', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({
      ok: true,
      kind: 'ok',
      traceId: 't-abc-1',
      segments: [
        {
          seq: 1,
          kind: 'question',
          label: '用户原话',
          meta: {},
          chars: 4,
          truncated: false,
          body: '今天几号',
          ts: 1700000000000,
        },
        {
          seq: 2,
          kind: 'input',
          label: '首次模型输入',
          meta: { stage: 'stream-first', tools: [] },
          chars: 90000,
          truncated: true,
          body: '── [system] ──\n你是小爱。',
          ts: 1700000000001,
        },
      ],
    }),
  }));

  const data = await fetchRequestContext('t-abc-1');

  assert.equal(calls[0].path, '/api/requests/t-abc-1/context');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(data.segments.length, 2);
  assert.equal(data.segments[1].truncated, true);
  assert.equal(data.segments[1].chars, 90000, '截断标注要能说原长度');
});

test('fetchRequestContext：标识里的特殊字符要编码', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  await fetchRequestContext('t/../x');

  assert.equal(calls[0].path, '/api/requests/t%2F..%2Fx/context');
});

test('fetchRequestContext：disabled 是业务结果，不是 401', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, disabled: true, reason: 'REQUESTS_CONTEXT_ENABLED=0' }),
  }));

  const data = await fetchRequestContext('t-1');

  assert.equal(data.disabled, true);
  assert.match(data.reason, /REQUESTS_CONTEXT_ENABLED=0/, '页面要能照着这一句去开开关');
  assert.equal(data.segments, undefined);
});

test('fetchRequestContext：kind: none 是 200，页面据此说「本来就没有」', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, kind: 'none', reason: '这条链路没有上下文记录。', segments: [] }),
  }));

  const data = await fetchRequestContext('t-1');

  assert.equal(data.kind, 'none');
  assert.equal(data.disabled, undefined);
});

test('fetchRequestContext：410 抛出 ApiError，保住服务端原因', async () => {
  stubFetch(() => ({
    status: 410,
    body: JSON.stringify({ ok: false, kind: 'evicted', error: '已超出保留范围，记录已被清理。' }),
  }));

  await assert.rejects(() => fetchRequestContext('t-old'), (error) => {
    assert.equal(error instanceof UnauthorizedError, false, '410 若被当成 401 会把人踢回登录页');
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 410);
    assert.match(error.message, /保留范围/);
    return true;
  });
});

test('deleteRequestContext：走 DELETE，返回删掉的段落数', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, removed: 7 }),
  }));

  const data = await deleteRequestContext('t-abc-1');

  assert.equal(calls[0].path, '/api/requests/t-abc-1/context');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(data.removed, 7);
});

test('clearRequestContexts：打到 /requests/contexts，回报链路数', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, removed: 3, note: '已清空 3 条链路的上下文。' }),
  }));

  const data = await clearRequestContexts();

  assert.equal(calls[0].path, '/api/requests/contexts');
  assert.equal(calls[0].init.method, 'DELETE');
  // 回报的是**链路数**，不是段落数：页面上说「3 条」要说得对
  assert.equal(data.removed, 3);
  assert.match(data.note, /3 条链路/);
});

test('clearRequestContexts：采集关闭时 disabled 原样返回', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, disabled: true, reason: 'REQUESTS_CONTEXT_ENABLED=0' }),
  }));

  const data = await clearRequestContexts();
  assert.equal(data.disabled, true);
});

test('ask：响应里的 traceId 原样带出（调试页要拿它跳链路）', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, question: '今天几号', answer: '12 月 6 日', spoke: false, traceId: 't-ask-1' }),
  }));

  const data = await ask('今天几号', false);

  assert.equal(calls[0].path, '/api/ask');
  assert.equal(data.traceId, 't-ask-1');
});

test('ask：老版本服务端没有 traceId 时是 undefined，而不是空串', async () => {
  stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, question: 'q', answer: 'a', spoke: false }),
  }));

  const data = await ask('q', false);
  assert.equal(data.traceId, undefined, '空串会被渲染成一个点了没反应的按钮');
});

test('fetchModels：明细走 /api/models，失败原因原样带出', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: false, reason: 'not-found', error: '这个地址没有 /models 接口（404）。' }),
  }));

  const data = await fetchModels();
  assert.equal(calls[0].path, '/api/models');
  assert.equal(data.ok, false);
  assert.equal(data.reason, 'not-found');
  assert.match(data.error, /没有 \/models 接口/);
});

test('fetchModels：409 是前置缺失，按 ApiError 抛（页面据此说「先填地址」）', async () => {
  stubFetch(() => ({
    status: 409,
    body: JSON.stringify({ ok: false, reason: 'missing-api-key', error: '还没有填「模型 API Key」。' }),
  }));

  await assert.rejects(fetchModels, (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.match(error.message, /模型 API Key/);
    return true;
  });
});
