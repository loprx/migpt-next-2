import assert from 'node:assert/strict';
import test from 'node:test';

import { findButton, findAll, findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 概览页（tasks 6.2 / 6.3）。
 *
 * 这一页要回答两件事，且必须分别答：
 *
 * 1. **配置齐不齐、缺什么、补完怎么生效**——按 `fix` 分三组给入口，不再用一句
 *    「补齐后需要重启」概括全部（那句在新版本里是错的：页面填完保存就生效）。
 * 2. **音箱通道在哪个处境**——五种状态的下一步不同；配置齐全但没启动时必须有
 *    「启动通道」按钮，而不是让人去冷启动一次 Pod。
 *
 * 概览只依赖免鉴权的 `/health` 与受鉴权的 `/channel`：后者失败不能让整页挂掉。
 */

installDom();

const { renderOverview, healthCard, runtimeConfigCard } = await import(
  '../packages/console/dist/test/pages.js'
);

/** 把一次请求替换成给定状态与响应体；返回被调用记录 */
function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    const url = String(path);
    calls.push({ path: url, method: init.method ?? 'GET', init });
    const { status = 200, body = '{}' } = (await handler(url, init)) ?? {};
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
      headers: { get: () => 'application/json' },
    };
  };
  return calls;
}

async function flush(rounds = 16) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function mkHealth(over = {}) {
  return {
    ok: false,
    configured: false,
    missingEnv: [],
    missingDetail: [],
    runtimeConfig: { storage: 'settings.db', available: true, revision: 1, reloads: 0 },
    invalidConfig: [],
    location: '',
    uptimeSeconds: 10,
    speaker: { ready: false },
    messagesHandled: 0,
    ...over,
  };
}

const kChannelIdle = { ok: true, state: 'idle' };

/* ---------- 缺失项按「补完怎么生效」分组（6.2） ---------- */

test('同时缺小米账号与模型：两组文案与入口都在', () => {
  const card = healthCard(
    mkHealth({
      missingEnv: ['MI_USER_ID', 'MI_PASSWORD', 'MI_DID', 'OPENAI_BASE_URL', 'OPENAI_API_KEY'],
      missingDetail: [
        { name: 'MI_USER_ID', fix: 'channel' },
        { name: 'MI_PASSWORD', fix: 'channel' },
        { name: 'MI_DID', fix: 'channel' },
        { name: 'OPENAI_BASE_URL', fix: 'model' },
        { name: 'OPENAI_API_KEY', fix: 'model' },
      ],
    }),
    undefined,
  );
  const text = textOf(card);

  assert.match(text, /缺少：小米账号与音箱/);
  assert.match(text, /缺少：大模型/);
  assert.match(text, /小米账号/, '写中文项名');
  assert.match(text, /模型请求地址|模型 API Key|模型名/, '模型组要落到具体项');
  assert.doesNotMatch(text, /MI_USER_ID|OPENAI_API_KEY/, '不再把裸变量名当唯一指引');

  // 两种生效方式必须分开说
  assert.match(text, /点「启动通道」/);
  assert.match(text, /保存即生效/);

  // 旧的概括句不能再出现：它在新版本里是错的
  assert.doesNotMatch(text, /环境变量不参与热加载/);
  assert.doesNotMatch(text, /补齐后需要重启/);
});

test('缺失项只有名字，绝不带取值', () => {
  const card = healthCard(
    mkHealth({
      missingEnv: ['OPENAI_API_KEY'],
      missingDetail: [{ name: 'OPENAI_API_KEY', fix: 'model' }],
    }),
    undefined,
  );
  assert.doesNotMatch(textOf(card), /sk-/, '概览不能出现任何凭据取值');
});

/* ---------- 旧版配置文件 ---------- */

test('旧版本文件按路径本身显示，不能变成 [object HTMLElement]', () => {
  const card = runtimeConfigCard(
    mkHealth({
      runtimeConfig: {
        storage: 'settings.db',
        available: true,
        revision: 1,
        reloads: 0,
        legacyFiles: ['/data/config.yaml', '/data/app.yaml'],
      },
    }),
  );
  const text = textOf(card);

  assert.match(text, /检测到旧版本的配置文件/);
  assert.match(text, /\/data\/config\.yaml/);
  assert.match(text, /\/data\/app\.yaml/);
  // 节点数组被 `join('、')` 会先转成字符串；这条断言专门挡住那种退化
  assert.doesNotMatch(text, /\[object/, '路径必须是节点，不能先拼成字符串');
});

/* ---------- 通道五态（6.2） ---------- */

test('配置齐全未启动：出现「启动通道」按钮', () => {
  const card = healthCard(
    mkHealth({ configured: true, ok: false }),
    { state: 'idle' },
  );
  assert.match(textOf(card), /未启动/);
  assert.ok(findButton(card, '启动通道'), '配置齐全但没启动时必须给启动入口');
});

test('通道已就绪：不出现启动按钮，显示已就绪', () => {
  const card = healthCard(mkHealth({ configured: true, ok: true, speaker: { ready: true } }), {
    state: 'ready',
    startedAt: 1,
  });
  const text = textOf(card);
  assert.match(text, /已就绪/);
  assert.equal(findButton(card, '启动通道'), undefined, '已就绪时不该再让用户点启动');
});

test('通道启动中：按钮换文案且仍是禁用态', () => {
  const card = healthCard(mkHealth({ configured: true }), { state: 'starting' });
  assert.match(textOf(card), /启动中/);
  // 启动中不给任何启动入口
  assert.equal(findButton(card, '启动通道'), undefined);
});

test('通道启动失败：显示服务端原因与「重试启动」', () => {
  const card = healthCard(mkHealth({ configured: true }), {
    state: 'failed',
    error: '登录失败：账号或密码错误',
  });
  const text = textOf(card);
  assert.match(text, /启动失败/);
  assert.match(text, /登录失败：账号或密码错误/, '原因要原样显示，不换成一句「失败」');
  assert.ok(findButton(card, '重试启动'));
});

test('缺配置时不提供启动入口：点了也只会失败', () => {
  const card = healthCard(
    mkHealth({
      missingEnv: ['MI_DID'],
      missingDetail: [{ name: 'MI_DID', fix: 'channel' }],
    }),
    { state: 'unconfigured', missing: ['MI_DID'] },
  );
  assert.match(textOf(card), /配置不齐/);
  assert.equal(findButton(card, '启动通道'), undefined);
});

/* ---------- 页面级接线（6.3） ---------- */

test('点「启动通道」：请求 POST /channel/start，成功后状态跟着变', async () => {
  const calls = stubFetch((url, init) => {
    if (url.endsWith('/channel') && (init.method ?? 'GET') === 'GET') {
      return { body: kChannelIdle };
    }
    if (url.endsWith('/channel/start')) {
      return { body: { ok: true, state: 'starting' } };
    }
    if (url.endsWith('/health')) {
      return { body: mkHealth({ configured: true, ok: false }) };
    }
    return { body: { ok: true } };
  });
  const container = makeContainer();
  await renderOverview(container, { onUnauthorized: () => {}, goto: () => {} });
  await flush();

  const button = findButton(container, '启动通道');
  assert.ok(button, '首屏就要有启动按钮');
  button.click();
  await flush();

  const post = calls.find((call) => call.path.endsWith('/channel/start'));
  assert.ok(post, '点击后要发 POST /channel/start');
  assert.equal(post.method, 'POST');
});

test('启动失败的原因就地显示，不只留在控制台', async () => {
  let started = false;
  stubFetch((url, init) => {
    if (url.endsWith('/channel') && (init.method ?? 'GET') === 'GET') {
      return { body: started ? { ok: true, state: 'failed', error: '找不到设备' } : kChannelIdle };
    }
    if (url.endsWith('/channel/start')) {
      started = true;
      return { status: 500, body: { ok: false, error: '登录失败：token 失效' } };
    }
    if (url.endsWith('/health')) return { body: mkHealth({ configured: true }) };
    return { body: { ok: true } };
  });
  const container = makeContainer();
  await renderOverview(container, { onUnauthorized: () => {}, goto: () => {} });
  await flush();

  findButton(container, '启动通道').click();
  await flush(30);

  assert.match(textOf(container), /登录失败：token 失效/, '服务端给的原因要显示在页面上');
});

test('「去设置页」跳到设置页的「大模型」组（带子定位）', async () => {
  stubFetch((url) => {
    if (url.endsWith('/channel')) return { body: kChannelIdle };
    if (url.endsWith('/health')) {
      return {
        body: mkHealth({
          configured: false,
          missingEnv: ['OPENAI_API_KEY'],
          missingDetail: [{ name: 'OPENAI_API_KEY', fix: 'model' }],
        }),
      };
    }
    return { body: { ok: true } };
  });
  const seen = [];
  const container = makeContainer();
  await renderOverview(container, {
    onUnauthorized: () => {},
    goto: (id, sub) => seen.push({ id, sub }),
  });
  await flush();

  findButton(container, '去设置页').click();
  assert.deepEqual(seen, [{ id: 'settings', sub: '大模型' }]);
});

test('/channel 读不到不影响概览：健康卡照常渲染', async () => {
  stubFetch((url) => {
    if (url.endsWith('/channel')) return { status: 401, body: { ok: false, error: '未授权' } };
    if (url.endsWith('/health')) return { body: mkHealth({ configured: true }) };
    return { body: { ok: true } };
  });
  const container = makeContainer();
  await renderOverview(container, { onUnauthorized: () => {} });
  await flush();

  assert.match(textOf(container), /服务健康/);
  // 没有通道状态时按「配置齐全、未启动」处理
  assert.ok(findButton(container, '启动通道'));
});

test('启动动作只出现一个（不会同时有启动与重启两个主按钮）', () => {
  const card = healthCard(mkHealth({ configured: true }), { state: 'idle' });
  const primaries = findAll(
    card,
    (el) => el.tagName === 'BUTTON' && el.className.includes('btn--primary'),
  );
  assert.equal(primaries.length, 1);
  assert.equal(findElement(card, (el) => el.getAttribute('data-action') === 'channel-restart'), undefined);
});

/* ---------- 意图判定词表 ---------- */

test('词表卡里的「联网与外部服务」是可点链接，落到组内第一项', async () => {
  stubFetch((url) => {
    if (url.endsWith('/channel')) return { body: kChannelIdle };
    if (url.endsWith('/health')) {
      return {
        body: mkHealth({
          wordlists: {
            source: 'builtin',
            total: 40,
            fresh: { source: 'builtin', count: 10 },
            local: { source: 'builtin', count: 10 },
            location: { source: 'builtin', count: 10 },
            facilities: { source: 'builtin', count: 10 },
          },
        }),
      };
    }
    return { body: { ok: true } };
  });

  const container = makeContainer();
  await renderOverview(container, { onUnauthorized: () => {} });
  await flush();

  const links = findAll(container, (el) => el.getAttribute('data-setting-link') === 'wordlists.fresh');
  assert.equal(links.length, 1, '「联网与外部服务」要指到词表组的第一项');
  assert.match(textOf(links[0]), /联网与外部服务/);

  // 每类的来源已在行内（默认 / 页面配置），不再多一条点名清单的提示
  assert.ok(
    !/四类词表都还在用代码内置清单/.test(textOf(container)),
    '提示是冗余的：行内已经写清每类来自默认还是页面配置',
  );
  assert.match(textOf(container), /默认 · 10 条/);
});
