import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import { closeSettingsDb, openSettingsDb, settingsDbPathIn } from '../packages/server/dist/settings/db.js';
import { ToolsStore } from '../packages/server/dist/tools-store.js';

/**
 * 工具清单的存储（迁移到设置库之后）。
 *
 * 这一层的能力都是围绕**「改错了会怎样」**设计的，所以用例也盯这些面：
 *
 * - 清单住在设置库里；库里没有那一行就是「用内置清单」，不写副本；
 * - 坏清单既不写库也不生效，上一份可用清单继续服务——一次手滑写坏 YAML
 *   不该让所有工具从服务里消失；
 * - 只读来源（`TOOLS_FILE` 挂进来的文件）不假装能保存，直接冲突；
 * - 写完立即生效：`getAgentTools()` 的顺序就是新清单里的顺序，因为位置即优先级；
 * - 升级时把旧版 `/data/tools.yaml` 导入一次，用户改过的顺序与声明不丢。
 */

/** 一份最小可用清单：两个内置工具，顺序与内置那份不同 */
const kTwoTools = 'tools:\n  - web_search\n  - search_weather\n';

/** 临时目录 + 环境隔离；`TOOLS_FILE` 是唯一会干扰判定输入 */
function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-tools-'));
  const file = settingsDbPathIn(dir);
  const saved = process.env.TOOLS_FILE;
  delete process.env.TOOLS_FILE;
  try {
    return run({ dir, file });
  } finally {
    if (saved === undefined) delete process.env.TOOLS_FILE;
    else process.env.TOOLS_FILE = saved;
    // 生效中的清单是模块级状态：不清掉会让下一个用例看到上一个的顺序
    Root.resetToolRegistry();
    closeSettingsDb(file);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 造一个 store：库放在临时目录里，日志吞掉（用例只断言状态，不看日志） */
const makeStore = (file, options = {}) =>
  new ToolsStore({ db: openSettingsDb({ file }), ...options });

test('全新安装：库里没有清单时沿用内置，且不写副本', () => {
  withTempDir(({ file }) => {
    const store = makeStore(file);
    const described = store.describe();
    assert.equal(described.source, 'settings');
    assert.equal(described.hotReload, true, '设置库来源本来就是可改的');
    assert.equal(described.builtin, true, '没有覆盖 = 内置清单');
    assert.equal(described.content, Root.kRegistryYaml, '内容就是构建产物那份原文');
    assert.equal(described.loaded, true);
    assert.equal(described.error, undefined);
    assert.equal(described.lastReason, 'boot');

    // 「没有那一行」本身就是「用内置」：重启后仍然应该读到内置，而不是一份副本
    const again = makeStore(file).describe();
    assert.equal(again.builtin, true);
  });
});

test('库里已有的清单优先于内置', () => {
  withTempDir(({ file }) => {
    const db = openSettingsDb({ file });
    const store = new ToolsStore({ db });
    store.write(kTwoTools);

    const reopened = new ToolsStore({ db });
    const described = reopened.describe();
    assert.equal(described.builtin, false, '库里有覆盖');
    assert.equal(described.content, kTwoTools);
    assert.deepEqual(
      Root.getAgentTools().map((tool) => tool.name),
      ['web_search', 'search_weather'],
      '生效的清单就是库里那份',
    );
  });
});

test('坏清单：写入被拒、库与生效清单都不变', () => {
  withTempDir(({ file }) => {
    const db = openSettingsDb({ file });
    const store = new ToolsStore({ db });
    store.write(kTwoTools);

    const broken = 'tools:\n  - search_nowhere\n';
    assert.throws(
      () => store.write(broken),
      (error) => {
        assert.equal(error.status, 400, '校验失败按 400 报，不是 500');
        assert.match(error.message, /search_nowhere/, '消息要指出是哪个名字');
        return true;
      },
    );

    assert.deepEqual(
      Root.getAgentTools().map((tool) => tool.name),
      ['web_search', 'search_weather'],
      '生效的仍是上一份可用清单',
    );
    assert.equal(makeStore(file).describe().content, kTwoTools, '库里的内容没被改动');
  });
});

test('写入：生效顺序跟着新清单走，reloads 从 0 开始计', () => {
  withTempDir(({ file }) => {
    const store = makeStore(file);
    const before = store.describe();
    assert.equal(before.reloads, 0, '启动那次不算一次重载');

    const result = store.write(kTwoTools, 'api');
    assert.deepEqual(result, { changed: true, applied: true });
    assert.deepEqual(
      Root.getAgentTools().map((tool) => tool.name),
      ['web_search', 'search_weather'],
      '位置即优先级：顺序必须与清单一致',
    );

    const after = store.describe();
    assert.equal(after.reloads, 1);
    assert.equal(after.lastReason, 'api');
    assert.equal(after.content, kTwoTools, 'content 是当前清单原文，编辑抽屉要它');
    assert.equal(after.builtin, false);
  });
});

test('写入相同内容：报告 changed=false，不重复计一次重载', () => {
  withTempDir(({ file }) => {
    const store = makeStore(file);
    store.write(kTwoTools, 'api');
    const reloads = store.describe().reloads;

    assert.deepEqual(store.write(kTwoTools, 'api'), { changed: false, applied: true });
    assert.equal(store.describe().reloads, reloads, '内容没变不算重载');
  });
});

test('只读来源：TOOLS_FILE 指到别处时拒绝写入与重置', () => {
  withTempDir(({ dir, file }) => {
    const mounted = join(dir, 'mounted.yaml');
    writeFileSync(mounted, kTwoTools, 'utf8');
    process.env.TOOLS_FILE = mounted;

    const store = makeStore(file);
    assert.equal(store.source, 'env', 'TOOLS_FILE 优先于设置库');
    assert.equal(store.hotReload, false);

    for (const action of ['write', 'reset']) {
      assert.throws(
        () => (action === 'write' ? store.write(kTwoTools) : store.reset()),
        (error) => {
          assert.equal(error.status, 409, `${action} 应按冲突报，不是 500`);
          assert.match(error.message, /TOOLS_FILE/);
          return true;
        },
      );
    }

    assert.equal(readFileSync(mounted, 'utf8'), kTwoTools);
  });
});

test('重置：删掉库里的清单，回到内置版本', () => {
  withTempDir(({ file }) => {
    const store = makeStore(file);
    store.write('tools:\n  - web_search\n', 'api');
    assert.deepEqual(
      Root.getAgentTools().map((tool) => tool.name),
      ['web_search'],
    );

    const result = store.reset();
    assert.equal(result.applied, true);

    const described = store.describe();
    assert.equal(described.builtin, true, '重置后就是「库里没有覆盖」');
    assert.equal(described.content, Root.kRegistryYaml);
    assert.deepEqual(
      Root.getAgentTools().map((tool) => tool.name),
      Root.resetToolRegistry().map((tool) => tool.name),
      '重置后应与内置清单完全一致',
    );

    // 重启后仍是内置：那一行确实删掉了，而不是又写回去
    assert.equal(makeStore(file).describe().builtin, true);
  });
});

test('库不可用：写入报 503，而不是假装保存成功', () => {
  withTempDir(() => {
    const store = new ToolsStore({ db: undefined });
    assert.equal(store.describe().loaded, true, '仍然有内置清单可用');
    assert.throws(
      () => store.write(kTwoTools),
      (error) => {
        assert.equal(error.status, 503);
        assert.match(error.message, /设置库/);
        return true;
      },
    );
  });
});

test('来源解析：只认显式 file 或 TOOLS_FILE，不再有运行期文件默认值', () => {
  assert.equal(new ToolsStore({ db: undefined, env: {} }).source, 'settings');
  assert.equal(
    new ToolsStore({ db: undefined, env: { TOOLS_FILE: '/tmp/x.yaml' } }).source,
    'env',
  );
  assert.equal(
    new ToolsStore({ db: undefined, file: '/tmp/y.yaml', env: {} }).source,
    'env',
  );
});

test('升级：旧版 /data/tools.yaml 存在时导入库一次，文件保持原样', () => {
  withTempDir(({ dir, file }) => {
    const legacy = join(dir, 'legacy-tools.yaml');
    writeFileSync(legacy, kTwoTools, 'utf8');

    const store = makeStore(file, { legacyFile: legacy });
    const described = store.describe();
    assert.equal(described.source, 'legacy', '本次按导入的内容启动');
    assert.equal(described.builtin, false);
    assert.equal(described.migratedFrom, legacy, '页面要能说清已经从哪份文件迁移过');
    assert.equal(described.content, kTwoTools);
    assert.equal(readFileSync(legacy, 'utf8'), kTwoTools, '旧文件不改不删');
    assert.deepEqual(
      Root.getAgentTools().map((tool) => tool.name),
      ['web_search', 'search_weather'],
      '用户改过的顺序不能在升级时丢掉',
    );

    // 第二次启动读的是库，不再看旧文件；再改旧文件也不该生效
    writeFileSync(legacy, 'tools:\n  - web_search\n', 'utf8');
    const reopened = makeStore(file, { legacyFile: legacy }).describe();
    assert.equal(reopened.source, 'settings');
    assert.equal(reopened.migratedFrom, undefined, '迁移只做一次');
    assert.equal(reopened.content, kTwoTools, '以库里那份为准');
  });
});

test('升级：旧文件内容无效时不会导进库，按全新安装处理', () => {
  withTempDir(({ dir, file }) => {
    const legacy = join(dir, 'legacy-broken.yaml');
    writeFileSync(legacy, 'tools:\n  - search_nowhere\n', 'utf8');

    const store = makeStore(file, { legacyFile: legacy });
    const described = store.describe();
    assert.equal(described.builtin, true, '坏内容不进库');
    assert.equal(described.migratedFrom, undefined);

    // 重启后依然是内置：坏内容没有在第一次启动时被写进去
    const reopened = makeStore(file, { legacyFile: legacy }).describe();
    assert.equal(reopened.builtin, true);
    assert.equal(reopened.loaded, true);
  });
});
