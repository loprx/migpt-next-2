import assert from 'node:assert/strict';
import test from 'node:test';

import { attachCapture, currentCapture, currentTraceId, runWithTrace } from '../packages/server/dist/trace.js';

/**
 * 链路标识（tasks 5.1）。
 *
 * 这一层的全部价值是「任意深度的下游代码都能拿到同一个标识」，所以三条测试分别对应
 * 三件会真正搞坏链路的事：
 *
 * 1. 异步里取不到 → 工具执行、模型作答各自拿到空，链路永远是断的；
 * 2. 并发请求串了 → 两条记录互相污染，比没有记录更难查；
 * 3. 不在链路里却造出一个标识 → 「这条记录属于哪个请求」变成假的。
 */

test('同步与嵌套异步里都能取到同一个标识', async () => {
  const seen = [];
  await runWithTrace(async () => {
    seen.push(currentTraceId());
    // 工具执行是异步的，且常常再套一层
    await new Promise((resolve) => setTimeout(resolve, 1));
    seen.push(currentTraceId());
    await Promise.resolve().then(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      seen.push(currentTraceId());
    });
  });

  assert.equal(seen.length, 3);
  assert.ok(seen[0], '链路里必须有标识');
  assert.equal(new Set(seen).size, 1, '四段共用同一个标识，否则链路是断的');
});

test('并发请求不串：各自拿到自己的标识', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      runWithTrace(async () => {
        // 交错执行：让每个链路都在别人的异步间隙里跑
        await new Promise((resolve) => setTimeout(resolve, (8 - i) % 3));
        return currentTraceId();
      }),
    ),
  );

  assert.equal(results.filter(Boolean).length, 8);
  assert.equal(new Set(results).size, 8, '并发复用仓库里的同一个 storage 时最容易串');
});

test('未 run 时返回 undefined，不凭空造标识', () => {
  // 启动自检、定时清理这类路径不在任何请求里：给它们造标识会让归属变成假的
  assert.equal(currentTraceId(), undefined);
});

test('外部自带标识时沿用，且形状不合法就重新生成', async () => {
  let used;
  runWithTrace(() => {
    used = currentTraceId();
  }, 'external-trace-001');
  assert.equal(used, 'external-trace-001', '跨进程要能接上外部调用方的链路');

  const bad = [];
  for (const incoming of ['has/slash', 'has space', '', 42, undefined]) {
    runWithTrace(() => {
      bad.push(currentTraceId());
    }, incoming);
  }
  for (const value of bad) {
    assert.ok(value, '形状不合法时也要有一个可用标识');
    assert.match(value, /^[A-Za-z0-9._-]+$/, '标识要能放进 URL 路径');
    assert.notEqual(value, 'has/slash');
  }
});

test('嵌套调用沿外层标识，不重新生成', () => {
  let outer;
  let inner;
  runWithTrace(() => {
    outer = currentTraceId();
    // 工具执行内部再开一层是常态：它必须还在同一条链路里
    runWithTrace(() => {
      inner = currentTraceId();
    }, 'should-be-ignored');
  }, 'outer-001');

  assert.equal(outer, 'outer-001');
  assert.equal(inner, 'outer-001', '内层另起标识会把一次提问拆成两条记录');
});

test('runWithTrace 返回 run 的结果，异步也照常 await', async () => {
  assert.equal(runWithTrace(() => 7), 7);
  const value = await runWithTrace(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return 'done';
  });
  assert.equal(value, 'done');
});

/**
 * 采集器挂载（tasks 1.3）。
 *
 * 这三条对应三件会让证据归错地方的事：挂不上（这次没记录）、串到别的请求
 * （两条记录互相污染）、不在链路里却挂上一个（凭空多出一条没主的数据）。
 */
test('同一链路内取得到挂上去的采集器', () => {
  const capture = { step() {}, finish() {} };
  let seen;
  runWithTrace(() => {
    attachCapture(capture);
    seen = currentCapture();
  });
  assert.equal(seen, capture);
});

test('并发链路互不可见：各挂各的采集器', async () => {
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      runWithTrace(async () => {
        const mine = { step() {}, finish() {}, id: i };
        attachCapture(mine);
        await new Promise((resolve) => setTimeout(resolve, (6 - i) % 3));
        return currentCapture()?.id;
      }),
    ),
  );
  assert.deepEqual(results.sort((a, b) => a - b), [0, 1, 2, 3, 4, 5]);
});

test('不在链路里时返回 undefined，挂载也是空操作', () => {
  assert.equal(currentCapture(), undefined);
  // 挂不上不能抛：调用方在入口处无条件调用它
  assert.doesNotThrow(() => attachCapture({ step() {}, finish() {} }));
  assert.equal(currentCapture(), undefined);
});
