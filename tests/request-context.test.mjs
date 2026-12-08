import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import {
  clipBody,
  createContextStore,
  createRequestCapture,
  formatMessages,
} from '../packages/server/dist/requests-context.js';

/**
 * 请求上下文存储（tasks 2.2 – 2.5）。
 *
 * 这一层要回答的是「模型到底看到了什么」，所以每条用例都盯着一件会让证据失真的
 * 事：段落丢了、顺序乱了、长文本被砍掉了要找的那半段、密钥进了库、淘汰把一条
 * 链路拆散、删除把别人的也删了。
 */

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-ctx-'));
  try {
    return run(dir);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

const kQuiet = { info() {}, warn() {} };

function makeStore(dir, overrides = {}) {
  const { maxTraces = 20, maxChars = 20000, ...rest } = overrides;
  return createContextStore({
    dir,
    resolve: () => ({ maxTraces, maxChars }),
    log: kQuiet,
    ...rest,
  });
}

/** 造一次完整请求：原话 → 首轮输入 → 工具 → 注入后输入 → 输出 → 回答 */
function writeFullRequest(store, traceId, extra = {}) {
  const capture = createRequestCapture(store, traceId);
  capture.question('合肥高新区望江西路666号现在堵车吗');
  capture.modelCall({
    kind: 'input',
    stage: 'stream-first',
    model: 'test-model',
    stream: true,
    tools: ['search_route'],
    messages: [
      { role: 'system', content: '你是小爱。' },
      { role: 'user', content: '合肥高新区望江西路666号现在堵车吗' },
    ],
  });
  capture.modelCall({
    kind: 'output',
    stage: 'stream-first',
    stream: true,
    content: '（要求调用工具：search_route）',
  });
  capture.toolCall({
    tool: 'search_route',
    trigger: '模型判定需要',
    ok: true,
    durationMs: 320,
    args: { destination: '合肥高新区望江西路666号', mode: 'driving' },
    result: { kind: 'context', text: '全程 12 公里，畅通。' },
    ...extra,
  });
  capture.modelCall({
    kind: 'input',
    stage: 'stream-after-tool',
    model: 'test-model',
    stream: true,
    tools: ['search_route'],
    messages: [
      { role: 'system', content: '你是小爱。' },
      { role: 'user', content: '合肥高新区望江西路666号现在堵车吗' },
      { role: 'tool', content: '全程 12 公里，畅通。' },
    ],
  });
  capture.modelCall({
    kind: 'output',
    stage: 'stream-after-tool',
    stream: true,
    content: '现在不堵，全程 12 公里。',
  });
  capture.answer('现在不堵，全程 12 公里。', 'model');
  return capture;
}

test('一次完整请求落 7 段，按 seq 单调、种类齐全', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeFullRequest(store, 't-001');

    const result = store.read('t-001');
    assert.equal(result.kind, 'ok');
    const segments = result.segments;
    assert.equal(segments.length, 7);
    assert.deepEqual(
      segments.map((segment) => segment.seq),
      [1, 2, 3, 4, 5, 6, 7],
    );
    assert.deepEqual(
      segments.map((segment) => segment.kind),
      ['question', 'input', 'output', 'tool', 'input', 'output', 'answer'],
    );
  }));

test('模型输入存的是原始请求 JSON，模型名与消息都能逐字读出', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeFullRequest(store, 't-002');

    const result = store.read('t-002');
    const firstInput = result.segments.find((segment) => segment.kind === 'input');
    /**
     * 存的是**真正发给模型的请求体**，不是一段拼好的可读文本。
     *
     * 「提示词到底注入了吗」要能一次答全 model / messages / tools，只有原始 JSON
     * 做得到；按角色展开是页面读这份 JSON 之后的事，库里只留一个真相。
     */
    const parsed = JSON.parse(firstInput.body);
    assert.equal(parsed.model, 'test-model');
    assert.deepEqual(
      parsed.messages.map((message) => message.role),
      ['system', 'user'],
    );
    assert.equal(parsed.messages[0].content, '你是小爱。');
    assert.equal(parsed.messages[1].content, '合肥高新区望江西路666号现在堵车吗');
    assert.equal(firstInput.meta.format, 'json');
    assert.equal(firstInput.meta.stage, 'stream-first');
    assert.deepEqual(firstInput.meta.tools, ['search_route']);
  }));

test('工具段带完整入参与结果，meta 里读得到参数键值', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeFullRequest(store, 't-003');

    const result = store.read('t-003');
    const tool = result.segments.find((segment) => segment.kind === 'tool');
    assert.equal(tool.meta.tool, 'search_route');
    assert.equal(tool.meta.trigger, '模型判定需要');
    assert.equal(tool.meta.ok, true);
    assert.equal(tool.meta.durationMs, 320);
    assert.equal(tool.meta.args.destination, '合肥高新区望江西路666号');
    assert.equal(tool.meta.resultKind, 'context');
    assert.equal(tool.body, '全程 12 公里，畅通。');
  }));

test('超长正文保头保尾，中间的截断标记写明原长度', () => {
  const long = `${'A'.repeat(500)}${'B'.repeat(500)}${'C'.repeat(500)}`;
  const clipped = clipBody(long, 300);
  assert.equal(clipped.chars, 1500);
  assert.equal(clipped.truncated, true);
  // 头尾都在：系统提示词在头、刚注入的资料在尾，砍掉哪一头都答不了问题
  assert.ok(clipped.body.startsWith('A'));
  assert.ok(clipped.body.endsWith('C'));
  assert.match(clipped.body, /已截断，原 1500 字符/);
});

test('短正文不截断，chars 就是实际长度', () => {
  const clipped = clipBody('短短一句', 300);
  assert.equal(clipped.truncated, false);
  assert.equal(clipped.body, '短短一句');
  assert.equal(clipped.chars, 4);
});

test('落库前把已知凭据取值替换掉', () =>
  withTempDir((dir) => {
    const secret = 'sk-very-secret-value-123';
    const store = makeStore(dir, {
      redact: (text) => text.split(secret).join('***'),
    });
    const capture = createRequestCapture(store, 't-004');
    // 用户把 key 贴进提示词是真实会发生的；正文是一个大字符串，日志层按字段名
    // 打码的办法在这里失效，所以必须在写入前做字面替换
    capture.question(`我的 key 是 ${secret}，帮我看看`);
    capture.answer('收到', 'model');

    const result = store.read('t-004');
    const body = result.segments.map((segment) => segment.body).join('\n');
    assert.ok(!body.includes(secret), '凭据取值不得出现在上下文里');
    assert.match(body, /\*\*\*/);
  }));

test('淘汰按链路算：只留最新 N 条，且每条链路的段落完整', () =>
  withTempDir((dir) => {
    const store = makeStore(dir, { maxTraces: 3 });
    const ids = [];
    for (let i = 1; i <= 5; i += 1) {
      // 与真实标识同形状：`t<base36 时间>-<随机>`
      const id = `t${(Date.now() + i).toString(36)}-ctx${i}`;
      ids.push(id);
      writeFullRequest(store, id);
    }
    // 只留最新 3 条链路
    assert.equal(store.size(), 3);
    assert.equal(store.read(ids[0]).kind, 'evicted');
    assert.equal(store.read(ids[1]).kind, 'evicted');

    const kept = store.read(ids[4]);
    assert.equal(kept.kind, 'ok');
    assert.equal(kept.segments.length, 7, '淘汰按链路算，不能把一条链路拆成几段');
  }));

test('删除单条只影响那一条链路', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeFullRequest(store, 't-201');
    writeFullRequest(store, 't-202');

    assert.equal(store.remove('t-201'), 7);
    assert.equal(store.read('t-201').kind, 'none');
    assert.equal(store.read('t-202').kind, 'ok');
  }));

test('清空回报的是链路数而不是段数', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    writeFullRequest(store, 't-301');
    writeFullRequest(store, 't-302');

    assert.equal(store.clear(), 2);
    assert.equal(store.size(), 0);
  }));

test('同一条链路重复写入追加而不是覆盖', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    const capture = createRequestCapture(store, 't-401');
    capture.question('第一句');
    capture.question('第二句');

    const result = store.read('t-401');
    assert.equal(result.segments.length, 2);
    assert.equal(result.segments[0].body, '第一句');
    assert.equal(result.segments[1].body, '第二句');
  }));

test('存储打不开时读返回 unavailable，写是安全空操作', () =>
  withTempDir(() => {
    // 指向一个不可能建出来的目录：文件路径当目录用
    const store = createContextStore({
      dir: '/dev/null/not-a-dir',
      resolve: () => ({ maxTraces: 5, maxChars: 1000 }),
      log: kQuiet,
    });
    assert.equal(store.available, false);
    assert.doesNotThrow(() => store.append('t-1', { kind: 'input', body: 'x' }));
    assert.equal(store.read('t-1').kind, 'unavailable');
    assert.equal(store.remove('t-1'), 0);
    assert.equal(store.clear(), 0);
  }));

test('规则判定单独成段：命中与未命中都可读', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);

    const hit = createRequestCapture(store, 't-501');
    hit.modelCall({ kind: 'rule', stage: 'rule', stream: true, content: 'search_route' });
    const hitSegments = store.read('t-501').segments;
    assert.equal(hitSegments[0].kind, 'rule');
    assert.match(hitSegments[0].body, /规则命中：search_route/);
    assert.equal(hitSegments[0].meta.hit, 'search_route');

    const miss = createRequestCapture(store, 't-502');
    miss.modelCall({ kind: 'rule', stage: 'rule', stream: true, content: '' });
    const missSegments = store.read('t-502').segments;
    assert.equal(missSegments[0].kind, 'rule');
    assert.match(missSegments[0].body, /规则未命中/);
    assert.equal(missSegments[0].meta.hit, null, '未命中要显式给 null，不留给空白');
  }));

test('formatMessages 把数组内容也摊成文本', () => {
  const text = formatMessages([
    { role: 'system', content: [{ type: 'text', text: '系统提示' }] },
    { role: 'user', content: '原话' },
  ]);
  assert.match(text, /── \[system\] ──\n系统提示/);
  assert.match(text, /── \[user\] ──\n原话/);
});

/** 摘要侧的替身：只收集环节，不需要落库；同名环节按真实实现的语义「取最后一次」 */
function fakeSummary() {
  const steps = [];
  const messages = [];
  let finished;
  return {
    steps,
    messages,
    get finished() {
      return finished;
    },
    step(name, options = {}) {
      const next = { name, ...options };
      const at = steps.findIndex((item) => item.name === name);
      if (at >= 0) steps[at] = next;
      else steps.push(next);
    },
    ask(text) {
      messages.push(['ask', text]);
    },
    reply(text) {
      messages.push(['reply', text]);
    },
    finish(options) {
      finished = options;
    },
  };
}

test('原话与回答同时进摘要：列表据此显示「问了什么、答了什么」', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    const summary = fakeSummary();
    const capture = createRequestCapture(store, 't-603', summary);

    capture.question('合肥今天堵车吗');
    capture.answer('一路畅通。', 'model');

    assert.deepEqual(summary.messages, [
      ['ask', '合肥今天堵车吗'],
      ['reply', '一路畅通。'],
    ]);

    // 上下文侧照旧逐字保存：摘要是列表用的，不是它的替代品
    const read = store.read('t-603');
    assert.equal(read.kind, 'ok');
    assert.deepEqual(
      read.segments.map((segment) => segment.kind),
      ['question', 'answer'],
    );
    assert.equal(read.segments[0].body, '合肥今天堵车吗');
  }));

test('小爱原生回答记为 native，不冒充模型作答', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    const capture = createRequestCapture(store, 't-604');

    capture.question('今天星期几');
    capture.answer('今天是星期六', 'native');

    const read = store.read('t-604');
    const answer = read.segments.find((segment) => segment.kind === 'answer');
    assert.ok(answer, '原生回答也要成段');
    assert.equal(answer.meta.by, 'native');
    assert.match(answer.label, /原生/);
  }));

test('规则判定与工具调用是事件驱动写进分段的（tasks 3.4）', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    const summary = fakeSummary();
    const capture = createRequestCapture(store, 't-601', summary);

    capture.modelCall({ kind: 'rule', stage: 'rule', stream: true, content: 'search_weather' });
    capture.toolCall({
      tool: 'search_weather',
      trigger: '规则命中',
      ok: true,
      durationMs: 120,
      result: { kind: 'context', text: '晴' },
    });
    // 同一请求里再查一个工具：段里要把两个名字都列出来，不能只剩最后一个
    capture.toolCall({
      tool: 'search_route',
      trigger: '模型判定需要',
      ok: true,
      durationMs: 80,
      result: { kind: 'context', text: '畅通' },
    });

    const rule = summary.steps.find((step) => step.name === 'rule');
    assert.ok(rule, '规则判定必须单独成段，否则页面永远显示「未发生」');
    assert.match(rule.detail, /search_weather/);

    const tool = summary.steps.find((step) => step.name === 'tool');
    assert.ok(tool, '工具调用必须由事件写入分段');
    assert.match(tool.detail, /search_weather/);
    assert.match(tool.detail, /search_route/);
    assert.equal(tool.durationMs, 200, '两次调用的耗时累加');
  }));

test('没调工具的请求不写 tool 分段，页面如实显示「未发生」', () =>
  withTempDir((dir) => {
    const store = makeStore(dir);
    const summary = fakeSummary();
    const capture = createRequestCapture(store, 't-602', summary);

    capture.question('今天几号');
    capture.modelCall({ kind: 'rule', stage: 'rule', stream: true, content: '' });
    capture.answer('今天 12 月 6 日。', 'model');

    assert.equal(
      summary.steps.some((step) => step.name === 'tool'),
      false,
      '没调工具就不能凭空写一段 tool，否则「没发生」与「已发生」分不清',
    );
    const rule = summary.steps.find((step) => step.name === 'rule');
    assert.match(rule.detail, /未命中/);
  }));
