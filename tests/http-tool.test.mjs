import assert from 'node:assert/strict';
import test from 'node:test';

import * as Tools from '../packages/openai/dist/tools/index.js';

const {
  HttpToolError,
  createHttpTool,
  describeHttpTool,
  envRefsOf,
  isBlockedHost,
  isBlockedIp,
  parseHttpDeclaration,
  parseHttpToolArgs,
  pickPath,
} = Tools;

/**
 * 声明式 HTTP 工具（tasks 2.1 – 2.7）。
 *
 * 这一层是本变更**唯一**能「不改代码就发出外部请求」的能力，所以测试的重点不是
 * 功能有多全，而是四条边界有没有守住：
 *
 * - 坏声明在保存时就被拒（名字、地址、参数形状），不留到某次提问才炸；
 * - 凭据只能 `${ENV_NAME}`，字面量被拒且拒绝消息不回显它；
 * - 出站地址不能是回环、链路本地、私网、集群内部，且拒绝时不建连接；
 * - 失败一律退化成「这次没拿到」，绝不把空值或错误信息当事实交给模型。
 */

/** 一份最小的合法声明 */
const minimal = () => ({
  name: 'my_air_quality',
  description: '查询指定城市的实时空气质量指数（AQI）',
  params: {
    city: { type: 'string', description: '城市名', required: true },
  },
  request: {
    method: 'GET',
    url: 'https://api.example.com/aqi?city={{city}}',
  },
  extract: { path: 'data.aqi', template: '当前 AQI 是 {{value}}' },
});

/** 桩 fetch：记录调用，按脚本返回 */
function stubFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  impl.calls = calls;
  return impl;
}

const jsonResponse = (body, init = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });

/** 让 DNS 复核通过：所有名字都解析成一个公网 IP */
const publicLookup = async () => ['93.184.216.34'];
/** 让 DNS 复核失败到内网：模拟「公网域名解析到私网」 */
const privateLookup = async () => ['10.0.0.5'];

const ctx = () => ({ location: '杭州' });

/* ---------- 2.1 声明校验 ---------- */

test('2.1 字段齐全的声明通过校验，可选字段缺省有兜底', () => {
  const parsed = parseHttpDeclaration(minimal(), 'tools 第 1 项');
  assert.equal(parsed.name, 'my_air_quality');
  assert.equal(parsed.request.method, 'GET');
  assert.equal(parsed.timeoutMs, 5000, '不写 timeout_ms 时默认 5 秒');
  assert.equal(parsed.cacheSeconds, undefined, '不写就不缓存');
  assert.equal(parsed.reply, undefined);
  assert.deepEqual(parsed.params.city, {
    type: 'string',
    description: '城市名',
    required: true,
  });
});

test('2.1 拒绝四类坏声明，错误消息带条目序位', () => {
  const at = 'tools 第 3 项';

  // 缺 name
  assert.throws(
    () => parseHttpDeclaration({ ...minimal(), name: '' }, at),
    (error) => {
      assert.ok(error instanceof HttpToolError);
      assert.match(error.message, /第 3 项/);
      assert.match(error.message, /name/);
      return true;
    },
  );

  // 缺 url
  const noUrl = minimal();
  noUrl.request = { method: 'GET', url: '' };
  assert.throws(
    () => parseHttpDeclaration(noUrl, at),
    (error) => {
      assert.match(error.message, /request\.url/);
      return true;
    },
  );

  // method 不支持
  const badMethod = minimal();
  badMethod.request = { ...badMethod.request, method: 'PUT' };
  assert.throws(
    () => parseHttpDeclaration(badMethod, at),
    (error) => {
      assert.match(error.message, /request\.method/);
      assert.match(error.message, /GET \/ POST/);
      return true;
    },
  );

  // 参数形状非法
  const badParams = minimal();
  badParams.params = { city: { type: 'object' } };
  assert.throws(
    () => parseHttpDeclaration(badParams, at),
    (error) => {
      assert.match(error.message, /params\.city\.type/);
      return true;
    },
  );
});

test('2.1 地址必须是 http(s)，缺 description 也被拒', () => {
  const notHttp = minimal();
  notHttp.request = { ...notHttp.request, url: 'ftp://example.com/a' };
  assert.throws(() => parseHttpDeclaration(notHttp, 'x'), /http:\/\/ 或 https:\/\//);

  const noDesc = minimal();
  noDesc.description = '   ';
  assert.throws(() => parseHttpDeclaration(noDesc, 'x'), /description/);
});

test('2.1 timeout_ms 上限 10000', () => {
  const tooLong = { ...minimal(), timeout_ms: 60000 };
  assert.throws(() => parseHttpDeclaration(tooLong, 'x'), /不能超过 10000/);

  const ok = parseHttpDeclaration({ ...minimal(), timeout_ms: 3000 }, 'x');
  assert.equal(ok.timeoutMs, 3000);
});

/* ---------- 2.2 凭据只能引用环境变量 ---------- */

test('2.2 直接写凭据字面量被拒，且拒绝消息不回显它', () => {
  const withKey = (value) => {
    const decl = minimal();
    decl.request = {
      ...decl.request,
      headers: { Authorization: value },
    };
    return decl;
  };

  for (const literal of [
    'sk-abcdefgh12345678',
    'Bearer abcdefghijklmnopqrstuvwxyz123456',
    'deadbeefdeadbeefdeadbeefdeadbeef',
  ]) {
    assert.throws(
      () => parseHttpDeclaration(withKey(literal), 'tools 第 1 项'),
      (error) => {
        assert.ok(error instanceof HttpToolError);
        assert.match(error.message, /\$\{ENV_NAME\}/, '要告诉人正确写法');
        assert.ok(
          !error.message.includes(literal),
          `拒绝消息不能回显凭据（泄漏渠道）：${error.message}`,
        );
        return true;
      },
      `应拒绝字面量凭据：${literal.slice(0, 8)}…`,
    );
  }
});

test('2.2 ${AMAP_API_KEY} 形式通过，且能取到引用的变量名', () => {
  const decl = minimal();
  decl.request = {
    ...decl.request,
    headers: { Authorization: 'Bearer ${MY_SERVICE_TOKEN}', 'X-Api-Key': '${MY_API_KEY}' },
  };
  const parsed = parseHttpDeclaration(decl, 'x');
  assert.deepEqual(envRefsOf(parsed).sort(), ['MY_API_KEY', 'MY_SERVICE_TOKEN']);
  assert.equal(parsed.request.headers.Authorization, 'Bearer ${MY_SERVICE_TOKEN}');
});

test('2.2 不合法的 $ 写法被拒', () => {
  const decl = minimal();
  decl.request = {
    ...decl.request,
    headers: { 'X-Bad': '${my-token}', },
  };
  assert.throws(() => parseHttpDeclaration(decl, 'x'), /环境变量名/);
});

/* ---------- 2.3 编译成标准工具：替换、超时 ---------- */

test('2.3 GET 的 URL 被参数替换，中文按 URI 编码', async () => {
  const fetchImpl = stubFetch(() => jsonResponse({ data: { aqi: 42 } }));
  const tool = createHttpTool(parseHttpDeclaration(minimal()), {
    env: {},
    fetchImpl,
    lookup: publicLookup,
  });

  const outcome = await tool.run({ city: '杭州' }, ctx());
  assert.equal(fetchImpl.calls.length, 1);
  const called = new URL(fetchImpl.calls[0].url);
  assert.equal(called.searchParams.get('city'), '杭州', 'URL 解码后应还原成原文');
  assert.ok(fetchImpl.calls[0].url.includes(encodeURIComponent('杭州')), '参数要按 URL 片段编码');
  assert.equal(outcome.kind, undefined, '不是 reply 结局');
  assert.match(outcome.context, /当前 AQI 是 42/);
});

test('2.3 未给的参数用声明里的默认值，仍没有就空串', async () => {
  const decl = parseHttpDeclaration({
    ...minimal(),
    params: {
      city: { type: 'string', description: '城市名', default: '合肥' },
      unit: { type: 'string', description: '单位' },
    },
    request: { method: 'GET', url: 'https://api.example.com/aqi?city={{city}}&unit={{unit}}' },
  });
  const fetchImpl = stubFetch(() => jsonResponse({ data: { aqi: 7 } }));
  const tool = createHttpTool(decl, { env: {}, fetchImpl, lookup: publicLookup });

  await tool.run({}, ctx());
  const called = new URL(fetchImpl.calls[0].url);
  assert.equal(called.searchParams.get('city'), '合肥', '默认值生效');
  assert.equal(called.searchParams.get('unit'), '', '没有默认值就是空串');
});

test('2.3 POST 的 body 是 JSON，字符串参数被替换，数字保留类型', async () => {
  const decl = parseHttpDeclaration({
    name: 'create_note',
    description: '创建一条笔记',
    params: {
      title: { type: 'string', description: '标题' },
      count: { type: 'number', description: '数量' },
      pinned: { type: 'boolean', description: '是否置顶' },
    },
    request: {
      method: 'POST',
      url: 'https://api.example.com/notes',
      headers: { Authorization: 'Bearer ${NOTE_TOKEN}' },
      body: { title: '{{title}}', count: '{{count}}', pinned: '{{pinned}}', tags: ['来自 {{title}}'] },
    },
    extract: { path: 'id', template: '已创建，编号 {{value}}' },
  });

  const fetchImpl = stubFetch(() => jsonResponse({ id: 'n-1' }));
  const tool = createHttpTool(decl, {
    env: { NOTE_TOKEN: 'tok_123' },
    fetchImpl,
    lookup: publicLookup,
  });

  const outcome = await tool.run({ title: '周报', count: 3, pinned: true }, ctx());
  assert.equal(outcome.kind, undefined);
  assert.match(outcome.context, /已创建，编号 n-1/);

  const { init } = fetchImpl.calls[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer tok_123', '环境变量引用要填入实际取值');
  assert.equal(init.headers['Content-Type'], 'application/json', '没显式给 Content-Type 就补上');
  const body = JSON.parse(init.body);
  assert.deepEqual(body, {
    title: '周报',
    count: 3,
    pinned: true,
    tags: ['来自 周报'],
  });
});

test('2.3 缺环境变量时工具不可用，原因里只有变量名', () => {
  const decl = minimal();
  decl.request = { ...decl.request, headers: { Authorization: 'Bearer ${MISSING_TOKEN}' } };
  const tool = createHttpTool(parseHttpDeclaration(decl), { env: {}, lookup: publicLookup });

  assert.equal(tool.enabled(ctx()), false);
  const reason = tool.unavailableReason(ctx());
  assert.match(reason, /MISSING_TOKEN/);
  assert.ok(!reason.includes('Bearer'), '原因里只说变量名，不涉及取值形状');

  // 变量有了就可用
  const ok = createHttpTool(parseHttpDeclaration(decl), {
    env: { MISSING_TOKEN: 'x' },
    lookup: publicLookup,
  });
  assert.equal(ok.enabled(ctx()), true);
  assert.equal(ok.unavailableReason(ctx()), undefined);
});

test('2.3 超时按「这次没拿到」返回，不向调用方抛错', async () => {
  const decl = parseHttpDeclaration({ ...minimal(), timeout_ms: 1 });
  const fetchImpl = async () => {
    throw new Error('The operation was aborted due to timeout');
  };
  const tool = createHttpTool(decl, { env: {}, fetchImpl, lookup: publicLookup });

  const outcome = await tool.run({ city: '杭州' }, ctx());
  assert.equal(outcome.context, '');
  assert.equal(outcome.summary.reason, 'network');
});

/* ---------- 2.4 出站地址限制 ---------- */

test('2.4 五类内网主机名被拒，且没有建立连接', async () => {
  for (const host of [
    'http://127.0.0.1/x',
    'http://localhost:8080/x',
    'http://[::1]/x',
    'http://169.254.169.254/latest/meta-data',
    'http://10.1.2.3/api',
    'http://192.168.1.10/api',
    'http://172.20.0.1/api',
    'http://server-db.svc:5432/api',
    'http://tour.svc.cluster.local:3306/api',
  ]) {
    const decl = parseHttpDeclaration({
      ...minimal(),
      request: { method: 'GET', url: host },
    });
    const fetchImpl = stubFetch(() => jsonResponse({ data: { aqi: 1 } }));
    const tool = createHttpTool(decl, { env: {}, fetchImpl, lookup: publicLookup });

    const outcome = await tool.run({ city: 'x' }, ctx());
    assert.equal(fetchImpl.calls.length, 0, `不得为 ${host} 建立任何连接`);
    assert.equal(outcome.context, '');
    assert.equal(outcome.summary.reason, 'blocked-target');
  }
});

test('2.4 公网域名解析到私网地址时同样被拒（DNS 复核）', async () => {
  const fetchImpl = stubFetch(() => jsonResponse({ data: { aqi: 1 } }));
  const tool = createHttpTool(parseHttpDeclaration(minimal()), {
    env: {},
    fetchImpl,
    lookup: privateLookup,
  });

  const outcome = await tool.run({ city: '杭州' }, ctx());
  assert.equal(fetchImpl.calls.length, 0, '解析出内网地址就不得发请求');
  assert.equal(outcome.summary.reason, 'blocked-target');
});

test('2.4 地址判定函数本身：私网/回环/链路本地/唯一本地都算命中', () => {
  for (const ip of [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '169.254.169.254',
    '0.0.0.0',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isBlockedIp(ip), true, `${ip} 应被拒`);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:2800::1']) {
    assert.equal(isBlockedIp(ip), false, `${ip} 应放行`);
  }

  for (const host of ['localhost', 'api.localhost', 'a.svc', 'db.svc.cluster.local', 'x.local']) {
    assert.equal(isBlockedHost(host), true, `${host} 应被拒`);
  }
  for (const host of ['api.example.com', 'example.com']) {
    assert.equal(isBlockedHost(host), false, `${host} 应放行`);
  }
});

test('2.4 声明了 Content-Length 且超限时直接中止', async () => {
  // 手写一个最小 Response 形状：真实 `Response` 会因为 body 长度改写 content-length，
  // 那样验不出「先看头就中止」这条路径。
  const fetchImpl = stubFetch(() => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-length': '999999' }),
    body: (async function* () {
      yield new Uint8Array(10);
    })(),
  }));
  const tool = createHttpTool(parseHttpDeclaration(minimal()), {
    env: {},
    fetchImpl,
    lookup: publicLookup,
    maxResponseBytes: 1024,
  });

  const outcome = await tool.run({ city: '杭州' }, ctx());
  assert.equal(outcome.context, '');
  assert.equal(outcome.summary.reason, 'too-large');
});

test('2.4 没有 Content-Length 的流式响应超限时中止', async () => {
  // 用异步迭代器伪造一个「边走边来」的 body，且不给 content-length
  const chunk = new Uint8Array(512);
  async function* stream() {
    for (let i = 0; i < 10; i += 1) yield chunk;
  }
  const fake = {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: stream(),
  };
  const tool = createHttpTool(parseHttpDeclaration(minimal()), {
    env: {},
    fetchImpl: async () => fake,
    lookup: publicLookup,
    maxResponseBytes: 1024,
  });

  const outcome = await tool.run({ city: '杭州' }, ctx());
  assert.equal(outcome.summary.reason, 'too-large');
});

/* ---------- 2.5 取值与结局 ---------- */

test('2.5 点号路径取值：对象字段与数组下标都能走', () => {
  const data = { data: { list: [{ aqi: 11 }, { aqi: 22 }], meta: { '0': 'zero' } } };
  assert.equal(pickPath(data, 'data.list.0.aqi'), 11);
  assert.equal(pickPath(data, 'data.list.1.aqi'), 22);
  assert.equal(pickPath(data, 'data.meta.0'), 'zero');
  assert.equal(pickPath(data, 'data.list.9.aqi'), undefined, '越界取不到');
  assert.equal(pickPath(data, 'data.nope.deep'), undefined, '中途断掉取不到');
  assert.equal(pickPath(data, ''), data, '空路径返回整体');
});

test('2.5 reply:true 时走直接答复，文本按模板填充', async () => {
  const decl = parseHttpDeclaration({
    ...minimal(),
    reply: true,
    extract: { path: 'data.aqi', template: '当前 AQI 是 {{value}}' },
  });
  const tool = createHttpTool(decl, {
    env: {},
    fetchImpl: stubFetch(() => jsonResponse({ data: { aqi: 88 } })),
    lookup: publicLookup,
  });

  const outcome = await tool.run({ city: '杭州' }, ctx());
  assert.equal(outcome.kind, 'reply');
  assert.equal(outcome.reason, 'result');
  assert.equal(outcome.text, '当前 AQI 是 88');
});

test('2.5 非 2xx、非法 JSON、路径取不到都交回空结果，不把错误当资料', async () => {
  const cases = [
    {
      name: '非 2xx',
      fetchImpl: stubFetch(() => new Response('boom', { status: 500 })),
      reason: 'status',
    },
    {
      name: '非法 JSON',
      fetchImpl: stubFetch(() => new Response('<html>not json</html>', { status: 200 })),
      reason: 'bad-json',
    },
    {
      name: '路径取不到',
      fetchImpl: stubFetch(() => jsonResponse({ data: {} })),
      reason: 'no-value',
    },
  ];

  for (const item of cases) {
    const tool = createHttpTool(parseHttpDeclaration(minimal()), {
      env: {},
      fetchImpl: item.fetchImpl,
      lookup: publicLookup,
    });
    const outcome = await tool.run({ city: '杭州' }, ctx());
    assert.equal(outcome.context, '', `${item.name}：不得向模型交出任何文本`);
    assert.equal(outcome.summary.reason, item.reason, item.name);
    assert.equal(outcome.kind, undefined, `${item.name}：不能变成直接答复`);
  }
});

/* ---------- 2.6 导出 ---------- */

test('2.6 执行器与校验函数都从 tools/index 导出', () => {
  assert.equal(typeof createHttpTool, 'function');
  assert.equal(typeof parseHttpDeclaration, 'function');
  assert.equal(typeof HttpToolError, 'function');
  assert.equal(typeof describeHttpTool, 'function');
  assert.equal(typeof parseHttpToolArgs, 'function');
});

/* ---------- 模型给的参数必须真的被收下 ---------- */

/**
 * 这条用例守的是一个很隐蔽的失败：工具照发请求，但用的是空参数。
 *
 * 模型层执行点是 `tool.parseArgs?.(raw) ?? tool.ruleArgs?.(...) ?? {}`。没有
 * `parseArgs` 的工具会直接落到 `{}`，于是 `run()` 只能拿到默认值，调用记录里的
 * `argsDigest` 也永远是 `{}`——事后完全看不出模型到底传了什么。
 */
test('声明式工具解析模型给的参数：只留声明过的键，按 type 归一', () => {
  const declaration = parseHttpDeclaration({
    ...minimal(),
    params: {
      city: { type: 'string', required: true },
      days: { type: 'integer' },
      qc: { type: 'boolean' },
      ratio: { type: 'number' },
    },
  });
  const tool = createHttpTool(declaration, { env: {}, lookup: publicLookup });
  assert.equal(typeof tool.parseArgs, 'function', '没有 parseArgs 就等于丢掉模型的入参');

  // 模型常把数字与布尔写成字符串，这里要归一回去
  assert.deepEqual(
    tool.parseArgs('{"city":"杭州","days":"3","qc":"true","ratio":0.5}'),
    { city: '杭州', days: 3, qc: true, ratio: 0.5 },
    '声明过的键都要留下，且类型要对',
  );

  // 声明里没有的键一律丢掉：它们进不了 URL/body 模板，留着只会污染缓存键与记录
  assert.deepEqual(tool.parseArgs('{"city":"杭州","injected":"x"}'), { city: '杭州' });

  // 解析失败返回 undefined，交回调用方按「模型没给可用参数」回落
  assert.equal(tool.parseArgs('not json'), undefined);
  assert.equal(tool.parseArgs('[]'), undefined);
  // 空串不是失败：模型可以合法地不带参数，这时是「没给参数」而不是「解析不了」
  assert.deepEqual(tool.parseArgs(''), {});
  assert.deepEqual(tool.parseArgs('{}'), {});
});

test('parseArgs 收下的参数真的进了请求 URL（不只是摘要好看）', async () => {
  const fetchImpl = stubFetch(() => jsonResponse({ data: { aqi: 42 } }));
  const tool = createHttpTool(parseHttpDeclaration(minimal()), {
    env: {},
    lookup: publicLookup,
    fetchImpl,
  });
  const args = tool.parseArgs('{"city":"杭州 西湖"}');
  await tool.run(args, ctx());
  // 从桩里取实际请求地址：参数必须真的到了 URL 上，且按 URL 片段编码
  assert.equal(fetchImpl.calls.length, 1, '桩 fetch 应该被调用到');
  assert.match(
    String(fetchImpl.calls[0].url),
    /city=%E6%9D%AD%E5%B7%9E%20%E8%A5%BF%E6%B9%96/,
  );
});

test('2.6 describe() 把 params 转成 JSON Schema，required 跟着走', () => {
  const described = describeHttpTool(parseHttpDeclaration(minimal()));
  assert.equal(described.type, 'function');
  assert.equal(described.function.name, 'my_air_quality');
  assert.deepEqual(described.function.parameters.required, ['city']);
  assert.deepEqual(described.function.parameters.properties.city.type, 'string');
});

/* ---------- 2.7 文档示例 ---------- */

/**
 * `docs/migpt-tools.md` 里那份示例必须能原样被接受。
 *
 * 这条用例的作用是**防止文档与实现漂移**：改了字段名却忘了改文档时，这里会挂。
 * 示例内容与文档里的 YAML 一一对应（保持两边同时更新）。
 */
test('2.7 文档里的示例声明能通过校验并跑通', async () => {
  const docExample = {
    name: 'room_temperature',
    description:
      '读取家里某个房间的当前温度与湿度。只在用户问「现在几度」「屋里潮不潮」这类读数问题时使用。',
    params: {
      room: {
        type: 'string',
        description: '房间名，例如「客厅」「卧室」',
        required: true,
      },
    },
    request: {
      method: 'GET',
      url: 'https://home.example.com/api/v1/temperature?room={{room}}',
      headers: {
        Authorization: 'Bearer ${HOME_API_TOKEN}',
      },
    },
    extract: {
      path: 'data.reading',
      template: '{{value}}',
    },
    reply: true,
    cache_seconds: 60,
    timeout_ms: 3000,
  };

  const parsed = parseHttpDeclaration(docExample, '文档示例');
  assert.equal(parsed.reply, true);
  assert.equal(parsed.cacheSeconds, 60);
  assert.equal(parsed.timeoutMs, 3000);

  const tool = createHttpTool(parsed, {
    env: { HOME_API_TOKEN: 't' },
    fetchImpl: stubFetch(() => jsonResponse({ data: { reading: '客厅 21.5℃，湿度 48%' } })),
    lookup: publicLookup,
  });
  assert.equal(tool.cacheSeconds, 60, 'cache_seconds 要透给统一的缓存层');
  const outcome = await tool.run({ room: '客厅' }, ctx());
  assert.equal(outcome.kind, 'reply');
  assert.equal(outcome.text, '客厅 21.5℃，湿度 48%');
});
