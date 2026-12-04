import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs, openMemoryDb } from '../packages/server/dist/memory/db.js';
import {
  createDistiller,
  parseDistillOutput,
  rejectFact,
} from '../packages/server/dist/memory/distill.js';
import { createFactStore } from '../packages/server/dist/memory/facts.js';

/**
 * 蒸馏（P1 / design D8）。
 *
 * 这一层是唯一会花模型钱的地方，所以三条硬约束都在这里被钉死：
 *
 * 1. **静默才触发**：一段对话结束（默认 60 秒无新轮次）才做一次。每轮做既贵又不准
 *    ——用户话没说完时抽出来的「事实」多半是半句；
 * 2. **预算超了静默跳过**：不报错、不重试，第二天自然恢复；
 * 3. **抽取范围本地过滤**：设备指令、一次性数值、金融健康数值不许进长期事实。
 *    这条不能只靠提示词——模型会不听话，而记错的长期事实用户根本发现不了。
 *
 * `complete` 是注入的假函数，所以这里既能断言「静默前零调用」，也能断言模型抛错
 * 时对话侧完全不受影响。
 */

const kScope = 'did-distill';

/**
 * 建临时目录跑一个用例，结束后关库、删目录。
 *
 * 必须是 `async` 且真的 `await run(dir)`：蒸馏的用例都是异步的，若照同步写法
 * `return run(dir)`，`finally` 会在用例体还没跑完时就关库删目录——症状是
 * 「tick 永远返回 undefined」，看起来像静默判定失效，其实是库已经被拔了。
 */
async function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-distill-'));
  try {
    return await run(dir);
  } finally {
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 往共享库里塞几轮对话，模拟「这段时间说过这些」 */
function seedTurns(dir, rows, scope = kScope) {
  const memory = openMemoryDb({ dir });
  assert.ok(memory, '造数据要能打开库');
  for (const [ts, role, text] of rows) {
    memory.db
      .prepare('INSERT INTO turns (scope, ts, role, text) VALUES (?, ?, ?, ?)')
      .run(scope, ts, role, text);
  }
}

const okOutput = (facts = []) =>
  JSON.stringify({ summary: '用户在聊自家的猫', facts });

/**
 * 假时钟。
 *
 * 默认值停在 `noteTurn` 之后 61 秒（刚越过 60 秒静默阈值），这样大多数用例
 * 直接 `tick()` 就该触发，不必在每个用例里复述时间。要验「还没静默够」的用例
 * 用 `set()` 把时钟拨回去。
 */
function fakeClock(start = 1_061_000) {
  let value = start;
  return {
    now: () => value,
    set: (next) => {
      value = next;
    },
  };
}

/** 造一个蒸馏器；`clock` 控制「静默够了没有」，不传就用刚越过阈值的假时钟 */
function makeDistiller(dir, options = {}) {
  const facts = options.facts ?? createFactStore({ dir, scope: kScope, maxFacts: 200 });
  const calls = [];
  const clock = fakeClock();
  const distiller = createDistiller({
    dir,
    scope: kScope,
    facts,
    silenceMs: 60_000,
    dailyBudget: 10,
    maxTurns: 20,
    minConfidence: 0.6,
    complete: async (prompt) => {
      calls.push(prompt);
      return okOutput();
    },
    now: clock.now,
    ...options,
  });
  return { distiller, facts, calls, clock };
}

test('解析模型输出：允许包在 ```json 代码块里，坏 JSON 返回空结果', () => {
  const fenced = parseDistillOutput(
    '```json\n{"summary":"聊猫","facts":[{"key":"pet.cat.name","value":"球球","confidence":0.8}]}\n```',
  );
  assert.equal(fenced.summary, '聊猫');
  assert.deepEqual(fenced.facts, [{ key: 'pet.cat.name', value: '球球', confidence: 0.8 }]);

  // 实测常见：前面带一句客套话，JSON 在后面
  const chatty = parseDistillOutput(
    '好的，我整理如下：\n{"summary":"聊猫","facts":[]}\n希望有帮助',
  );
  assert.equal(chatty.summary, '聊猫');
  assert.deepEqual(chatty.facts, []);

  // 解析不出来时不能抛错：蒸馏失败只是「这段没学到东西」
  assert.deepEqual(parseDistillOutput('模型随便说了点什么'), { summary: '', facts: [] });
  assert.deepEqual(parseDistillOutput(''), { summary: '', facts: [] });
});

test('置信度夹紧：模型给的越界值被收到 0..1，缺失按 0.5', () => {
  const out = parseDistillOutput(
    JSON.stringify({
      summary: 's',
      facts: [
        { key: 'a', value: '甲', confidence: 3 },
        { key: 'b', value: '乙', confidence: -1 },
        { key: 'c', value: '丙' },
      ],
    }),
  );
  assert.deepEqual(
    out.facts.map((fact) => fact.confidence),
    [1, 0, 0.5],
  );
});

test('静默前零调用：对话还在继续时不蒸馏（每轮抽一次既贵又不准）', async () => {
  await withTempDir(async (dir) => {
    seedTurns(dir, [
      [1_000_000, 'u', '我家猫叫球球'],
      [1_000_000, 'a', '记住了'],
    ]);
    let now = 1_000_000;
    const { distiller, calls } = makeDistiller(dir, { now: () => now });

    distiller.noteTurn('我家猫叫球球', 1_000_000);
    // 才过了 30 秒：这段对话可能还没说完
    now = 1_030_000;
    assert.equal(await distiller.tick(), undefined);
    assert.equal(calls.length, 0, '静默没到就调用，等于把半句话当成结论');

    // 过了 60 秒：这一段结束了
    now = 1_100_000;
    const result = await distiller.tick();
    assert.ok(result, '静默达到阈值后要做一次');
    assert.equal(calls.length, 1);
    assert.equal(result.turns, 2, '喂进去的轮次数要能核对');

    distiller.stop();
  });
});

test('没有对话活动：一次都不调用（定时器空转不该花钱）', async () => {
  await withTempDir(async (dir) => {
    const { distiller, calls } = makeDistiller(dir);
    assert.equal(await distiller.tick(), undefined);
    assert.equal(calls.length, 0);
    distiller.stop();
  });
});

test('蒸馏产出事实：过了写入门槛的入库，低于门槛的丢弃', async () => {
  await withTempDir(async (dir) => {
    seedTurns(dir, [
      [1_000_000, 'u', '我家猫叫球球，我平时喝美式'],
      [1_000_000, 'a', '好的'],
    ]);
    const { distiller, facts } = makeDistiller(dir, {
      complete: async () =>
        okOutput([
          { key: 'pet.cat.name', value: '球球', confidence: 0.9 },
          // 只是猜测：落库会污染提示词，宁可少记
          { key: 'user.job', value: '工程师', confidence: 0.3 },
        ]),
    });

    distiller.noteTurn('我家猫叫球球', 1_000_000);
    const result = await distiller.tick();
    assert.ok(result);

    assert.equal(facts.size(), 1, '低于门槛的事实不该写入');
    assert.equal(facts.list()[0].value, '球球');
    assert.equal(result.dropped, 1);
    distiller.stop();
  });
});

test('抽取范围：设备指令不进长期事实（「帮我打开插座」不说明任何关于人的事）', () => {
  const reason = rejectFact({ key: 'device.socket', value: '打开', confidence: 0.9 }, ['帮我打开插座']);
  assert.ok(reason);
});

test('抽取范围：一次性数值与行情健康数值都拒绝（spec 明确排除）', () => {
  // 「今天几度」只对当下有意义，记下来等于让三天后的回答引用三天前的温度
  assert.ok(rejectFact({ key: 'weather.today', value: '18度' }, ['今天几度'])),
  assert.ok(rejectFact({ key: 'stock.value', value: '上涨 3%' }, ['我买的股票上涨 3%']));
  assert.ok(rejectFact({ key: 'health.weight', value: '70公斤' }, ['我体重 70公斤']));
  // 占位值也是噪音
  assert.ok(rejectFact({ key: 'pet.cat.name', value: '无' }, ['我家猫叫球球']));
});

test('抽取范围：正常的长期属性放行', () => {
  assert.equal(
    rejectFact({ key: 'pet.cat.name', value: '球球', confidence: 0.9 }, ['我家猫叫球球']),
    undefined,
  );
  assert.equal(
    rejectFact({ key: 'user.preference.drink', value: '美式', confidence: 0.9 }, ['我平时喝美式']),
    undefined,
  );
});

/**
 * tasks 2.5 的端到端验证：三类输入走完整链路（真蒸馏 + 真解析 + 真过滤），
 * 产出的事实集合必须为空。
 *
 * 与上面几条只调 `rejectFact` 的区别：这里能抓住「`rejectFact` 写对了但调用点漏调」
 * 这类错误——功能看着在，实际没接上。
 */
test('抽取范围端到端：关灯、放首歌、今天几度都不产生事实', async () => {
  const cases = [
    ['关灯', '好的，已帮你关灯'],
    ['放首歌', '正在为你播放'],
    ['今天几度', '今天 18 度，多云'],
  ];

  for (const [userSaid, assistantSaid] of cases) {
    await withTempDir(async (dir) => {
      seedTurns(dir, [
        [1_000_000, 'u', userSaid],
        [1_000_000, 'a', assistantSaid],
      ]);
      const { distiller, facts } = makeDistiller(dir, {
        // 模型「不听话」地硬抽了两条：本地闸门必须挡住，不能只靠提示词
        complete: async () =>
          okOutput([
            { key: 'device.action', value: '关灯', confidence: 0.95 },
            { key: 'weather.today', value: '18 度', confidence: 0.95 },
          ]),
      });

      distiller.noteTurn(userSaid, 1_000_000);
      await distiller.tick();
      assert.equal(facts.size(), 0, `「${userSaid}」不该产生任何事实`);
      distiller.stop();
    });
  }
});

test('用户否定后二次蒸馏：同一个值写不回来（tasks 2.4 的完整闭环）', async () => {
  await withTempDir(async (dir) => {
    const facts = createFactStore({ dir, scope: kScope, maxFacts: 200 });
    const output = okOutput([{ key: 'user.name', value: '张三', confidence: 0.95 }]);

    // 第一次蒸馏：记下「张三」
    seedTurns(dir, [[1_000_000, 'u', '我叫张三']]);
    const first = makeDistiller(dir, { facts, complete: async () => output });
    first.distiller.noteTurn('我叫张三', 1_000_000);
    await first.distiller.tick();
    assert.equal(facts.size(), 1);

    // 用户否定：删掉并写负样本（端口在写入路径上调的就是这两步）
    assert.equal(facts.remove('user.name', '张三'), true);
    facts.addNegative('user.name', '张三');

    // 第二次蒸馏：模型从对话里又抽出了「张三」，必须被负样本挡住
    seedTurns(dir, [[2_000_000, 'u', '我不叫张三']]);
    const second = makeDistiller(dir, { facts, complete: async () => output });
    second.distiller.noteTurn('我不叫张三', 2_000_000);
    await second.distiller.tick();

    assert.equal(facts.size(), 0, '删了又出现比不删更让人恼火');
    first.distiller.stop();
    second.distiller.stop();
  });
});

test('失败只告警：模型抛错时本段跳过，不抛出、不写事实', async () => {
  await withTempDir(async (dir) => {
    seedTurns(dir, [[1_000_000, 'u', '我家猫叫球球']]);
    const warnings = [];
    const { distiller, facts } = makeDistiller(dir, {
      complete: async () => {
        throw new Error('模型 502');
      },
      log: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
      },
    });

    distiller.noteTurn('我家猫叫球球', 1_000_000);
    // 关键：不 reject。蒸馏跑在定时器里，它抛错会变成未捕获异常
    assert.equal(await distiller.tick(), undefined);
    assert.equal(facts.size(), 0);
    assert.ok(warnings.some((msg) => msg.includes('蒸馏失败')), '失败要留痕，否则查不出为什么没学到东西');
    distiller.stop();
  });
});

test('每日预算：用完后静默跳过，不报错也不调用模型', async () => {
  await withTempDir(async (dir) => {
    seedTurns(dir, [[1_000_000, 'u', '我家猫叫球球']]);
    const warnings = [];
    const { distiller, calls } = makeDistiller(dir, {
      dailyBudget: 1,
      log: { info: () => {}, warn: (msg) => warnings.push(msg) },
    });

    distiller.noteTurn('我家猫叫球球', 1_000_000);
    assert.ok(await distiller.tick());
    assert.equal(distiller.usedToday(), 1);

    // 第二段对话：预算已经用完
    seedTurns(dir, [[1_100_000, 'u', '我平时喝美式']]);
    distiller.noteTurn('我平时喝美式', 1_100_000);
    assert.equal(await distiller.tick(), undefined, '超预算只跳过，不报错（spec 明确要求）');
    assert.equal(calls.length, 1, '预算用完后不该再花一次调用');
    assert.deepEqual(warnings, [], '预算用完不是异常，不该出告警');
    distiller.stop();
  });
});

test('预算跨天归零：日期对不上就是新的一天，不需要清零任务', async () => {
  await withTempDir(async (dir) => {
    const budgetPath = join(dir, 'distill-budget.json');
    // 昨天已经用满的预算文件
    writeFileSync(budgetPath, JSON.stringify({ date: '2000-01-01', used: 999 }), 'utf8');

    seedTurns(dir, [[1_000_000, 'u', '我家猫叫球球']]);
    const { distiller, calls } = makeDistiller(dir, { dailyBudget: 1 });
    distiller.noteTurn('我家猫叫球球', 1_000_000);

    assert.ok(await distiller.tick(), '新的一天应当重新有额度');
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(readFileSync(budgetPath, 'utf8')).used, 1);
    distiller.stop();
  });
});

test('摘要进情节索引：这样「上次聊的猫」也能被召回', async () => {
  await withTempDir(async (dir) => {
    seedTurns(dir, [
      [1_000_000, 'u', '我家猫叫球球'],
      [1_000_000, 'a', '记住了'],
    ]);
    const { distiller } = makeDistiller(dir, {
      complete: async () => JSON.stringify({ summary: '用户聊起家里的猫叫球球', facts: [] }),
    });

    distiller.noteTurn('我家猫叫球球', 1_000_000);
    await distiller.tick();

    const memory = openMemoryDb({ dir });
    assert.ok(memory);
    const rows = memory.db
      .prepare('SELECT text FROM episodes WHERE scope = ?')
      .all(kScope);
    assert.equal(rows.length, 1, '摘要要落进 episodes 表才可能被召回');
    assert.match(String(rows[0].text), /猫/);
    distiller.stop();
  });
});

test('停止后不再触发：端口 release 时必须停定时器，否则热加载会留一堆在后台跑', async () => {
  await withTempDir(async (dir) => {
    seedTurns(dir, [[1_000_000, 'u', '我家猫叫球球']]);
    const { distiller, calls } = makeDistiller(dir);
    distiller.noteTurn('我家猫叫球球', 1_000_000);
    distiller.stop();
    assert.equal(await distiller.tick(), undefined);
    assert.equal(calls.length, 0);
  });
});
