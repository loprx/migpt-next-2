import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  closeAllMemoryDbs,
  loadSqlite,
  normalizeScope,
  openDbCount,
  openMemoryDb,
} from '../packages/server/dist/memory/db.js';
import { createMemoryPort } from '../packages/server/dist/memory/port.js';
import { createMemoryStore } from '../packages/server/dist/memory/turns.js';

/**
 * 工作记忆的落盘实现（P0，已从 JSONL 迁到共享 SQLite）。
 *
 * 这里盯的都不是「功能有多强」，而是几条**失败模式**，因为记忆是增强项：它坏掉
 * 的时候必须退化，绝不能让服务跟着坏。
 *
 * - 重启后要能接住上一句（往返）；
 * - 一个坏文件不能变成 CrashLoopBackOff（整体损坏隔离重建，从空开始）；
 * - 静默期外的历史不许复活（TTL）；
 * - 喂给模型的条数不能超过窗口上限（否则 `_addMessage` 静默失效）；
 * - 目录不在就自己建，建不出来就**不用**记忆，不抛错；
 * - 真的有两个副本在写同一个库时要禁用（design D7），但 Pod 崩溃残留的锁不算。
 *
 * 与 JSONL 时代的差别只在造数据的方式：以前直接写 `turns.jsonl`，现在通过
 * `openMemoryDb()` 拿同一个连接往 `turns` 表里插行。
 */

const kScope = '1A2B3C4D';

/**
 * 端口参数里与工作记忆无关的那几段（事实、注入预算）。
 *
 * 抽出来是为了让本文件只关心工作记忆：今后调事实配额或预算，这里不必跟着改。
 * 蒸馏不给——不给就是完全不启用，没有定时器也没有模型调用。
 */
const kPortRest = {
  facts: {
    enabled: true,
    maxEntries: 200,
    minConfidence: 0.5,
    // 情节层配额走 `episode.budgetChars`，这里只剩事实配额与合计上限
    budget: { factsChars: 400, totalChars: 800 },
  },
};

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-mem-'));
  try {
    return run(dir);
  } finally {
    // 连接按目录缓存在模块里：不关掉会让下一个用例看到上一个的库
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

const message = (text, sender, timestamp) => ({
  id: `${timestamp}-${sender}`,
  text,
  timestamp,
  sender,
});

/** 与被测实现同一套「自我标识」取值 */
const selfHost = () => process.env.HOSTNAME || hostname();

/** 直接往库里插行，模拟「上一个进程留下的数据」 */
function seed(dir, rows, scope = kScope) {
  const memory = openMemoryDb({ dir });
  assert.ok(memory, '造数据要能打开库');
  for (const [ts, role, text, flags = 0] of rows) {
    memory.db
      .prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, ?)')
      .run(scope, ts, role, text, flags);
  }
  return memory;
}

/** 读回某个作用域的全部行（断言落盘形状时用） */
function dump(dir, scope = kScope) {
  const memory = openMemoryDb({ dir });
  if (!memory) return [];
  return memory.db
    .prepare('SELECT ts, role, text, flags FROM turns WHERE scope = ? ORDER BY ts, id')
    .all(scope);
}

test('往返：写进去的历史，重开进程后能读回来', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const first = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(first, '首次启动应能建出存储');
    first.append(message('帮我查一下杭州天气', 'user', now - 2000));
    first.append(message('杭州今天多云', 'assistant', now - 1000));
    first.release();
    // 模拟进程重启：连接也必须关掉，否则拿到的还是同一个句柄（那验不出落盘）
    closeAllMemoryDbs();

    const second = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(second);
    const restored = second.load();
    assert.equal(restored.length, 2);
    assert.deepEqual(
      restored.map((item) => [item.sender, item.text]),
      [
        ['user', '帮我查一下杭州天气'],
        ['assistant', '杭州今天多云'],
      ],
    );
    second.release();
  });
});

test('TTL：超过静默期的历史在恢复时被丢弃', () => {
  withTempDir((dir) => {
    const now = Date.now();
    seed(dir, [
      [now - 30 * 60 * 1000, 'u', '半小时前的旧话'],
      [now - 1000, 'u', '刚说的话'],
    ]);
    closeAllMemoryDbs();

    const store = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(store);
    assert.deepEqual(
      store.load().map((item) => item.text),
      ['刚说的话'],
      '默认静默期 600 秒，半小时前的那句不该复活',
    );
    store.release();
  });
});

test('条数上限：恢复的条数不超过窗口上限，且取最近的', () => {
  withTempDir((dir) => {
    const now = Date.now();
    seed(
      dir,
      Array.from({ length: 12 }, (_, i) => [
        now - (12 - i) * 1000,
        i % 2 === 0 ? 'u' : 'a',
        `第${i}条`,
      ]),
    );
    closeAllMemoryDbs();

    const store = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 4 });
    assert.ok(store);
    const texts = store.load().map((item) => item.text);
    assert.equal(texts.length, 4, '喂给 ChatBot 超过 historyMaxLength 会让追加静默失效');
    assert.deepEqual(texts, ['第8条', '第9条', '第10条', '第11条']);
    store.release();
  });
});

test('作用域隔离：换一台音箱不会读到另一台的对话', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const store = createMemoryStore({ dir, scope: '音箱A', ttlSeconds: 600, maxTurns: 10 });
    assert.ok(store);
    store.append(message('A 说的话', 'user', now - 1000));
    store.release();
    closeAllMemoryDbs();

    const other = createMemoryStore({ dir, scope: '音箱B', ttlSeconds: 600, maxTurns: 10 });
    assert.ok(other);
    assert.deepEqual(other.load(), [], '两个作用域共用一张表，但必须互不可见');
    other.release();
  });
});

test('整体损坏：库被隔离改名，从空记忆继续', () => {
  withTempDir((dir) => {
    // 一份不是 SQLite 的内容：打不开就该隔离重建，而不是让服务反复崩
    writeFileSync(join(dir, 'memory.db'), '整份文件都不是 SQLite 格式\n', 'utf8');

    const store = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(store, '一个坏库不能把服务卡进 CrashLoopBackOff');
    assert.deepEqual(store.load(), []);

    const quarantined = readdirSync(dir).filter((name) => name.startsWith('memory.corrupt-'));
    assert.ok(quarantined.length >= 1, '损坏的库应被重命名保留，而不是静默删掉');
    store.release();
  });
});

test('缺目录：自己建，不报错退出', () => {
  withTempDir((dir) => {
    const nested = join(dir, 'a', 'b', 'memory');
    const store = createMemoryStore({ dir: nested, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(store, '首次启动目录还不存在是正常情况');
    assert.ok(existsSync(join(nested, 'memory.db')));
    store.release();
  });
});

test('目录不可用：返回 undefined 而不是抛错', () => {
  withTempDir((dir) => {
    // 拿一个普通文件当「目录」，mkdir 必然失败
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x', 'utf8');
    const store = createMemoryStore({
      dir: join(blocker, 'memory'),
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
    });
    assert.equal(store, undefined, '记忆建不出来时的正确行为是「没有记忆」');
  });
});

test('失败标记：只落盘不进历史，且启动裁剪不会把它抹掉', () => {
  withTempDir((dir) => {
    const now = Date.now();
    const first = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(first);
    first.append(message('今天几度', 'user', now - 3000));
    first.appendPending(message('今天几度', 'user', now - 2000), { failed: true });
    first.release();
    closeAllMemoryDbs();

    let second = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(second);
    assert.deepEqual(
      second.load().map((item) => item.text),
      ['今天几度'],
      '标记行不能作为 assistant 的回答被喂回模型',
    );
    second.release();
    closeAllMemoryDbs();

    // 再开一次：条数上限压到 1 时必须保住标记，它是 P1 蒸馏的唯一证据
    second = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 1 });
    assert.ok(second);
    second.release();

    const marks = dump(dir).filter((row) => row.flags & 1);
    assert.equal(marks.length, 1, '被裁剪后仍应保留失败标记');
    assert.equal(marks[0].text, '', '标记不带正文');
  });
});

test('多副本：另一个宿主的心跳新鲜时禁用记忆（D7）', () => {
  withTempDir((dir) => {
    mkdirSync(dir, { recursive: true });
    // 伪造「另一个 Pod 刚刚写过」：宿主不同且心跳新鲜
    writeFileSync(
      join(dir, '.lock'),
      JSON.stringify({ pid: 999, host: 'some-other-pod', ts: Date.now() }),
      'utf8',
    );

    const store = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.equal(store, undefined, '两个进程写同一个 SQLite 文件会把库写坏，比没有记忆更糟');
  });
});

test('多副本：同一 Pod 名的残留锁视为「上一次的自己」，照常启用', () => {
  withTempDir((dir) => {
    mkdirSync(dir, { recursive: true });
    // Pod 被 SIGKILL 时锁会残留，宿主名与本次相同
    writeFileSync(
      join(dir, '.lock'),
      JSON.stringify({ pid: 1, host: selfHost(), ts: Date.now() }),
      'utf8',
    );

    const store = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(store, '按「有锁即禁用」处理会让每次崩溃后的第一个进程都失忆');
    store.release();
  });
});

test('多副本：对端心跳过期后恢复启用（自愈）', () => {
  withTempDir((dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '.lock'),
      JSON.stringify({ pid: 999, host: 'some-other-pod', ts: Date.now() - 60 * 1000 }),
      'utf8',
    );

    const store = createMemoryStore({ dir, scope: kScope, ttlSeconds: 600, maxTurns: 10 });
    assert.ok(store, '过期的锁不该永久禁用记忆');
    store.release();
  });
});

test('端口工厂：关闭时不碰磁盘，热加载复用同一实例', () => {
  withTempDir((dir) => {
    // withTempDir 自己就建了 dir，所以要看它**下面**有没有被动过
    const memoryDir = join(dir, 'memory');
    assert.equal(
      createMemoryPort({
        enabled: false,
        dir: memoryDir,
        scope: kScope,
        ttlSeconds: 600,
        maxTurns: 10,
        retentionDays: 7,
        episode: { enabled: true, maxEntries: 100, budgetChars: 400 },
        ...kPortRest,
      }),
      undefined,
      'MEMORY_ENABLED=0 必须与引入记忆层之前完全一致',
    );
    assert.ok(!existsSync(memoryDir), '关闭时连目录都不该创建');

    const options = {
      enabled: true,
      dir: memoryDir,
      scope: kScope,
      ttlSeconds: 600,
      maxTurns: 10,
      retentionDays: 7,
        episode: { enabled: false, maxEntries: 100, budgetChars: 400 },
      ...kPortRest,
    };
    const first = createMemoryPort(options);
    const second = createMemoryPort(options);
    assert.ok(first);
    assert.equal(second, first, '热加载每次新建实例会让旧实例的内存历史与调用方脱钩');
    first.release();
  });
});

test('只有一个库连接：同目录反复取不重复开库', () => {
  withTempDir((dir) => {
    const a = openMemoryDb({ dir });
    const b = openMemoryDb({ dir });
    assert.ok(a);
    assert.equal(a, b, '同一目录必须复用同一个连接，否则 WAL 会被多开互相打架');
    assert.equal(openDbCount(), 1);
    closeAllMemoryDbs();
    assert.equal(openDbCount(), 0);
  });
});

test('作用域归一化：非法字符不导致异常，缺省有兜底', () => {
  assert.equal(normalizeScope(undefined), 'default');
  assert.equal(normalizeScope(''), 'default');
  assert.equal(normalizeScope('   '), 'default');
  assert.equal(normalizeScope('1A2B3C4D-0000'), '1A2B3C4D-0000');
  // 控制字符会污染日志与看板输出，清掉而不是抛错
  assert.equal(normalizeScope('a\u0000b'), 'ab');
  // 现在是列值不是路径，所以 `../` 不再是安全问题，原样保留即可
  assert.equal(normalizeScope('../../etc/passwd'), '../../etc/passwd');
});

test('增量迁移：旧库里没有 tool_calls，新代码打开后建表建索引且旧数据还在', () => {
  withTempDir((dir) => {
    const sqlite = loadSqlite();
    assert.ok(sqlite, '本用例需要在有 node:sqlite 的环境里跑');

    // 1) 用**上一个版本**的 schema 造一个库：只有 turns，没有 tool_calls
    const legacy = new sqlite.DatabaseSync(join(dir, 'memory.db'));
    legacy.exec(`
      CREATE TABLE turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        ts INTEGER NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        flags INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX turns_scope_ts ON turns(scope, ts);
    `);
    legacy
      .prepare('INSERT INTO turns (scope, ts, role, text, flags) VALUES (?, ?, ?, ?, ?)')
      .run(kScope, Date.now() - 5000, 'user', '迁移前留下的那句话', 0);
    // 确认这个库真的「旧」：随便提一句 tool_calls 都得报错
    assert.throws(
      () => legacy.prepare('SELECT COUNT(*) FROM tool_calls').all(),
      /no such table/i,
      '造数据的前提是旧库里没有 tool_calls',
    );
    legacy.close();

    // 2) 新代码打开同一目录：应当补建表与索引，而不是 quarantine 重建
    const memory = openMemoryDb({ dir });
    assert.ok(memory, '增量迁移不该让库打不开');

    const tables = memory.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.ok(tables.includes('tool_calls'), 'tool_calls 表应被补建');
    assert.ok(tables.includes('turns'), '旧表仍在');
    // 请求记录是同一批补建的：`CREATE TABLE IF NOT EXISTS` 在打开库时执行，
    // 所以旧库不该需要任何 ALTER 或迁移脚本
    assert.ok(tables.includes('requests'), 'requests 表应被补建');

    const indexes = memory.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
      .all()
      .map((row) => row.name);
    assert.ok(indexes.includes('tool_calls_tool_ts'), '索引应被补建');
    assert.ok(indexes.includes('requests_ts'), '按时间倒序取页要它');
    assert.ok(indexes.includes('requests_trace'), '按标识查详情要它');
    assert.ok(tables.includes('request_contexts'), 'request_contexts 表应被补建');
    assert.ok(indexes.includes('request_contexts_trace'), '按 trace 取段落要它');
    assert.ok(indexes.includes('request_contexts_ts'), '淘汰最旧链路要它');

    // 3) 旧数据必须原样在：证明这是增量迁移而不是重建
    const kept = memory.db
      .prepare('SELECT text FROM turns WHERE scope = ?')
      .all(kScope)
      .map((row) => row.text);
    assert.deepEqual(kept, ['迁移前留下的那句话']);

    // 4) 新表可用
    memory.db
      .prepare(
        'INSERT INTO tool_calls (ts, tool, trigger, ok, cached, duration_ms, args_digest, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(Date.now(), 'search_weather', '规则命中', 1, 0, 42, '{}', null);
    const counted = memory.db.prepare('SELECT COUNT(*) AS n FROM tool_calls').all()[0];
    assert.equal(Number(counted.n), 1);

    // 5) 新表也能写：一行一个请求，分段只作为 JSON 列跟随父请求
    memory.db
      .prepare(
        'INSERT INTO requests (trace_id, ts, outcome, duration_ms, tools, steps, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'trace-001',
        Date.now(),
        'ok',
        1200,
        'search_weather',
        JSON.stringify([{ step: 'tool', tool: 'search_weather', durationMs: 300, ok: true }]),
        null,
      );
    const requestRows = memory.db.prepare('SELECT trace_id, steps FROM requests').all();
    assert.equal(requestRows.length, 1);
    assert.equal(requestRows[0].trace_id, 'trace-001');
    assert.equal(JSON.parse(requestRows[0].steps).length, 1, 'steps 是 JSON 数组');

    // 6) 上下文表也能写：一行一段，按 trace + seq 取回
    memory.db
      .prepare(
        'INSERT INTO request_contexts (trace_id, ts, seq, kind, label, meta, chars, truncated, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('trace-001', Date.now(), 1, 'input', '首次模型输入', '{}', 12, 0, '你是小爱');
    const contexts = memory.db
      .prepare('SELECT trace_id, seq, kind, body FROM request_contexts ORDER BY seq')
      .all();
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].trace_id, 'trace-001');
    assert.equal(contexts[0].kind, 'input');
  });
});
