import assert from 'node:assert/strict';
import test from 'node:test';

import { installDom } from './fixtures/dom-shim.mjs';

/**
 * 导航清单（tasks 3.4）。
 *
 * `main.ts` 在导入时就要取 `#app`、构造整个壳，Node 里导不进来，所以清单放在
 * `nav.ts`、由测试入口再导出。这里断言的是「注册了什么」，不涉及渲染：
 *
 * 1. 八项全在，`id` 唯一——重复的 `id` 会让 hash 路由永远只命中第一个；
 * 2. 顺序就是侧栏顺序，且「设置」在末尾（新加的一页不该插到既有位置中间）；
 * 3. 每一项都带可调用的 `handler`：`ready: false` 那一档退场之后，没有 handler
 *    的入口就是一个点了没反应的按钮。
 */

installDom();

const { navPlan } = await import('../packages/console/dist/test/pages.js');

/** 当前应有的全部页面，顺序即侧栏顺序 */
const kExpected = [
  ['overview', '概览'],
  ['debug', '调试'],
  ['requests', '请求记录'],
  ['tools', '工具'],
  ['devices', '设备'],
  ['sessions', '会话'],
  ['memory', '记忆'],
  ['settings', '设置'],
];

test('八个页面全部注册，顺序与侧栏一致', () => {
  const plan = navPlan(() => {});

  assert.deepEqual(
    plan.map((entry) => [entry.id, entry.label]),
    kExpected,
    '导航清单要与预期逐项一致（顺序即侧栏顺序）',
  );
});

test('每项都有 handler：没有数据源的入口不该留着', () => {
  for (const entry of navPlan(() => {})) {
    assert.equal(
      typeof entry.handler,
      'function',
      `${entry.id} 缺少 handler：侧栏会渲染出一个点了没反应的按钮`,
    );
  }
});

test('id 唯一：重复会让 hash 路由只命中第一个', () => {
  const ids = navPlan(() => {}).map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length, `导航 id 有重复：${ids.join(',')}`);
});

test('设置页在末尾，且排在任何其它页面之后', () => {
  const ids = navPlan(() => {}).map((entry) => entry.id);
  assert.equal(ids.indexOf('settings'), ids.length - 1);
});

test('onUnauthorized 作为参数注入：401 处置集中在外壳', () => {
  // 只断言「能传进去」，不真的调用 handler（那会立刻发出真实请求，而这一层不测页面行为）：
  // 建一个会抛的回调，若构造清单时就调用了它，这个测试会先炸
  const plan = navPlan(() => {
    throw new Error('构造导航清单时不该调用 onUnauthorized');
  });
  assert.equal(plan.length, kExpected.length);
});
