import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import {
  ToolEditError,
  addTool,
  createToolsEditor,
  listEntries,
  removeTool,
  setToolEnabled,
  updateTool,
} from '../packages/server/dist/settings/tools.js';
import { ToolsStore } from '../packages/server/dist/tools-store.js';

/**
 * 单条工具的结构化增删改（tasks 5.2）。
 *
 * 这一层要证明四件事，缺一条「改一个工具」就不可信：
 *
 * 1. **只动一项**：加/改/删之后，其余条目与注释原样留着——整份重写会让用户
 *    维护清单时写的排序理由在一次「编辑说明」后全部消失；
 * 2. **先校验再落盘**：声明写错时文件与生效清单都不变（spec: 校验失败不破坏
 *    现有工具），而不是「保存成功但工具从此不出现」；
 * 3. **内置只读**：内置项只能关闭，改与删按 409 拒，理由要说清是「实现来自代码」；
 * 4. **改名连开关一起改**：留着 `disabled` 里的旧名会让校验报一句与改名无关的错。
 */

/** 两条内置 + 一条声明；带注释，用来验「注释是否原样留下」 */
const kBaseYaml = `# 工具清单：位置即优先级
tools:
  - web_search      # 联网检索，先命中
  - search_weather
  - name: my_sensor
    description: 读取自建服务的读数
    params: {}
    request:
      method: GET
      url: https://sensor.example.com/now
`;

const kNewTool = {
  name: 'my_humidity',
  description: '读取自建服务的湿度',
  params: {},
  request: { method: 'GET', url: 'https://sensor.example.com/humidity' },
};

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-tools-edit-'));
  const saved = process.env.TOOLS_FILE;
  delete process.env.TOOLS_FILE;
  try {
    return run(dir);
  } finally {
    if (saved === undefined) delete process.env.TOOLS_FILE;
    else process.env.TOOLS_FILE = saved;
    Root.resetToolRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
}

const makeStore = (file) => new ToolsStore({ file, debounceMs: 10 });

test('listEntries：区分内置与声明，位置从 1 起，关闭态如实标出', () => {
  const yaml = kBaseYaml.replace('tools:', 'tools:').concat('disabled: [search_weather]\n');
  const entries = listEntries(yaml);

  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['web_search', 'search_weather', 'my_sensor'],
  );
  assert.equal(entries[0].kind, 'builtin');
  assert.equal(entries[1].kind, 'builtin');
  assert.equal(entries[2].kind, 'declarative', '声明对象是页面新增的工具');
  assert.equal(entries[1].disabled, true, '在 disabled 里就是已关闭');
  assert.equal(entries[0].disabled, false);
  assert.equal(entries[2].position, 3);
  assert.equal(entries[2].declaration.name, 'my_sensor', '声明原样带给表单');
  assert.equal(entries[0].declaration, undefined, '内置项没有可编辑声明');
});

test('新增：只多一项，其余条目与注释逐字保留', () => {
  const before = listEntries(kBaseYaml);
  const result = addTool(kBaseYaml, kNewTool);

  const after = listEntries(result.content);
  assert.deepEqual(
    after.map((entry) => entry.name),
    ['web_search', 'search_weather', 'my_sensor', 'my_humidity'],
    '省略位置时追加到末尾，不打乱已有优先级',
  );
  assert.equal(result.position, 4);
  assert.equal(result.positionDefaulted, true, '位置是默认给的，页面要能说明');

  for (const entry of before) {
    const kept = after.find((item) => item.name === entry.name);
    assert.equal(kept.position, entry.position, `${entry.name} 的位置不该被新增挤动`);
  }

  assert.match(result.content, /# 工具清单：位置即优先级/, '顶部注释必须留下');
  assert.match(result.content, /# 联网检索，先命中/, '行尾注释必须留下');
});

test('新增：显式给位置时插到那里，并且插入后能通过整份校验', () => {
  const result = addTool(kBaseYaml, kNewTool, { position: 1 });
  assert.equal(result.position, 1);
  assert.equal(result.positionDefaulted, false);
  assert.deepEqual(
    listEntries(result.content).map((entry) => entry.name),
    ['my_humidity', 'web_search', 'search_weather', 'my_sensor'],
  );

  // 越界位置要按 400 拒，而不是静默夹到末尾
  assert.throws(
    () => addTool(kBaseYaml, kNewTool, { position: 99 }),
    (error) => {
      assert.ok(error instanceof ToolEditError);
      assert.equal(error.status, 400);
      return true;
    },
  );
});

test('新增：声明写错时抛 400，原因指向具体字段，且不产出新清单', () => {
  assert.throws(
    () => addTool(kBaseYaml, { ...kNewTool, name: 'has space' }),
    (error) => {
      assert.ok(error instanceof ToolEditError, '错误类型要能被路由识别');
      assert.equal(error.status, 400, '校验失败按 400 报，不是 500');
      assert.match(error.message, /name/, '要指出是哪个字段');
      return true;
    },
  );

  assert.throws(
    () => addTool(kBaseYaml, { ...kNewTool, description: '' }),
    (error) => {
      assert.equal(error.status, 400);
      assert.match(error.message, /description/);
      return true;
    },
  );
});

test('编辑：原位替换，位置不变，其余项不动', () => {
  const edited = { ...kNewTool, name: 'my_sensor', description: '读数（改过说明）' };
  const result = updateTool(kBaseYaml, 'my_sensor', edited);

  assert.equal(result.position, 3, '原位置的优先级不该被一次编辑改掉');
  assert.match(result.content, /读数（改过说明）/);
  assert.deepEqual(
    listEntries(result.content).map((entry) => entry.name),
    ['web_search', 'search_weather', 'my_sensor'],
    '编辑不是「删了再加到末尾」',
  );
});

test('编辑：改名时 disabled 里的旧名一起换掉，校验才不会报无关的错', () => {
  const yaml = `${kBaseYaml}disabled: [my_sensor]\n`;
  const result = updateTool(yaml, 'my_sensor', { ...kNewTool, name: 'my_sensor_v2' });

  assert.equal(result.name, 'my_sensor_v2');
  assert.equal(result.previousName, 'my_sensor');
  assert.match(result.content, /disabled: \[ ?my_sensor_v2 ?\]/, '旧名若留着会报「不在 tools 中」');

  const entry = listEntries(result.content).find((item) => item.name === 'my_sensor_v2');
  assert.equal(entry.disabled, true, '改名不该顺手把开关打开');
});

test('编辑与删除：内置项按 409 拒，并说明实现来自代码', () => {
  for (const action of ['update', 'remove']) {
    assert.throws(
      () =>
        action === 'update'
          ? updateTool(kBaseYaml, 'web_search', kNewTool)
          : removeTool(kBaseYaml, 'web_search'),
      (error) => {
        assert.ok(error instanceof ToolEditError);
        assert.equal(error.status, 409, `${action} 对内置项应按冲突报`);
        assert.match(error.message, /内置/, '理由要写出来，不是只给一个状态码');
        assert.match(error.message, /关闭/, '要指出唯一可行的替代做法');
        return true;
      },
    );
  }
});

test('删除：只少一项，并把名字从 disabled 里摘掉', () => {
  const yaml = `${kBaseYaml}disabled: [my_sensor, search_weather]\n`;
  const result = removeTool(yaml, 'my_sensor');

  assert.deepEqual(
    listEntries(result.content).map((entry) => entry.name),
    ['web_search', 'search_weather'],
  );
  assert.match(
    result.content,
    /disabled: \[ ?search_weather ?\]/,
    '删掉的那项若留在 disabled 里，整份校验会失败在一次删除上',
  );
});

test('删不存在的工具：404，且不动传入内容', () => {
  assert.throws(
    () => removeTool(kBaseYaml, 'no_such_tool'),
    (error) => {
      assert.equal(error.status, 404);
      assert.match(error.message, /no_such_tool/);
      return true;
    },
  );
});

test('开关内置工具：写进 disabled，其他条目与注释不动', () => {
  const off = setToolEnabled(kBaseYaml, 'web_search', false);
  assert.match(off.content, /disabled: \[ ?web_search ?\]/, '内置项的唯一可变项就是开关');
  assert.match(off.content, /# 联网检索，先命中/, '开关不该抹掉注释');
  assert.deepEqual(
    listEntries(off.content).map((entry) => entry.name),
    ['web_search', 'search_weather', 'my_sensor'],
    '关闭不是删除：位置与条目都要留着',
  );
  assert.equal(
    listEntries(off.content).find((entry) => entry.name === 'web_search').disabled,
    true,
  );

  const on = setToolEnabled(off.content, 'web_search', true);
  assert.doesNotMatch(on.content, /disabled: \[ ?web_search/, '重新打开要把它从 disabled 摘掉');
  assert.equal(
    listEntries(on.content).find((entry) => entry.name === 'web_search').disabled,
    false,
  );
});

test('开关：已经是目标状态时原样返回，不白计一次重载', () => {
  const already = setToolEnabled(kBaseYaml, 'web_search', true);
  assert.equal(already.content, kBaseYaml, '没变化就不该改写文件');

  const yaml = `${kBaseYaml}disabled: [search_weather]\n`;
  const alsoOff = setToolEnabled(yaml, 'search_weather', false);
  assert.equal(alsoOff.content, yaml);
});

test('开关：内置项开关后注册表里是关闭态而不是消失', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    writeFileSync(file, kBaseYaml, 'utf8');
    const store = makeStore(file);
    try {
      const editor = createToolsEditor(store);
      const result = editor.setEnabled('web_search', false);
      assert.equal(result.applied, true);

      assert.ok(
        !Root.getAgentTools().some((tool) => tool.name === 'web_search'),
        '关闭后不该再参与分发',
      );
      const state = Root.describeToolStates({}).find((item) => item.name === 'web_search');
      assert.ok(state, '页面要能看到这一行，否则没有重新打开的入口');
      assert.equal(state.available, false);
      assert.match(state.reason, /关闭/, '关闭态要说成「已关闭」，不能与缺凭据混为一谈');
    } finally {
      store.stopWatching();
    }
  });
});

test('接入 ToolsStore：改一条之后文件与生效清单都更新，别的工具照常工作', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    writeFileSync(file, kBaseYaml, 'utf8');
    const store = makeStore(file);
    try {
      const editor = createToolsEditor(store);

      const added = editor.add(kNewTool);
      assert.equal(added.applied, true);
      assert.equal(added.source, 'runtime');
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather', 'my_sensor', 'my_humidity'],
        '新增的那条要立刻参与分发',
      );
      assert.equal(readFileSync(file, 'utf8'), added.content, '落盘的就是返回的那份');

      const removed = editor.remove('my_sensor');
      assert.equal(removed.applied, true);
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather', 'my_humidity'],
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('接入 ToolsStore：校验失败时文件与生效清单都不变', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    writeFileSync(file, kBaseYaml, 'utf8');
    const store = makeStore(file);
    try {
      const editor = createToolsEditor(store);
      const before = store.describe().content;
      const beforeTools = Root.getAgentTools().map((tool) => tool.name);

      assert.throws(
        () => editor.add({ name: 'broken_tool' }),
        (error) => {
          assert.equal(error.status, 400);
          return true;
        },
      );

      assert.equal(readFileSync(file, 'utf8'), before, '校验失败不能碰文件');
      assert.equal(store.describe().content, before);
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        beforeTools,
        '正在工作的工具一个都不能少',
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('接入 ToolsStore：只读来源（TOOLS_FILE）下写入被拒在落盘那一步', () => {
  withTempDir((dir) => {
    const runtime = join(dir, 'runtime.yaml');
    const mounted = join(dir, 'mounted.yaml');
    writeFileSync(mounted, kBaseYaml, 'utf8');
    process.env.TOOLS_FILE = mounted;

    const store = new ToolsStore({ file: runtime });
    try {
      const editor = createToolsEditor(store);
      assert.throws(
        () => editor.add(kNewTool),
        (error) => {
          assert.equal(error.status, 409, '只读来源按冲突报，不是 400');
          assert.match(error.message, /TOOLS_FILE/);
          return true;
        },
      );
      assert.equal(readFileSync(mounted, 'utf8'), kBaseYaml, '挂载的那份改不了');
    } finally {
      store.stopWatching();
    }
  });
});
