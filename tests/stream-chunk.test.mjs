import assert from 'node:assert/strict';
import test from 'node:test';

import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * 分句规则。
 *
 * 这组用例盯的是「音箱听到的断句对不对」。模型常常把「好的。」「嗯。」这种
 * 两三字的碎句单独发出来，一句一播听起来一顿一顿；而太长又不能等一整段，
 * 否则首句延迟又把这次改动的意义抹掉了。所以规则是：
 *
 * - 够长（≥ 最短分片长度）就在句读处切；
 * - 不够长就先攒着，等下一批文字接上一起播；
 * - 超长且没有句读，按 `maxReplyLength` 硬切，不能无限等；
 * - 首句不受最短长度限制，`firstReplyTimeout` 到点就播已收到的内容。
 *
 * 与真实播报一致，用例是「写一段 → 读一次」交替驱动：`read()` 会把当前
 * 攒下的文本提交成新的分片，这正是流式播报时的取数节奏。
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 每轮重置全局配置，避免用例之间互相影响 */
function fresh(config = {}) {
  StreamResponse.init({
    maxReplyLength: 200,
    minReplyLength: 8,
    firstReplyTimeout: 10,
    ...config,
  });
  return new StreamResponse();
}

/** 把队列里已经能读到的分片取出来 */
function drain(stream) {
  const chunks = [];
  while (true) {
    const { next } = stream.read();
    if (!next) break;
    chunks.push(next);
  }
  return chunks;
}

/**
 * 模拟流式：一段一段写，每段之后等一小会儿再取。
 *
 * 等待是必要的：首句要等 `firstReplyTimeout` 到点才会提交，不给它时间就
 * 读不到任何东西。
 */
async function drive(stream, parts, gap = 30) {
  const chunks = [];
  for (const part of parts) {
    stream.write(part);
    await sleep(gap);
    chunks.push(...drain(stream));
  }
  stream.flush();
  chunks.push(...drain(stream));
  return chunks;
}

test('按句号切分：两句回答播成两段，文字不丢不重', async () => {
  const stream = fresh();
  const chunks = await drive(stream, ['今天天气不错，适合出门走走。', '明天可能下雨，记得带伞。']);

  assert.deepEqual(chunks, ['今天天气不错，适合出门走走。', '明天可能下雨，记得带伞。']);
  assert.equal(await stream.result(), '今天天气不错，适合出门走走。明天可能下雨，记得带伞。');
});

test('碎句合并：不足最短长度的分片并入下一段，不单独念出来', async () => {
  const stream = fresh();
  const chunks = await drive(stream, ['今天天气不错，适合出门走走。', '好的。', '我这就去查一下。']);

  assert.ok(chunks.includes('今天天气不错，适合出门走走。'), '长句单独成段');
  assert.ok(!chunks.includes('好的。'), '「好的。」不该单独成段');
  assert.ok(
    chunks.some((chunk) => chunk.includes('好的。') && chunk.includes('我这就去查一下。')),
    '碎句应当与下一句合并成一段',
  );
});

test('超长硬切：没有句读的长文本按 maxReplyLength 切开，不无限等', async () => {
  // 25 个字、没有任何句读符号：只能硬切
  const text = '这是一段没有任何标点符号的很长很长的连续文本内容';
  assert.ok(text.length > 20, `这段文本要够长才会有硬切：${text.length} 字`);
  assert.ok(
    ![...text].some((ch) => '。？！；?!;'.includes(ch)),
    '用例前提：这段文本不含任何句读符号',
  );

  const stream = fresh({ maxReplyLength: 10 });
  const chunks = await drive(stream, [text]);

  assert.equal(chunks.length, Math.ceil(text.length / 10), '应当按 maxReplyLength 分段');
  assert.ok(chunks.every((chunk) => chunk.length <= 10), '每段都不超过上限');
  assert.equal(chunks.join(''), text, '切开之后拼起来必须还是原文');
});

test('首句超时：短开场白到点就播，不等凑够最短长度', async () => {
  const stream = fresh({ firstReplyTimeout: 10 });

  // 「好的。」只有 3 个字，短于最短分片长度 8
  stream.write('好的。');
  await sleep(40); // 超过 firstReplyTimeout

  assert.deepEqual(drain(stream), ['好的。'], '首句不该被最短长度卡住');
});

test('maxReplyLength 调小：同样的回答被切成更多段', async () => {
  const text = '第一句话说完了。第二句话也说完了。第三句话同样说完了。第四句也是。';

  const wide = await drive(fresh({ maxReplyLength: 200, minReplyLength: 1 }), [text]);
  const narrow = await drive(fresh({ maxReplyLength: 10, minReplyLength: 1 }), [text]);

  assert.ok(narrow.length > wide.length, `预期更细分：${narrow.length} 段 vs ${wide.length} 段`);
  assert.equal(narrow.join(''), text, '细分之后拼起来仍必须是原文');
  assert.equal(wide.join(''), text);
});

test('直接答复不参与分句：含多个句号的追问整段作为一个播放单元', async () => {
  const stream = fresh();
  const direct = '需要你告诉我一个位置，我才能帮你找附近的药店。比如小区名或商场。';
  stream.writeWhole(direct);
  stream.flush();

  assert.deepEqual(drain(stream), [direct], '整段答复不能被句号切开');
  assert.equal(await stream.result(), direct);
});
