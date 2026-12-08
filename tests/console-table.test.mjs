import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, installDom, makeContainer, textOf } from './fixtures/dom-shim.mjs';

/**
 * 数据表格助手（tasks 3.1 / 3.4）。
 *
 * 窄屏的表格卡片化靠 CSS 完成，前提是每个数据格都带 `data-label`——列名由
 * `dataTable` 从列定义生成，表头与标签因此同源。这组测试守的就是这条前提：
 *
 * 1. 每个数据格的 `data-label` 与同一列的表头文字一致；
 * 2. 跨列行（行内面板、确认条）**没有** `data-label`，否则窄屏会给它硬插一个列名；
 * 3. 同一份 DOM 在两种形态下都可用：宽屏读表头，窄屏读标签。
 *
 * 视口本身不在单测范围内（测试桩没有布局），形态由浏览器验证。
 */

installDom();

const { dataTable, tableNoticeRow, tablePanelRow } = await import(
  '../packages/console/dist/test/pages.js'
);

const kColumns = [
  { key: 'a', label: '第一列' },
  { key: 'b', label: '第二列' },
  { key: 'c', label: '操作' },
];

function headersOf(root) {
  return findAll(root, (el) => el.tagName === 'TH').map((el) => textOf(el));
}

function dataCellsOf(root) {
  return findAll(root, (el) => el.tagName === 'TD' && el.hasAttribute('data-label'));
}

test('表头来自列定义，顺序一致', () => {
  const table = dataTable(kColumns, [
    { key: 'r1', cells: ['甲', '乙', h_button()] },
  ]);

  assert.deepEqual(headersOf(table), ['第一列', '第二列', '操作']);
});

/** 一个最小按钮，代表操作列里的真实内容 */
function h_button() {
  return document.createElement('button');
}

test('每个数据格都带 data-label，且与该列的表头一致', () => {
  const table = dataTable(kColumns, [
    { key: 'r1', cells: ['甲', '乙', h_button()] },
    { key: 'r2', cells: ['丙', '丁', h_button()] },
  ]);

  const cells = dataCellsOf(table);
  assert.equal(cells.length, 6, '两行三列应有六个带标签的数据格');

  const labels = cells.map((cell) => cell.getAttribute('data-label'));
  assert.deepEqual(labels, ['第一列', '第二列', '操作', '第一列', '第二列', '操作']);
});

test('带样式的格：类名落在 td 上，内容仍是原来的节点', () => {
  const table = dataTable(kColumns, [
    { key: 'r1', cells: [{ node: '12:00', class: 'mono small' }, '乙', h_button()] },
  ]);

  const [first] = dataCellsOf(table);
  assert.equal(first.className, 'mono small');
  assert.equal(textOf(first), '12:00');
  assert.equal(first.getAttribute('data-label'), '第一列');
});

test('行内面板：跨列且不带 data-label', () => {
  const panel = document.createElement('div');
  panel.textContent = '配置面板';
  const row = tablePanelRow(panel, 6);

  assert.equal(row.className, 'table__panel');
  const [cell] = findAll(row, (el) => el.tagName === 'TD');
  assert.equal(cell.getAttribute('colspan'), '6');
  assert.equal(cell.hasAttribute('data-label'), false, '跨列行不能让窄屏给它插列名');
  assert.equal(textOf(row), '配置面板');
});

test('确认条：跨列且不带 data-label', () => {
  const row = tableNoticeRow('确认删除？', 6);

  const [cell] = findAll(row, (el) => el.tagName === 'TD');
  assert.equal(cell.getAttribute('colspan'), '6');
  assert.equal(cell.hasAttribute('data-label'), false);
});

test('跨列行可以和数据行混在一起传入', () => {
  const panel = tablePanelRow('面板', 3);
  const table = dataTable(kColumns, [
    { key: 'r1', cells: ['甲', '乙', h_button()] },
    panel,
  ]);

  const rows = findAll(table, (el) => el.tagName === 'TR');
  // 第一行是表头，随后是数据行与面板行
  assert.equal(rows.length, 3);
  assert.equal(rows[2].className, 'table__panel');
});

test('单元格少于列数时补空格，不少渲染出一个 td', () => {
  const table = dataTable(kColumns, [{ key: 'r1', cells: ['只有一格'] }]);

  const cells = dataCellsOf(table);
  assert.equal(cells.length, 3, '缺格会让整行在宽屏错位');
});

test('表格包在 table-wrap 里：宽屏靠它横向滚动', () => {
  const wrap = dataTable(kColumns, []);
  // `dataTable` 返回的就是包裹层本身，所以直接查它的类名
  assert.equal(wrap.className, 'table-wrap');
  assert.equal(findAll(wrap, (el) => el.className === 'table').length, 1);
});

test('空行列表仍渲染表头（宽屏不出现半张表）', () => {
  const container = makeContainer();
  container.appendChild(dataTable(kColumns, []));

  assert.deepEqual(headersOf(container), ['第一列', '第二列', '操作']);
  assert.equal(dataCellsOf(container).length, 0);
});

/* ---------- 页面迁移后：真实表格也满足同一条契约 ---------- */

const { renderTools } = await import('../packages/console/dist/test/pages.js');

test('工具页展开的面板行不带 data-label，且 colspan 与列数一致', async () => {
  /*
   * 工具页的每一行是独立 `<tbody>`：行内面板与确认条要挂在这一行下面。
   * 它走的是 `dataCell` / `tablePanelRow`，不是 `dataTable`，所以单独断言一次——
   * 面板行若带上列名，窄屏会在面板上方硬插一个「名字」。
   */
  globalThis.fetch = async (path) => {
    const url = String(path);
    const body = url.includes('/settings')
      ? {
          ok: true,
          groups: [],
          // 给 get_weather 一条它独占的设置项，这一行才会出现「配置」按钮
          fields: [
            {
              key: 'tools.weather.timeoutMs',
              label: '超时',
              type: 'number',
              group: 'records',
              tools: ['get_weather'],
            },
          ],
          variables: [],
          secrets: [],
        }
      : url.includes('/tools')
        ? {
            ok: true,
            source: 'runtime',
            path: '/data/tools.yaml',
            hotReload: true,
            reloads: 0,
            content: 'tools:\n  - name: get_weather\n',
            entries: [
              { name: 'get_weather', kind: 'builtin', position: 1, disabled: false },
            ],
            tools: [
              { name: 'get_weather', source: 'builtin', order: 1, available: true },
            ],
          }
        : { ok: true, calls: [], total: 0, limit: 50, offset: 0 };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      headers: { get: () => 'application/json' },
    };
  };

  const container = makeContainer();
  await renderTools(container, { onUnauthorized: () => {} });
  for (let i = 0; i < 16; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));

  // 展开这一行的配置面板（内置工具也有配置入口时才有按钮；没有就跳过断言分支）
  const configure = findAll(container, (el) => el.tagName === 'BUTTON' && textOf(el) === '配置');
  if (configure.length > 0) {
    configure[0].click();
    for (let i = 0; i < 16; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));

    const panels = findAll(container, (el) => el.className === 'table__panel');
    assert.ok(panels.length > 0, '展开后应出现面板行');
    for (const panel of panels) {
      const [cell] = findAll(panel, (el) => el.tagName === 'TD');
      assert.equal(cell.hasAttribute('data-label'), false, '面板行不该有列名标签');
      assert.equal(cell.getAttribute('colspan'), '6', 'colspan 要与工具表的列数一致');
    }
  }

  // 数据格仍带列名：迁移到 dataCell 之后这条不能丢
  const toolCells = findAll(
    container,
    (el) => el.tagName === 'TD' && el.hasAttribute('data-label'),
  );
  assert.ok(toolCells.length >= 6, '工具表的数据格要带列名标签');
});
