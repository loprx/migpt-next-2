import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as ToolsModule from '../packages/openai/dist/tools/index.js';

const {
  HttpToolError,
  ToolRegistryError,
  applyToolRegistry,
  describeTools,
  describeToolStates,
  findTool,
  getAgentTools,
  getAvailableTools,
  kAgentTools,
  matchToolByRule,
  parseToolRegistry,
  resetToolRegistry,
} = ToolsModule;

const kRepoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const kDistTools = join(kRepoRoot, 'packages/openai/dist/tools/index.js');

/** 与本仓 registry.yaml 一致的最小清单 */
const kGoodYaml = 'tools:\n  - web_search\n';

/** 一份 toolCtx 桩：工具只读这里，不碰全局配置 */
function ctx(overrides = {}) {
  return {
    webSearch: { enabled: true, provider: 'local' },
    location: '',
    ...overrides,
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

/**
 * 造一个假工具：`name` 是公开函数名，`describe` 返回同名，
 * `matchRule` 由参数决定，`run` 只记账不真跑。
 */
function fakeTool(name, { matches = true, enabled } = {}) {
  return {
    name,
    enabled,
    matchRule: () => matches,
    describe: () => ({
      type: 'function',
      function: {
        name,
        description: `${name} 的测试描述`,
        parameters: { type: 'object', properties: {} },
      },
    }),
    run: async () => ({ context: `${name} 的结果` }),
  };
}

/**
 * 断言解析会以清单错误失败，并且消息点明文件与条目位置。
 *
 * 两种错误类型都算「清单错误」：内置条目的问题抛 `ToolRegistryError`，
 * 声明对象内部的问题由声明校验抛 `HttpToolError`。对调用方而言两者都是
 * 「这份清单不能用」，区别只是谁先发现——所以这里一并收下，但类型名仍要
 * 在上面的注释里写清，避免以后误以为只有一种。
 */
function assertRegistryError(raw, implementations, expected) {
  assert.throws(
    () => parseToolRegistry(raw, implementations),
    (error) => {
      assert.ok(
        error instanceof ToolRegistryError || error instanceof HttpToolError,
        `应该抛 ToolRegistryError 或 HttpToolError，实际是 ${error?.name}`,
      );
      for (const fragment of expected) {
        assert.match(
          error.message,
          fragment,
          `错误信息里应包含 ${fragment}，实际是：${error.message}`,
        );
      }
      return true;
    },
  );
}

// ── 1.1 清单随构建产物发布 ──────────────────────────────────────────────

test('构建产物里的清单按声明顺序解析出全部条目', () => {
  // 地点查询排在联网搜索前面：地理问法更具体，不该被通用搜索吃掉。
  // 路线查询也要排在 web_search 前面：「路况」「堵车」同属搜索关键词，
  // 排在后面就会搜回一份高德使用说明。天气同理：通用搜索只会搜回互相矛盾的摘要。
  // 行情同理，而且更硬：web_search 的规则几乎恒真（fresh.keywords 里就有「股价」
  // 「汇率」「金价」「油价」），排在它后面永远轮不到。
  // 设备问答同理：「现在功耗多少」问的是家里设备的读数，米家接口一次请求就拿到
  // 确切数值，交给通用搜索只会搜回插座参数页。
  const expected = [
    'search_places',
    'search_route',
    'search_weather',
    'search_quote',
    'home_device',
    'web_search',
  ];
  assert.deepEqual(getAgentTools().map((tool) => tool.name), expected);
  assert.deepEqual(kAgentTools.map((tool) => tool.name), expected, 'kAgentTools 就是解析出来的有序集合');
});

test('在没有源码目录的环境里也能从构建产物加载清单', () => {
  // 换一个空目录当 cwd：清单必须已经内联进产物，不能依赖运行时读磁盘上的 yaml。
  const emptyCwd = mkdtempSync(join(tmpdir(), 'migpt-registry-'));
  try {
    const script = `
      const mod = await import(${JSON.stringify(pathToFileURL(kDistTools).href)});
      const tools = mod.getAgentTools();
      console.log(JSON.stringify({
        names: tools.map((tool) => tool.name),
        described: tools.map((tool) => tool.describe({ location: '' })?.function?.name),
      }));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: emptyCwd,
      encoding: 'utf8',
    });
    const result = JSON.parse(output.trim().split('\n').at(-1));

    const expected = [
      'search_places',
      'search_route',
      'search_weather',
      'search_quote',
      'home_device',
      'web_search',
    ];
    assert.deepEqual(result.names, expected, '空目录下照样能用清单里的工具');
    assert.deepEqual(result.described, expected, '模型看到的函数名与登记名一致');
  } finally {
    rmSync(emptyCwd, { recursive: true, force: true });
  }
});

test('迁移后 web_search 的名称、参数和调用方式与原来兼容', async () => {
  const { webSearchTool } = ToolsModule;
  assert.equal(webSearchTool.name, 'web_search');

  const described = webSearchTool.describe(ctx({ location: '合肥' }));
  assert.equal(described.function.name, 'web_search');
  assert.deepEqual(described.function.required, ['query'], '参数契约不变：仍然只要求 query');
  assert.deepEqual(Object.keys(described.function.parameters.properties), ['query']);
  assert.match(described.function.description, /合肥/, '地区仍然写进工具描述');

  assert.deepEqual(webSearchTool.parseArgs(JSON.stringify({ query: '合肥 天气' })), {
    query: '合肥 天气',
  });
  assert.equal(webSearchTool.parseArgs('{坏掉的 json'), undefined);

  // 空查询必须在联网之前就被挡掉（这里不桩 fetch，真发了会连外网）
  assert.equal(await webSearchTool.run({ query: '   ' }, ctx()), undefined);
});

// ── 1.2 校验：错误样例都要报出文件与位置 ────────────────────────────────

test('清单校验：合法清单正常解析，空清单是合法配置', () => {
  assert.deepEqual(
    parseToolRegistry(kGoodYaml).map((tool) => tool.name),
    ['web_search'],
  );
  assert.deepEqual(parseToolRegistry('tools: []'), [], '空序列表示本次启动没有内置工具');
  assert.deepEqual(
    parseToolRegistry('tools:\n  - "  web_search  "').map((tool) => tool.name),
    ['web_search'],
    '名字两侧空白会被去掉',
  );
});

test('清单校验：YAML 语法错误报出解析位置', () => {
  // `tools: [` 没闭合，yaml 会在第 2 行报错
  assert.throws(
    () => parseToolRegistry('tools: [web_search\n'),
    (error) => {
      assert.ok(error instanceof ToolRegistryError);
      assert.match(error.message, /不是合法 YAML/);
      assert.match(error.message, /packages\/openai\/src\/tools\/registry\.yaml/);
      assert.match(error.message, /line \d+, column \d+/, '要带上 YAML 解析器给的行列位置');
      return true;
    },
  );

  // 制表符缩进也是语法错误，同样要报出行列
  assert.throws(
    () => parseToolRegistry('tools:\n\t- web_search\n'),
    (error) => {
      assert.ok(error instanceof ToolRegistryError);
      assert.match(error.message, /不是合法 YAML/);
      assert.match(error.message, /line \d+, column \d+/);
      return true;
    },
  );
});

test('清单校验：结构错误（顶层不是对象、tools 不是数组）', () => {
  assertRegistryError('- web_search\n', undefined, [/顶层必须是对象/, /registry\.yaml/]);
  assertRegistryError('tool: web_search\n', undefined, [/缺少 tools 序列/]);
  assertRegistryError('tools: web_search\n', undefined, [/tools 不是数组/]);
});

test('清单校验：空名称和非字符串条目都点明第几项', () => {
  assertRegistryError('tools:\n  - web_search\n  - ""\n', undefined, [
    /tools 第 2 项/,
    /空名称/,
    /registry\.yaml/,
  ]);
  assertRegistryError('tools:\n  - web_search\n  - 42\n', undefined, [
    /tools 第 2 项/,
    /必须是工具名字符串/,
    /number/,
  ]);
  assertRegistryError('tools:\n  - null\n', undefined, [/tools 第 1 项/, /null/]);
});

test('清单校验：重复条目报出第几项重复了谁', () => {
  assertRegistryError('tools:\n  - web_search\n  - web_search\n', undefined, [
    /tools 第 2 项/,
    /重复登记了「web_search」/,
  ]);
});

test('清单校验：未实现的名称会列出已实现的工具', () => {
  // 用一份**自定**的实现列表：本仓已经实现了 search_places，不能拿它当「未实现」的样例。
  const onlyWebSearch = [ToolsModule.kToolImplementations.find((tool) => tool.name === 'web_search')];
  assertRegistryError('tools:\n  - web_search\n  - search_places\n', onlyWebSearch, [
    /tools 第 2 项/,
    /未实现的工具「search_places」/,
    /已实现的有：web_search/,
  ]);
});

test('清单校验：实现名冲突', () => {
  const implementations = [fakeTool('dup'), fakeTool('dup')];
  assertRegistryError('tools:\n  - dup\n', implementations, [/实现名称冲突/, /都叫「dup」/]);
});

test('清单校验：实现缺少 name 也要拒绝', () => {
  const implementations = [{ describe: () => ({}), run: async () => undefined }];
  assertRegistryError('tools: []\n', implementations, [/工具实现缺少 name/]);
});

test('清单校验：登记名与模型看到的函数名不一致', () => {
  // 实现登记为 search_places，但 describe 返回的是别的名字：模型看到的和按名查找的对不上。
  const mismatched = {
    name: 'search_places',
    describe: () => ({ type: 'function', function: { name: 'place_search' } }),
    run: async () => undefined,
  };
  assertRegistryError('tools:\n  - search_places\n', [mismatched], [
    /tools 第 1 项/,
    /与实现的公开函数名「place_search」不一致/,
  ]);
});

test('清单校验：describe 抛错时报告为函数名不可用', () => {
  const broken = {
    name: 'boom',
    describe: () => {
      throw new Error('配置没初始化');
    },
    run: async () => undefined,
  };
  assertRegistryError('tools:\n  - boom\n', [broken], [/describe 抛错: 配置没初始化/]);
});

// ── 1.3 只交换 YAML 顺序就改变匹配结果 ─────────────────────────────────

test('优先级：只交换清单顺序，同一句话就换了工具', () => {
  const alpha = fakeTool('alpha');
  const beta = fakeTool('beta');
  const implementations = [alpha, beta];
  const messages = userSays('两个工具都会命中的一句话');
  const toolCtx = ctx();

  try {
    applyToolRegistry('tools:\n  - alpha\n  - beta\n', implementations);
    assert.equal(matchToolByRule(messages, toolCtx)?.name, 'alpha', '排在前面的先命中');
    assert.deepEqual(
      describeTools(toolCtx).map((item) => item.function.name),
      ['alpha', 'beta'],
    );

    applyToolRegistry('tools:\n  - beta\n  - alpha\n', implementations);
    assert.equal(matchToolByRule(messages, toolCtx)?.name, 'beta', '交换顺序后换成 beta');
    assert.deepEqual(
      describeTools(toolCtx).map((item) => item.function.name),
      ['beta', 'alpha'],
      '模型看到的顺序也跟着清单走',
    );
  } finally {
    resetToolRegistry();
  }
});

test('移除条目：实现还在，但从清单拿掉就等于不存在', () => {
  const alpha = fakeTool('alpha');
  const beta = fakeTool('beta');

  try {
    applyToolRegistry('tools:\n  - alpha\n  - beta\n', [alpha, beta]);
    assert.equal(findTool('beta'), beta);

    applyToolRegistry('tools:\n  - alpha\n', [alpha, beta]);
    assert.equal(findTool('beta'), undefined, '按名执行不再包含它');
    assert.equal(
      describeTools(ctx()).some((item) => item.function.name === 'beta'),
      false,
      '模型看不到它',
    );
    assert.equal(matchToolByRule(userSays('随便'), ctx())?.name, 'alpha', '规则只剩 alpha');
  } finally {
    resetToolRegistry();
  }
});

test('禁用：清单留着它，但实现说不可用就不参与任何一层', () => {
  const off = fakeTool('off_tool', { enabled: () => false });
  const on = fakeTool('on_tool');

  try {
    applyToolRegistry('tools:\n  - off_tool\n  - on_tool\n', [off, on]);
    const toolCtx = ctx();

    assert.deepEqual(
      getAvailableTools(toolCtx).map((tool) => tool.name),
      ['on_tool'],
      '可用集合里没有它',
    );
    assert.equal(findTool('off_tool', toolCtx), undefined, '按名执行也找不到');
    assert.equal(matchToolByRule(userSays('随便'), toolCtx)?.name, 'on_tool', '规则跳过它');
    assert.deepEqual(
      describeTools(toolCtx).map((item) => item.function.name),
      ['on_tool'],
      '模型看不到它',
    );

    // 不实现 enabled 就等于恒定可用
    assert.equal(off.enabled?.({ location: '' }), false);
    assert.equal(on.enabled, undefined);
  } finally {
    resetToolRegistry();
  }
});

// ── 3.1 声明式条目：在解析期编译 ──────────────────────────────────────

/** 一份最小可用的声明（不含凭据引用，所以恒定可用） */
function declaration(name) {
  return {
    name,
    description: `${name} 的测试描述，说清什么时候该用它`,
    params: { q: { type: 'string', required: true, description: '查询词' } },
    request: { method: 'GET', url: `https://example.com/${name}?q={{q}}` },
  };
}

test('混排：声明与内置同处一份清单，位置决定顺序，来源各自标对', () => {
  const alpha = fakeTool('alpha');
  const beta = fakeTool('beta');
  const implementations = [alpha, beta];

  // 声明写在最前面：它排第一，两个内置依次后移
  const raw = [
    'tools:',
    '  - name: remote_lookup',
    '    description: remote_lookup 的测试描述，说清什么时候该用它',
    '    params:',
    '      q: { type: string, required: true, description: 查询词 }',
    '    request:',
    '      method: GET',
    '      url: https://example.com/remote?q={{q}}',
    '  - alpha',
    '  - beta',
    '',
  ].join('\n');

  try {
    applyToolRegistry(raw, implementations);
    assert.deepEqual(
      getAgentTools().map((tool) => tool.name),
      ['remote_lookup', 'alpha', 'beta'],
      '位置即优先级：声明排在最前面就排第一',
    );
    assert.deepEqual(
      describeToolStates(ctx(), implementations).map((item) => [item.name, item.source, item.order]),
      [
        ['remote_lookup', 'declarative', 1],
        ['alpha', 'builtin', 2],
        ['beta', 'builtin', 3],
      ],
      '控制台要能分开「声明式」与「内置」',
    );

    // 换成内置在前：顺序跟着清单走，不是「声明永远优先」
    const alphaFirst = [
      'tools:',
      '  - alpha',
      '  - name: remote_lookup',
      '    description: remote_lookup 的测试描述，说清什么时候该用它',
      '    params:',
      '      q: { type: string, required: true, description: 查询词 }',
      '    request:',
      '      method: GET',
      '      url: https://example.com/remote?q={{q}}',
      '  - beta',
      '',
    ].join('\n');
    applyToolRegistry(alphaFirst, implementations);
    assert.deepEqual(
      getAgentTools().map((tool) => tool.name),
      ['alpha', 'remote_lookup', 'beta'],
      '把内置挪到声明之前，它就回到第一位',
    );
  } finally {
    resetToolRegistry();
  }
});

test('声明式工具用了内置工具已占用的名字：整份拒绝', () => {
  const implementations = [fakeTool('alpha')];
  // 两份声明同名同形，只有名字冲突这一处差异
  assertRegistryError(
    `tools:\n  - name: alpha\n    description: 说清什么时候该用它\n    params: {}\n    request: { method: GET, url: https://example.com/a }\n`,
    implementations,
    [/tools 第 1 项/, /声明式工具使用了内置工具已占用的名字「alpha」/],
  );
});

test('声明与声明重名：报出第二次出现的位置', () => {
  const body = (name) =>
    `  - name: ${name}\n    description: 说清什么时候该用它\n    params: {}\n    request: { method: GET, url: https://example.com/${name} }\n`;
  assertRegistryError(`tools:\n${body('dup_remote')}${body('dup_remote')}`, [], [
    /tools 第 2 项/,
    /重复登记了「dup_remote」/,
  ]);
});

test('坏声明：整体报错，不产生部分结果，当前清单也不动', () => {
  const alpha = fakeTool('alpha');
  const implementations = [alpha];

  try {
    applyToolRegistry('tools:\n  - alpha\n', implementations);

    // 第一条合法、第二条是坏声明：必须整份失败，而不是「先收下第一条」
    assertRegistryError(
      [
        'tools:',
        '  - alpha',
        '  - name: broken_remote',
        '    description: 说清什么时候该用它',
        '    request: { method: GET, url: https://example.com/x }',
        '',
      ].join('\n'),
      implementations,
      [/tools 第 2 项/, /params/],
    );

    assert.deepEqual(
      getAgentTools().map((tool) => tool.name),
      ['alpha'],
      '失败后清单仍是上一次成功的那份，没有半份生效',
    );
  } finally {
    resetToolRegistry();
  }
});
