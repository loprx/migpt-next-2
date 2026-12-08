import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findElement, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 设置页「获取模型」（`GET /models` 的页面侧）。
 *
 * 这条交互做错时不会报错，只会让人回到手抄模型名：
 * 1. 点了没反应、或者把供应商的原始 JSON 塞进下拉；
 * 2. 列不出来时把页面卡住，连手填的机会都没有；
 * 3. 失败只写一句「失败」，看不出下一步是换 Key、手填还是重试。
 *
 * 断言都落在「页面上写了什么、点了发了什么请求」。
 */

installDom();

const { renderSettings, defineRoute } = await import('../packages/console/dist/test/pages.js');

defineRoute({ id: 'settings', label: '设置', ready: true }, () => {});

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (path, init = {}) => {
    calls.push({ path: String(path), init });
    const { status = 200, body = '{}' } = (await handler(String(path), init)) ?? {};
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
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 只给一条可编辑的模型名：别的字段与本用例无关 */
function mkPayload(over = {}) {
  return {
    ok: true,
    groups: [
      { id: 'model', title: '大模型' },
      { id: 'appearance', title: '外观' },
    ],
    fields: [
      {
        path: 'openai.model',
        group: 'model',
        label: '模型名称',
        type: 'string',
        level: 'instant',
        editable: true,
        storage: 'config',
        value: 'deepseek-chat',
        source: 'store',
        fromEnv: false,
        editableNow: true,
        invalid: false,
        tools: [],
        ...over,
      },
    ],
    invalid: [],
    config: { storage: 'settings.db', available: true, revision: 1, loaded: true, error: null },
    secrets: { available: true, file: '/data/settings.db' },
    auth: { gateOpen: true },
  };
}

function rowOf(root, label) {
  return findElement(
    root,
    (el) => (el.className ?? '').split(/\s+/).includes('field') && textOf(el).includes(label),
  );
}

function pickerButton(root) {
  return findElement(
    root,
    (el) => el.tagName === 'BUTTON' && /获取|重试获取/.test(el.textContent ?? ''),
  );
}

/** 常规：GET /settings 给一条可编辑模型名，其余路径由用例决定 */
function stubSettings(modelsHandler) {
  return stubFetch((path, init) => {
    if (path.endsWith('/settings') && (init.method ?? 'GET') === 'GET') {
      return { body: mkPayload() };
    }
    if (path.endsWith('/models')) return modelsHandler?.() ?? { body: { ok: true, models: [] } };
    return { body: { ok: true } };
  });
}

test('模型名旁有「获取模型」按钮，点一下请求 GET /models', async () => {
  const calls = stubSettings(() => ({ body: { ok: true, models: ['deepseek-chat'] } }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();

  const button = pickerButton(container);
  assert.ok(button, '可编辑的模型名必须给「获取模型」入口');
  button.click();
  await flush();

  const request = calls.find((call) => call.path.endsWith('/models'));
  assert.ok(request, '点按钮要真的去问服务端');
  assert.equal(request.init.method ?? 'GET', 'GET', '只读：不能顺手改配置');
});

test('列出来后出现下拉，选中即写进模型名输入框并进草稿', async () => {
  stubSettings(() => ({ body: { ok: true, models: ['deepseek-chat', 'deepseek-reasoner'] } }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();

  pickerButton(container).click();
  await flush(20);

  const row = rowOf(container, '模型名称');
  const select = findAll(row, (el) => el.tagName === 'SELECT')[0];
  assert.ok(select, '成功时要出现可选项列表');
  const options = findAll(select, (el) => el.tagName === 'OPTION');
  assert.deepEqual(
    options.slice(1).map((el) => textOf(el)),
    ['deepseek-chat', 'deepseek-reasoner'],
    '第一个是提示项，后面才是模型名；顺序照服务端给的来',
  );

  const target = findElement(select, (el) => textOf(el) === 'deepseek-reasoner');
  select.value = 'deepseek-reasoner';
  target.fire('click');
  select.fire('change');

  const input = findAll(row, (el) => el.tagName === 'INPUT')[0];
  assert.equal(input.value, 'deepseek-reasoner', '选中的名字要落到那个输入框里');
  assert.match(textOf(container), /保存 1 项改动/, '与手打一样进草稿，不是另一套写入');
});

test('列不出来：原因原样显示，手动输入仍然可用', async () => {
  stubSettings(() => ({
    body: {
      ok: false,
      reason: 'unauthorized',
      error: '对方拒绝了这把 Key（401/403）。请核对 Key 是否是这家服务签发的。',
    },
  }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();

  pickerButton(container).click();
  await flush(20);

  const row = rowOf(container, '模型名称');
  const text = textOf(row);
  assert.match(text, /对方拒绝了这把 Key/, '服务端翻译好的原因要原样显示');
  assert.doesNotMatch(text, /获取失败。?$/, '不能只写一句「获取失败」');
  assert.match(text, /手动填写/, '下一步要说清还能手填');
  assert.equal(findAll(row, (el) => el.tagName === 'SELECT').length, 0, '失败时不画一个空下拉');

  const input = findAll(row, (el) => el.tagName === 'INPUT')[0];
  assert.equal(input.disabled, false, '手动输入不能被锁住');
  assert.equal(input.value, 'deepseek-chat', '原来的值还在');
});

test('失败后按钮变成「重试获取模型」', async () => {
  stubSettings(() => ({ body: { ok: false, reason: 'timeout', error: '请求超时。' } }));

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();

  pickerButton(container).click();
  await flush(20);

  assert.ok(
    findElement(container, (el) => el.tagName === 'BUTTON' && /重试获取模型/.test(el.textContent)),
  );
});

test('模型名被环境变量固定时不画这个入口：选了也存不进去', async () => {
  stubFetch((path) => {
    if (path.endsWith('/settings')) {
      return {
        body: mkPayload({
          source: 'env',
          env: 'OPENAI_MODEL',
          fromEnv: true,
          editableNow: false,
          lockedReason: '当前取值来自环境变量 OPENAI_MODEL。',
        }),
      };
    }
    return { body: { ok: true } };
  });

  const container = makeContainer();
  await renderSettings(container, { onUnauthorized: () => {} });
  await flush();

  assert.equal(pickerButton(container), undefined);
  assert.match(textOf(rowOf(container, '模型名称')), /OPENAI_MODEL/);
});
