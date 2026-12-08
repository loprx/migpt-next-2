import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, installDom, textOf } from './fixtures/dom-shim.mjs';

/**
 * 配置指引（`console-setting-links`）。
 *
 * 这一块的风险不是「链接画不出来」，而是**文案与服务端设置项各写各的**：
 * 标签手抄错一个字、字段路径改了没跟、跳过去的组不对。所以核心用例是拿服务端的
 * `kSettingFields` 逐条对账，而不是只测「有一个按钮」。
 */

installDom();

const { kSettingLinkLabels, settingLink, settingName } = await import(
  '../packages/console/dist/test/pages.js'
);
const { kAllSettingFields, findSetting } = await import(
  '../packages/server/dist/settings/schema.js'
);

/** 页面实际点得动的元素 */
function linksOf(root) {
  return findAll(root, (el) => el.getAttribute('data-setting-link') !== null);
}

test('本地表里的每一条都与服务端设置项一致', () => {
  const paths = Object.keys(kSettingLinkLabels);
  assert.ok(paths.length > 0, '表不能是空的');

  for (const path of paths) {
    const field = findSetting(path);
    assert.ok(field, `设置 schema 里没有 ${path}——路径写错了`);
    assert.equal(kSettingLinkLabels[path], field.label, `${path} 的项名与服务端不一致`);
  }
});

test('服务端存在的记录/记忆/设备开关都在表里（漏一条就会露出变量名）', () => {
  const required = [
    'requests.enabled',
    'requests.maxRows',
    'requests.context.enabled',
    'requests.context.maxTraces',
    'requests.context.maxChars',
    'tools.records.enabled',
    'memory.enabled',
    'memory.episode.enabled',
    'memory.facts.enabled',
    'memory.distill.enabled',
    'devices.enabled',
  ];
  for (const path of required) {
    assert.ok(findSetting(path), `前置条件：schema 里应有 ${path}`);
    assert.equal(
      kSettingLinkLabels[path],
      findSetting(path).label,
      `${path} 必须在表里且标签一致，否则页面会露出英文变量名或写错项名`,
    );
  }
});

test('settingLink 渲染可点项名，点击走字段级子定位', async () => {
  globalThis.location.hash = '#/requests';
  const root = document.createElement('div');
  root.appendChild(settingLink('requests.maxRows'));

  const [link] = linksOf(root);
  assert.ok(link, '要有可点入口');
  assert.equal(textOf(link), '请求记录保留条数', '写中文项名，不写变量名');

  link.fire('click');
  // `navigate` 在未渲染的页面上只改 hash：这里断言它带的是字段路径
  assert.equal(
    globalThis.location.hash,
    `#/settings/${encodeURIComponent('requests.maxRows')}`,
    '子定位必须是字段路径，才落得到具体项',
  );
});

test('未知路径退化成纯文字，不做点了没反应的按钮', () => {
  const root = document.createElement('div');
  root.appendChild(settingLink('nope.gone'));

  assert.equal(linksOf(root).length, 0, '找不到项时不该是可点按钮');
  assert.equal(textOf(root), 'nope.gone', '至少把路径原样写出来，便于排查');
});

test('settingName 只给文字，用于不适合放按钮的地方', () => {
  assert.equal(settingName('memory.enabled'), '工作记忆');
  assert.equal(settingName('nope.gone'), 'nope.gone');
  assert.equal(typeof settingName('memory.enabled'), 'string');
});

/** 表里的路径都必须能在 schema 里找到分组，否则跳过去只会落到第一个组 */
test('每条链接的目标分组都存在', () => {
  for (const path of Object.keys(kSettingLinkLabels)) {
    const field = findSetting(path);
    assert.ok(
      kAllSettingFields.some((item) => item.group === field.group),
      `${path} 的 group ${field.group} 不在字段清单里`,
    );
  }
});
