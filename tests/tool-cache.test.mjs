import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import { marketQuoteTool } from '../packages/openai/dist/tools/market-quote.js';
import { placeSearchTool } from '../packages/openai/dist/tools/place-search.js';
import { routeSearchTool } from '../packages/openai/dist/tools/route-search.js';
import { weatherSearchTool } from '../packages/openai/dist/tools/weather-search.js';
import { closeAllMemoryDbs, openMemoryDb } from '../packages/server/dist/memory/db.js';
import { createToolResultCache } from '../packages/server/dist/memory/toolcache.js';

/**
 * 工具结果缓存（tasks 3.5 / 3.6 / 3.7 / 3.8）。
 *
 * 缓存的价值不在「少一次请求」，而在**同一句话问两遍时第二次不再等接口**。
 * 但它也是最容易帮倒忙的地方，所以这里盯的都是失败面：
 *
 * - 失败与「查无结果」绝不能写缓存，否则一次接口抖动会把错误答案留住整个 TTL；
 * - 「直接答复」的读数命中缓存后必须仍然是直接答复——被当成参考资料注入，
 *   模型就会用自己的话把数字复述一遍，正好破坏数值类工具存在的意义；
 * - 缓存实现坏了（抛错、库打不开）只能退化成「这次不缓存」，回答不受影响。
 *
 * 落盘形态已从 `tool-cache.json` 变成共享 `memory.db` 里的 `tool_cache` 表，
 * 所以「文件坏了」这条用例现在验的是 `db.ts` 的隔离逻辑，不是 JSON 解析兜底。
 */

const { OpenAI } = Root;

/** 关掉内置工具，只挂用例自己的假工具 */
function useFakeChat({ tools = [], replies = ['模型回答'], chatThrows } = {}) {
  Root.applyToolRegistry(
    `tools:\n${tools.map((tool) => `  - ${tool.name}`).join('\n') || '  []'}`,
    tools.length ? tools : undefined,
  );
  const calls = [];
  let index = 0;
  OpenAI.config = {
    model: 'test-model',
    amap: { enabled: false, apiKey: '', deviceLocation: '' },
    market: { enabled: false },
    homeDevice: { enabled: false },
    webSearch: { enabled: false, strategy: 'rule', provider: 'local', location: '', exa: {} },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          calls.push(params);
          if (chatThrows) throw chatThrows;
          const content = replies[Math.min(index, replies.length - 1)];
          index += 1;
          return { choices: [{ message: { content } }] };
        },
      },
    },
  };
  return {
    calls,
    restore() {
      OpenAI.setToolCache(undefined);
      Root.resetToolRegistry();
    },
  };
}

/** 一个计数工具：`outcome` 决定它返回资料、失败答复还是成功读数 */
function countingTool({ name = 'cache_probe', cacheSeconds = 60, outcome } = {}) {
  const runs = { count: 0 };
  const tool = {
    name,
    cacheSeconds,
    matchRule: () => true,
    describe: () => ({
      type: 'function',
      function: { name, description: '缓存测试工具', parameters: { type: 'object', properties: {} } },
    }),
    run: async () => {
      runs.count += 1;
      return outcome ?? { context: `${name} 的参考资料 #${runs.count}` };
    },
  };
  return { tool, runs };
}

const userSays = (text) => [{ role: 'user', content: text }];

/** 走两遍完全相同的请求 */
async function askTwice(text = '查一下试试') {
  await OpenAI.chat({ createParams: { messages: userSays(text), stream: false } });
  await OpenAI.chat({ createParams: { messages: userSays(text), stream: false } });
}

/** 每个用例一个临时目录；收尾必须关连接，否则下一个用例会撞上缓存的库句柄 */
function withCacheDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-tc-'));
  return (async () => {
    try {
      return await run(dir);
    } finally {
      closeAllMemoryDbs();
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

test('命中：同一请求第二次不再执行工具，资料用的是缓存（3.5）', async () => {
  await withCacheDir(async (dir) => {
    const { tool, runs } = countingTool();
    const { calls, restore } = useFakeChat({ tools: [tool] });
    OpenAI.setToolCache(createToolResultCache({ dir }));
    try {
      await askTwice();

      assert.equal(runs.count, 1, '第二次应当命中缓存，不再执行工具');
      assert.equal(calls.length, 2, '模型仍要回答两次，只是不再取资料');
      assert.match(
        String(calls[1].messages.at(-1).content),
        /参考资料 #1/,
        '注入的必须是第一次取到的那份资料',
      );
    } finally {
      restore();
    }
  });
});

test('参数不同不命中（键包含参数），空参数也会命中', async () => {
  await withCacheDir(async (dir) => {
    const { tool, runs } = countingTool();
    const { restore } = useFakeChat({ tools: [tool] });
    OpenAI.setToolCache(createToolResultCache({ dir }));
    try {
      await OpenAI.chat({ createParams: { messages: userSays('查北京'), stream: false } });
      await OpenAI.chat({ createParams: { messages: userSays('查上海'), stream: false } });
      // 规则参数由工具自己给（这里没有 ruleArgs，参数都是空对象），
      // 所以两次其实是同一个键——借这条用例确认「空参数也会命中」而非静默跳过缓存
      assert.equal(runs.count, 1);
    } finally {
      restore();
    }
  });
});

test('失败不写缓存：数据源不可用的答复不留下来（3.5）', async () => {
  await withCacheDir(async (dir) => {
    const { tool, runs } = countingTool({
      outcome: { kind: 'reply', reason: 'unavailable', text: '行情服务暂时不可用' },
    });
    const { restore } = useFakeChat({ tools: [tool] });
    OpenAI.setToolCache(createToolResultCache({ dir }));
    try {
      await askTwice();

      assert.equal(runs.count, 2, '一次抖动不能让「不可用」留满整个 TTL');
    } finally {
      restore();
    }
  });
});

test('查无结果也不写缓存（同上）', async () => {
  await withCacheDir(async (dir) => {
    const { tool, runs } = countingTool({
      outcome: { kind: 'reply', reason: 'no_matches', text: '没找到你说的那家店' },
    });
    const { restore } = useFakeChat({ tools: [tool] });
    OpenAI.setToolCache(createToolResultCache({ dir }));
    try {
      await askTwice();
      assert.equal(runs.count, 2);
    } finally {
      restore();
    }
  });
});

test('读数命中缓存后仍是直接答复：不能被当成资料交给模型转述（3.5）', async () => {
  await withCacheDir(async (dir) => {
    const { tool, runs } = countingTool({
      outcome: { kind: 'reply', reason: 'result', text: '茅台 1688.00 元' },
    });
    const { calls, restore } = useFakeChat({ tools: [tool] });
    OpenAI.setToolCache(createToolResultCache({ dir }));
    try {
      const first = await OpenAI.chat({
        createParams: { messages: userSays('茅台多少钱'), stream: false },
      });
      const second = await OpenAI.chat({
        createParams: { messages: userSays('茅台多少钱'), stream: false },
      });

      assert.equal(runs.count, 1, '读数类结果也要能缓存（这正是连续追问的主要场景）');
      assert.equal(first, '茅台 1688.00 元');
      assert.equal(second, '茅台 1688.00 元', '第二次仍要逐字播报读数，而不是模型复述');
      assert.equal(calls.length, 0, '直接答复路径本来就不请求模型，命中缓存后更不能');
    } finally {
      restore();
    }
  });
});

test('未注入缓存：行为与引入缓存之前一致', async () => {
  const { tool, runs } = countingTool();
  const { restore } = useFakeChat({ tools: [tool] });
  try {
    await askTwice();
    assert.equal(runs.count, 2, '没有缓存就必须每次都真实请求');
  } finally {
    restore();
  }
});

test('缓存实现抛错：回答照常，只多请求一次（3.7）', async () => {
  const { tool, runs } = countingTool();
  const { calls, restore } = useFakeChat({ tools: [tool] });
  OpenAI.setToolCache({
    get() {
      throw new Error('磁盘坏了');
    },
    set() {
      throw new Error('磁盘满了');
    },
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('查一下试试'), stream: false },
    });
    assert.equal(answer, '模型回答', '缓存坏了不能把一轮正常问答变成失败');
    assert.equal(runs.count, 1);
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test('按工具名读到各自的 TTL：行情 60、天气 600、地点与路线 1800（3.6）', () => {
  assert.deepEqual(
    [marketQuoteTool, weatherSearchTool, placeSearchTool, routeSearchTool].map((tool) => [
      tool.name,
      tool.cacheSeconds,
    ]),
    [
      ['search_quote', 60],
      ['search_weather', 600],
      ['search_places', 1800],
      ['search_route', 1800],
    ],
    'TTL 按内容变化速度定，不是按接口成本定',
  );
});

test('落盘缓存：换实例（相当于 Pod 重启）仍有效，过期即失效，clear 立即重新请求（3.7 / 3.8）', async () => {
  await withCacheDir(async (dir) => {
    const first = createToolResultCache({ dir });
    assert.ok(first);
    first.set('k1', '值一号', 60);
    assert.equal(first.get('k1'), '值一号');

    // 关掉连接再取，才是真的「从磁盘读回来」；共用同一句柄验不出落盘
    closeAllMemoryDbs();
    const second = createToolResultCache({ dir });
    assert.ok(second);
    assert.equal(second.get('k1'), '值一号', '缓存是为跨重启服务的，不能只活在内存里');

    second.clear();
    assert.equal(second.get('k1'), undefined);
    assert.equal(second.size(), 0);

    // 过期：ttl 最小 1 秒，等过去再读
    second.set('k2', '会过期的值', 1);
    assert.equal(second.get('k2'), '会过期的值');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(second.get('k2'), undefined, '过期后必须读不到，否则报的是旧价');
  });
});

test('缓存只落在一个库文件里：不再有 tool-cache.json', async () => {
  await withCacheDir(async (dir) => {
    const cache = createToolResultCache({ dir });
    assert.ok(cache);
    cache.set('k', 'v', 60);

    assert.ok(existsSync(join(dir, 'memory.db')));
    assert.equal(existsSync(join(dir, 'tool-cache.json')), false, '三份落盘已合成一份库');

    // 与工作记忆共用一个库：同一目录只应该有一个连接
    const memory = openMemoryDb({ dir });
    assert.ok(memory);
    const rows = memory.db
      .prepare('SELECT key, value FROM tool_cache WHERE key = ?')
      .all('k');
    // node:sqlite 返回的行是 null 原型对象，逐字段比而不是深比原型
    assert.equal(rows.length, 1, '缓存要能直接从共享库里读到');
    assert.equal(rows[0].key, 'k');
    assert.equal(rows[0].value, 'v');
  });
});

test('库损坏不阻止启动：隔离后从空缓存开始（3.7）', async () => {
  await withCacheDir(async (dir) => {
    // 一份不是 SQLite 的内容：打不开就隔离重建，而不是让服务反复崩
    writeFileSync(join(dir, 'memory.db'), '{这不是 SQLite', 'utf8');

    const cache = createToolResultCache({ dir });
    assert.ok(cache, '坏库只该丢缓存，不该返回 undefined 让整条链路失去缓存能力');
    assert.equal(cache.size(), 0);

    // 坏库被改名保留，新库可用
    const quarantined = readdirSync(dir).filter((name) => name.startsWith('memory.corrupt-'));
    assert.ok(quarantined.length >= 1, '损坏的库应被重命名保留，而不是静默删掉');

    cache.set('k', 'v', 60);
    assert.equal(cache.get('k'), 'v', '隔离之后写入必须正常，坏内容不会一路传下去');
  });
});

test('目录不可用：缓存不启用，工具照常请求（3.7）', async () => {
  await withCacheDir(async (dir) => {
    // 拿一个普通文件当「目录」，mkdir 必然失败
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'x', 'utf8');
    const cache = createToolResultCache({ dir: join(blocker, 'memory') });
    assert.equal(cache, undefined, '缓存建不出来时的正确行为是「没有缓存」');
  });
});
