import assert from 'node:assert/strict';
import test from 'node:test';

import { MIoT } from '../packages/miot/dist/index.js';

/**
 * `getProperty` / `setProperty` 接受可选 `did`（tasks 1.1）。
 *
 * 这个参数是设备问答能成立的前提：插座、开关不在 `account.device` 里，它们的 did
 * 只存在于设备清单。缺省行为必须**逐字保持原样**——音箱通道的既有调用方（`/say`、
 * 播报、`doAction`）全都依赖「不传 did 就是账号那台设备」。
 *
 * 断言的是**发给网关的请求体**，而不是返回值：`did` 从哪个位置取、有没有被拼进
 * 正确的字段，只有请求体看得出来。
 */
function fakeMIoT(account = { did: 'speaker-did', device: { did: 'speaker-did' } }) {
  const calls = [];
  const miot = new MIoT({ ...account, pass: {} });
  // 拦在 `_callMIoTSpec` 这一层：往下的加密/HTTP 与本次改动无关，
  // 而 `did` 是否进了 `params` 正是要验的东西。
  miot._callMIoTSpec = async (command, params, datasource) => {
    calls.push({ command, params, datasource });
    return params.map(() => ({ code: 0, value: 7 }));
  };
  return { miot, calls };
}

test('getProperty 传入 did：请求体里就是传入的那个 did', async () => {
  const { miot, calls } = fakeMIoT();

  await miot.getProperty(5, 6, 'plug-did');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'prop/get');
  assert.deepEqual(calls[0].params, [{ did: 'plug-did', siid: 5, piid: 6 }]);
});

test('getProperty 不传 did：仍然是账号那台设备（既有调用方行为不变）', async () => {
  const { miot, calls } = fakeMIoT();

  await miot.getProperty(2, 1);

  assert.deepEqual(calls[0].params, [{ did: 'speaker-did', siid: 2, piid: 1 }]);
});

test('setProperty 传入 did：请求体里带上 did 与 value', async () => {
  const { miot, calls } = fakeMIoT();

  await miot.setProperty(3, 1, true, 'switch-did');

  assert.equal(calls[0].command, 'prop/set');
  assert.deepEqual(calls[0].params, [{ did: 'switch-did', siid: 3, piid: 1, value: true }]);
});

test('setProperty 不传 did：仍用账号设备', async () => {
  const { miot, calls } = fakeMIoT();

  await miot.setProperty(2, 1, false);

  assert.deepEqual(calls[0].params, [{ did: 'speaker-did', siid: 2, piid: 1, value: false }]);
});

test('readProperties 一次请求读多项，datasource 默认 2（下发 rpc 取最新值）', async () => {
  const { miot, calls } = fakeMIoT();

  const rows = await miot.readProperties('plug-did', [
    { siid: 5, piid: 6 },
    { siid: 5, piid: 3 },
  ]);

  assert.equal(calls.length, 1, '批量读只发一次请求');
  assert.equal(calls[0].datasource, 2, '默认要设备返回的最新值，不是缓存');
  assert.deepEqual(
    calls[0].params.map((item) => [item.did, item.siid, item.piid]),
    [
      ['plug-did', 5, 6],
      ['plug-did', 5, 3],
    ],
  );
  assert.equal(rows.length, 2);
});

test('readProperties 空属性列表：不发明知道没有内容的请求', async () => {
  const { miot, calls } = fakeMIoT();
  assert.deepEqual(await miot.readProperties('plug-did', []), []);
  assert.equal(calls.length, 0);
});
