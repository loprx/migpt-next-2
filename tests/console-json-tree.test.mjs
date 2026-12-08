import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findButton, findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * JSON 树视图（`add-console-json-tree`）。
 *
 * 这一块的验收标准是「能不能少翻几千字就找到那个键」，所以每条用例都盯着一个会让人
 * 看错的地方：
 *
 * 1. 默认就是树，不是又一段原文；
 * 2. 切到原文再切回树，已展开的层级还在（否则「看一眼原文」的代价是把树重新点一遍）；
 * 3. 复制到的必须是逐字原文——带类型标注或省略号的文本丢进别的工具解不了；
 * 4. 不能解析就明说，不能渲染一棵半截的树；
 * 5. 超限要写出省略了多少，静默截断会被当成数据缺失。
 *
 * 测试桩里点 `<summary>` 不会触发开合，所以断言落在 `open` 属性、`data-json-*` 与
 * 结构上；真实开合由浏览器的原生 `<details>` 保证。
 */

installDom();

const { jsonView } = await import('../packages/console/dist/test/pages.js');

const kSmall = JSON.stringify({
  model: 'gpt-4o-mini',
  stream: true,
  messages: [{ role: 'user', content: '合肥今天天气怎么样' }],
  tools: [],
});

/** 按 data-json-kind 找节点 */
function byKind(root, kind) {
  return findAll(root, (el) => el.dataset?.jsonKind === kind);
}

/** 按 data-json-depth 找节点 */
function byDepth(root, depth) {
  return findAll(root, (el) => el.dataset?.jsonDepth === String(depth));
}

/** 找某个键所在的行（`json-tree__key` 的文本） */
function findByKey(root, key) {
  return findElement(
    root,
    (el) => typeof el.className === 'string' && el.className.includes('json-tree__key') && el.textContent === key,
  );
}

test('默认是树视图，原文默认隐藏', () => {
  const host = makeContainer();
  host.appendChild(jsonView(kSmall, { label: '请求 JSON' }));

  const tree = findElement(host, (el) => typeof el.className === 'string' && el.className === 'json-tree');
  assert.ok(tree, '应当有树容器');
  assert.ok(!tree.hidden, '树默认可见');

  const raw = findElement(host, (el) => typeof el.className === 'string' && el.className.includes('json-tree__raw'));
  assert.ok(raw, '应当有原文容器');
  assert.equal(raw.hidden, true, '原文默认隐藏');

  // 顶层键直接铺开：第一眼就看到 model / stream，不需要先点开一个根节点
  assert.ok(findByKey(host, 'model'), '顶层键 model 直接可见');
  assert.ok(findByKey(host, 'stream'), '顶层键 stream 直接可见');
});

test('对象、数组、四种叶子类型与条目数都能识别', () => {
  const host = makeContainer();
  host.appendChild(
    jsonView(
      JSON.stringify({
        name: '合肥',
        temp: 19,
        raining: false,
        note: null,
        days: [1, 2, 3],
        nested: { a: 1, b: 2, c: 3 },
      }),
      { label: '试调用结果' },
    ),
  );

  // 叶子类型
  for (const kind of ['string', 'number', 'boolean', 'null']) {
    assert.ok(byKind(host, kind).length > 0, `应能识别 ${kind}`);
  }

  // 数组条目数与对象条目数
  const arrayNode = byKind(host, 'array')[0];
  assert.ok(arrayNode, '应有数组节点');
  assert.equal(arrayNode.dataset.jsonCount, '3', '数组 3 项');
  const objectNode = byKind(host, 'object')[0];
  assert.ok(objectNode, '应有对象节点');
  assert.equal(objectNode.dataset.jsonCount, '3', '对象 3 个键');

  // 数字与布尔直接显示值
  assert.match(textOf(host), /19/);
  assert.match(textOf(host), /false/);
  assert.match(textOf(host), /null/);
});

test('默认展开两层，更深层收起', () => {
  const host = makeContainer();
  host.appendChild(
    jsonView(
      JSON.stringify({ l1: { l2: { l3: { l4: 'deep' } } } }),
      { label: '嵌套' },
    ),
  );

  const depth1 = byDepth(host, 1).find((el) => el.tagName === 'DETAILS');
  const depth2 = byDepth(host, 2).find((el) => el.tagName === 'DETAILS');
  const depth3 = byDepth(host, 3).find((el) => el.tagName === 'DETAILS');

  assert.ok(depth1 && depth2 && depth3, '三层容器都应存在');
  assert.ok(depth1.open, '第 1 层默认展开');
  assert.ok(depth2.open, '第 2 层默认展开');
  assert.ok(!depth3.open, '第 3 层默认收起');
});

test('展开深层容器后才出现下一层节点（懒建）', () => {
  const host = makeContainer();
  host.appendChild(jsonView(JSON.stringify({ l1: { l2: { l3: { l4: 'x' } } } }), { label: '懒建' }));

  // 深度 3 的容器默认收起，它的子节点此时不应存在
  assert.equal(byDepth(host, 4).length, 0, '收起状态不建子节点');

  const depth3 = byDepth(host, 3).find((el) => el.tagName === 'DETAILS');
  depth3.open = true;
  depth3.fire('toggle');

  assert.equal(byDepth(host, 4).length, 1, '展开后建出深度 4');
});

test('切到原文后原文可见、树隐藏；切回树时展开层级不丢', () => {
  const host = makeContainer();
  host.appendChild(jsonView(kSmall, { label: '请求 JSON' }));

  // 先把一个默认收起的深层容器手动打开，模拟用户点开过
  const tree = findElement(host, (el) => typeof el.className === 'string' && el.className === 'json-tree');
  const deep = byDepth(host, 2).find((el) => el.tagName === 'DETAILS');
  if (deep) deep.open = true;

  const toggle = findButton(host, '原文');
  assert.ok(toggle, '工具栏应有「原文」按钮');
  toggle.fire('click');

  const raw = findElement(host, (el) => typeof el.className === 'string' && el.className.includes('json-tree__raw'));
  assert.equal(raw.hidden, false, '原文可见');
  assert.equal(tree.hidden, true, '树隐藏');
  assert.equal(toggle.textContent, '树', '按钮改为「树」');
  // 原文是逐字的
  assert.equal(raw.textContent, kSmall);

  toggle.fire('click');
  assert.equal(tree.hidden, false, '切回树后可见');
  assert.equal(raw.hidden, true, '原文重新隐藏');
  if (deep) assert.equal(deep.open, true, '此前打开过的层级仍是打开的');
});

test('复制的是逐字原文，且剪贴板不可用时两种视图都如实提示', async () => {
  const host = makeContainer();
  host.appendChild(jsonView(kSmall, { label: '请求 JSON' }));

  let copied;
  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async (text) => void (copied = text) } },
    configurable: true,
    writable: true,
  });
  const copy = findButton(host, '复制');
  copy.fire('click');
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(copied, kSmall, '剪贴板里必须是完整原始 JSON');
  assert.equal(JSON.parse(copied).model, 'gpt-4o-mini', '复制内容可被直接解析');
  assert.match(copy.textContent, /已复制/);

  // 没有剪贴板：树视图下
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  const noClipboard = makeContainer();
  noClipboard.appendChild(jsonView(kSmall, { label: '请求 JSON' }));
  const blocked = findButton(noClipboard, '复制');
  blocked.fire('click');
  assert.match(blocked.textContent, /无法访问剪贴板/);

  // 原文视图下同样是这句，两处不该分叉
  const toRaw = findButton(noClipboard, '原文');
  toRaw.fire('click');
  blocked.fire('click');
  assert.match(blocked.textContent, /无法访问剪贴板/);
  delete globalThis.navigator;
});

test('不是合法 JSON 时不渲染树，说明原因并保留原文', () => {
  const host = makeContainer();
  host.appendChild(jsonView('{ 这不是 JSON }', { label: '工具入参' }));

  assert.equal(findAll(host, (el) => el.dataset?.jsonKind).length, 0, '不应出现任何树节点');
  assert.equal(byDepth(host, 1).length, 0);
  assert.match(textOf(host), /这不是合法的 JSON，无法按树查看/);
  assert.match(textOf(host), /\{ 这不是 JSON \}/, '原文仍要看得到');
  assert.ok(findButton(host, '复制'), '仍可复制原文');
});

test('空内容说明「没有内容」，不渲染空树', () => {
  const host = makeContainer();
  host.appendChild(jsonView('   ', { label: '工具入参' }));

  assert.equal(findAll(host, (el) => el.tagName === 'DETAILS').length, 0);
  assert.match(textOf(host), /没有内容/);
});

test('单个容器超过 100 项时写出省略的数量，点了能补齐', () => {
  const items = Array.from({ length: 130 }, (_, index) => index);
  const host = makeContainer();
  host.appendChild(jsonView(JSON.stringify({ items }), { label: '大数组' }));

  const more = findButton(host, '还有');
  assert.ok(more, '应有「还有 N 项未显示」的按钮');
  assert.match(more.textContent, /还有 30 项未显示/, '省略数量要写具体数字');

  more.fire('click');
  assert.equal(findAll(host, (el) => el.tagName === 'BUTTON' && el.textContent.includes('还有')).length, 0, '补齐后按钮消失');
  assert.match(textOf(host), /129/, '最后一项可见');
});

test('过深的结构到 20 层停住并指向原文', () => {
  let nested = { leaf: 'bottom' };
  for (let i = 0; i < 25; i += 1) nested = { child: nested };

  const host = makeContainer();
  // 默认只展开两层，深到 20 层的位置本来就不会建节点；这里把展开深度调到上限之上，
  // 专门验证「到了 20 层必须停住」，而不是验证懒建。
  host.appendChild(jsonView(JSON.stringify({ root: nested }), { label: '深嵌套', openDepth: 25 }));

  assert.match(textOf(host), /层级过深/, '到顶后的说明');
  assert.match(textOf(host), /原文视图查看/);
  assert.ok(byDepth(host, 20).length > 0, '停在 20 层');
  assert.equal(byDepth(host, 21).length, 0, '不再往下');
});

test('长字符串值省略并标出原长度', () => {
  const long = 'x'.repeat(500);
  const host = makeContainer();
  host.appendChild(jsonView(JSON.stringify({ content: long }), { label: '长值' }));

  const text = textOf(host);
  assert.match(text, /共 \d+ 字符/, '要写出原长度');
  assert.ok(text.includes('…'), '行内摘要要省略');
});
