import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectDeviceQuery,
  homeDeviceTool,
  resolveHomeDeviceConfig,
} from '../packages/openai/dist/tools/home-device.js';
import {
  clearDeviceSpecCache,
  resolveDeviceSpecFromCatalog,
} from '../packages/openai/dist/tools/device-spec.js';

/**
 * 米家设备问答：问法识别、动作分发、按真实清单定位设备。
 *
 * 这里的每一条几乎都是线上实测踩出来的，不是构造出来的：
 *
 * 1. **动作由模型选，参数不靠规则猜。** 早期版本在规则层用停用词表切问句取设备名，
 *    「现在功耗多少，全部功耗」切出「，全部」，于是去查一台叫这个名字的设备。
 *    现在规则层只交原话，`action` 由模型按 schema 选，设备名一律拿运行时清单反查。
 * 2. **读数必须与本次读取逐字一致，读不到就说读不到。** `code != 0` 的项不能当成
 *    0 播报——「待机 0 瓦」和「没读到」对用户的意义完全相反。
 * 3. **不猜设备。** 多台都对得上时追问，绝不替用户挑一台然后再报一个数。
 */

const kCtx = (session, overrides = {}) => ({
  location: '',
  homeDevice: { enabled: true, maxDevices: 6, queryTimeout: 2000, specTimeout: 2000 },
  miDevice: session ? () => session : undefined,
  ...overrides,
});

/**
 * 属性值表：按 `siid/piid` 给值。
 *
 * 两台真实设备的计量属性位置完全不同（`chuangmi.plug.212a01` 在 `siid=5`，
 * `iot.plug.jdls1` 在 `siid=3`），所以回包必须按**被请求的属性**拼，否则测试会
 * 悄悄只验证到其中一台。
 */
const kValues = {
  '2/1': true, // 开关
  '2/6': 32, // 插座自身温度
  '5/6': 1087, // 插座功率（实测读数）
  '5/3': 220, // 电压
  '5/2': 5, // 电流
  '5/1': 100, // 累计电量（单位未确认）
  '3/2': 0.5, // 空调卧室功率
  '3/5': 221,
  '3/4': 0.1,
  '3/1': 2, // 累计电量（kWh）
};

const kDevices = [
  { did: 'd1', name: '米家智能插座2 蓝牙网关版', model: 'chuangmi.plug.212a01', isOnline: true },
  { did: 'd2', name: '空调开关', model: 'iot.plug.jdls1', isOnline: false },
  { did: 'd3', name: '空调卧室', model: 'iot.plug.jdls1', isOnline: true },
];

const kRows = (props) =>
  props.map((prop) => ({
    siid: prop.siid,
    piid: prop.piid,
    code: 0,
    value: kValues[`${prop.siid}/${prop.piid}`],
  }));

const kSession = (overrides = {}) => ({
  getDevices: async () => kDevices,
  readProperties: async (_did, props) => kRows(props),
  ...overrides,
});

const ask = (text) => [{ role: 'user', content: text }];

// ── 1. 问法识别 ────────────────────────────────────────────────────────────

test('问法识别：清单、读数、时间段三种语境，控制与闲聊不接管', () => {
  assert.deepEqual(detectDeviceQuery('我有哪些设备'), { scope: 'status' });
  assert.deepEqual(detectDeviceQuery('我家有几台设备'), { scope: 'status' });
  assert.deepEqual(detectDeviceQuery('插座开着吗'), { scope: 'status' });
  assert.deepEqual(detectDeviceQuery('现在功耗多少'), { scope: 'power' });
  assert.deepEqual(detectDeviceQuery('现在功耗多少，全部功耗'), { scope: 'power' });

  // 时间段统计单独一条分支：接口答不了，要如实说清楚而不是拿当前读数冒充
  assert.deepEqual(detectDeviceQuery('本月功耗多少'), { scope: 'period' });
  assert.deepEqual(detectDeviceQuery('今天用了多少电'), { scope: 'period' });

  // 控制指令、闲聊都不该被设备问答接管
  assert.equal(detectDeviceQuery('帮我打开插座'), undefined);
  assert.equal(detectDeviceQuery('你有哪些功能'), undefined);
  assert.equal(detectDeviceQuery('金价多少'), undefined);
});

test('规则层只交原话：不替模型挑动作、不抠设备名', () => {
  // 早期版本这里会给出 { action: 'list' } / { action: 'power', device: '插座' }，
  // 而「，全部」这种切法直接导致线上答成「没有找到叫「，全部」的设备」。
  assert.deepEqual(homeDeviceTool.ruleArgs(ask('我有哪些设备'), {}), { query: '我有哪些设备' });
  assert.deepEqual(homeDeviceTool.ruleArgs(ask('插座现在功耗多少'), {}), {
    query: '插座现在功耗多少',
  });
  assert.deepEqual(homeDeviceTool.ruleArgs(ask('现在功耗多少，全部功耗'), {}), {
    query: '现在功耗多少，全部功耗',
  });
});

test('工具定义把能力面显式枚举给模型', () => {
  const spec = homeDeviceTool.describe(kCtx(kSession()));
  assert.equal(spec.function.name, 'home_device');
  assert.deepEqual(spec.function.parameters.properties.action.enum, ['list', 'power', 'total']);
  assert.deepEqual(spec.function.parameters.required, ['action', 'query']);
});

// ── 2. 清单分支 ────────────────────────────────────────────────────────────

test('清单：播报全部设备，离线会标注', async () => {
  const outcome = await homeDeviceTool.run({ action: 'list', query: '我有哪些设备' }, kCtx(kSession()));
  assert.equal(outcome.kind, 'reply');
  assert.equal(outcome.reason, 'result');
  assert.match(outcome.text, /一共 3 台设备/);
  assert.match(outcome.text, /米家智能插座2 蓝牙网关版/);
  assert.match(outcome.text, /空调开关（离线）/);
});

test('清单：超过上限时说明还有几台没列出来，不静默截断', async () => {
  const ctx = kCtx(kSession(), {
    homeDevice: { enabled: true, maxDevices: 2, queryTimeout: 2000, specTimeout: 2000 },
  });
  const outcome = await homeDeviceTool.run({ action: 'list', query: '我家有几台设备' }, ctx);
  assert.match(outcome.text, /一共 3 台设备/);
  assert.match(outcome.text, /还有 1 台没有列出来/);
});

// ── 3. 单台读数 ────────────────────────────────────────────────────────────

test('读数：功率、电压、电流、开关状态都来自本次读取，不经换算', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '插座', query: '插座现在功耗多少' },
    kCtx(kSession()),
  );
  assert.equal(outcome.kind, 'reply');
  assert.equal(outcome.reason, 'result');
  assert.match(outcome.text, /^米家智能插座2 蓝牙网关版 /);
  assert.match(outcome.text, /正在通电/);
  // 原始值 1087 按 0.01 瓦一档换算是 10.87 瓦，与米家 App 显示的 10 瓦一致。
  // 早期版本按 1:1 播报「1087 瓦」，与 App 差两个数量级，是线上真实错报。
  assert.match(outcome.text, /当前功率 10\.87 瓦/);
  assert.match(outcome.text, /电压 220 伏、电流 0\.05 安/);
  assert.equal(/1087 瓦/.test(outcome.text), false, '原始值不能直接当成瓦播报');
  // 单位未确认时必须如实说明，绝不换算成度数
  assert.match(outcome.text, /累计电量读数 100（单位未确认）/);
  assert.equal(/度电|度数/.test(outcome.text), false);
});

test('读数：换一台型号不同、属性位置不同的设备也能读对', async () => {
  const seen = [];
  const session = kSession({
    readProperties: async (did, props) => {
      seen.push({ did, props: props.map((p) => `${p.siid}/${p.piid}`) });
      return kRows(props);
    },
  });
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '空调卧室', query: '空调卧室现在功耗多少' },
    kCtx(session),
  );
  assert.equal(outcome.reason, 'result');
  // iot.plug.jdls1 的功率在 3/2，不是插座那台的 5/6
  assert.equal(seen[0].did, 'd3');
  assert.ok(seen[0].props.includes('3/2'));
  assert.match(outcome.text, /当前功率 0.5 瓦/);
  assert.match(outcome.text, /设备累计用电 2 千瓦时/);
});

test('读数：多台能对上时不挑一台，要求说全名', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '空调', query: '空调现在功耗多少' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'clarify');
  assert.match(outcome.text, /2 台都能对上/);
  assert.equal(/\d+\s*瓦/.test(outcome.text), false, '追问时不能出现任何读数');
});

test('读数：名字对不上任何设备时列出真实清单，不猜', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '电饭煲', query: '电饭煲现在功耗多少' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'clarify');
  assert.match(outcome.text, /没有找到叫「电饭煲」的设备/);
  assert.match(outcome.text, /米家智能插座2 蓝牙网关版/);
  assert.equal(/\d+\s*瓦/.test(outcome.text), false);
});

test('读数：设备离线时说明离线，不返回任何数值', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '空调开关', query: '空调开关现在功耗多少' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'unavailable');
  assert.match(outcome.text, /离线/);
  assert.equal(/\d+\s*瓦/.test(outcome.text), false);
});

test('读数：属性不存在时说明不支持测电，不把读不到当成 0', async () => {
  const session = kSession({
    readProperties: async (_did, props) =>
      props.map((prop) => ({ siid: prop.siid, piid: prop.piid, code: -704040003 })),
  });
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '插座', query: '插座现在功耗多少' },
    kCtx(session),
  );
  assert.equal(outcome.reason, 'unavailable');
  assert.match(outcome.text, /不支持测电/);
  assert.equal(/\d+\s*瓦/.test(outcome.text), false);
});

test('读数：本次读取失败（超时/无响应）不会沿用上一次的数值', async () => {
  const session = kSession({ readProperties: async () => undefined });
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '插座', query: '插座现在功耗多少' },
    kCtx(session),
  );
  assert.equal(outcome.reason, 'unavailable');
  assert.match(outcome.text, /没有响应/);
  assert.equal(/\d+\s*瓦/.test(outcome.text), false);
});

// ── 4. 合计 ────────────────────────────────────────────────────────────────

test('合计：模型选了 total 就逐台读再求和', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'total', query: '现在功耗多少，全部功耗' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'result');
  // 插座原始值 1087 按 0.01 折成 10.87 瓦；空调卧室规格步长 1，0.5 就是 0.5 瓦。
  // 合计按 0.1 瓦取整播报（10.87 + 0.5 = 11.37 → 11.4）。
  assert.match(outcome.text, /合计 11\.4 瓦/);
  assert.match(outcome.text, /米家智能插座2 蓝牙网关版 10\.87 瓦/);
  assert.match(outcome.text, /空调卧室 0\.5 瓦/);
  assert.equal(/1087 瓦/.test(outcome.text), false, '原始值不能进合计');
});

test('合计：模型把「全部功耗」标成单台时不追问设备，仍按合计答', async () => {
  // 线上原样复现：问句里没有设备名，旧版本于是答「没有找到叫「，全部」的设备」
  const outcome = await homeDeviceTool.run(
    { action: 'power', device: '，全部', query: '现在功耗多少，全部功耗' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'result');
  assert.equal(/没有找到叫/.test(outcome.text), false, '不得再拿「，全部」当设备名');
  assert.match(outcome.text, /合计 11\.4 瓦/);
});

test('合计：读不到的设备不算 0，要说明哪几台没算进去', async () => {
  const session = kSession({
    readProperties: async (did, props) =>
      did === 'd3'
        ? props.map((prop) => ({ siid: prop.siid, piid: prop.piid, code: -704040003 }))
        : kRows(props),
  });
  const outcome = await homeDeviceTool.run(
    { action: 'total', query: '全部功耗多少' },
    kCtx(session),
  );
  assert.equal(outcome.reason, 'result');
  assert.match(outcome.text, /合计 10\.9 瓦/);
  assert.match(outcome.text, /空调卧室（不支持测电）/);
});

// ── 5. 计数 ────────────────────────────────────────────────────────────────

test('计数：问几台时数个数，不是读数值', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'power', query: '我家有几个插座' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'result');
  assert.match(outcome.text, /^有 1 台：米家智能插座2 蓝牙网关版。/);
  assert.equal(/\d+\s*瓦/.test(outcome.text), false);
});

// ── 6. 时间段统计 ─────────────────────────────────────────────────────────

test('时间段统计：直说接口没有按月按天的统计，不给数字', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'power', query: '本月功耗多少' },
    kCtx(kSession()),
  );
  assert.equal(outcome.reason, 'unavailable');
  assert.match(outcome.text, /没有按月、按天的统计/);
  assert.match(outcome.text, /米家 App/);
  assert.equal(/\d+\s*(瓦|度)/.test(outcome.text), false);
});

// ── 7. 关闭与未登录 ───────────────────────────────────────────────────────

test('关闭后工具整体不可用：enabled 为 false，run 也不执行', async () => {
  const ctx = kCtx(kSession(), {
    homeDevice: { enabled: false, maxDevices: 6, queryTimeout: 2000, specTimeout: 2000 },
  });
  assert.equal(homeDeviceTool.enabled(ctx), false);
  assert.equal(resolveHomeDeviceConfig(ctx).enabled, false);
  assert.equal(await homeDeviceTool.run({ action: 'list', query: '我有哪些设备' }, ctx), undefined);
});

test('米家还没登录时说明情况，不抛错', async () => {
  const outcome = await homeDeviceTool.run(
    { action: 'list', query: '我有哪些设备' },
    kCtx(undefined),
  );
  assert.equal(outcome.reason, 'unavailable');
  assert.match(outcome.text, /还没有连上/);
});

// ── 8. 规格库的换算系数 ───────────────────────────────────────────────────

/**
 * 这一组守的是「1087 瓦」那类错报的根：规格里给不出档位时，**绝不能默认按 1 算**。
 *
 * 用桩掉的 fetch 返回两份规格，只差 `value-range` 一项：有步长的必须带出系数，
 * 没有的必须留空（留空于播报端表现为不加单位、不进合计）。
 */
const withStubbedFetch = async (services, run) => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).includes('/instances?')
      ? { instances: [{ model: 'fake.model.x', type: 'urn:fake:x:1' }] }
      : { services };
    return { ok: true, json: async () => body };
  };
  try {
    clearDeviceSpecCache();
    return await run();
  } finally {
    globalThis.fetch = original;
    clearDeviceSpecCache();
  }
};

test('规格有 value-range 时按步长推出换算系数', async () => {
  const spec = await withStubbedFetch(
    [
      {
        iid: 5,
        properties: [
          {
            iid: 6,
            unit: 'watt',
            format: 'uint32',
            'value-range': [0, 65535, 0.01],
            access: ['read'],
          },
        ],
      },
    ],
    () => resolveDeviceSpecFromCatalog('fake.model.x', { timeout: 500 }),
  );
  assert.equal(spec.power.siid, 5);
  assert.equal(spec.power.piid, 6);
  assert.equal(spec.power.scale, 0.01);
});

test('规格没有 value-range 时不给系数，调用方据此不许说瓦', async () => {
  const spec = await withStubbedFetch(
    [
      {
        iid: 5,
        properties: [{ iid: 6, unit: 'watt', format: 'uint32', access: ['read'] }],
      },
    ],
    () => resolveDeviceSpecFromCatalog('fake.model.x', { timeout: 500 }),
  );
  assert.equal(spec.power.siid, 5);
  assert.equal(spec.power.scale, undefined, '没有步长就必须留空，不能默认 1');
});
