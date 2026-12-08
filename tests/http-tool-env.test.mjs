import assert from 'node:assert/strict';
import test from 'node:test';

// `findTool` 只在 tools 子路径导出（包根入口不转出它），与 tool-registry-yaml 测试取法一致
import * as ToolsModule from '../packages/openai/dist/tools/index.js';

const { applyToolRegistry, findTool, resetToolRegistry, setToolEnvView } =
  ToolsModule;

/**
 * 声明式工具的变量来源（tasks 5.1）。
 *
 * `createHttpTool` 一直支持 `deps.env`，缺的是 `registry.ts` 没传——于是变量只能来自
 * 进程环境，页面上填的值永远不生效。这一组断言三件事：
 *
 * 1. **只在库内**（即只有 `setToolEnvView` 提供的视图里有）时工具可用；
 * 2. **只在 `process.env`** 时同样可用（替换视图不能把原有能力弄丢）；
 * 3. 视图是**活的**：填完变量不必重新解析清单，下一次判断就能看到——「填完就生效」
 *    这条承诺全靠它，否则用户得等下一次改清单才恢复。
 */

/** 一份最小的声明式工具：变量的唯一用途是请求头 */
const kDeclarationYaml = `tools:
  - name: my_room_sensor
    description: 读取房间温湿度（需要自有服务的令牌）
    params: {}
    request:
      method: GET
      url: https://sensor.example.com/current
      headers:
        Authorization: "Bearer \${ROOM_SENSOR_TOKEN}"
    extract:
      path: data.temperature
      template: 当前温度 {{value}} 度
`;

const ctx = () => ({ location: '杭州' });

/** 每个用例都从干净状态开始：视图与清单都是模块级的 */
function reset() {
  setToolEnvView(undefined);
  resetToolRegistry();
}

test('变量只存在于库内视图时，声明式工具可用', () => {
  reset();
  // 进程环境里刻意没有这个变量：模拟「用户只在页面上填过」
  delete process.env.ROOM_SENSOR_TOKEN;

  setToolEnvView(() => ({ ROOM_SENSOR_TOKEN: 'store-token' }));
  applyToolRegistry(kDeclarationYaml);

  const tool = findTool('my_room_sensor');
  assert.ok(tool, '声明式工具要出现在清单里');
  assert.equal(tool.enabled(ctx()), true, '库内变量要能满足工具');
  assert.equal(tool.unavailableReason(ctx()), undefined);

  reset();
});

test('变量只在 process.env 时同样可用', () => {
  reset();
  process.env.ROOM_SENSOR_TOKEN = 'env-token';
  // 视图里没有它：注册表拿到的是 `process.env` 本身
  setToolEnvView(() => process.env);
  applyToolRegistry(kDeclarationYaml);

  const tool = findTool('my_room_sensor');
  assert.equal(tool.enabled(ctx()), true, '换成视图不该把原有能力弄丢');

  delete process.env.ROOM_SENSOR_TOKEN;
  reset();
});

test('两边都没有时不可用，原因里只有变量名', () => {
  reset();
  delete process.env.ROOM_SENSOR_TOKEN;

  setToolEnvView(() => ({}));
  applyToolRegistry(kDeclarationYaml);

  const tool = findTool('my_room_sensor');
  assert.equal(tool.enabled(ctx()), false);
  const reason = tool.unavailableReason(ctx());
  assert.match(reason, /ROOM_SENSOR_TOKEN/, '要说清缺哪个变量');
  assert.ok(!reason.includes('Bearer'), '原因里不能带出取值形状');

  reset();
});

test('视图是活的：填完变量不必重新解析清单就生效', () => {
  reset();
  delete process.env.ROOM_SENSOR_TOKEN;

  /** 模拟 `settings.db` 里的工具变量表：写这里就等于「页面上填了值」 */
  const store = {};

  setToolEnvView(() => ({ ...store }));
  applyToolRegistry(kDeclarationYaml);

  const tool = findTool('my_room_sensor');
  assert.equal(tool.enabled(ctx()), false, '一开始没有值');

  // 页面写入 → 下一次判断就该看到，中间不重新 applyToolRegistry
  store.ROOM_SENSOR_TOKEN = 'filled-later';

  assert.equal(
    tool.enabled(ctx()),
    true,
    '视图必须是活的：填完变量、下一次命中就该带上新值',
  );

  reset();
});

test('去掉视图后回到进程环境语义（不影响既有测试）', () => {
  reset();
  process.env.ROOM_SENSOR_TOKEN = 'env-token';

  setToolEnvView(() => ({ ROOM_SENSOR_TOKEN: 'from-view' }));
  applyToolRegistry(kDeclarationYaml);
  assert.equal(findTool('my_room_sensor').enabled(ctx()), true);

  setToolEnvView(undefined);
  // 视图里那份不再参与，剩下的是进程环境里的
  assert.equal(findTool('my_room_sensor').enabled(ctx()), true);

  delete process.env.ROOM_SENSOR_TOKEN;
  assert.equal(findTool('my_room_sensor').enabled(ctx()), false);

  reset();
});
