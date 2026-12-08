import assert from 'node:assert/strict';
import test from 'node:test';

import { findByTag, findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 设备页（tasks 3.5）。
 *
 * 这一页最容易做错的地方不是「表格画出来没有」，而是把**四种「没有读数」混成一种**：
 * 能力关掉了、通道没就绪、清单读取失败、账号下真没有设备。四种的下一步完全不同——
 * 改配置、补环境变量、重试、去米家 App 里加设备——压成一句「暂无设备」，用户就会
 * 照着错的那条去办。
 *
 * 另外两条硬要求：
 * 1. 打开页面**不发**读数请求：属性读取是向米家发真实 RPC，有频率限制；
 * 2. 失败响应里**不出现任何数值**：读不到时给一个数字，比不给更糟。
 *
 * 页面在 `dist/test/pages.js` 里（tsup 的测试入口），DOM 用 `fixtures/dom-shim.mjs`。
 */

installDom();

const { renderDevices } = await import('../packages/console/dist/test/pages.js');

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

function button(root, label) {
  return findElement(root, (el) => el.tagName === 'BUTTON' && el.textContent === label);
}

const kTwoDevices = {
  ok: true,
  kind: 'ok',
  devices: [
    { name: '书房插座', model: 'chuangmi.plug.212a01', online: true, readable: 'yes' },
    { name: '客厅插座', model: 'chuangmi.plug.212a01', online: false, readable: 'yes' },
  ],
};

/** 常规启动：清单成功 */
function stubList(body = JSON.stringify(kTwoDevices)) {
  return stubFetch((path) => {
    if (path.includes('/devices')) return { body };
    return { body: JSON.stringify({ ok: true }) };
  });
}

/* ---------- 打开页面不得自动读数 ---------- */

test('打开页面只取清单，不发任何读数请求', async () => {
  const calls = stubList();
  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  // 读数是 `GET /devices?name=…`；清单是 `GET /devices`（无查询串）
  const reads = calls.filter((call) => call.path.includes('name='));
  assert.equal(reads.length, 0, `打开页面就轮询会打 N 次米家 RPC：${reads.map((c) => c.path)}`);
  assert.equal(calls.filter((call) => call.path.includes('/devices')).length, 1);

  const text = textOf(container);
  assert.match(text, /书房插座/);
  assert.match(text, /客厅插座/);
});

test('点「读取」才发一次读数请求，并按分区显示结果', async () => {
  const calls = stubFetch((path) => {
    if (path.includes('name=')) {
      return {
        body: JSON.stringify({
          ok: true,
          kind: 'ok',
          name: '书房插座',
          model: 'chuangmi.plug.212a01',
          readings: [
            { slot: 'switch', value: true, unitConfirmed: true },
            { slot: 'power', value: 1.2, unit: '瓦', unitConfirmed: true },
          ],
          at: 1700000000000,
          cached: false,
        }),
      };
    }
    return { body: JSON.stringify(kTwoDevices) };
  });

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  const readButton = button(container, '读取');
  assert.ok(readButton, '在线且支持读数的设备要有「读取」入口');
  readButton.click();
  await flush();

  const reads = calls.filter((call) => call.path.includes('name='));
  assert.equal(reads.length, 1);
  assert.match(reads[0].path, /name=%E4%B9%A6%E6%88%BF%E6%8F%92%E5%BA%A7/);

  const text = textOf(container);
  assert.match(text, /开关：通电中/);
  assert.match(text, /功率：1\.2 瓦/);
});

test('间隔内复用的读数必须标明是旧值', async () => {
  stubFetch((path) => {
    if (path.includes('name=')) {
      return {
        body: JSON.stringify({
          ok: true,
          kind: 'ok',
          name: '书房插座',
          readings: [{ slot: 'power', value: 1.2, unit: '瓦', unitConfirmed: true }],
          at: 1700000000000,
          cached: true,
        }),
      };
    }
    return { body: JSON.stringify(kTwoDevices) };
  });

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();
  button(container, '读取').click();
  await flush();

  // 复用的值不是刚读到的，这句话不能省
  assert.match(textOf(container), /间隔内复用/);
});

test('单位未确认：不编单位，明说未确认', async () => {
  stubFetch((path) => {
    if (path.includes('name=')) {
      return {
        body: JSON.stringify({
          ok: true,
          kind: 'ok',
          name: '书房插座',
          readings: [{ slot: 'energy', value: 1087, unitConfirmed: false }],
          at: 1700000000000,
          cached: false,
        }),
      };
    }
    return { body: JSON.stringify(kTwoDevices) };
  });

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();
  button(container, '读取').click();
  await flush();

  const text = textOf(container);
  assert.match(text, /1087/);
  assert.match(text, /单位未确认/);
  // 线上真实错报就是这里多编了一个「瓦」
  assert.doesNotMatch(text, /1087 瓦/);
});

/* ---------- 四种失败各有各的下一步 ---------- */

test('能力关闭：给开关名，且不说成「没有设备」', async () => {
  stubList(JSON.stringify({ ok: true, kind: 'disabled', reason: 'DEVICES_ENABLED=0' }));

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /设备查询能力已关闭/);
  assert.match(text, /DEVICES_ENABLED/, '开关名是唯一可照办的下一步');
  assert.match(text, /对话与其他页面不受影响/);
  assert.doesNotMatch(text, /账号下没有可枚举的设备/);
  // 这一页就是来看设备的地方：就地给「打开」入口，不让用户为开关再跳设置页
  assert.ok(button(container, '打开控制台设备页'), '关闭态要就地提供打开按钮');
});

test('设备页关闭时就地打开：写 devices.enabled 并带上 revision，成功后重读清单', async () => {
  let enabled = false;
  const calls = stubFetch((path, init) => {
    if (path.endsWith('/settings') && (init.method ?? 'GET') === 'GET') {
      return { body: JSON.stringify({ ok: true, fields: [], config: { revision: 7 } }) };
    }
    if (path.endsWith('/settings')) {
      // 写库成功：之后重读清单就该是「已打开」
      enabled = true;
      return {
        body: JSON.stringify({
          ok: true,
          results: [{ path: 'devices.enabled', ok: true }],
          config: { revision: 8 },
        }),
      };
    }
    if (path.includes('/devices')) {
      return {
        body: JSON.stringify(
          enabled
            ? kTwoDevices
            : { ok: true, kind: 'disabled', reason: 'DEVICES_ENABLED=0' },
        ),
      };
    }
    return { body: JSON.stringify({ ok: true }) };
  });

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  button(container, '打开控制台设备页').click();
  await flush();

  const post = calls.find((c) => c.path.endsWith('/settings') && c.init.method === 'POST');
  assert.ok(post, '要发 POST /settings（与设置页同一条路径）');
  const body = JSON.parse(String(post.init.body));
  assert.deepEqual(body.set, { 'devices.enabled': true });
  // 没带版本会被服务端判成并发冲突，项写进去了、响应却是 409
  assert.equal(body.revision, 7, '写入要带上读到的 config.revision');

  // 成功后重读清单：页面直接从「已关闭」变成设备表
  await flush();
  assert.match(textOf(container), /书房插座/);
});

test('通道未就绪：列出缺哪些环境变量名', async () => {
  stubList(
    JSON.stringify({
      ok: true,
      kind: 'unavailable',
      reason: '米家设备通道尚未就绪：服务还没建立米家会话。',
      missingEnv: ['MI_USER_ID', 'MI_PASSWORD'],
    }),
  );

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /米家设备通道尚未就绪/);
  assert.match(text, /缺少：MI_USER_ID、MI_PASSWORD/);
});

test('清单读取失败：报错并给重试入口，绝不显示成空表', async () => {
  stubList(
    JSON.stringify({ ok: true, kind: 'failed', reason: '米家接口可能超时或拒绝了这次请求。' }),
  );

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /设备清单读取失败/);
  assert.match(text, /超时/);
  assert.match(text, /刷新清单/, '失败要给出重试的办法');
  assert.doesNotMatch(text, /账号下没有可枚举的设备/);
});

test('真的没有设备：这一种才允许说没有', async () => {
  stubList(JSON.stringify({ ok: true, kind: 'ok', devices: [] }));

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /账号下没有可枚举的设备/);
  assert.match(text, /米家账号里还没有设备/);
});

test('离线设备不给读取入口：点了也只会得到「离线」', async () => {
  stubList();

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  // 两台设备里只有一台在线，所以「读取」按钮只有一个
  const readButtons = findByTag(container, 'button').filter((el) => el.textContent === '读取');
  assert.equal(readButtons.length, 1);
  assert.match(textOf(container), /离线不读取/);
});

/* ---------- 读数失败的四种原因 ---------- */

test('读数失败：按阶段给不同的下一步，且不含任何数值', async () => {
  const stages = [
    { stage: 'offline', expect: /等它上线再试/ },
    { stage: 'spec', expect: /补齐型号规格/ },
    { stage: 'did', expect: /没有可用的设备标识/ },
    { stage: 'read', expect: /稍后再试一次/ },
  ];

  for (const item of stages) {
    stubFetch((path) => {
      if (path.includes('name=')) {
        return {
          body: JSON.stringify({
            ok: true,
            kind: 'failed',
            reason: `读取失败（${item.stage}）`,
            stage: item.stage,
          }),
        };
      }
      return { body: JSON.stringify(kTwoDevices) };
    });

    const container = makeContainer();
    await renderDevices(container, { onUnauthorized: () => {} });
    await flush();
    button(container, '读取').click();
    await flush();

    const text = textOf(container);
    assert.match(text, item.expect, `${item.stage} 阶段该有自己的下一步`);
    // 失败响应没有读数：页面不能凭空造出一个数字
    assert.doesNotMatch(text, /\d+ 瓦/, `${item.stage} 失败时不得出现数值：${text}`);
  }
});

test('设备名对不上：提示重新对齐，而不是怪设备', async () => {
  stubFetch((path) => {
    if (path.includes('name=')) {
      return {
        body: JSON.stringify({
          ok: true,
          kind: 'not-found',
          reason: '清单里没有名为「书房插座」的设备。',
        }),
      };
    }
    return { body: JSON.stringify(kTwoDevices) };
  });

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();
  button(container, '读取').click();
  await flush();

  const text = textOf(container);
  assert.match(text, /清单里没有名为「书房插座」的设备/);
  assert.match(text, /刷新清单/);
});

/* ---------- 刷新与 401 ---------- */

test('刷新清单：清掉旧读数，避免读到对不上的值', async () => {
  let listCalls = 0;
  stubFetch((path) => {
    if (path.includes('name=')) {
      return {
        body: JSON.stringify({
          ok: true,
          kind: 'ok',
          name: '书房插座',
          readings: [{ slot: 'power', value: 9.9, unit: '瓦', unitConfirmed: true }],
          at: 1700000000000,
          cached: false,
        }),
      };
    }
    listCalls += 1;
    return { body: JSON.stringify(kTwoDevices) };
  });

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();
  button(container, '读取').click();
  await flush();
  assert.match(textOf(container), /9\.9 瓦/);

  button(container, '刷新清单').click();
  await flush();

  assert.equal(listCalls, 2);
  // 设备可能已被改名或移除，旧读数留着会让人读到对不上的值
  assert.doesNotMatch(textOf(container), /9\.9 瓦/);
});

test('401：交给上层的 onUnauthorized', async () => {
  stubFetch(() => ({ status: 401, body: JSON.stringify({ ok: false, error: '未授权' }) }));

  let called = 0;
  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => (called += 1) });
  await flush();

  assert.equal(called, 1);
});

test('网络层失败：说明请求没发出去，而不是「没有设备」', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  const container = makeContainer();
  await renderDevices(container, { onUnauthorized: () => {} });
  await flush();

  const text = textOf(container);
  assert.match(text, /读取设备清单失败/);
  assert.match(text, /请求没有发出/);
  assert.doesNotMatch(text, /账号下没有可枚举的设备/);
});
