import assert from 'node:assert/strict';
import test from 'node:test';

import * as ToolsModule from '../packages/openai/dist/tools/index.js';

const { kAgentTools, describeTools, findTool, matchToolByRule, webSearchTool } = ToolsModule;

/** 一份 toolCtx 桩：工具只读这里，不碰全局配置 */
function ctx(overrides = {}) {
  return {
    webSearch: { enabled: true, provider: 'local' },
    // 默认关掉行情：这些用例只关心搜索/地点工具，行情混进来会让断言莫名多一项
    market: { enabled: false },
    location: '',
    ...overrides,
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

test('注册表里每个工具的名字唯一，且与函数定义同名', () => {
  const names = kAgentTools.map((tool) => tool.name);
  assert.deepEqual(names, [...new Set(names)], '工具名不能重复');

  for (const tool of kAgentTools) {
    const described = tool.describe(ctx());
    assert.equal(described?.function?.name, tool.name, `${tool.name} 的定义名要对得上`);
    assert.equal(typeof tool.run, 'function', `${tool.name} 必须能执行`);
  }
});

test('按名字能反查到工具，找不到返回 undefined', () => {
  assert.equal(findTool('web_search'), webSearchTool);
  assert.equal(findTool('不存在的工具'), undefined);
  assert.equal(findTool(undefined), undefined);
  assert.equal(findTool(''), undefined);
});

test('规则层：命中关键词就返回对应工具，闲聊不返回', () => {
  // 「天气」在 keywords 里
  assert.equal(matchToolByRule(userSays('今天天气怎么样'), ctx())?.name, 'web_search');
  // 闲聊、本机操作不该被规则命中
  assert.equal(matchToolByRule(userSays('讲个笑话'), ctx()), undefined);
  assert.equal(matchToolByRule(userSays('定个明天六点的闹钟'), ctx()), undefined);
});

test('规则层的参数就是用户原话', () => {
  const args = webSearchTool.ruleArgs(userSays('今天天气怎么样'), ctx());
  assert.deepEqual(args, { query: '今天天气怎么样' });
});

test('模型给的参数解析：正常、坏 JSON、缺字段', () => {
  const parse = webSearchTool.parseArgs;
  assert.deepEqual(parse(JSON.stringify({ query: '合肥 天气' })), { query: '合肥 天气' });
  assert.equal(parse('{坏掉的 json'), undefined, '坏 JSON 要能回落到原话');
  assert.equal(parse(JSON.stringify({})), undefined, '空参数等同于没给');
  assert.equal(parse(JSON.stringify({ query: '   ' })), undefined, '纯空白不该当查询');
});

test('地区只在工具内部参与拼查询，不进工具定义以外的地方', () => {
  // 描述里带上地区，模型才知道要把地名写进 query
  const withPlace = webSearchTool.describe(ctx({ location: '合肥' }));
  assert.match(withPlace.function.description, /合肥/);

  // 没配地区就不提地名
  const noPlace = webSearchTool.describe(ctx({ location: '' }));
  assert.doesNotMatch(noPlace.function.description, /located in/);
});

test('挂给模型的工具定义数量与本次可用工具一致', () => {
  // 清单里可以有两个工具，但这个 ctx 只开了联网搜索，所以模型只看得到 web_search。
  const described = describeTools(ctx({ location: '合肥' }));
  assert.deepEqual(
    described.map((item) => item.function.name),
    ['web_search'],
    '只挂本次可用的工具',
  );
  for (const item of described) {
    assert.equal(item.type, 'function');
  }
  assert.ok(kAgentTools.length >= described.length, '可用集合不会超过清单');
});

test('工具在拿到空查询时不发请求', async () => {
  // 这里不桩 fetch：真发了会连外网。空查询必须在联网之前就被挡掉。
  const outcome = await webSearchTool.run({ query: '   ' }, ctx());
  assert.equal(outcome, undefined);
});
