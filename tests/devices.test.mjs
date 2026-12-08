import assert from 'node:assert/strict';
import test from 'node:test';

import { createDevices } from '../packages/server/dist/devices.js';

/**
 * 设备只读查询（tasks 3.1 / 3.2）。
 *
 * 这一层的价值全在**「没读到的时候说什么」**上，所以用例都盯着失败面：
 *
 * 1. 清单读取失败必须报错，**不能**返回一个「零台设备」的成功响应——那会让人以为
 *    账号下真没设备，而实际是这次没取到；
 * 2. 读不到读数时，响应里**不许出现任何数值**：离线、超时、型号解析不出、属性不存在，
 *    每种给不同的 `stage`，页面才可能给出不同的下一步；
 * 3. 离线设备**不发起**属性读取（RPC 有频率限制，也读不出来）；
 * 4. 间隔内复用上次结果时必须标 `cached`，否则页面会把旧值当成刚读到的。
 *
 * 全部用桩替身，不打米家接口：被测的是「怎么解释结果」，不是网络。
 */

const kLog = { info: () => {}, warn: () => {} };

/** 造一个设备会话桩；`readProperties` 默认返回成功读数 */
function stubSession(over = {}) {
  const calls = { getDevices: 0, readProperties: [] };
  const session = {
    getDevices: async () => {
      calls.getDevices += 1;
      return over.devices;
    },
    readProperties: async (did, props) => {
      calls.readProperties.push({ did, props });
      if (over.readProperties) return over.readProperties(did, props);
      // 默认：每项都给一个成功的值
      return props.map((prop) => ({ siid: prop.siid, piid: prop.piid, code: 0, value: 42 }));
    },
  };
  return { session, calls };
}

/** 造服务实例；默认开启、间隔 0（每次都真读） */
function makeDevices(options = {}) {
  return createDevices({
    resolve: () => ({
      enabled: true,
      minIntervalSeconds: 0,
      queryTimeout: 50,
      specTimeout: 50,
      ...options.config,
    }),
    session: options.session,
    missingEnv: options.missingEnv ?? (() => []),
    log: kLog,
    now: options.now,
  });
}

/** 两台插座：型号都在内置表里，零网络开销 */
const kPlugDevices = [
  { did: 'd1', name: '书房插座', model: 'chuangmi.plug.212a01', isOnline: true },
  { did: 'd2', name: '卧室插座', model: 'iot.plug.jdls1', isOnline: false },
];

/* ---------- 清单 ---------- */

test('清单：正常枚举，条数与来源一致且带上在线状态', async () => {
  const { session } = stubSession({ devices: kPlugDevices });
  const devices = makeDevices({ session: () => session });

  const result = await devices.list();

  assert.equal(result.kind, 'ok');
  assert.equal(result.devices.length, 2, '条数必须与来源返回的一致');
  assert.equal(result.devices[0].name, '书房插座');
  assert.equal(result.devices[0].online, true);
  assert.equal(result.devices[1].online, false, '离线必须如实标出来');
  // 两个型号都在内置表里，所以能确定「支持读数」
  assert.equal(result.devices[0].readable, 'yes');
});

test('清单：读取出错时报失败，绝不返回空数组', async () => {
  const session = {
    getDevices: async () => {
      throw new Error('接口 502');
    },
    readProperties: async () => [],
  };
  const devices = makeDevices({ session: () => session });

  const result = await devices.list();

  assert.equal(result.kind, 'failed', '读取失败不能伪装成「没有设备」');
  assert.match(result.reason, /502/, '服务端给的原因要带出来');
});

test('清单：来源返回空（超时）也报失败而不是零台', async () => {
  const { session } = stubSession({ devices: undefined });
  const devices = makeDevices({ session: () => session });

  const result = await devices.list();

  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /没有返回/);
});

test('清单：账号下确实没有设备时如实返回空清单', async () => {
  const { session } = stubSession({ devices: [] });
  const devices = makeDevices({ session: () => session });

  const result = await devices.list();

  // 与「读取失败」必须分得开：这里是真的没有设备
  assert.equal(result.kind, 'ok');
  assert.deepEqual(result.devices, []);
});

test('清单：通道未就绪时说明缺哪些变量名，且不含取值', async () => {
  const devices = makeDevices({
    session: () => undefined,
    missingEnv: () => ['MI_USER_ID', 'MI_PASSWORD'],
  });

  const result = await devices.list();

  assert.equal(result.kind, 'unavailable');
  assert.deepEqual(result.missingEnv, ['MI_USER_ID', 'MI_PASSWORD']);
  // 只给变量名：凭据本身不能出现在响应里
  assert.doesNotMatch(JSON.stringify(result), /MI_PASSWORD=/);
});

test('清单：能力关闭时报告关了，且不发任何请求', async () => {
  const { session, calls } = stubSession({ devices: kPlugDevices });
  const devices = makeDevices({ session: () => session, config: { enabled: false } });

  const result = await devices.list();

  assert.equal(result.kind, 'disabled');
  assert.match(result.reason, /DEVICES_ENABLED=0/, '开关名是唯一能照办的下一步');
  assert.equal(calls.getDevices, 0, '关闭时绝不发米家请求');
});

/* ---------- 读数 ---------- */

test('读数：正常读到数值、单位与时间', async () => {
  const { session } = stubSession({ devices: kPlugDevices });
  const devices = makeDevices({ session: () => session });

  const result = await devices.read('书房插座');

  assert.equal(result.kind, 'ok');
  assert.equal(result.cached, false, '第一次读不是复用');
  assert.ok(Number.isFinite(result.at), '要带数据时间');
  const power = result.readings.find((item) => item.slot === 'power');
  assert.ok(power, '内置型号有功率属性');
  // chuangmi.plug.212a01 的功率换算系数是 0.01（实测确认过）
  assert.equal(power.value, 0.42);
  assert.equal(power.unit, '瓦');
  assert.equal(power.unitConfirmed, true);
});

test('读数：离线设备不发起属性读取', async () => {
  const { session, calls } = stubSession({ devices: kPlugDevices });
  const devices = makeDevices({ session: () => session });

  const result = await devices.read('卧室插座');

  assert.equal(result.kind, 'failed');
  assert.equal(result.stage, 'offline');
  assert.match(result.reason, /离线/);
  // 关键：离线就一个 RPC 都不发——既浪费时间，也会被网关拒绝
  assert.equal(calls.readProperties.length, 0, '离线不该发起读取');
  assert.doesNotMatch(JSON.stringify(result), /\d+ 瓦/, '失败响应里不许有数值');
});

test('读数：超时报失败且不含数值，与「读到 0」分开', async () => {
  const session = {
    getDevices: async () => kPlugDevices,
    // 永不返回：模拟休眠设备挂到超时
    readProperties: () => new Promise(() => {}),
  };
  const devices = makeDevices({ session: () => session });

  // `withTimeout` 的定时器是 unref 的（服务端常驻进程里不该被它吊住），
  // 而这里没有 HTTP server 撑着事件循环：不自己保活，超时永远不会触发，
  // 测试就会以「Promise still pending」被取消，而不是真的走到超时分支。
  const keepAlive = setInterval(() => {}, 10);
  let result;
  try {
    result = await devices.read('书房插座');
  } finally {
    clearInterval(keepAlive);
  }

  assert.equal(result.kind, 'failed');
  assert.equal(result.stage, 'read');
  assert.match(result.reason, /没有响应|没有读到/);
  assert.equal('readings' in result, false, '超时时不许带任何读数');
});

test('读数：型号无法解析时说明要去补规格，而不是让人重试', async () => {
  // 规格库探不到 → resolveDeviceSpec 返回 undefined
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('规格库不可达');
  };
  try {
    const { session } = stubSession({
      devices: [{ did: 'd9', name: '奇怪的灯', model: 'brand.unknown.x1', isOnline: true }],
    });
    const devices = makeDevices({ session: () => session });

    const result = await devices.read('奇怪的灯');

    assert.equal(result.kind, 'failed');
    assert.equal(result.stage, 'spec');
    assert.match(result.reason, /查不到|读数方式/);
    assert.doesNotMatch(JSON.stringify(result), /"value"/, '解析不出就一个数值都不给');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('读数：网关报属性不存在时说明不支持这项读数', async () => {
  // 属性不存在：-704040003（跨型号套用编号时就是这个）
  const { session } = stubSession({
    devices: kPlugDevices,
    readProperties: (_did, props) =>
      props.map((prop) => ({ siid: prop.siid, piid: prop.piid, code: -704040003 })),
  });
  const devices = makeDevices({ session: () => session });

  const result = await devices.read('书房插座');

  assert.equal(result.kind, 'failed');
  assert.match(result.reason, /不支持测电|没有可用的读数/);
  assert.doesNotMatch(JSON.stringify(result), /\d+ 瓦/);
});

test('读数：设备不在清单中时报没有找到，不猜目标', async () => {
  const { session, calls } = stubSession({ devices: kPlugDevices });
  const devices = makeDevices({ session: () => session });

  const result = await devices.read('客厅插座');

  assert.equal(result.kind, 'not-found');
  assert.match(result.reason, /没有名为「客厅插座」/);
  assert.equal(calls.readProperties.length, 0);
});

test('读数：重名设备要求先改名，不随便挑一台', async () => {
  const { session, calls } = stubSession({
    devices: [
      { did: 'a', name: '插座', model: 'chuangmi.plug.212a01', isOnline: true },
      { did: 'b', name: '插座', model: 'iot.plug.jdls1', isOnline: true },
    ],
  });
  const devices = makeDevices({ session: () => session });

  const result = await devices.read('插座');

  assert.equal(result.kind, 'not-found');
  assert.match(result.reason, /2 台/, '要说清有几台撞名');
  assert.equal(calls.readProperties.length, 0, '不确定是哪台就不读');
});

/* ---------- 频率限制 ---------- */

test('读数：间隔内复用上一次结果并标 cached，间隔外重新读', async () => {
  const { session, calls } = stubSession({ devices: kPlugDevices });
  let clock = 1_000_000;
  const devices = makeDevices({
    session: () => session,
    config: { minIntervalSeconds: 10 },
    now: () => clock,
  });

  const first = await devices.read('书房插座');
  assert.equal(first.cached, false);

  // 5 秒后：仍在间隔内，复用
  clock += 5000;
  const second = await devices.read('书房插座');
  assert.equal(second.kind, 'ok');
  assert.equal(second.cached, true, '间隔内必须标明是复用');
  assert.equal(calls.readProperties.length, 1, '间隔内不该再发 RPC');
  assert.equal(second.at, first.at, '复用时要给数据时间，让人知道这是什么时候的值');

  // 再过 6 秒：超出间隔，重新读
  clock += 6000;
  const third = await devices.read('书房插座');
  assert.equal(third.cached, false);
  assert.equal(calls.readProperties.length, 2);
});

test('读数：失败结果不进缓存，下一次必须真读', async () => {
  let attempt = 0;
  const session = {
    getDevices: async () => kPlugDevices,
    readProperties: async (_did, props) => {
      attempt += 1;
      // 第一次全部失败，第二次成功
      return props.map((prop) => ({
        siid: prop.siid,
        piid: prop.piid,
        code: attempt === 1 ? -704040003 : 0,
        value: 100,
      }));
    },
  };
  const devices = makeDevices({ session: () => session, config: { minIntervalSeconds: 60 } });

  const first = await devices.read('书房插座');
  assert.equal(first.kind, 'failed');

  const second = await devices.read('书房插座');
  // 缓存失败结果会让「稍后再试」永远试不出东西
  assert.equal(second.kind, 'ok', '失败不该被缓存');
  assert.equal(attempt, 2);
});

test('读数：能力关闭时报告关了', async () => {
  const { session, calls } = stubSession({ devices: kPlugDevices });
  const devices = makeDevices({ session: () => session, config: { enabled: false } });

  const result = await devices.read('书房插座');

  assert.equal(result.kind, 'disabled');
  assert.match(result.reason, /DEVICES_ENABLED=0/);
  assert.equal(calls.getDevices, 0);
});
