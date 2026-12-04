import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ApiError,
  UnauthorizedError,
  ask,
  checkToken,
  fetchConfig,
  fetchHealth,
  fetchToolCalls,
  fetchTools,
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
  assert.equal(calls[0].path, '/health');
  // /health 免鉴权，绝不能带凭据（带了也不会错，但语义上不该有）
  assert.equal(calls[0].init.headers.Authorization, undefined);
});

test('401：抛 UnauthorizedError，并保留服务端说明', async () => {
  stubFetch(() => ({
    status: 401,
    body: JSON.stringify({ ok: false, error: '未授权：请提供 Authorization: Bearer <API_TOKEN>' }),
  }));

  // 用 fetchConfig 而不是 /health：后者免鉴权，401 只可能出现在受保护接口上
  await assert.rejects(fetchConfig, (error) => {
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

  await assert.rejects(fetchConfig, (error) => {
    // 502 不是 401，不能误判成「凭据失效」把人踢回登录页
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 502);
    assert.equal(error instanceof UnauthorizedError, false);
    return true;
  });
});

test('非 JSON 但 200：返回原文而不是抛错', async () => {
  stubFetch(() => ({ status: 200, body: 'plain text', contentType: 'text/plain' }));

  const data = await fetchConfig();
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

test('checkToken：凭据有效（真实凭据通过、探针被拒）', async () => {
  let index = 0;
  stubFetch(() => {
    index += 1;
    // 第一次是真实凭据 → 200；第二次是故意错误的探针 → 401
    return index === 1
      ? { status: 200, body: JSON.stringify({ ok: true, source: 'runtime' }) }
      : { status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) };
  });

  assert.equal(await checkToken('real-token'), 'valid');
});

test('checkToken：凭据无效', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));

  assert.equal(await checkToken('wrong'), 'invalid');
});

test('checkToken：探测到服务未设置 API_TOKEN', async () => {
  // 任何凭据都放行——服务端的 authorized() 在 apiToken 为空时恒真
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  assert.equal(await checkToken('anything'), 'auth-disabled');
  // 共两次：真实凭据 + 一次故意错误的探针
  assert.equal(calls.length, 2);
  assert.ok(String(calls[1].init.headers.Authorization).includes('invalid-probe-'));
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

  assert.equal(calls[0].path, '/tools', 'GET /tools，不带多余参数');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(data.hotReload, true);
  assert.equal(data.content, 'tools:\n  - web_search\n', '编辑抽屉要靠它预填');
  assert.equal(data.tools.length, 1);
  assert.equal(data.tools[0].available, false);
  assert.match(data.tools[0].reason, /已关闭/, '不可用必须带原因');
  assert.deepEqual(data.records, { enabled: true, maxRows: 5000 });
});

test('saveTools：整份 content 与 ops 两种提交都走 POST /tools', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true }) }));

  await saveTools({ content: 'tools: []\n', reason: 'console' });
  assert.equal(calls[0].path, '/tools');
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

test('resetTools：DELETE /tools', async () => {
  const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ ok: true, source: 'runtime' }) }));

  await resetTools();
  assert.equal(calls[0].path, '/tools');
  assert.equal(calls[0].init.method, 'DELETE');
});

test('fetchToolCalls：查询参数拼进 URL，省略时不带问号', async () => {
  const calls = stubFetch(() => ({
    status: 200,
    body: JSON.stringify({ ok: true, limit: 50, offset: 0, total: 0, calls: [] }),
  }));

  await fetchToolCalls();
  assert.equal(calls[0].path, '/tools/calls', '没有参数时不该出现裸问号');

  await fetchToolCalls({ tool: 'search_weather', limit: 20, offset: 40 });
  const url = String(calls[1].path);
  assert.ok(url.startsWith('/tools/calls?'), url);
  const query = new URLSearchParams(url.slice('/tools/calls?'.length));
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
