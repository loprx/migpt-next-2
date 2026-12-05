import assert from 'node:assert/strict';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { kDefaultOpenAIConfig } from '../packages/openai/dist/config.js';

import { overridesFromYaml } from './fixtures/yaml-overrides.mjs';

/**
 * 行情配置段（`openai.market`）。
 *
 * 与 `amap` 段同构，但有一处关键差别：行情接口公开、**不需要任何 Key**，
 * 所以全部字段都能落进配置文件，不像 `amap.apiKey` 那样只能走环境变量。
 * 这一条要单独守住——将来谁往这个段里加一个凭据字段，这里会先红。
 */

const kMarketEnv = [
  'MARKET_ENABLED',
  'MARKET_QUOTE_ENDPOINT',
  'MARKET_SUGGEST_ENDPOINT',
  'MARKET_REFERER',
  'MARKET_TIMEOUT_MS',
];

/** 清掉行情相关环境变量，回到「什么都没配」的状态 */
function clearMarketEnv() {
  for (const name of kMarketEnv) delete process.env[name];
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

/** 把一段 YAML 当作设置库覆盖装载，并清掉行情相关环境变量 */
function withConfig(yaml, run) {
  const saved = new Map(kMarketEnv.map((name) => [name, process.env[name]]));
  clearMarketEnv();
  const overrides = overridesFromYaml(yaml);

  try {
    return run(loadAppSettings(overrides), overrides);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// ── 1.1 默认值与「不含凭据」 ────────────────────────────────────────────

test('新装实例：market 默认开启，五项默认值与代码里的默认配置一致', () => {
  clearMarketEnv();
  const { market } = loadAppSettings().openai;

  assert.equal(market.enabled, true, '默认开启，与线上种子一致');
  assert.equal(market.quoteEndpoint, 'https://hq.sinajs.cn/list');
  assert.equal(market.suggestEndpoint, 'https://suggest3.sinajs.cn/suggest/');
  assert.equal(market.referer, 'https://finance.sina.com.cn');
  assert.equal(market.timeout, 5000);

  // 两处默认值必须是同一份：否则「不配置时用什么」有两个答案，改一处就会飘
  const defaults = kDefaultOpenAIConfig.market;
  assert.deepEqual(
    {
      enabled: market.enabled,
      quoteEndpoint: market.quoteEndpoint,
      suggestEndpoint: market.suggestEndpoint,
      referer: market.referer,
      timeout: market.timeout,
    },
    defaults,
  );
  clearMarketEnv();
});

test('market 段不含任何凭据字段：不然「不需要 Key」这句就不成立', () => {
  clearMarketEnv();
  const { market } = loadAppSettings().openai;
  const fields = Object.keys(market);

  assert.deepEqual(
    fields.sort(),
    ['enabled', 'quoteEndpoint', 'referer', 'suggestEndpoint', 'timeout'],
    '新增字段必须带来新的能力，不能顺手塞一个 Key',
  );
  for (const name of fields) {
    assert.ok(!/key|secret|token|password/i.test(name), `「${name}」看起来是凭据，行情接口不需要`);
  }
  clearMarketEnv();
});

// ── 1.2 三层优先级 ───────────────────────────────────────────────────

test('环境变量覆盖全部五项', () => {
  clearMarketEnv();
  withEnv(
    {
      MARKET_ENABLED: 'true',
      MARKET_QUOTE_ENDPOINT: 'https://example.test/quote',
      MARKET_SUGGEST_ENDPOINT: 'https://example.test/suggest',
      MARKET_REFERER: 'https://example.test/',
      MARKET_TIMEOUT_MS: '1200',
    },
    () => {
      const { market } = loadAppSettings().openai;
      assert.equal(market.enabled, true);
      assert.equal(market.quoteEndpoint, 'https://example.test/quote');
      assert.equal(market.suggestEndpoint, 'https://example.test/suggest');
      assert.equal(market.referer, 'https://example.test/');
      assert.equal(market.timeout, 1200);
    },
  );
  clearMarketEnv();
});

test('设置库覆盖默认值，且不算配置错误', () => {
  withConfig(
    `openai:
  market:
    enabled: true
    quoteEndpoint: https://file.test/quote
    referer: https://file.test/
    timeoutMs: 2000
`,
    (settings) => {
      const { market } = settings.openai;
      assert.equal(market.enabled, true, '开关是配置项，行情没有 Key 要顾虑');
      assert.equal(market.quoteEndpoint, 'https://file.test/quote');
      assert.equal(market.referer, 'https://file.test/');
      assert.equal(market.timeout, 2000);
      assert.equal(market.suggestEndpoint, 'https://suggest3.sinajs.cn/suggest/', '没写的项用默认值');
      assert.deepEqual(settings.invalid, []);
    },
  );
});

test('环境变量压过设置库', () => {
  withConfig(
    `openai:
  market:
    enabled: false
    quoteEndpoint: https://file.test/quote
`,
    () => {
      const settings = withEnv({ MARKET_ENABLED: 'true', MARKET_QUOTE_ENDPOINT: 'https://env.test/q' }, () =>
        loadAppSettings(),
      );
      const { market } = settings.openai;
      assert.equal(market.enabled, true);
      assert.equal(market.quoteEndpoint, 'https://env.test/q');
      assert.deepEqual(settings.invalid, [], '被环境变量覆盖不是配置错误');
    },
  );
});

test('类型写错：该项回落默认值，并记进 invalid', () => {
  withConfig(
    `openai:
  market:
    enabled: 'yes'
    timeoutMs: 'soon'
`,
    (settings) => {
      assert.equal(settings.openai.market.enabled, true, '写错就用默认值（现在是开启）');
      assert.equal(settings.openai.market.timeout, 5000);
      assert.equal(settings.invalid.length, 2);
      assert.ok(settings.invalid.some((item) => /openai\.market\.enabled/.test(item)));
      assert.ok(settings.invalid.some((item) => /openai\.market\.timeoutMs/.test(item)));
    },
  );
});

test('超时必须大于 0：0 或负数按写错处理', () => {
  for (const bad of ['0', '-100']) {
    withConfig(
      `openai:
  market:
    timeoutMs: ${bad}
`,
      (settings) => {
        assert.equal(settings.openai.market.timeout, 5000, `${bad} 不该被接受`);
        assert.match(settings.invalid[0], /openai\.market\.timeoutMs/);
      },
    );
  }
});
