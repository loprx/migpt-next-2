import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// 从 tools 子路径取：`createHttpTool` 是工具层的编译入口，包的根刻意不导出它
import { createHttpTool, parseHttpDeclaration } from '../packages/openai/dist/tools/index.js';
import { createToolCallStore } from '../packages/server/dist/memory/toolcalls.js';
import { handleToolActions } from '../packages/server/dist/tools-route.js';

/**
 * 单工具的两个接口：试调用（tasks 5.6）与它自己的调用记录（tasks 5.7）。
 *
 * # 分成两层测
 *
 * 1. **HTTP 工具那一层**：四种失败处境（缺变量 / 地址被策略拒绝 / 不可达 / 非 2xx）
 *    的机器原因码是工具给的，这里用注入的 `fetch` 与 `lookup` 把它们逐个造出来——
 *    这四种如果压成同一个码，路由那层再怎么写文案也分不开。
 * 2. **路由那一层**：把每个原因码翻成人话，并且**四条文案互不相同**；「关掉了」
 *    不能被说成「没有这条工具」；成功要把结果摘要带出来。
 *
 * # 为什么断言「不落记录」要看结构
 *
 * 试调用走的是 `tool.run()`，而调用记录是 `OpenAI.runTool()` 里的那一层写的。
 * 路由直接调 `tool.run` 就必然绕过它——这一点由「路由拿不到记录写入端口」保证。
 * 所以测试同时钉两件事：报文里没有任何记录标识；注入的 `recordToolCall` 桩一次
 * 都没被调用（工具层不会自己去记，记的地方只有那一处）。
 */

/** 造一个只够被测代码使用的响应对象 */
function fakeRes() {
  const state = { status: 0, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status) {
      state.status = status;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

/** 走一次请求；`body` 会被序列化进请求流 */
async function call(rel, ports, { method = 'POST', body = {} } = {}) {
  const res = fakeRes();
  const payload = method === 'POST' && body !== undefined ? JSON.stringify(body) : '';
  const req = {
    method,
    headers: {},
    on(event, handler) {
      if (event === 'data' && payload) handler(Buffer.from(payload));
      if (event === 'end') handler();
      return req;
    },
    destroy() {},
  };
  const handled = await handleToolActions(req, res, new URL(`http://localhost${rel}`), rel, ports);
  return { handled, status: res.state.status, body: res.state.body ? JSON.parse(res.state.body) : undefined };
}

/* ---------- HTTP 工具的真实原因码 ---------- */

/** 一份最小声明：请求头引用 TOKEN，取值路径 data.temperature */
const kDeclaration = parseHttpDeclaration({
  name: 'my_sensor',
  description: '读取自建服务的读数',
  params: {},
  request: {
    method: 'GET',
    url: 'https://sensor.example.com/now',
    headers: { Authorization: 'Bearer ${TOKEN}' },
  },
  extract: { path: 'data.temperature' },
});

/** 公网解析结果：让「不可达」与「非 2xx」这两条走得到 fetch */
const kPublicLookup = async () => ['93.184.216.34'];

/** 造一个像 Response 的对象：只实现被测代码用到的那几处 */
function fakeResponse({ status = 200, text = '', headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
  };
}

test('原因码：缺变量时是 missing-env，并列出变量名（不含取值）', async () => {
  const tool = createHttpTool(kDeclaration, {
    env: {},
    lookup: kPublicLookup,
    fetchImpl: async () => {
      throw new Error('不该发请求：缺变量时连连接都不该建');
    },
  });

  const outcome = await tool.run({}, {});
  assert.equal(outcome.context, '');
  assert.equal(outcome.summary.reason, 'missing-env');
  assert.deepEqual(outcome.summary.missing, ['TOKEN']);
});

test('原因码：地址被策略拒绝时是 blocked-target，且不解析也不连接', async () => {
  let looked = 0;
  let fetched = 0;
  const declaration = parseHttpDeclaration({
    name: 'local_probe',
    description: '指向本机的地址',
    params: {},
    request: { method: 'GET', url: 'http://127.0.0.1:8080/now' },
  });
  const tool = createHttpTool(declaration, {
    env: {},
    lookup: async () => {
      looked += 1;
      return ['127.0.0.1'];
    },
    fetchImpl: async () => {
      fetched += 1;
      return fakeResponse();
    },
  });

  const outcome = await tool.run({}, {});
  assert.equal(outcome.summary.reason, 'blocked-target');
  assert.equal(outcome.summary.host, '127.0.0.1');
  assert.equal(looked, 0, '字面就是内网地址时不该浪费一次 DNS 查询');
  assert.equal(fetched, 0, '被拒的地址绝不能真的发出请求');
});

test('原因码：连接失败时是 network，并带出目标主机', async () => {
  const tool = createHttpTool(kDeclaration, {
    env: { TOKEN: 'secret-value' },
    lookup: kPublicLookup,
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });

  const outcome = await tool.run({}, {});
  assert.equal(outcome.summary.reason, 'network');
  assert.equal(outcome.summary.host, 'sensor.example.com');
});

test('原因码：目标返回非 2xx 时是 status，并带出状态码', async () => {
  const tool = createHttpTool(kDeclaration, {
    env: { TOKEN: 'secret-value' },
    lookup: kPublicLookup,
    fetchImpl: async () => fakeResponse({ status: 503 }),
  });

  const outcome = await tool.run({}, {});
  assert.equal(outcome.summary.reason, 'status');
  assert.equal(outcome.summary.status, 503);
});

test('取值成功：按声明取值路径拿到结果，参考资料带工具名', async () => {
  const tool = createHttpTool(kDeclaration, {
    env: { TOKEN: 'secret-value' },
    lookup: kPublicLookup,
    fetchImpl: async () => fakeResponse({ text: JSON.stringify({ data: { temperature: 24.5 } }) }),
  });

  const outcome = await tool.run({}, {});
  assert.match(outcome.context, /24\.5/);
  assert.match(outcome.context, /my_sensor/);
});

test('缺变量时请求头不泄漏取值：声明里只有 ${TOKEN}，没有明文', () => {
  // 这条断言守的是「试调用页面不会把凭据显示出来」的前提：声明本身就不含取值
  assert.equal(JSON.stringify(kDeclaration.request.headers), '{"Authorization":"Bearer ${TOKEN}"}');
});

/* ---------- 路由层：四种原因文案互不相同 ---------- */

/** 一个假工具：只回放给定的结局，不碰网络 */
function stubTool(name, outcome) {
  return {
    name,
    describe: () => ({ type: 'function', function: { name } }),
    run: async () => outcome,
  };
}

/** 路由的最小端口：状态由测试给，上下文给一个记录桩用于核对「一次都没被调用」 */
function portsWith({ name = 'my_sensor', tool, state, recorded = [] } = {}) {
  return {
    try: {
      tool: () => tool,
      state: () =>
        state ?? { name, source: 'declarative', order: 1, available: true },
      context: () => ({
        recordToolCall: (entry) => recorded.push(entry),
      }),
    },
    calls: {
      enabled: true,
      available: true,
      list: () => ({ limit: 50, offset: 0, total: 0, calls: [] }),
    },
  };
}

test('四种失败原因给出互不相同的文案，每种都指了下一步', async () => {
  const cases = [
    {
      outcome: { context: '', summary: { reason: 'missing-env', missing: ['ROOM_TOKEN'] } },
      expect: /缺变量 ROOM_TOKEN/,
      hint: /「工具变量」里填入取值/,
    },
    {
      outcome: { context: '', summary: { reason: 'blocked-target', host: '10.0.0.7' } },
      expect: /地址策略拒绝/,
      hint: /只允许公网地址/,
    },
    {
      outcome: { context: '', summary: { reason: 'network', host: 'sensor.example.com' } },
      expect: /地址不可达/,
      hint: /可达性/,
    },
    {
      outcome: { context: '', summary: { reason: 'status', status: 401 } },
      expect: /返回 401/,
      hint: /对方的鉴权要求/,
    },
  ];

  const messages = [];
  for (const item of cases) {
    const { body } = await call(
      '/tools/my_sensor/try',
      portsWith({ tool: stubTool('my_sensor', item.outcome) }),
    );
    assert.equal(body.ok, false, `这种失败不能被报成成功：${item.outcome.summary.reason}`);
    assert.match(body.message, item.expect);
    assert.match(body.message, item.hint, '只写「失败」等于把排查工作退回给用户');
    messages.push(body.message);
  }

  assert.equal(new Set(messages).size, messages.length, '四种原因的文案必须互不相同');
});

test('成功：带上结果摘要与结局类型，且不写任何调用记录', async () => {
  const recorded = [];
  const { body } = await call(
    '/tools/my_sensor/try',
    portsWith({
      tool: stubTool('my_sensor', { context: '【my_sensor】24.5 度' }),
      recorded,
    }),
  );

  assert.equal(body.ok, true);
  assert.equal(body.outcome, 'context');
  assert.match(body.text, /24\.5/);
  assert.match(body.message, /参考资料/);

  assert.deepEqual(recorded, [], '试调用不是一次真实使用，不能写调用记录');
  assert.equal(body.traceId, undefined, '试调用不是一轮提问，不该有链路标识');
  assert.equal(recorded.length, 0);
});

test('工具要逐字播报的结局：报成成功并把文本带出', async () => {
  const { body } = await call(
    '/tools/my_sensor/try',
    portsWith({
      tool: stubTool('my_sensor', {
        kind: 'reply',
        reason: 'result',
        text: '当前温度 24.5 度',
      }),
    }),
  );

  assert.equal(body.ok, true);
  assert.equal(body.outcome, 'reply');
  assert.match(body.text, /24\.5/);
  assert.match(body.message, /逐字播报/);
});

test('工具自己说的「没找到 / 缺信息」原样带上，不冒充失败原因', async () => {
  const { body } = await call(
    '/tools/my_sensor/try',
    portsWith({
      tool: stubTool('my_sensor', {
        kind: 'reply',
        reason: 'no_matches',
        text: '没有查到当前读数',
      }),
    }),
  );

  assert.equal(body.ok, false);
  assert.equal(body.reason, 'no_matches');
  assert.match(body.message, /没查到结果/);
  assert.match(body.message, /没有查到当前读数/, '工具原话要带上，它比模板准确');
});

/* ---------- 关掉与不存在必须分开 ---------- */

test('已关闭的工具：报「关掉了」并让他去启用，而不是「没有这条工具」', async () => {
  const { body, status } = await call(
    '/tools/my_sensor/try',
    portsWith({
      state: { name: 'my_sensor', source: 'declarative', order: 1, available: false, reason: '已在清单中关闭' },
    }),
  );

  assert.equal(status, 200);
  assert.equal(body.reason, 'disabled');
  assert.match(body.message, /已在清单中关闭/);
  assert.match(body.message, /「启用」/);
});

test('清单里没有这条工具：404 且说明它可能被删或名字错', async () => {
  const { body, status } = await call(
    '/tools/ghost_tool/try',
    portsWith({ state: undefined, tool: undefined }),
  );

  assert.equal(status, 404);
  assert.equal(body.reason, 'no-tool');
});

test('试调用只接受 POST', async () => {
  const { status } = await call('/tools/my_sensor/try', portsWith(), { method: 'GET' });
  assert.equal(status, 405);
});

test('参数走工具自己的 parseArgs：试调用与真实调用的取值路径一致', async () => {
  let seen;
  const tool = {
    name: 'my_sensor',
    describe: () => ({ type: 'function', function: { name: 'my_sensor' } }),
    // 模拟声明式工具：把字符串数字归一成数字
    parseArgs: (raw) => {
      const parsed = JSON.parse(raw);
      return { count: Number(parsed.count) };
    },
    run: async (args) => {
      seen = args;
      return { context: 'ok' };
    },
  };

  await call('/tools/my_sensor/try', portsWith({ tool }), { body: { args: { count: '3' } } });
  assert.deepEqual(seen, { count: 3 }, '不经过 parseArgs 的话，试调用与问答里的取值会不同');
});

/* ---------- 单工具调用记录（tasks 5.7） ---------- */

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-tool-calls-'));
  try {
    return run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('单工具记录只返回该工具的记录，且不含变量取值', async () => {
  await withTempDir(async (dir) => {
    const store = createToolCallStore({ dir, maxRows: 100, log: { info() {}, warn() {} } });
    store.record({ tool: 'my_sensor', trigger: '规则命中', ok: true, durationMs: 12, argsDigest: '{}' });
    store.record({ tool: 'get_weather', trigger: '模型判定需要', ok: false, durationMs: 40, argsDigest: '{}', error: '超时' });
    store.record({ tool: 'my_sensor', trigger: '模型判定需要', ok: false, durationMs: 8, argsDigest: '{"city":"北京"}', error: '缺变量' });

    const ports = {
      try: { tool: () => undefined, state: () => undefined, context: () => ({}) },
      calls: {
        enabled: true,
        available: true,
        list: (filter) => store.list(filter),
      },
    };

    const { body } = await call('/tools/my_sensor/calls', ports, { method: 'GET' });
    assert.equal(body.ok, true);
    assert.equal(body.tool, 'my_sensor');
    assert.equal(body.total, 2, '另一条工具的记录不能混进来');
    assert.ok(
      body.calls.every((item) => item.tool === 'my_sensor'),
      '每条记录的 tool 都必须是这一条',
    );
    // 记录只有摘要：入参摘要之外没有取值字段
    const raw = JSON.stringify(body);
    assert.doesNotMatch(raw, /secret-value|Bearer /, '记录里不能出现凭据');
    assert.equal(body.calls[0].argsDigest !== undefined, true);
  });
});

test('记录关闭时明确报「关了」，不用空列表冒充', async () => {
  const ports = {
    try: { tool: () => undefined, state: () => undefined, context: () => ({}) },
    calls: {
      enabled: false,
      available: true,
      list: () => {
        throw new Error('关闭时不该去查询');
      },
    },
  };

  const { body } = await call('/tools/my_sensor/calls', ports, { method: 'GET' });
  assert.equal(body.disabled, true);
  assert.match(body.reason, /TOOLS_RECORDS_ENABLED=0/);
});

test('调用记录只接受 GET', async () => {
  const { status } = await call('/tools/my_sensor/calls', portsWith(), { method: 'POST' });
  assert.equal(status, 405);
});

test('路径不匹配时让其他路由继续走', async () => {
  const { handled } = await call('/tools', portsWith(), { method: 'POST' });
  assert.equal(handled, false, '`/tools` 本身由既有分支处理，本模块不能截走');
});
