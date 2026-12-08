import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import { createMemoryPort, releaseAllMemoryPorts } from '../packages/server/dist/memory/port.js';
import { createEpisodeIndex, tokenize } from '../packages/server/dist/memory/retrieval.js';

/**
 * 情节检索（tasks 3.1 / 3.2 / 3.3）。
 *
 * 这一层要解决的是「隔天还能想起来」：工作记忆只看最近 600 秒，隔天问
 * 「上次说的那家店」时，唯一的来源就是这个按天保留的索引。
 *
 * 断言集中在三点，因为它们最容易在实现里被悄悄做错：
 *
 * - **中文要能召回**：FTS5 默认把整句当一个 token，不开自切 2-gram 时
 *   `MATCH '药店'` 对「……那家药店几点关门」召回为空——功能看着「接上了」，
 *   实际永远召不回来；
 * - **保留期与容量都要真的生效**：超期/超量的条目不能再出现在注入片段里，
 *   否则「往事」会变成「陈年旧事」；
 * - **召回不发外部请求**：语音链路上每轮都要召回，一旦联网就是延迟与费用。
 *
 * 与 JSONL 时代的差别：现在三样东西共用一个 `memory.db`，索引没有自己的文件，
 * 也没有 `close()`——连接归 `db.ts` 所有，测试收尾用 `closeAllMemoryDbs()`。
 */

const kDay = 24 * 60 * 60 * 1000;
const kScope = 'did-episode';

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-ep-'));
  try {
    return run(dir);
  } finally {
    // 端口与连接都按目录缓存在模块里：不释放会让下一个用例撞上上一个的库
    releaseAllMemoryPorts();
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

const makeIndex = (dir, options = {}) =>
  createEpisodeIndex({ dir, scope: kScope, retentionDays: 7, maxEntries: 2000, ...options });

/**
 * 端口参数里与情节无关的那几段（事实、注入预算、蒸馏）。
 *
 * 抽出来是因为它们在本文件里只是「填满必填项」：情节的用例不该逐个复述事实层的
 * 默认值，否则今后调事实配额，这里全都要跟着改一遍。
 */
const kPortRest = {
  facts: {
    enabled: true,
    maxEntries: 200,
    minConfidence: 0.5,
    // 情节层的配额在这里：召回与拼装共用同一个数（`budget.episodeChars` 已合并进来）
    budget: { factsChars: 400, totalChars: 800 },
  },
};

test('切词：中文切成交叠 2-gram，单字保留，英文数字按词转小写', () => {
  assert.deepEqual(tokenize('药店'), ['药店']);
  assert.deepEqual(tokenize('那家店'), ['那家', '家店']);
  // 单字切不出 bigram，丢了就永远召回不到
  assert.deepEqual(tokenize('猫'), ['猫']);
  assert.deepEqual(tokenize('Hello 42'), ['hello', '42']);
  // 纯符号没有可用词：调用方据此跳过查询
  assert.deepEqual(tokenize('，。！'), []);
});

test('落盘：索引与工作记忆同一个库文件，不再有 episodes.db', () => {
  withTempDir((dir) => {
    const index = makeIndex(dir);
    assert.ok(index, 'Node 22 自带 node:sqlite，应能建出索引');
    index.remember('用户说望江路那家药店晚上九点关门', Date.now() - kDay);

    assert.ok(existsSync(join(dir, 'memory.db')), '索引内容要落在共享的 memory.db 里');
    assert.equal(existsSync(join(dir, 'episodes.db')), false, '合成一份库之后不该再有分库文件');

    // 目录里只允许库文件、WAL 附属文件与心跳锁
    const unexpected = readdirSync(dir).filter(
      (name) => !['memory.db', 'memory.db-wal', 'memory.db-shm', '.lock'].includes(name),
    );
    assert.deepEqual(unexpected, []);
  });
});

test('召回：隔天追问「那家药店」能捞回昨天的对话（3.1）', () => {
  withTempDir((dir) => {
    const index = makeIndex(dir);
    assert.ok(index, 'Node 22 自带 node:sqlite，应能建出索引');

    index.remember('用户说昨天去的那家药店在望江路，晚上九点关门', Date.now() - kDay);
    index.remember('用户问今天杭州天气，答多云 18 度', Date.now() - kDay);

    const fragment = index.recall('那家药店几点关门', 400);
    assert.match(fragment, /望江路/, '同问法不同措辞也要能召回（2-gram 交叠命中）');
    assert.match(fragment, /可能相关的往事/, '注入片段要自带说明，模型才知道这是往事');

    assert.equal(index.recall('茅台现在多少钱', 400), '', '没有实体重合就不该硬凑一段往事');
  });
});

test('预算：注入片段不超过给定字符数，且不塞半句（3.1）', () => {
  withTempDir((dir) => {
    const index = makeIndex(dir);
    const long = `用户说他家楼下的药店二十四小时营业，${'补充说明'.repeat(30)}`;
    index.remember(long, Date.now() - 1000);
    index.remember('用户说他常去另一家药店，在城西', Date.now() - 2000);

    const fragment = index.recall('药店', 120);
    assert.ok(fragment.length <= 200, `片段要受预算约束，实际 ${fragment.length}`);
    // 单条放不下时宁可只给放得下的那条，也不要把一句截成半句
    for (const line of fragment.split('\n').slice(1)) {
      assert.ok(!line.endsWith('补充'), '不该出现被截断的半句');
    }
  });
});

test('保留期：超期条目不再参与召回，即使还没被清理（3.2）', () => {
  withTempDir((dir) => {
    const index = makeIndex(dir, { retentionDays: 7 });
    index.remember('用户说他上周在望江路找到一家药店', Date.now() - 30 * kDay);

    assert.equal(index.recall('药店', 400), '', '超过 7 天的往事不该被召回');
  });
});

test('容量上限：写入超过上限后总条数不超限，且淘汰的是最旧的（3.2）', () => {
  withTempDir((dir) => {
    const index = makeIndex(dir, { maxEntries: 3 });
    const now = Date.now();
    for (let i = 0; i < 6; i++) {
      index.remember(`第${i}条：用户提到药店`, now - (6 - i) * 1000);
    }

    assert.equal(index.size(), 3, `条数应被压到上限，实际 ${index.size()}`);

    // 最新的那条必须还在：淘汰按时间从旧到新，不是随机也不是从新到旧
    assert.match(index.recall('药店', 4000), /第5条/);
  });
});

test('清空：clear 之后同样的提问召回为空（3.8 的存储侧配套）', () => {
  withTempDir((dir) => {
    const index = makeIndex(dir);
    index.remember('用户说他常去望江路那家药店', Date.now() - 1000);
    assert.ok(index.recall('药店', 400));

    index.clear();
    assert.equal(index.size(), 0);
    assert.equal(index.recall('药店', 400), '');
  });
});

test('清空：clear 只清本作用域，另一台音箱的往事还在', () => {
  withTempDir((dir) => {
    const a = makeIndex(dir);
    const b = makeIndex(dir, { scope: 'did-episode-other' });
    assert.ok(a);
    assert.ok(b);
    const now = Date.now();
    a.remember('望江路那家药店九点关门', now - 1000);
    b.remember('城西那家药店早上八点开门', now - 1000);

    a.clear();
    assert.equal(a.size(), 0);
    assert.equal(b.size(), 1, '共用一张表，但清空必须按作用域隔离');
    assert.match(b.recall('药店', 400), /城西/);
  });
});

test('召回不发外部请求：全程本地 SQLite（3.3）', () => {
  withTempDir((dir) => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async (...args) => {
      fetchCalls += 1;
      return originalFetch(...args);
    };

    const index = makeIndex(dir);
    assert.ok(index);
    try {
      index.remember('用户说望江路有家药店晚上九点关门', Date.now() - kDay);
      index.recall('那家药店几点关门', 400);
      index.recall('望江路', 400);
      assert.equal(fetchCalls, 0, '召回期间不允许有任何外部请求');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

test('组合端口：情节关闭时没有往事，工作记忆照常', () => {
  withTempDir((dir) => {
    // 关掉情节检索：端口仍然可用，只是 fragment 返回空串
    const port = createMemoryPort({
      enabled: true,
      dir,
      scope: 'did-episode-off',
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: false, maxEntries: 2000, budgetChars: 400 },
      ...kPortRest,
    });
    assert.ok(port, '情节关闭不该让整个记忆端口失效');
    assert.equal(port.episodes, 0);
    assert.equal(port.fragment('药店'), '', '没有索引时按「没有往事」处理');

    // 工作记忆不受影响：同一份库里的 turns 表照常读写
    port.append(
      { id: 'a', text: '用户说望江路那家药店晚上九点关门', timestamp: Date.now(), sender: 'user' },
    );
    assert.equal(port.load().length, 1);
    port.release();
  });
});

test('组合端口：写入的对话会进索引，能被 fragment 召回', () => {
  withTempDir((dir) => {
    const options = {
      enabled: true,
      dir,
      scope: 'did-episode-on',
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: true, maxEntries: 2000, budgetChars: 400 },
      ...kPortRest,
    };
    const port = createMemoryPort(options);
    assert.ok(port);

    port.append(
      { id: 'a', text: '用户说望江路那家药店晚上九点关门', timestamp: Date.now(), sender: 'user' },
    );
    assert.equal(port.episodes, 1);
    assert.match(port.fragment('药店几点关门'), /望江路/, '写进去的内容要能被问回来');

    // 失败标记（文本为空）不进索引：索一句空话只会污染召回
    port.appendPending(
      { id: 'b', text: '', timestamp: Date.now(), sender: 'assistant' },
      { failed: true },
    );
    assert.equal(port.episodes, 1, '空文本不该进索引');

    port.release();
    // 同参数再取一次应当是同一个实例（热加载反复调用不重建）
    const again = createMemoryPort(options);
    assert.ok(again);
    assert.equal(again.episodes, 1, '重建端口后索引内容还在（落盘）');
    again.release();
  });
});
