import assert from 'node:assert/strict';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';
import * as PlaceModule from '../packages/openai/dist/tools/place-search.js';
import * as WordlistModule from '../packages/openai/dist/wordlists.js';

const {
  applyWordlistOverrides,
  builtinWordlist,
  describeWordlists,
  effectiveWordlist,
  kDefaultIntentRules,
  kMaxWordlistItemLength,
  kMaxWordlistItems,
  needsLocationContext,
  resetWordlists,
  shouldUseWebSearch,
  withLocationQuery,
} = { ...OpenAIModule, ...WordlistModule };

const { detectPlaceQuery, getFacilityWords } = PlaceModule;

/**
 * 四类意图词表的覆盖语义（tasks 5.2）。
 *
 * 这三条性质必须钉死，因为它们在界面上都表现为「列表里有什么」：
 *
 * 1. **只改一类**，另外三类沿用内置。漏了这条，「调一下地点词」会顺手关掉联网；
 * 2. **显式空数组 = 关闭该类**。空数组与缺项在界面上都是「没有条目」，行为却相反——
 *    这是本页最容易误操作、也最难从外部发现的一处；
 * 3. **缺项沿用内置**，而且恢复默认后再设一次也能回到同一份内置清单（不被上一次
 *    的覆盖污染）。
 */

const userSays = (text) => [{ role: 'user', content: text }];

test.afterEach(resetWordlists);

// ── 1. 全部未配置时四类都是内置 ──────────────────────────────────────────

test('全部未配置：四类来源都是 builtin，条数等于内置清单', () => {
  const { description, errors } = applyWordlistOverrides();

  assert.deepEqual(errors, []);
  assert.equal(description.source, 'builtin');
  for (const key of ['fresh', 'local', 'location', 'facilities']) {
    assert.equal(description[key].source, 'builtin', `${key} 应当是内置`);
    assert.equal(description[key].count, builtinWordlist(key).length, `${key} 条数与内置不符`);
  }
  assert.equal(description.total, description.fresh.count + description.local.count + description.location.count + description.facilities.count);
});

// ── 2. 只改一类 ─────────────────────────────────────────────────────────

test('只改地点设施词：只有该类来源变成 settings，另外三类仍是内置', () => {
  const { description } = applyWordlistOverrides({ facilities: ['社区食堂'] });

  assert.equal(description.facilities.source, 'settings');
  assert.equal(description.facilities.count, 1);
  assert.equal(description.fresh.source, 'builtin');
  assert.equal(description.local.source, 'builtin');
  assert.equal(description.location.source, 'builtin');
  assert.equal(description.source, 'settings', '有任何一类来自页面就是 settings');

  // 生效：新词命中；原来的兜底词不再命中
  assert.equal(detectPlaceQuery('附近有社区食堂吗')?.keyword, '社区食堂');
  assert.equal(detectPlaceQuery('附近的药店'), undefined, '整份替换后旧词不该还在');
});

test('只改联网触发词：地点识别与地区补全不受影响', () => {
  applyWordlistOverrides({ fresh: ['K 线'] });

  assert.equal(shouldUseWebSearch(userSays('给我看 K 线')), true);
  assert.equal(shouldUseWebSearch(userSays('茅台股价多少')), false, '旧触发词已被整份替换');
  // 本地型词表仍是内置
  assert.equal(needsLocationContext('今天天气怎么样'), true);
  assert.equal(withLocationQuery('今天天气怎么样', '合肥'), '合肥 今天天气怎么样');
  assert.equal(detectPlaceQuery('附近的药店')?.keyword, '药店');
});

test('只改地区词：补地区时的「已说过地名」判断改用新清单', () => {
  // 内置清单里有「合肥」，改成只有「芜湖」之后，合肥不再算「用户已经说了地点」
  applyWordlistOverrides({ location: ['芜湖'] });

  assert.equal(withLocationQuery('合肥天气', '合肥'), '合肥天气', '与配置地区逐字相同仍算说了地点');
  assert.equal(withLocationQuery('芜湖天气', '合肥'), '芜湖天气', '新清单命中');
  // 清单被换掉后，「蚌埠」这种原内置城市就被当成没说地名 → 补上默认地区
  assert.equal(withLocationQuery('蚌埠天气', '合肥'), '合肥 蚌埠天气');
});

// ── 3. 显式空数组 = 关闭该类 ────────────────────────────────────────────

test('显式空数组关闭一类：来源是 settings、条数 0，其余三类照常工作', () => {
  const { description } = applyWordlistOverrides({ facilities: [] });

  assert.equal(description.facilities.source, 'settings');
  assert.equal(description.facilities.count, 0);
  assert.equal(detectPlaceQuery('附近的药店'), undefined, '设施词关闭后按设施类别不再命中');
  assert.equal(detectPlaceQuery('合肥有哪些科技馆')?.city, '合肥', '城市问法不受影响');

  // 其它类仍是内置
  assert.equal(description.fresh.source, 'builtin');
  assert.equal(shouldUseWebSearch(userSays('茅台股价多少')), true);
});

test('空数组与缺项是两种状态，绝不能混为一谈', () => {
  const missing = applyWordlistOverrides({}).description;
  const closed = applyWordlistOverrides({ facilities: [] }).description;

  assert.equal(missing.facilities.count, builtinWordlist('facilities').length);
  assert.equal(closed.facilities.count, 0);
  assert.notEqual(missing.facilities.source, closed.facilities.source);
});

test('显式空数组关闭联网触发词：规则不再命中关键词，但地区类判断还在', () => {
  applyWordlistOverrides({ fresh: [] });

  assert.equal(shouldUseWebSearch(userSays('茅台股价多少')), false);
  assert.equal(needsLocationContext('今天天气怎么样'), true, 'local 未被关闭');
});

// ── 4. 恢复默认 ─────────────────────────────────────────────────────────

test('恢复默认后再覆盖，兜底仍是内置清单而不是上一次的覆盖值', () => {
  applyWordlistOverrides({ facilities: ['狗粮'] });
  assert.equal(detectPlaceQuery('附近买狗粮')?.keyword, '狗粮');

  // 恢复默认：应当回到内置清单（含「药店」）
  resetWordlists();
  assert.equal(detectPlaceQuery('附近的药店')?.keyword, '药店');
  assert.equal(getFacilityWords().length, builtinWordlist('facilities').length);

  // 再覆盖一次，再恢复：仍然回到内置，而不是回到「狗粮」那一份
  applyWordlistOverrides({ facilities: ['猫粮'] });
  resetWordlists();
  assert.equal(detectPlaceQuery('附近的药店')?.keyword, '药店');
});

// ── 5. 坏值不把功能悄悄关掉 ─────────────────────────────────────────────

test('非数组坏值按「未配置」处理并报错，绝不当作空数组关闭', () => {
  const { description, errors } = applyWordlistOverrides({ facilities: '药店' });

  assert.equal(errors.length, 1);
  assert.match(errors[0], /地点设施词/);
  assert.equal(description.facilities.source, 'builtin', '坏值不能变成「已关闭」');
  assert.equal(detectPlaceQuery('附近的药店')?.keyword, '药店');
});

// ── 6. 去重与去空白 ─────────────────────────────────────────────────────

test('条目去重、去首尾空白、丢空串', () => {
  const { description } = applyWordlistOverrides({ facilities: [' 狗粮 ', '狗粮', '', '  ', '猫粮'] });

  assert.equal(description.facilities.count, 2);
  assert.equal(detectPlaceQuery('附近买狗粮')?.keyword, '狗粮');
});

// ── 7. 规模上限常量 ─────────────────────────────────────────────────────

test('上限常量导出且覆盖得下内置清单（别把默认值本身判成超限）', () => {
  assert.equal(typeof kMaxWordlistItems, 'number');
  assert.equal(typeof kMaxWordlistItemLength, 'number');
  assert.ok(kMaxWordlistItems >= builtinWordlist('location').length, '上限必须放得下地区词内置清单');
  for (const key of ['fresh', 'local', 'location', 'facilities']) {
    for (const word of builtinWordlist(key)) {
      assert.ok(word.length <= kMaxWordlistItemLength, `${key} 的内置词「${word}」超过单条上限`);
    }
  }
});

// ── 8. 生效值回填 ───────────────────────────────────────────────────────

test('effectiveWordlist 回填当前真正生效的条目：默认时是内置，覆盖后是覆盖', () => {
  assert.deepEqual(effectiveWordlist('facilities'), builtinWordlist('facilities'));

  applyWordlistOverrides({ facilities: ['狗粮'] });
  assert.deepEqual(effectiveWordlist('facilities'), ['狗粮']);

  applyWordlistOverrides({ facilities: [] });
  assert.deepEqual(effectiveWordlist('facilities'), []);
});

// ── 9. 与全局状态一致 ───────────────────────────────────────────────────

test('describeWordlists 的条数来自真正生效的值，而不是覆盖值', () => {
  applyWordlistOverrides({ fresh: ['股价'] });
  const described = describeWordlists();

  assert.equal(described.fresh.count, 1);
  assert.equal(OpenAIModule.getWebSearchRules().keywords.length, 1);
  assert.equal(described.local.count, kDefaultIntentRules.locationKeywords.length);
});
