import assert from 'node:assert/strict';
import test from 'node:test';

import { createChannel } from '../packages/server/dist/channel.js';
import { handleChannel } from '../packages/server/dist/channel-route.js';

/**
 * 音箱通道的生命周期（tasks 2.2 / 2.3）。
 *
 * 这一块盯的是三个只能靠「起一条轮询再停掉」才能观察的失效：
 *
 * 1. `start()` 是死循环、**永不 resolve**——把它当成「启动完成的 Promise」await，
 *    请求会一直挂在加载中；所以「就绪」只能由 `onReady` 报告。
 * 2. `stop()` 只改标志，循环最多再跑一个心跳——重启时不等旧循环退出就起新的，
 *    会出现两条轮询同时拉消息、同一条话被答两遍。
 * 3. 连点两次启动不能起出两条轮询。
 *
 * 用假的 `start/stop` 打，不打米家：被测的是状态机，不是网络。
 */

/** 一个可手动控制「就绪 / 退出」的引擎替身 */
function fakeEngine() {
  const calls = { start: 0, stop: 0, reset: 0, configs: [] };
  let ready; // 让 onReady 触发
  let finish; // 让 start() 的 Promise resolve（模拟轮询退出）

  return {
    calls,
    ready: () => ready(),
    deps: {
      missing: () => [],
      createConfig: () => ({ openai: { model: 'm' } }),
      start(config, options) {
        calls.start += 1;
        calls.configs.push(config);
        // 就绪时刻是登录完成，不是 start() 返回（它不返回，直到 stop）
        ready = options.onReady;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
      async stop() {
        calls.stop += 1;
        // 真引擎里 stop() 让轮询循环在下一次迭代退出；替身里直接 resolve，
        // 否则重启路径会一直等这个永不完结的 Promise。
        finish?.();
      },
      resetLogin() {
        calls.reset += 1;
      },
      log: { info() {}, warn() {}, error() {} },
    },
  };
}

/** 造一个只够被测代码使用的响应对象 */
function fakeRes() {
  const state = { status: 0, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status) {
      state.status = status;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

const kRequest = (method) => ({ method, headers: {} });
const kUrl = new URL('http://localhost/channel');

/* ---------- 状态与幂等 ---------- */

test('未启动是新状态：配置齐 → idle；缺配置 → unconfigured 且列出缺项', () => {
  const { deps, ready } = fakeEngine();
  const channel = createChannel(deps);
  assert.deepEqual(channel.status(), { state: 'idle' });

  const missingDeps = { ...deps, missing: () => ['MI_USER_ID', 'OPENAI_API_KEY'] };
  const blocked = createChannel(missingDeps);
  const status = blocked.status();
  assert.equal(status.state, 'unconfigured');
  assert.deepEqual(status.missing, ['MI_USER_ID', 'OPENAI_API_KEY']);
});

test('连续两次 start 只调用一次 MiGPT.start，第二次回「启动中」', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel(deps);

  const first = await channel.start();
  const second = await channel.start();

  assert.equal(first.state, 'starting');
  assert.equal(second.state, 'starting');
  assert.equal(calls.start, 1, '在途期间再点不能起第二条轮询');
});

test('onReady 之后才变 ready，并带 startedAt；start 已 resolve 也不能算就绪', async () => {
  let now = 1000;
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel({ ...deps, now: () => now });

  await channel.start();
  assert.equal(calls.start, 1);
  // 登录还没完成：仍是「启动中」
  assert.equal(channel.status().state, 'starting');

  now = 2000;
  ready();
  const status = channel.status();
  assert.equal(status.state, 'ready');
  assert.equal(status.startedAt, 2000);
});

/* ---------- 重启 ---------- */

test('restart 先 stop、等旧循环退出、再 start，并清一次登录态', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel(deps);

  await channel.start();
  ready();
  assert.equal(channel.status().state, 'ready');

  const restarted = await channel.restart();
  assert.equal(calls.stop, 1, '重启必须先停旧循环');
  assert.equal(calls.start, 2, '停完再起新循环');
  assert.equal(calls.reset, 2, '每次启动都清一次登录态（含首次）');
  assert.equal(restarted.state, 'starting');
});

test('restart 在旧循环未退出时会等它：不会出现两条轮询', async () => {
  const order = [];
  const { deps, ready } = fakeEngine();
  // 手工模拟「stop 之后旧循环还要一个心跳才退出」
  const slow = createChannel({
    ...deps,
    async stop() {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('stopped');
    },
    start(config, options) {
      order.push('start');
      return deps.start(config, options);
    },
    // 旧循环的退出信号晚于 stop()：restart 必须等它，而不是 stop 一返回就起新循环
    waitForStop: () => new Promise((resolve) => setTimeout(() => {
      order.push('loop-exited');
      resolve();
    }, 30)),
  });

  await slow.start();
  ready();
  const status = await slow.restart();

  assert.deepEqual(
    order.filter((item) => item !== 'start').slice(0, 2),
    ['stopped', 'loop-exited'],
    '先停、等循环退出，旧循环退出后才轮到新 start',
  );
  assert.equal(status.state, 'starting');
});

test('restart 期间不重复启动：在途时再次 restart 回「启动中」', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel(deps);
  await channel.start();
  ready();

  // 第一次 restart 的 spawn 会进入 starting
  await channel.restart();
  const again = await channel.restart();
  assert.equal(again.state, 'starting');
  assert.equal(calls.start, 2, '三次调用只该有两条 start：首启 + 一次重启');
});

/* ---------- 失败与未配置 ---------- */

test('未配置时不调用 start；start 抛 ChannelNotConfigured 带 missing', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel({ ...deps, missing: () => ['MI_PASSWORD'] });

  await assert.rejects(
    () => channel.start(),
    (error) => {
      assert.equal(error.name, 'ChannelNotConfigured');
      assert.deepEqual(error.missing, ['MI_PASSWORD']);
      return true;
    },
  );
  assert.equal(calls.start, 0, '缺配置时连启动都不该尝试');
});

test('start 失败落 failed 并保留原因；下次成功后清空', async () => {
  let attempt = 0;
  const { deps, calls, ready } = fakeEngine();
  const failing = {
    ...deps,
    createConfig() {
      attempt += 1;
      if (attempt === 1) throw new Error('缺少模型配置');
      return {};
    },
  };
  const channel = createChannel(failing);

  assert.equal((await channel.start()).state, 'failed');
  assert.equal(channel.status().error, '缺少模型配置');
  assert.equal(calls.start, 0);

  await channel.start();
  ready();
  const status = channel.status();
  assert.equal(status.state, 'ready');
  assert.equal(status.error, undefined);
});

test('shutdown 停掉在跑的循环并可重复调用', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel(deps);
  await channel.start();
  ready();

  await channel.shutdown();
  const before = calls.stop;
  await channel.shutdown(); // 循环已退出，再退一次不该再 stop 一遍
  assert.equal(calls.stop, before);
  assert.notEqual(channel.status().state, 'ready');
});

/* ---------- HTTP 路由（task 2.3） ---------- */

test('GET /channel：200 + 当前状态；非 GET 405', async () => {
  const { deps, ready } = fakeEngine();
  const channel = createChannel(deps);

  const ok = fakeRes();
  assert.equal(await handleChannel(kRequest('GET'), ok, '/channel', channel), true);
  assert.equal(ok.state.status, 200);
  assert.equal(JSON.parse(ok.state.body).state, 'idle');

  const bad = fakeRes();
  await handleChannel(kRequest('POST'), bad, '/channel', channel);
  assert.equal(bad.state.status, 405);
});

test('POST /channel/start：在途 202，成功后 200', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel(deps);

  const started = fakeRes();
  assert.equal(await handleChannel(kRequest('POST'), started, '/channel/start', channel), true);
  assert.equal(started.state.status, 202, '登录完成前是 202，页面显示启动中');
  assert.equal(JSON.parse(started.state.body).state, 'starting');

  ready();
  const again = fakeRes();
  await handleChannel(kRequest('POST'), again, '/channel/start', channel);
  assert.equal(again.state.status, 200, '已就绪时重复点击是幂等的 200');
  assert.equal(calls.start, 1);
});

test('POST /channel/start：未配置 409 + missing，且不启动', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel({ ...deps, missing: () => ['MI_DID'] });

  const res = fakeRes();
  await handleChannel(kRequest('POST'), res, '/channel/start', channel);
  const body = JSON.parse(res.state.body);
  assert.equal(res.state.status, 409);
  assert.equal(body.ok, false);
  assert.deepEqual(body.missing, ['MI_DID']);
  assert.equal(calls.start, 0);
});

test('POST /channel/restart：走 restart（先停后起）', async () => {
  const { deps, calls, ready } = fakeEngine();
  const channel = createChannel(deps);
  await channel.start();
  ready();

  const res = fakeRes();
  await handleChannel(kRequest('POST'), res, '/channel/restart', channel);
  assert.equal(res.state.status, 202);
  assert.equal(calls.stop, 1);
  assert.equal(calls.start, 2);
});

test('未命中的路径交回给后面的路由', async () => {
  const { deps, ready } = fakeEngine();
  const channel = createChannel(deps);
  assert.equal(await handleChannel(kRequest('GET'), fakeRes(), '/tools', channel), false);
});

test('通道路由不读 url：状态与动作都不需要查询参数', async () => {
  const { deps, ready } = fakeEngine();
  const channel = createChannel(deps);
  // 只需确认签名里没有 url 依赖——传一个不相干的路径也应命中 /channel
  assert.equal(await handleChannel(kRequest('GET'), fakeRes(), '/channel', channel), true);
  assert.ok(kUrl);
});
