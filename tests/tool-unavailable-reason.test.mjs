import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyToolRegistry,
  describeToolStates,
  resetToolRegistry,
} from '../packages/openai/dist/index.js';
import { homeDeviceTool } from '../packages/openai/dist/tools/home-device.js';
import { marketQuoteTool } from '../packages/openai/dist/tools/market-quote.js';
import { placeSearchTool } from '../packages/openai/dist/tools/place-search.js';
import { routeSearchTool } from '../packages/openai/dist/tools/route-search.js';
import { weatherSearchTool } from '../packages/openai/dist/tools/weather-search.js';
import { webSearchTool } from '../packages/openai/dist/tools/web-search.js';

/**
 * 工具的「为什么不可用」（tasks 3.3）。
 *
 * 这一项存在的唯一理由是**让界面能分开显示两种处境**：清单里关掉了，和开着但
 * 缺凭据。两者的修法完全不同（去改清单 / 去补环境变量），混成一句「不可用」
 * 就等于让人从头排查。
 *
 * 因此用例断言的全是「说清楚了没有」，而不是「能不能用」：
 * - 缺凭据必须点名那个环境变量；
 * - 被开关关掉必须点名那个开关；
 * - 两种原因不能是同一句话；
 * - 任何返回值里都不能出现凭据取值（状态会被前端显示、也会进 /health）。
 */

/** 一份「什么都关掉」的基线上下文：每个用例从这里改一两项 */
const kOff = {
  webSearch: { enabled: false, strategy: 'rule', provider: 'local', location: '' },
  amap: { enabled: false, apiKey: '', deviceLocation: '' },
  market: { enabled: false },
  homeDevice: { enabled: false },
  location: '',
};

/** 六个内置工具，名字与实现一一对应 */
const kTools = {
  search_places: placeSearchTool,
  search_route: routeSearchTool,
  search_weather: weatherSearchTool,
  search_quote: marketQuoteTool,
  home_device: homeDeviceTool,
  web_search: webSearchTool,
};

/** 断言「不可用且原因里点名了某样东西，且没泄漏取值」 */
function assertUnavailable(tool, ctx, expected) {
  assert.equal(tool.enabled(ctx), false, `${tool.name} 此时应为不可用`);
  const reason = tool.unavailableReason(ctx);
  assert.ok(reason, `${tool.name} 必须给出原因，不能只说「不可用」`);
  assert.match(reason, expected, `${tool.name} 的原因要指向具体那一项：${reason}`);

  const text = JSON.stringify(
    describeToolStates(ctx, [tool]).map((item) => ({ name: item.name, reason: item.reason })),
  );
  assert.ok(
    !/sk-[A-Za-z0-9]{8,}/.test(text),
    `${tool.name} 的状态里不能出现形似密钥的内容`,
  );
  return reason;
}

test('配置齐备：六个工具都可用，且不给 reason', () => {
  const ctx = {
    webSearch: { enabled: true, strategy: 'rule', provider: 'local', location: '合肥' },
    amap: { enabled: true, apiKey: 'test-key', deviceLocation: '合肥' },
    market: { enabled: true },
    homeDevice: { enabled: true },
    location: '合肥',
  };

  for (const tool of Object.values(kTools)) {
    assert.equal(tool.enabled(ctx), true, `${tool.name} 配好了就该可用`);
    assert.equal(tool.unavailableReason(ctx), undefined, '可用时不要给原因');
  }

  const states = describeToolStates(ctx, Object.values(kTools));
  assert.deepEqual(
    states.map((item) => item.available),
    [true, true, true, true, true, true],
  );
  assert.deepEqual(
    states.map((item) => item.reason),
    [undefined, undefined, undefined, undefined, undefined, undefined],
  );
});

test('缺凭据：点名 AMAP_API_KEY，而不是「不可用」', () => {
  const ctx = { ...kOff, amap: { enabled: true, apiKey: '', deviceLocation: '' } };
  for (const name of ['search_places', 'search_route', 'search_weather']) {
    const reason = assertUnavailable(kTools[name], ctx, /AMAP_API_KEY/);
    assert.doesNotMatch(reason, /amap\.enabled=false/, '缺 Key 时不该说「已关闭」');
  }
});

test('开关关掉：点名那个开关，而不是「缺 Key」', () => {
  const ctx = { ...kOff, amap: { enabled: false, apiKey: 'test-key', deviceLocation: '' } };
  for (const name of ['search_places', 'search_route', 'search_weather']) {
    const reason = assertUnavailable(kTools[name], ctx, /amap\.enabled=false/);
    assert.doesNotMatch(reason, /AMAP_API_KEY/, '有 Key 只是关掉了，别让人去补变量');
  }
});

test('两种原因必须能区分：缺 Key 与被关掉不是同一句话', () => {
  const closed = kTools.search_weather.unavailableReason(kOff);
  const noKey = kTools.search_weather.unavailableReason({
    ...kOff,
    amap: { enabled: true, apiKey: '', deviceLocation: '' },
  });
  assert.notEqual(closed, noKey, '两者修法不同，文案也必须不同');
});

test('行情与设备、联网搜索：各自点自己的开关', () => {
  assertUnavailable(kTools.search_quote, kOff, /market\.enabled=false/);
  assertUnavailable(kTools.home_device, kOff, /homeDevice\.enabled=false/);
  assertUnavailable(kTools.web_search, kOff, /webSearch\.enabled=false/);

  // 行情不需要任何凭据，所以只有「被关掉」这一种原因
  assert.equal(
    kTools.search_quote.unavailableReason({ ...kOff, market: { enabled: true } }),
    undefined,
  );
});

test('describeToolStates：清单里有但配置关掉时给非空 reason，位置即优先级', () => {
  const states = describeToolStates(kOff, Object.values(kTools));
  assert.equal(states.length, 6);
  for (const [index, state] of states.entries()) {
    assert.equal(state.order, index + 1, 'order 从 1 开始且与传入顺序一致');
    assert.equal(state.available, false);
    assert.ok(state.reason, `${state.name} 必须有原因`);
    assert.equal(state.source, 'builtin', '这六个都是镜像里带实现的');
  }
  assert.deepEqual(
    states.map((state) => state.name),
    ['search_places', 'search_route', 'search_weather', 'search_quote', 'home_device', 'web_search'],
  );
});

test('没实现 unavailableReason 的工具：上层兜底成「已在清单中关闭」', () => {
  // 一个只声明 enabled 的假工具：模拟「只在清单里被关掉」的那种实现
  const plain = {
    name: 'plain_tool',
    enabled: () => false,
    describe: () => ({ type: 'function', function: { name: 'plain_tool', parameters: {} } }),
    run: async () => ({ context: '' }),
  };

  // describeToolStates 遍历的是**当前生效**的清单，实现只用来区分「内置 / 声明」，
  // 所以这里必须先用 applyToolRegistry 把假工具那份清单装进去（3.1 的同一入口）。
  try {
    applyToolRegistry('tools:\n  - plain_tool\n', [plain]);
    const [state] = describeToolStates(kOff, [plain]);
    assert.equal(state.name, 'plain_tool');
    assert.equal(state.available, false);
    assert.equal(state.reason, '已在清单中关闭', '没给原因时兜底文案必须说明是「关掉」');
  } finally {
    resetToolRegistry();
  }
});

test('被清单关掉的工具仍然出现在状态里，原因写「已在清单中关闭」', () => {
  // 关掉一个工具不该让它从页面上消失：那一行既是「你关了什么」的凭据，
  // 也是把开关打回来的唯一入口。用可用集合渲染的话，它连行都不剩。
  try {
    applyToolRegistry('tools:\n  - web_search\n  - home_device\ndisabled:\n  - web_search\n');

    const states = describeToolStates({ ...kOff, homeDevice: { enabled: true } });
    assert.deepEqual(
      states.map((state) => state.name),
      ['web_search', 'home_device'],
      '关掉的那个必须还在列表里',
    );

    const webSearch = states.find((state) => state.name === 'web_search');
    assert.equal(webSearch.available, false);
    assert.equal(
      webSearch.reason,
      '已在清单中关闭',
      '关掉就是关掉，不能拿它自己的开关原因（webSearch.enabled）来顶替',
    );

    // 顺序按清单原样，不因为被关掉就跳号
    assert.deepEqual(
      states.map((state) => state.order),
      [1, 2],
    );
  } finally {
    resetToolRegistry();
  }
});

test('声明式工具被关掉后仍标为 declarative，不会退化成 builtin', () => {
  // 生产里 `implementations` 只有镜像带的那几个实现，声明式工具不在其中——
  // 「来源」正是靠这一点判断的，所以用例必须照这个形状来，不能把声明塞进实现在里。
  const builtinAlpha = {
    name: 'builtin_alpha',
    enabled: () => true,
    describe: () => ({ type: 'function', function: { name: 'builtin_alpha', parameters: {} } }),
    run: async () => ({ context: '' }),
  };
  const impls = [builtinAlpha];

  try {
    // 声明在前、且被关掉：来源仍要靠「实现里查不到」判断，不能从可用集合推断
    applyToolRegistry(
      [
        'tools:',
        '  - name: remote_lookup',
        '    description: 声明式工具在状态里的来源标记用例，只在临时清单里存在',
        '    params: {}',
        '    request:',
        '      method: GET',
        '      url: https://example.com/remote',
        '  - builtin_alpha',
        'disabled:',
        '  - remote_lookup',
        '',
      ].join('\n'),
      impls,
    );

    const [first, second] = describeToolStates(kOff, impls);
    assert.equal(first.name, 'remote_lookup');
    assert.equal(first.source, 'declarative', '关掉之后它仍是清单里自己加的那一条');
    assert.equal(first.reason, '已在清单中关闭');
    assert.equal(second.name, 'builtin_alpha');
    assert.equal(second.source, 'builtin');
  } finally {
    resetToolRegistry();
  }
});

/* ---------- 参数声明（console-tool-try 的输入来源） ---------- */

test('内置工具带出真实参数声明：search_places 的 keyword 必填', () => {
  // 试调用表单只能靠这一份 schema 画出来。参数定义若不是取自 describe()，页面
  // 就会另编一份，而试调用存在的意义正是验证「模型看到的那条路径」。
  const ctx = {
    ...kOff,
    amap: { enabled: true, apiKey: 'test-key', deviceLocation: '合肥' },
    location: '合肥',
  };
  const state = describeToolStates(ctx, [placeSearchTool]).find((item) => item.name === 'search_places');
  assert.ok(state?.params, '内置工具也必须带出 params');
  assert.equal(state.params.type, 'object');
  assert.deepEqual(state.params.required, ['keyword'], '必填项来自声明本身，不由页面猜');
  const keyword = state.params.properties?.keyword;
  assert.equal(keyword?.type, 'string');
  assert.match(String(keyword?.description ?? ''), /药店/, '说明要原样带出，表单直接显示');
});

test('声明式工具带出 default：预填只能来自它', () => {
  const builtinAlpha = {
    name: 'builtin_alpha',
    enabled: () => true,
    describe: () => ({ type: 'function', function: { name: 'builtin_alpha', parameters: {} } }),
    run: async () => ({ context: '' }),
  };

  try {
    applyToolRegistry(
      [
        'tools:',
        '  - name: my_sensor',
        '    description: 读取房间温湿度，参数默认值用例',
        '    params:',
        '      room:',
        '        type: string',
        '        description: 房间名',
        '        default: 客厅',
        '        required: true',
        '      count:',
        '        type: integer',
        '        description: 取几条',
        '    request:',
        '      method: GET',
        '      url: https://example.com/room',
        '',
      ].join('\n'),
      [builtinAlpha],
    );

    const state = describeToolStates(kOff, [builtinAlpha])[0];
    assert.equal(state.name, 'my_sensor');
    assert.deepEqual(state.params?.required, ['room']);
    assert.equal(state.params?.properties?.room?.default, '客厅', '默认值原样带出');
    assert.equal(state.params?.properties?.count?.type, 'integer');
    assert.equal(
      state.params?.properties?.count?.default,
      undefined,
      '声明里没给默认值就不能凭空补一个',
    );
  } finally {
    resetToolRegistry();
  }
});

test('describe() 抛错时省略 params，其余状态不变', () => {
  // 清单编译期本来就要求 describe() 能给出函数名（describe 直接抛错会被拒绝装载），
  // 所以这里模拟的是「装配时正常、换了一份上下文才抛」：`toolParameters` 的兜底
  // 必须让这一条的状态照常返回，而不是让整个 GET /tools 跟着坏掉。
  const broken = {
    name: 'broken_tool',
    enabled: () => true,
    describe: (ctx) => {
      if (ctx?.location === 'BOOM') throw new Error('boom');
      return { type: 'function', function: { name: 'broken_tool', parameters: { type: 'object' } } };
    },
    run: async () => ({ context: '' }),
  };

  try {
    applyToolRegistry('tools:\n  - broken_tool\n', [broken]);
    const [state] = describeToolStates({ ...kOff, location: 'BOOM' }, [broken]);
    assert.equal(state.name, 'broken_tool');
    assert.equal(state.available, true, '拿不到参数声明不该连可用状态一起坏掉');
    assert.ok(!('params' in state), '字段必须缺席，而不是给一个空对象');
  } finally {
    resetToolRegistry();
  }
});
