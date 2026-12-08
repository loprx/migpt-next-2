import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import { createFactStore, detectNegations } from '../packages/server/dist/memory/facts.js';
import { releaseAllMemoryPorts, createMemoryPort } from '../packages/server/dist/memory/port.js';

/**
 * 长期事实（tasks 2.1 起的 P1 部分）。
 *
 * 这一层与工作记忆、情节的取舍相反：它**不**放进 `memory.db`，而是单独一个
 * `facts.json`（design D9）。理由是它会被手改——「它把我的猫名记错了」是必然会
 * 发生的事，能拿编辑器改一行远好过先进容器跑 SQL。
 *
 * 所以这里盯的是「手改与坏文件」这条路径：
 *
 * - 冲突时旧值要进 history（不是直接覆盖），否则「以前记的是什么」无从回溯；
 * - 用户否定过的值必须写不回来，否则删了又出现；
 * - 文件坏了要当空记忆继续，不能让记忆层把服务带崩。
 */

const kScope = 'did-facts';

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-facts-'));
  try {
    return run(dir);
  } finally {
    // 端口与库连接都按目录缓存在模块里：不释放会让下一个用例撞上上一个的
    releaseAllMemoryPorts();
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

const makeStore = (dir, options = {}) =>
  createFactStore({ dir, scope: kScope, maxFacts: 200, ...options });

test('写入与确认：新值是 created，同一件事再说一次是 unchanged 且置信度上涨', () => {
  withTempDir((dir) => {
    const store = makeStore(dir);

    assert.equal(
      store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.7, at: 1000 }),
      'created',
    );
    assert.equal(store.size(), 1);

    // 再次确认：不是重复写入，而是「这件事更可信了」
    assert.equal(
      store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.7, at: 2000 }),
      'unchanged',
    );
    const [fact] = store.list();
    assert.equal(fact.value, '球球');
    assert.ok(fact.confidence > 0.7, '被确认过的事实置信度要高一点');
    assert.ok(fact.confidence < 1, '但不能涨到 1：那等于永不再校对');
    assert.equal(fact.firstSeen, 1000, 'firstSeen 不该被再次确认改写');
    assert.equal(fact.lastSeen, 2000);
  });
});

test('冲突：新值生效，旧值进 history（可回溯「以前记的是什么」）', () => {
  withTempDir((dir) => {
    const store = makeStore(dir);
    store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1000 });

    assert.equal(
      store.upsert({ key: 'pet.cat.name', value: '圆圆', confidence: 0.9, at: 5000 }),
      'updated',
    );
    const [fact] = store.list();
    assert.equal(fact.value, '圆圆');
    assert.deepEqual(fact.history, [{ value: '球球', at: 1000 }]);
  });
});

test('落盘：重开进程后事实还在，且文件是可读的 JSON（人能手改）', () => {
  withTempDir((dir) => {
    makeStore(dir).upsert({ key: 'user.preference.drink', value: '美式', confidence: 0.8, at: 1 });

    const again = makeStore(dir);
    assert.equal(again.size(), 1, '事实要跨进程保留：这是「记得你是谁」的前提');
    assert.equal(again.list()[0].value, '美式');

    // 人可手改的前提是它得是一份普通 JSON，而不是带校验和的二进制
    const raw = JSON.parse(readFileSync(join(dir, 'facts.json'), 'utf8'));
    assert.equal(raw.scopes[kScope].facts['user.preference.drink'].value, '美式');
    // 原子写的临时文件不该留在盘上（崩在 rename 之前才会留下，且没人读它）
    assert.ok(!existsSync(join(dir, 'facts.json.tmp')));
  });
});

test('否定：删掉的值写不回来（负样本挡住下一次蒸馏）', () => {
  withTempDir((dir) => {
    const store = makeStore(dir);
    store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1000 });

    assert.equal(store.remove('pet.cat.name', '球球'), true);
    assert.equal(store.size(), 0);

    // 只说「删掉」是不够的：下一次蒸馏会从同一段对话里把它再抽回来
    store.addNegative('pet.cat.name', '球球');
    assert.equal(store.isNegated('pet.cat.name', '球球'), true);
    assert.equal(
      store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.9, at: 2000 }),
      'rejected',
    );
    assert.equal(store.size(), 0, '用户否定过的值必须被挡在门外');
  });
});

test('删除要值匹配：键对上、值对不上时不能删（否定的可能是别的值）', () => {
  withTempDir((dir) => {
    const store = makeStore(dir);
    store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1000 });
    assert.equal(store.remove('pet.cat.name', '圆圆'), false);
    assert.equal(store.size(), 1);
  });
});

test('条数上限：超出时先淘汰置信度低、最久没确认的', () => {
  withTempDir((dir) => {
    const store = makeStore(dir, { maxFacts: 2 });
    store.upsert({ key: 'a', value: '甲', confidence: 0.9, at: 1000 });
    store.upsert({ key: 'b', value: '乙', confidence: 0.5, at: 2000 });
    store.upsert({ key: 'c', value: '丙', confidence: 0.7, at: 3000 });

    assert.equal(store.size(), 2);
    const keys = store.list().map((fact) => fact.key).sort();
    assert.deepEqual(keys, ['a', 'c'], '置信度最低的 b 该被淘汰');
  });
});

test('坏文件：当空记忆继续，写入照常（记忆坏了不能把服务带崩）', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'facts.json'), '{ 这不是 JSON', 'utf8');

    const store = makeStore(dir);
    assert.equal(store.available, true, '读坏了也要能继续用');
    assert.deepEqual(store.list(), [], '坏文件按空记忆处理');

    // 而且不能就此永久失效：下一次写入应当把文件重新写好
    assert.equal(store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1 }), 'created');
    assert.equal(JSON.parse(readFileSync(join(dir, 'facts.json'), 'utf8')).v, 1);
  });
});

test('脏条目：单个坏字段被收敛，不让整份文件作废', () => {
  withTempDir((dir) => {
    writeFileSync(
      join(dir, 'facts.json'),
      JSON.stringify({
        v: 1,
        scopes: {
          [kScope]: {
            facts: {
              'pet.cat.name': { value: '球球', confidence: '很高', firstSeen: 'x' },
              'user.empty': { value: '' },
            },
            negatives: [{ key: 'a', value: 'b' }, 'not-an-object'],
          },
        },
      }),
      'utf8',
    );

    const store = makeStore(dir);
    // 值为空的条目没有意义，丢掉；置信度解析不出来的按默认 0.6
    assert.equal(store.size(), 1);
    assert.equal(store.list()[0].value, '球球');
    assert.equal(store.list()[0].confidence, 0.6);
    assert.equal(store.negatives().length, 1);
  });
});

test('作用域隔离：一台音箱的事实不会被另一台看到', () => {
  withTempDir((dir) => {
    makeStore(dir).upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1 });
    const other = makeStore(dir, { scope: 'did-other' });
    assert.equal(other.size(), 0);
  });
});

test('清空：只清本作用域的事实与负样本', () => {
  withTempDir((dir) => {
    const store = makeStore(dir);
    store.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1 });
    store.addNegative('pet.cat.name', '圆圆');
    store.clear();
    assert.equal(store.size(), 0);
    assert.equal(store.negatives().length, 0);
  });
});

test('接入端口：事实进得了注入片段（P1 的落地路径）', () => {
  withTempDir((dir) => {
    const port = createMemoryPort({
      enabled: true,
      dir,
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
      // 情节关掉：这里只验事实这一条路径，别让召回的结果混进断言
      retentionDays: 7,
        episode: { enabled: false, maxEntries: 2000, budgetChars: 400 },
      facts: {
        enabled: true,
        maxEntries: 200,
        minConfidence: 0.5,
        budget: { factsChars: 400, totalChars: 800 },
      },
    });
    assert.ok(port);

    port.factStore.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.8, at: 1 });
    assert.equal(port.facts, 1);

    const fragment = port.fragment('我家猫叫什么');
    assert.match(fragment, /球球/, '记下的事实要能被注入到提示词里');
    assert.match(fragment, /pet\.cat\.name/);

    // 低置信事实不注入（spec: 低置信事实不参与注入），但仍留在库里供人核对
    port.factStore.upsert({ key: 'user.job', value: '工程师', confidence: 0.3, at: 2 });
    assert.doesNotMatch(port.fragment('我是做什么的'), /工程师/);
    assert.equal(port.facts, 2);

    port.release();
  });
});

/**
 * 用户否定（tasks 2.4）。
 *
 * 判据是「标志词紧挨着那个值」，不是「句子里有『不』」——后者会把
 * 「球球今天不吃饭」当成在否认「我家猫叫球球」，删掉一条本来正确的事实。
 */
test('否定识别：纠正语句命中，普通否定句不命中', () => {
  const facts = [
    { key: 'user.name', value: '张三' },
    { key: 'pet.cat.name', value: '球球' },
  ].map((item) => ({ ...item, confidence: 0.8, firstSeen: 1, lastSeen: 1, history: [] }));

  // 标志词在值前面几个字内：这是纠正
  assert.deepEqual(
    detectNegations('我不叫张三', facts).map((fact) => fact.key),
    ['user.name'],
  );
  assert.deepEqual(
    detectNegations('不对，我不叫张三这个名字', facts).map((fact) => fact.key),
    ['user.name'],
  );
  assert.deepEqual(
    detectNegations('你记错了，我家猫叫圆圆不叫球球', facts).map((fact) => fact.key),
    ['pet.cat.name'],
  );

  // 值在前、标志词在后：他只是在说猫的胃口，不是在纠正它的名字
  assert.deepEqual(detectNegations('球球今天不吃饭', facts), []);
  // 没有标志词就没有纠正
  assert.deepEqual(detectNegations('我家猫叫球球', facts), []);
  // 没提到任何已存的值
  assert.deepEqual(detectNegations('我不叫外卖', facts), []);
});

test('接入端口：用户否定后事实被删掉，且下一次蒸馏写不回来', () => {
  withTempDir((dir) => {
    const port = createMemoryPort({
      enabled: true,
      dir,
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: false, maxEntries: 2000, budgetChars: 400 },
      facts: {
        enabled: true,
        maxEntries: 200,
        minConfidence: 0.5,
        budget: { factsChars: 400, totalChars: 800 },
      },
    });
    assert.ok(port);

    port.factStore.upsert({ key: 'user.name', value: '张三', confidence: 0.9, at: 1 });
    assert.match(port.fragment('我叫什么'), /张三/);

    // 用户当场纠正：下一轮就不该再被注入这个名字，不能等 60 秒静默后的蒸馏
    port.append({ id: 'a', text: '我不叫张三', timestamp: 1000, sender: 'user' });
    assert.equal(port.facts, 0);
    assert.doesNotMatch(port.fragment('我叫什么'), /张三/);

    // 负样本挡住了下一次蒸馏把同一个值再抽回来（「删了又出现」比不删更恼火）
    assert.equal(
      port.factStore.upsert({ key: 'user.name', value: '张三', confidence: 0.9, at: 2000 }),
      'rejected',
    );
    assert.equal(port.facts, 0);

    port.release();
  });
});

test('只认用户自己的话：助手复述那个值不算纠正', () => {
  withTempDir((dir) => {
    const port = createMemoryPort({
      enabled: true,
      dir,
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: false, maxEntries: 2000, budgetChars: 400 },
      facts: {
        enabled: true,
        maxEntries: 200,
        minConfidence: 0.5,
        budget: { factsChars: 400, totalChars: 800 },
      },
    });
    assert.ok(port);

    port.factStore.upsert({ key: 'user.name', value: '张三', confidence: 0.9, at: 1 });
    // 助手复述「您叫张三吗」里也带着那个值，照它删就是把一次确认当成纠正
    port.append({ id: 'b', text: '不是，您叫张三吗', timestamp: 1000, sender: 'assistant' });
    assert.equal(port.facts, 1, '助手的话不该触发删除');

    port.release();
  });
});

/**
 * tasks 2.8：按作用域清除记忆后，注入内容与全新部署一致。
 *
 * 默认连工作记忆一起清——「清除记忆」在用户眼里就是「让它忘掉」，只清一半会让人
 * 以为没生效；要保留最近对话时传 `keepTurns`。
 */
test('清除：事实、摘要与工作记忆全部清空，注入片段回到空串', () => {
  withTempDir((dir) => {
    const port = createMemoryPort({
      enabled: true,
      dir,
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: true, maxEntries: 2000, budgetChars: 400 },
      facts: {
        enabled: true,
        maxEntries: 200,
        minConfidence: 0.5,
        budget: { factsChars: 400, totalChars: 800 },
      },
    });
    assert.ok(port);

    port.append({
      id: 'a',
      text: '用户说望江路那家药店晚上九点关门',
      timestamp: Date.now(),
      sender: 'user',
    });
    port.factStore.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.9, at: 1 });
    assert.ok(port.fragment('药店几点关门').length > 0, '清除前应当有可注入的内容');

    port.clear();
    assert.equal(port.fragment('药店几点关门'), '', '清除后注入内容必须为空');
    assert.equal(port.facts, 0);
    assert.equal(port.episodes, 0);
    assert.equal(port.load().length, 0);

    port.release();
  });
});

test('清除但保留工作记忆：只清事实与摘要', () => {
  withTempDir((dir) => {
    const port = createMemoryPort({
      enabled: true,
      dir,
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: false, maxEntries: 2000, budgetChars: 400 },
      facts: {
        enabled: true,
        maxEntries: 200,
        minConfidence: 0.5,
        budget: { factsChars: 400, totalChars: 800 },
      },
    });
    assert.ok(port);

    port.append({
      id: 'a',
      text: '用户说望江路那家药店晚上九点关门',
      timestamp: Date.now(),
      sender: 'user',
    });
    port.factStore.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.9, at: 1 });

    port.clear({ keepTurns: true });
    assert.equal(port.facts, 0);
    assert.equal(port.load().length, 1, 'keepTurns 时最近对话要留着');

    port.release();
  });
});
