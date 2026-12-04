import assert from 'node:assert/strict';
import test from 'node:test';

import {
  composeMemoryFragment,
  kEpisodeHeader,
  kFactsHeader,
} from '../packages/server/dist/memory/compose.js';

/**
 * 注入片段的拼装（P1 / design D8）。
 *
 * 这一层单独被测，是因为它是**每一轮都要跑的热路径**：预算只要漏一次，代价是每轮
 * 都多花。断言围绕 D8 的三条硬约定：
 *
 * 1. 各层不超自己的配额，且**合计**不超总预算（两级都要过）；
 * 2. 超总预算时先砍事实、再砍情节（情节是按本轮问题检索的，相关性更高）；
 * 3. 没有可用记忆时返回**空串**——调用方 `.filter(Boolean)` 会去掉它，系统提示词
 *    与引入记忆层之前逐字相同。
 */

const kBudget = { factsChars: 400, episodeChars: 400, totalChars: 800, minConfidence: 0.5 };

const fact = (key, value, confidence = 0.8) => ({
  key,
  value,
  confidence,
  firstSeen: 1,
  lastSeen: 1,
  history: [],
});

test('没有可用记忆：返回空串，不留空段落（提示词必须逐字不变）', () => {
  assert.equal(composeMemoryFragment({ facts: [], episodes: '' }, kBudget).text, '');
  // 全被置信度门槛挡掉也一样：不能只剩一个表头
  const low = composeMemoryFragment({ facts: [fact('a', '甲', 0.1)], episodes: '' }, kBudget);
  assert.equal(low.text, '');
  assert.equal(low.factsUsed, 0);
});

test('分层顺序：事实在前、情节在后，各带自己的表头', () => {
  const { text, factsUsed, episodesUsed } = composeMemoryFragment(
    { facts: [fact('pet.cat.name', '球球')], episodes: '- 上周聊过望江路的药店' },
    kBudget,
  );
  assert.equal(factsUsed, 1);
  assert.equal(episodesUsed, 1);
  assert.ok(text.indexOf(kFactsHeader) === 0, '事实层必须排在最前（L2 优先）');
  assert.ok(text.indexOf(kEpisodeHeader) > text.indexOf(kFactsHeader));
  assert.match(text, /- pet\.cat\.name：球球/);
});

test('只有一层时另一层整段消失，不留空行', () => {
  const onlyFacts = composeMemoryFragment({ facts: [fact('a', '甲')], episodes: '' }, kBudget).text;
  assert.ok(!onlyFacts.includes(kEpisodeHeader));
  assert.equal(onlyFacts, `${kFactsHeader}\n- a：甲`);

  const onlyEpisodes = composeMemoryFragment({ facts: [], episodes: '- 一件往事' }, kBudget).text;
  assert.ok(!onlyEpisodes.includes(kFactsHeader));
  assert.equal(onlyEpisodes, `${kEpisodeHeader}\n- 一件往事`);
});

test('情节片段自带表头时不重复加：整段与不带表头的逐行文本结果一致', () => {
  // `recall()` 返回的是给人看的一整段（自带表头），而本层也要加表头。
  // 早先约定「输入不含表头」，实际链路两端各加一次，每轮提示词里都出现两行
  // 重复表头，配额还被表头白吃一条（episodesUsed 多算 1）。
  const bare = composeMemoryFragment({ facts: [], episodes: '- 一件往事\n- 又一件' }, kBudget);
  const withHeader = composeMemoryFragment(
    { facts: [], episodes: `${kEpisodeHeader}\n- 一件往事\n- 又一件` },
    kBudget,
  );

  assert.equal(withHeader.text, bare.text, '带不带表头必须收敛到同一种输出');
  assert.equal(withHeader.episodesUsed, 2, '表头不算一条情节');
  assert.equal(withHeader.text.match(new RegExp(kEpisodeHeader, 'g')).length, 1, '表头只能出现一次');
});

test('事实层配额：超出时整条丢弃，不切半句（半句话比没有更误导）', () => {
  const facts = [
    fact('a', '一'.repeat(30)),
    fact('b', '二'.repeat(30)),
    fact('c', '三'.repeat(30)),
  ];
  const { text, factsUsed } = composeMemoryFragment(
    { facts, episodes: '' },
    { ...kBudget, factsChars: 60, totalChars: 800 },
  );
  assert.ok(factsUsed < 3, '配额装不下三条时不能全塞进去');
  assert.ok(text.length <= 60 + kFactsHeader.length + 1);
  // 装进去的每一条都必须是完整的键值对，不能有残句
  for (const line of text.split('\n').slice(1)) assert.match(line, /^- [abc]：([一二三])\1*$/);
});

test('合计预算：超了先砍事实、保住情节（D8 的截断顺序）', () => {
  const { text, factsUsed } = composeMemoryFragment(
    { facts: [fact('a', '甲'), fact('b', '乙')], episodes: '- 一件挺长的往事' },
    { ...kBudget, totalChars: 40 },
  );
  assert.equal(factsUsed, 0, '总预算不够时事实整块让位');
  assert.match(text, /往事/, '情节要活下来：它按本轮问题检索，相关性更高');
  assert.ok(!text.includes(kFactsHeader));
});

test('合计预算连情节也装不下：逐行删，绝不超预算', () => {
  const episodes = Array.from({ length: 20 }, (_, i) => `- 第${i}件往事内容`).join('\n');
  const { text } = composeMemoryFragment({ facts: [], episodes }, { ...kBudget, totalChars: 50 });
  assert.ok(text.length <= 50, `实际 ${text.length} 字，超了总预算`);
  // 一条都放不下时宁可整层不出声
  const none = composeMemoryFragment({ facts: [], episodes }, { ...kBudget, totalChars: 5 });
  assert.equal(none.text, '');
});

test('置信度门槛：低于门槛的事实不注入，但仍算「库里有」', () => {
  const { text, factsUsed } = composeMemoryFragment(
    { facts: [fact('high', '高', 0.9), fact('low', '低', 0.2)], episodes: '' },
    kBudget,
  );
  assert.equal(factsUsed, 1);
  assert.match(text, /高/);
  assert.doesNotMatch(text, /低/);
});

test('不暴露内部字段：置信度不进提示词（只写键与值）', () => {
  const { text } = composeMemoryFragment({ facts: [fact('a', '甲', 0.8)], episodes: '' }, kBudget);
  assert.doesNotMatch(text, /confidence|0\.8/);
});

test('病态输入：预算为 0 时不抛错，返回空串', () => {
  const zero = { factsChars: 0, episodeChars: 0, totalChars: 0, minConfidence: 0 };
  assert.equal(
    composeMemoryFragment({ facts: [fact('a', '甲')], episodes: '- 往事' }, zero).text,
    '',
  );
  // 负数同理：配置写错不该让请求链路炸掉
  assert.equal(
    composeMemoryFragment(
      { facts: [fact('a', '甲')], episodes: '- 往事' },
      { factsChars: -1, episodeChars: -1, totalChars: -1, minConfidence: 0 },
    ).text,
    '',
  );
});

test('情节里的空行被忽略，不会拼出连续空行', () => {
  const { text } = composeMemoryFragment(
    { facts: [], episodes: '\n- 一件往事\n\n- 另一件往事\n' },
    kBudget,
  );
  assert.equal(text, `${kEpisodeHeader}\n- 一件往事\n- 另一件往事`);
});
