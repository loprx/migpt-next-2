import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';
import * as PlaceModule from '../packages/openai/dist/tools/place-search.js';

const {
  OpenAI,
  describeWordlists,
  getWebSearchRules,
  kDefaultIntentRules,
  loadWebSearchRules,
  setWebSearchRules,
} = OpenAIModule;
const { kDefaultFacilityWords, detectPlaceQuery, getFacilityWords, setFacilityWords } = PlaceModule;

/**
 * 外部词表文件：格式边界、覆盖语义、写坏时的降级，以及「有没有生效」的观测。
 *
 * 这组用例全程用临时目录里的文件，不碰 /etc/migpt。重点是钉住三件事：
 * 1. 只认 YAML —— 指向 `.json` 必须不读取内容（否则硬切换名存实亡）；
 * 2. 设施词覆盖是「整份替换」，缺项回落兜底；
 * 3. 写坏了只告警、不抛错，且来源在 `/health` 上看得见。
 */

/** 临时目录，用例结束即删 */
function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-wordlist-'));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/**
 * 抓取一段执行期间写出的日志行。
 *
 * 日志最终是 `process.stdout.write` 一行一条，这里直接替换它——验证的是
 * 「用户真的能在日志面板里看到这句话」，而不是某个内部函数被调用了。
 */
async function captureLogs(run) {
  const original = process.stdout.write.bind(process.stdout);
  const lines = [];
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = original;
  }
  return lines;
}

/** 每个用例开始前把全局词表恢复到内置状态，避免用例之间互相污染 */
function resetWordlists() {
  setWebSearchRules(undefined);
  setFacilityWords(undefined);
}

test.afterEach(resetWordlists);

// ── 1.1 / 1.2 / 1.3：文件格式按扩展名判定 ──────────────────────────────

test('rulesFile 的默认值是空串，表示用内置词表', () => {
  // 默认不能指向一个不存在的文件，否则每次启动都刷一条「读不到」告警
  assert.equal(OpenAIModule.kDefaultOpenAIConfig?.webSearch?.rulesFile ?? '', '');
});

test('指向 .json 时不读取内容：内容是合法 YAML 也不采纳', () => withTempDir(async (dir) => {
  // 这份内容能把 fresh 词表改成空数组。如果被读取，`keywords` 会变成 []，
  // 一眼就能看出来——比断言「日志里有没有告警」更直接。
  const jsonPath = join(dir, 'web-search-rules.json');
  writeFileSync(jsonPath, JSON.stringify({ fresh: { keywords: [] } }));

  const result = loadWebSearchRules(jsonPath);

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsupported-format');
  assert.deepEqual(getWebSearchRules().keywords, kDefaultIntentRules.keywords, 'JSON 内容被读了');
}));

test('指向 .yaml 且文件不存在时，探测同目录同名 .json 只告警不读取', () => withTempDir(async (dir) => {
  // 硬切换最常见的故障：文件名没跟着改。同目录留着旧 JSON 时要说清楚，
  // 但绝不能顺手读它——否则「只认 YAML」就成了空话。
  const jsonPath = join(dir, 'web-search-rules.json');
  writeFileSync(jsonPath, JSON.stringify({ fresh: { keywords: [] } }));
  const yamlPath = join(dir, 'web-search-rules.yaml');

  const result = loadWebSearchRules(yamlPath);

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing');
  assert.equal(result.legacyFile, jsonPath, '应当探测到旧 JSON');
  assert.deepEqual(getWebSearchRules().keywords, kDefaultIntentRules.keywords, '旧 JSON 被读了');
}));

test('路径配成 .yaml 而文件存在时正常装载，来源标记为 external', () => withTempDir(async (dir) => {
  const yamlPath = join(dir, 'web-search-rules.yaml');
  writeFileSync(yamlPath, 'fresh:\n  keywords: [股价]\nplace:\n  facilities: [狗粮]\n');

  const result = loadWebSearchRules(yamlPath);

  assert.equal(result.ok, true);
  assert.deepEqual(getWebSearchRules().keywords, ['股价']);
  const status = describeWordlists();
  assert.equal(status.source, 'external');
  assert.equal(status.rulesFile, yamlPath);
}));

// ── 1.4：三条失败路径的告警文案各不相同 ────────────────────────────────

test('读不到 / 格式不对 / 语法坏 三条路径各有一条不同的告警，且都说明回落内置', () => withTempDir(async (dir) => {
  const missingPath = join(dir, 'not-there.yaml');
  const jsonPath = join(dir, 'rules.json');
  writeFileSync(jsonPath, '{"fresh": {"keywords": []}}');
  const brokenPath = join(dir, 'broken.yaml');
  writeFileSync(brokenPath, 'a: [1, 2\n');

  const lines = await captureLogs(async () => {
    for (const path of [missingPath, jsonPath, brokenPath]) {
      OpenAI.init({ apiKey: 'sk-test', webSearch: { rulesFile: path } });
    }
  });

  const warnings = lines.filter((line) => line.includes('WARN') && line.includes('意图判定规则'));
  assert.equal(warnings.length, 3, `三条路径应各有一条告警，实际 ${warnings.length} 条`);

  assert.ok(warnings[0].includes('文件不存在'), '读不到要说明文件不存在');
  assert.ok(warnings[1].includes('只认 YAML'), '格式不对要说明只认 YAML');
  assert.ok(warnings[2].includes('无法解析'), '语法坏要说明无法解析');

  // 三条都必须落到「继续使用内置规则」，否则用户会以为外部词表生效了
  for (const line of warnings) assert.ok(line.includes('内置'), line);

  // 回落到内置之后，来源必须是 builtin 而不是上一次的外部文件
  assert.equal(describeWordlists().source, 'builtin');
}));

// ── 2.2：place.facilities 的三种缺失语义 ───────────────────────────────

test('未声明 place.facilities 时沿用内置设施词表', () => {
  const rules = OpenAIModule.normalizeIntentRules({ fresh: { keywords: ['股价'] } });
  assert.equal(rules.facilityKeywords, undefined, '未声明应当是 undefined（表示不覆盖）');
  assert.equal(rules.facilityWordsError, undefined);
});

test('显式空数组表示关闭设施识别', () => {
  const rules = OpenAIModule.normalizeIntentRules({ place: { facilities: [] } });
  assert.deepEqual(rules.facilityKeywords, []);
});

test('给了新清单时整份替换，并去掉空白项与重复项', () => {
  const rules = OpenAIModule.normalizeIntentRules({
    place: { facilities: ['狗粮', ' 狗粮 ', '   ', 42, '猫粮'] },
  });
  assert.deepEqual(rules.facilityKeywords, ['狗粮', '猫粮']);
});

// ── 2.3：覆盖后立即影响地点识别 ───────────────────────────────────────

test('覆盖设施词后：新词命中，原兜底词不再命中', () => {
  setFacilityWords(['狗粮']);

  assert.equal(detectPlaceQuery('附近哪里能买到狗粮')?.keyword, '狗粮');
  assert.equal(detectPlaceQuery('最近的菜市场'), undefined, '菜市场不在新清单里，不该命中');

  setFacilityWords(undefined);
  assert.equal(detectPlaceQuery('最近的菜市场')?.keyword, '菜市场', '恢复后兜底词应重新生效');
});

test('显式空清单只关闭设施识别，地标与城市问法仍然触发', () => {
  setFacilityWords([]);

  assert.equal(detectPlaceQuery('最近的药店'), undefined, '设施词已关闭');
  assert.equal(detectPlaceQuery('合肥有哪些科技馆')?.city, '合肥', '城市问法不受影响');

  setFacilityWords(undefined);
});

// ── 2.4：上限校验整项拒绝 ─────────────────────────────────────────────

test('条目数超过 200 条时整项拒绝，告警含实际条数', () => {
  const tooMany = Array.from({ length: 201 }, (_, index) => `词${index}`);
  const rules = OpenAIModule.normalizeIntentRules({ place: { facilities: tooMany } });

  assert.equal(rules.facilityKeywords, undefined, '超限应当整项未采纳');
  assert.ok(rules.facilityWordsError?.includes('201'), rules.facilityWordsError);
});

test('单条超过 32 字时整项拒绝，且设施识别回落到兜底', () => withTempDir(async (dir) => {
  const longWord = '超'.repeat(33);
  const yamlPath = join(dir, 'web-search-rules.yaml');
  writeFileSync(yamlPath, `place:\n  facilities: [${longWord}, 狗粮]\n`);

  const lines = await captureLogs(async () => {
    const result = loadWebSearchRules(yamlPath);
    assert.equal(result.ok, true, '语法本身没错，装载应当成功');
    OpenAI.init({ apiKey: 'sk-test', webSearch: { rulesFile: yamlPath } });
  });

  assert.ok(
    lines.some((line) => line.includes('设施词表未采纳') && line.includes('33')),
    '应当告警并报出实际长度',
  );
  assert.equal(getFacilityWords().length, kDefaultFacilityWords.length, '应当回落到兜底清单');
  assert.equal(detectPlaceQuery('附近的药店')?.keyword, '药店', '兜底词应当仍然生效');
}));

// ── 3.1：启动日志带设施词条数与来源 ────────────────────────────────────

test('外挂生效时启动日志带 facilityKeywords，回落时同样带且等于兜底条数', () => withTempDir(async (dir) => {
  const yamlPath = join(dir, 'web-search-rules.yaml');
  writeFileSync(yamlPath, 'place:\n  facilities: [狗粮, 猫粮]\n');

  const external = await captureLogs(async () => {
    OpenAI.init({ apiKey: 'sk-test', webSearch: { rulesFile: yamlPath } });
  });
  const externalLine = external.find((line) => line.includes('已加载意图判定规则'));
  assert.ok(externalLine?.includes('facilityKeywords=2'), externalLine);

  const builtin = await captureLogs(async () => {
    OpenAI.init({ apiKey: 'sk-test', webSearch: { rulesFile: '' } });
  });
  const builtinLine = builtin.find((line) => line.includes('使用内置意图判定规则'));
  assert.ok(
    builtinLine?.includes(`facilityKeywords=${kDefaultFacilityWords.length}`),
    builtinLine,
  );
}));

// ── 3.2：/health 的词表字段 ───────────────────────────────────────────

test('/health 的词表字段在两条路径上分别是 builtin 与 external', () => withTempDir(async (dir) => {
  resetWordlists();
  const builtin = describeWordlists();
  assert.equal(builtin.source, 'builtin');
  assert.equal(builtin.rulesFile, undefined);
  assert.equal(builtin.facilityKeywords, kDefaultFacilityWords.length);
  assert.equal(builtin.freshKeywords, kDefaultIntentRules.keywords.length);
  assert.equal(builtin.localKeywords, kDefaultIntentRules.locationKeywords.length);

  const yamlPath = join(dir, 'web-search-rules.yaml');
  writeFileSync(yamlPath, 'fresh:\n  keywords: [股价]\nlocal:\n  keywords: []\nplace:\n  facilities: [狗粮]\n');
  loadWebSearchRules(yamlPath);

  const external = describeWordlists();
  assert.equal(external.source, 'external');
  assert.equal(external.rulesFile, yamlPath);
  assert.equal(external.freshKeywords, 1);
  assert.equal(external.localKeywords, 0);
  assert.equal(external.facilityKeywords, 1);
}));

// ── 3.3：三种坏输入只告警不抛错 ───────────────────────────────────────

test('语法坏、根节点非映射、条目类型错都不抛错，服务按内置词表启动', () => withTempDir(async (dir) => {
  const cases = {
    'syntax.yaml': 'a: [1, 2\n',
    'not-map.yaml': '- 1\n- 2\n',
    'bad-item.yaml': 'place:\n  facilities: 狗粮\n',
  };

  for (const [name, content] of Object.entries(cases)) {
    const path = join(dir, name);
    writeFileSync(path, content);

    // 不抛错就是断言本身：抛了这里会直接失败
    const lines = await captureLogs(async () => {
      OpenAI.init({ apiKey: 'sk-test', webSearch: { rulesFile: path } });
    });

    assert.ok(
      lines.some((line) => line.includes('WARN')),
      `${name} 应当留下告警`,
    );
    assert.equal(describeWordlists().source, 'builtin', `${name} 应当回落到内置`);
    assert.deepEqual(getWebSearchRules().keywords, kDefaultIntentRules.keywords);
    assert.equal(getFacilityWords().length, kDefaultFacilityWords.length);
  }
}));
