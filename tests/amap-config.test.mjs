import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import * as OpenAIModule from '../packages/openai/dist/index.js';
import { parseCoordinates } from '../packages/openai/dist/tools/place-search.js';

const { applyToolRegistry, getAvailableTools, resetToolRegistry } = OpenAIModule;

/**
 * 高德配置与可用集合。
 *
 * 两个开关（`webSearch.enabled` / `amap.enabled`）必须彼此独立：
 * 关掉联网搜索不能连带关掉地点查询，反过来也一样。这里用四种组合逐一验证。
 */

const kAmapEnv = [
  'AMAP_ENABLED',
  'AMAP_API_KEY',
  'AMAP_DEVICE_LOCATION',
  'AMAP_TIMEOUT_MS',
  'AMAP_MAX_RESULTS',
  'AMAP_RADIUS',
  'AMAP_NOTICE',
];

/** 清掉高德相关环境变量，回到「什么都没配」的状态 */
function clearAmapEnv() {
  for (const name of kAmapEnv) delete process.env[name];
}

function withEnv(vars, run) {
  const saved = new Map(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) process.env[name] = value;
  try {
    return run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// ── 1.1 默认开启、Key 只从环境变量来 ─────────────────────────────────────

test('新装实例：amap 默认开启，但没有 Key', () => {
  clearAmapEnv();
  const settings = loadAppSettings();

  // 默认值照抄线上种子文件：配置搬进设置库后，新装实例的听感应与升级前一致
  assert.equal(settings.openai.amap.enabled, true, '默认开启，与线上种子一致');
  assert.equal(settings.openai.amap.apiKey, '', '没配 Key 就是空串');
  assert.equal(settings.openai.amap.deviceLocation, '');
  assert.equal(settings.openai.amap.timeout, 8000);
  assert.equal(settings.openai.amap.maxResults, 2);
  assert.equal(settings.openai.amap.radius, 3000);
});

test('打开高德：只认环境变量里的 Key，超时/条数/半径可调', () => {
  clearAmapEnv();
  withEnv(
    {
      AMAP_ENABLED: 'true',
      AMAP_API_KEY: 'test-key',
      AMAP_DEVICE_LOCATION: '117.20,31.80',
      AMAP_TIMEOUT_MS: '5000',
      AMAP_MAX_RESULTS: '3',
      AMAP_RADIUS: '1500',
    },
    () => {
      const { amap } = loadAppSettings().openai;
      assert.equal(amap.enabled, true);
      assert.equal(amap.apiKey, 'test-key');
      assert.equal(amap.deviceLocation, '117.20,31.80');
      assert.equal(amap.timeout, 5000);
      assert.equal(amap.maxResults, 3);
      assert.equal(amap.radius, 1500);
    },
  );
  clearAmapEnv();
});

test('越界或残缺的设备坐标：按没配处理，不拿它去查', () => {
  clearAmapEnv();

  for (const bad of ['999,999', '117.2', '合肥', '', '117.2,', ',31.8']) {
    withEnv({ AMAP_DEVICE_LOCATION: bad }, () => {
      const { amap } = loadAppSettings().openai;
      // 配置层原样保留字符串，判定交给工具：工具必须把它当「没配」
      assert.equal(parseCoordinates(amap.deviceLocation), undefined, `「${bad}」不该被当成有效坐标`);
    });
  }
  clearAmapEnv();
});

// ── 1.2 两个开关的四种组合 ───────────────────────────────────────────────

/** 用给定的两个开关算出本次请求可用的工具名 */
function availableNames({ webSearch, amap }) {
  const ctx = {
    webSearch: { enabled: webSearch },
    amap: { enabled: amap, apiKey: amap ? 'test-key' : '' },
    // 本文件只关心搜索与地点两类工具；行情默认开着，关掉它免得混进断言
    market: { enabled: false },
    location: '合肥',
  };
  return getAvailableTools(ctx).map((tool) => tool.name);
}

test('可用集合：两个开关的四种组合各得其所', () => {
  try {
    resetToolRegistry();

    // 都关：一个工具都没有，走原有普通回答链路
    assert.deepEqual(availableNames({ webSearch: false, amap: false }), []);

    // 只开联网搜索：原有行为，不出现地点工具
    assert.deepEqual(availableNames({ webSearch: true, amap: false }), ['web_search']);

    // 只开高德：联网搜索关掉也能查地点、路线和天气，这是本变更的核心
    assert.deepEqual(availableNames({ webSearch: false, amap: true }), [
      'search_places',
      'search_route',
      'search_weather',
    ]);

    // 都开：地点、路线、天气排在搜索前面，越具体的规则越先命中
    assert.deepEqual(availableNames({ webSearch: true, amap: true }), [
      'search_places',
      'search_route',
      'search_weather',
      'web_search',
    ]);
  } finally {
    resetToolRegistry();
  }
});

test('可用集合：写了 enabled 但没有 Key，地点工具仍然不可用', () => {
  const ctx = {
    webSearch: { enabled: false },
    amap: { enabled: true, apiKey: '' },
    market: { enabled: false },
    location: '合肥',
  };
  assert.deepEqual(
    getAvailableTools(ctx).map((tool) => tool.name),
    [],
    'Key 是必需的：没有它发不了请求，就不该出现在任何一层',
  );
});

test('可用集合：清单里没有 search_places 时，配了 Key 也不执行', () => {
  try {
    applyToolRegistry('tools:\n  - web_search\n');
    assert.deepEqual(availableNames({ webSearch: false, amap: true }), [], '清单说了算');
  } finally {
    resetToolRegistry();
  }
});
