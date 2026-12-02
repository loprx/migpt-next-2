import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';

const {
  kDefaultIntentRules,
  normalizeIntentRules,
  parseIntentRules,
  setWebSearchRules,
  shouldUseWebSearch,
  needsLocationContext,
} = OpenAIModule;

const userSays = (text) => [{ role: 'user', content: text }];

/** 代码里的默认声明文件：它是随镜像走的内置规则，不是部署产物 */
const kIntentFile = new URL('../packages/openai/src/intent.yaml', import.meta.url);
const intentYaml = readFileSync(kIntentFile, 'utf8');

test('源码里的 intent.yaml 能被解析', () => {
  const rules = parseIntentRules(intentYaml);
  assert.ok(rules, 'intent.yaml 必须能解析');
  assert.ok(rules.keywords.length > 0);
  assert.ok(rules.locationKeywords.length > 0);
});

test('构建产物里的内置规则与源码 intent.yaml 一致', () => {
  // 护栏：内置默认值是构建时用 tsup 的 `.yaml: text` 内联进去的。这条测试
  // 证明打包确实带上了最新内容——loader 配错或文件没进上下文时，dist 里会
  // 停留旧值或空值，而线上不会有任何报错，只会「判定突然不灵了」。
  const fromSource = parseIntentRules(intentYaml);
  const strip = (obj) =>
    Object.fromEntries(Object.entries(obj ?? {}).filter(([key]) => !key.startsWith('_')));

  assert.ok(kDefaultIntentRules.keywords?.length > 0, '构建产物里的内置规则是空的');
  assert.deepEqual(kDefaultIntentRules.keywords, fromSource.keywords, 'fresh.keywords 走偏');
  assert.deepEqual(
    kDefaultIntentRules.locationKeywords,
    fromSource.locationKeywords,
    'local 走偏',
  );
  assert.deepEqual(
    strip(kDefaultIntentRules.explicit),
    strip(fromSource.explicit),
    'explicit 走偏',
  );
  assert.deepEqual(strip(kDefaultIntentRules.roles), strip(fromSource.roles), 'roles 走偏');
  assert.equal(kDefaultIntentRules.matchCurrentYear, fromSource.matchCurrentYear);
});

test('两个决策正交：一份提问可以只命中其中一个', () => {
  const rules = parseIntentRules(intentYaml);
  setWebSearchRules(rules);
  try {
    // 股价：答案会变，但与你在哪儿无关
    assert.equal(shouldUseWebSearch(userSays('茅台股价多少')), true);
    assert.equal(needsLocationContext('茅台股价多少'), false);

    // 附近哪儿好吃：取决于你在哪儿，但不需要取最新资料
    assert.equal(needsLocationContext('附近哪儿好吃'), true);

    // 天气：两者都是
    assert.equal(shouldUseWebSearch(userSays('明天天气怎么样')), true);
    assert.equal(needsLocationContext('明天天气怎么样'), true);

    // 讲个笑话：两者都不是
    assert.equal(shouldUseWebSearch(userSays('讲个笑话')), false);
    assert.equal(needsLocationContext('讲个笑话'), false);
  } finally {
    setWebSearchRules(undefined);
  }
});

test('老的扁平写法（顶层 keywords）内容仍能解析', () => {
  // 文件名格式已经硬切换到 YAML，但**内容**的扁平写法仍然认：
  // 把旧词表内容原样搬进 .yaml 文件就能用，不必先重写成 fresh/local 嵌套。
  const oldJson = JSON.stringify({
    matchCurrentYear: false,
    explicit: { verbs: ['查'], phrases: ['查一下'] },
    keywords: ['天气', '股价'],
  });
  const rules = parseIntentRules(oldJson);
  assert.ok(rules);
  assert.deepEqual(rules.keywords, ['天气', '股价']);
  assert.equal(rules.matchCurrentYear, false);
  // 没写 local → 回落到内置清单，而不是关闭
  assert.deepEqual(rules.locationKeywords, kDefaultIntentRules.locationKeywords);
});

test('只写一块时，另一块回落到内置清单而不是被清空', () => {
  const onlyLocal = parseIntentRules('local:\n  keywords: [天气]\n');
  assert.deepEqual(onlyLocal.locationKeywords, ['天气']);
  // 关键：fresh 必须还在。否则「只调了地点词」会顺手把联网功能关掉。
  assert.deepEqual(onlyLocal.keywords, kDefaultIntentRules.keywords);

  const onlyFresh = parseIntentRules('fresh:\n  keywords: [股价]\n');
  assert.deepEqual(onlyFresh.keywords, ['股价']);
  assert.deepEqual(onlyFresh.locationKeywords, kDefaultIntentRules.locationKeywords);
});

test('显式空数组表示关闭该类判断', () => {
  const off = parseIntentRules('local:\n  keywords: []\n');
  assert.deepEqual(off.locationKeywords, []);

  const offFresh = parseIntentRules('fresh:\n  keywords: []\n');
  assert.deepEqual(offFresh.keywords, []);
});

test('坏输入不抛错，返回 undefined 由调用方保留原规则', () => {
  assert.equal(parseIntentRules('a: [1,2'), undefined, '语法错');
  assert.equal(parseIntentRules('- 1\n- 2'), undefined, '根节点是数组');
  assert.equal(parseIntentRules('只是文本'), undefined, '根节点是标量');
  assert.equal(parseIntentRules(''), undefined, '空文件');
});

test('非字符串项会被丢掉，不会拼进正则', () => {
  const rules = normalizeIntentRules({
    local: { keywords: ['天气', 42, null, '  ', '带伞'] },
  });
  assert.deepEqual(rules.locationKeywords, ['天气', '带伞']);
});
