import assert from 'node:assert/strict';
import test from 'node:test';

import { StreamResponse } from '../packages/stream/dist/index.js';

/**
 * 这组测试锁住一条曾经真实出现在线上的 bug：
 *
 * `write()` 早期只把文本喂给分句队列（`_chunks`），没有累积 `_result`。
 * 按句播报的消费方（音箱）走 `read()` 拿分片，所以完全正常；
 * 但要「整段文本」的消费方（`POST /ask` 走 `reply.stream.result()`）
 * 永远拿到空串，接口固定返回 502「模型没有返回内容」。
 *
 * 线上镜像实测产物里 `_result` 只有读取、没有任何赋值，而 202 个测试全绿——
 * 因为没有任何一条覆盖 `result()`。所以这里从消费者视角断言：
 * 写进去的文字，`result()` 必须原样拿回来。
 */

/** 每轮测试前重置全局配置，避免用例之间互相影响 */
const fresh = (config) => {
  StreamResponse.init({ maxReplyLength: 200, firstReplyTimeout: 100, ...config });
  return new StreamResponse();
};

test('flush() 之后 result() 返回写入的整段文本', async () => {
  const stream = fresh();
  stream.write('明天合肥晴，18℃。');
  stream.flush();
  assert.equal(await stream.result(), '明天合肥晴，18℃。');
});

test('多次 write 的结果按顺序拼接，不丢字', async () => {
  const stream = fresh();
  stream.write('明天合肥晴，');
  stream.write('最高 18℃。');
  stream.write('出门不用带伞。');
  stream.flush();
  assert.equal(await stream.result(), '明天合肥晴，最高 18℃。出门不用带伞。');
});

test('长文本被切成多个分片时，result() 仍是完整原文', async () => {
  const stream = fresh({ maxReplyLength: 10 });
  const text = '第一句话说完了。第二句话也说完了。第三句话同样说完了。';
  stream.write(text);
  stream.flush();
  assert.equal(await stream.result(), text);
});

test('emoji 只从分片里剔除，result() 仍保留原文', async () => {
  // 有意的设计：分片要喂给 TTS，emoji 不发音所以剔除；
  // result() 服务的是「整段文本」消费方（/ask、日志），必须保留用户看到的原文。
  const stream = fresh();
  stream.write('天气不错😀，适合出门。');
  stream.flush();
  assert.equal(await stream.result(), '天气不错😀，适合出门。');
  assert.equal(stream.read().next, '天气不错，适合出门。');
});

test('write 之后未 flush 时 result() 会等待，flush 后立即返回', async () => {
  const stream = fresh();
  stream.write('还在生成中。');

  let settled = false;
  const pending = stream.result().then((value) => {
    settled = true;
    return value;
  });

  // 让出事件循环，确认尚未结束的流不会被立刻判成空
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false, '未 flush 时 result() 不应提前返回');

  stream.flush();
  assert.equal(await pending, '还在生成中。');
});

test('cancel() 返回已累积的文本，result() 则返回 null', async () => {
  const stream = fresh();
  stream.write('被打断的回答。');
  assert.equal(stream.cancel(), '被打断的回答。');
  assert.equal(await stream.result(), null);
});

test('/ask 的判空逻辑：正常回答不得被判成「模型没有返回内容」', async () => {
  const stream = fresh();
  stream.write('“明天天气怎么样”翻译成英文是：What will the weather be like tomorrow?');
  stream.flush();
  const answer = await stream.result();
  assert.ok(answer, '接口层用 `if (!answer)` 判空，result() 为空就会误报 502');
  assert.equal(answer.length > 0, true);
});
