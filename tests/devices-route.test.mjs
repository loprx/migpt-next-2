import assert from 'node:assert/strict';
import test from 'node:test';

import { authorized } from '../packages/server/dist/auth.js';
import { handleDevices } from '../packages/server/dist/devices-route.js';

/**
 * `GET /devices` 与鉴权（tasks 3.4）。
 *
 * 这两块都排在**所有受保护接口之前**，写错一次的后果是全体接口一起失守或一起
 * 打不开，所以单独测：
 *
 * - 鉴权：没设 `API_TOKEN` 就不鉴权（内网部署常态），设了必须逐字匹配；
 * - 设备接口：只读（非 GET 一律 405）、关闭时答 `disabled` 而不是空数组、
 *   带 `name` 走读数、不带走清单。
 *
 * 用桩替身打 `Devices`，不打米家接口：被测的是「怎么答」，不是网络。
 */

/** 造一个只够被测代码使用的响应对象，记录实际写出的状态与正文 */
function fakeRes() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

/** 记录被调用了哪一边（清单 / 读数），并返回给定的结论 */
function stubDevices(listResult, readResult) {
  const calls = { list: 0, read: [] };
  return {
    calls,
    devices: {
      list: async () => {
        calls.list += 1;
        return listResult;
      },
      read: async (name) => {
        calls.read.push(name);
        return readResult;
      },
      clearCache: () => {},
    },
  };
}

const kOkList = {
  kind: 'ok',
  devices: [{ name: '书房插座', model: 'chuangmi.plug.212a01', online: true, readable: 'yes' }],
};

/* ---------- 鉴权 ---------- */

test('鉴权：未设 API_TOKEN 时同样拒绝任何请求', () => {
  // 「没设置就不鉴权」会把未设置的实例交给公网。现在门关着就拒绝，
  // 唯一放行的是「设置密码」那一发（`index.ts` 的窄通道）。
  assert.equal(authorized({ headers: {} }, {}), false);
  assert.equal(authorized({ headers: {} }, { apiToken: '' }), false);
});

test('鉴权：设了 token 就必须逐字匹配 Bearer', () => {
  const settings = { apiToken: 'secret-token' };
  assert.equal(authorized({ headers: { authorization: 'Bearer secret-token' } }, settings), true);
  // 常见错法：少了 Bearer、多了空格、token 不对
  assert.equal(authorized({ headers: {} }, settings), false);
  assert.equal(authorized({ headers: { authorization: 'secret-token' } }, settings), false);
  assert.equal(authorized({ headers: { authorization: 'Bearer wrong' } }, settings), false);
  assert.equal(authorized({ headers: { authorization: 'Basic secret-token' } }, settings), false);
});

/* ---------- 只读 ---------- */

test('非 GET 一律 405，且说明写操作不在能力范围', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const { calls, devices } = stubDevices(kOkList, { kind: 'ok', readings: [] });
    const res = fakeRes();

    const handled = await handleDevices(
      { method, headers: {} },
      res,
      new URL('http://localhost/devices'),
      '/devices',
      devices,
    );

    assert.equal(handled, true, `${method} 也该被本模块接管，而不是落到后面的路由`);
    assert.equal(res.state.status, 405, `${method} 必须被拒`);
    assert.match(JSON.parse(res.state.body).error, /只读/);
    // 关键：被拒的请求连清单都不该去取
    assert.equal(calls.list, 0);
    assert.equal(calls.read.length, 0);
  }
});

/* ---------- 关闭时说明关了 ---------- */

test('能力关闭：返回 disabled 与开关名，而不是空数组', async () => {
  const { devices } = stubDevices({ kind: 'disabled', reason: 'DEVICES_ENABLED=0' }, {});
  const res = fakeRes();

  await handleDevices(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/devices'),
    '/devices',
    devices,
  );

  const body = JSON.parse(res.state.body);
  assert.equal(res.state.status, 200);
  assert.equal(body.kind, 'disabled');
  assert.match(body.reason, /DEVICES_ENABLED=0/);
  // 空清单会被读成「账号下没有设备」，那是另一件事
  assert.equal(body.devices, undefined);
});

test('通道未就绪：带出缺哪些环境变量名（只有名字）', async () => {
  const { devices } = stubDevices(
    { kind: 'unavailable', reason: '米家设备通道尚未就绪。', missingEnv: ['MI_USER_ID'] },
    {},
  );
  const res = fakeRes();

  await handleDevices(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/devices'),
    '/devices',
    devices,
  );

  const body = JSON.parse(res.state.body);
  assert.equal(body.kind, 'unavailable');
  assert.deepEqual(body.missingEnv, ['MI_USER_ID']);
});

/* ---------- 清单 vs 读数 ---------- */

test('不带 name：列清单，不碰读数', async () => {
  const { calls, devices } = stubDevices(kOkList, {});
  const res = fakeRes();

  await handleDevices(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/devices'),
    '/devices',
    devices,
  );

  assert.equal(calls.list, 1);
  assert.equal(calls.read.length, 0, '打开页面就该只取清单');
  assert.equal(JSON.parse(res.state.body).devices.length, 1);
});

test('带 name：读那一台的读数', async () => {
  const { calls, devices } = stubDevices(kOkList, {
    kind: 'ok',
    name: '书房插座',
    readings: [{ slot: 'switch', value: true, unitConfirmed: true }],
    at: 1700000000000,
    cached: false,
  });
  const res = fakeRes();

  await handleDevices(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/devices?name=%E4%B9%A6%E6%88%BF%E6%8F%92%E5%BA%A7'),
    '/devices',
    devices,
  );

  assert.deepEqual(calls.read, ['书房插座'], '中文名要能正确解码');
  assert.equal(calls.list, 0);
  const body = JSON.parse(res.state.body);
  assert.equal(body.readings.length, 1);
});

test('name 只有空格：当作没给，走清单', async () => {
  const { calls, devices } = stubDevices(kOkList, {});
  const res = fakeRes();

  await handleDevices(
    { method: 'GET', headers: {} },
    res,
    new URL('http://localhost/devices?name=%20%20'),
    '/devices',
    devices,
  );

  // 空白名字去读必然是「找不到」，不如按清单处理
  assert.equal(calls.read.length, 0);
  assert.equal(calls.list, 1);
});

/* ---------- 路径归一 ---------- */

test('只有 /devices 被接管；其他路径交还给后面的路由', async () => {
  for (const rel of ['/health', '/config', '/devices/extra', '/device']) {
    const { calls, devices } = stubDevices(kOkList, {});
    const res = fakeRes();

    const handled = await handleDevices(
      { method: 'GET', headers: {} },
      res,
      new URL('http://localhost/x'),
      rel,
      devices,
    );

    assert.equal(handled, false, `${rel} 不该被设备接口接管`);
    assert.equal(res.state.status, 0, '未接管就不该写响应，否则后面的路由会写第二次');
    assert.equal(calls.list, 0);
  }
});
