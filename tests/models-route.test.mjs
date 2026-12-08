import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { extractModelIds, listModels } from '../packages/openai/dist/index.js';
import { handleModels, kModelListReasonText } from '../packages/server/dist/models-route.js';

/**
 * `GET /models`（设置页「获取模型」）。
 *
 * 这条链路的每一处失败都能被外部误读成同一个症状（「点了没反应 / 没列出来」），
 * 所以逐条盯：
 *
 * 1. **成功时给的是模型名清单**，不是供应商的原始 JSON——页面要直接填充下拉；
 * 2. **地址或 Key 还没配置时是 409**，与 `/channel/start` 缺配置同档；
 * 3. **对方拒绝、没有 /models、超时、格式不对各自有不同的一句话**，因为下一步
 *    完全不同（换 Key / 手填 / 重试 / 手填）；
 * 4. **失败也用 200**：模型名本来就能手填，列不出来不该让页面卡住。
 */

/** 极简响应对象：够 `handleModels` 写状态与正文 */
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

function fakeReq(method = 'GET') {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  return req;
}

/** 调一次路由；`fetchImpl` 用来替掉真实网络 */
async function call(rel, options) {
  const res = fakeRes();
  const handled = await handleModels(fakeReq(options?.method), res, rel, {
    resolve: options?.resolve ?? (() => ({ baseURL: 'https://api.example.com/v1', apiKey: 'sk-x' })),
    fetchImpl: options?.fetchImpl,
  });
  return { handled, status: res.state.status, body: res.state.body ? JSON.parse(res.state.body) : null };
}

test('只认 /models：其它路径交还给后面的路由', async () => {
  const result = await call('/settings');
  assert.equal(result.handled, false);
});

test('成功：OpenAI 兼容的 {data:[{id}]} 变成名字清单', async () => {
  const seen = [];
  const result = await call('/models', {
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.Authorization, method: init.method });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            object: 'list',
            data: [{ id: 'gpt-4o-mini' }, { id: 'deepseek-chat' }, { id: 'gpt-4o-mini' }],
          }),
      };
    },
  });

  assert.equal(result.status, 200);
  assert.deepEqual(result.body.models, ['deepseek-chat', 'gpt-4o-mini'], '去重后按名字排序');
  assert.equal(seen[0].url, 'https://api.example.com/v1/models');
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].auth, 'Bearer sk-x', 'Key 只在服务端拼进请求头，不回给页面');
  assert.doesNotMatch(result.body && JSON.stringify(result.body), /sk-x/);
});

test('地址末尾多一个斜杠也能拼对', async () => {
  let url = '';
  await call('/models', {
    resolve: () => ({ baseURL: 'https://api.example.com/v1/', apiKey: 'sk-x' }),
    fetchImpl: async (target) => {
      url = String(target);
      return { ok: true, status: 200, text: async () => '{"data":[{"id":"a"}]}' };
    },
  });
  assert.equal(url, 'https://api.example.com/v1/models');
});

test('地址或 Key 还没配置：409 + 下一步，而不是 200 的空清单', async () => {
  const noKey = await call('/models', { resolve: () => ({ baseURL: 'https://x/v1', apiKey: '' }) });
  assert.equal(noKey.status, 409);
  assert.equal(noKey.body.reason, 'missing-api-key');
  assert.match(noKey.body.error, /模型 API Key/);

  const noUrl = await call('/models', { resolve: () => ({ baseURL: '', apiKey: 'sk' }) });
  assert.equal(noUrl.status, 409);
  assert.equal(noUrl.body.reason, 'missing-base-url');
  assert.match(noUrl.body.error, /模型请求地址/);
});

test('Key 被拒（401/403）：200 + 说明是 Key 的问题', async () => {
  const result = await call('/models', {
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => '' }),
  });
  assert.equal(result.status, 200, '列不出来不是接口坏了：页面要照常保留手动输入');
  assert.equal(result.body.ok, false);
  assert.equal(result.body.reason, 'unauthorized');
  assert.match(result.body.error, /401/);
});

test('没有 /models 接口（404）：说明可以不支持，让人手填', async () => {
  const result = await call('/models', {
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => 'not found' }),
  });
  assert.equal(result.body.reason, 'not-found');
  assert.match(result.body.error, /手填/);
});

test('超时与连不上分开表达', async () => {
  const timeout = await call('/models', {
    fetchImpl: async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    },
  });
  assert.equal(timeout.body.reason, 'timeout');
  assert.match(timeout.body.error, /超时/);

  const network = await call('/models', {
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  assert.equal(network.body.reason, 'network');
  assert.match(network.body.error, /连不上/);
});

test('返回的不是模型清单：说清「不是 OpenAI 兼容格式」，不当成成功', async () => {
  const result = await call('/models', {
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>ok</html>' }),
  });
  assert.equal(result.body.ok, false);
  assert.equal(result.body.reason, 'bad-response');

  const empty = await call('/models', {
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{"data":[]}' }),
  });
  assert.equal(empty.body.reason, 'bad-response', '空清单不是「成功但 0 个」');
});

test('非 GET 明确拒绝', async () => {
  const result = await call('/models', { method: 'POST' });
  assert.equal(result.status, 405);
});

test('每一种机器原因都有人话，页面不必自己再翻译', () => {
  for (const [reason, text] of Object.entries(kModelListReasonText)) {
    assert.ok(text.length > 6, `${reason} 的文案太短，用户看不出下一步`);
  }
});

test('extractModelIds 认三种常见形状', () => {
  assert.deepEqual(extractModelIds({ data: [{ id: 'b' }, { id: 'a' }] }), ['a', 'b']);
  assert.deepEqual(extractModelIds({ models: [{ name: 'm1' }] }), ['m1']);
  assert.deepEqual(extractModelIds(['x', { model: 'y' }]), ['x', 'y']);
  assert.deepEqual(extractModelIds({ data: 'nope' }), []);
});

test('listModels 自身永不抛错：前置缺失也折叠成原因码', async () => {
  const result = await listModels({ baseURL: '', apiKey: 'k' });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, 'missing-base-url');
});
