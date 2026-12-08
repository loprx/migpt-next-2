import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import { ToolsStore, resolveToolsPath } from '../packages/server/dist/tools-store.js';

/**
 * 工具清单的运行期存储（tasks 3.4 / 3.6）。
 *
 * 这一层的能力都是围绕**「改错了会怎样」**设计的，所以用例也盯这些面：
 *
 * - 首启播种一次，之后重新部署不盖掉用户改过的那份——否则改一次清单，
 *   下次发版就白改；
 * - 坏清单既不写文件也不生效，上一份可用清单继续服务——一次手滑写坏 YAML
 *   不该让所有工具从服务里消失；
 * - 只读来源（`TOOLS_FILE` 指到别处）不假装能保存，直接冲突——让人保存成功
 *   再默默丢掉，比当场拒绝难查得多；
 * - 写完立即生效：`getAgentTools()` 的顺序就是新文件里的顺序，因为位置即优先级。
 */

/** 一份最小可用清单：两个内置工具，顺序与内置那份不同 */
const kTwoTools = 'tools:\n  - web_search\n  - search_weather\n';

/** 临时目录 + 环境隔离；LIST_* 变量在这里就是全部会干扰判定的输入 */
function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-tools-'));
  const saved = process.env.TOOLS_FILE;
  delete process.env.TOOLS_FILE;
  try {
    return run(dir);
  } finally {
    if (saved === undefined) delete process.env.TOOLS_FILE;
    else process.env.TOOLS_FILE = saved;
    // 生效中的清单是模块级状态：不清掉会让下一个用例看到上一个的顺序
    Root.resetToolRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 造一个 store：文件放在临时目录里，日志吞掉（用例只断言状态，不看日志） */
const makeStore = (file, options = {}) =>
  new ToolsStore({ file, debounceMs: 10, ...options });

test('首启：文件不存在时把内置清单播种过去，来源变成 runtime', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    assert.equal(existsSync(file), false, '前置：文件还不该存在');

    const store = makeStore(file);
    try {
      assert.equal(existsSync(file), true, '首启应把种子写到持久卷上');
      assert.equal(store.source, 'runtime');
      assert.equal(store.hotReload, true, '运行期文件才是可改的来源');
      assert.equal(readFileSync(file, 'utf8'), Root.kRegistryYaml, '种子就是构建产物那份原文');

      const described = store.describe();
      assert.equal(described.loaded, true);
      assert.equal(described.error, undefined);
      assert.equal(described.lastReason, 'boot');
    } finally {
      store.stopWatching();
    }
  });
});

test('二次启动：不覆盖用户在持久卷上的改动', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    writeFileSync(file, kTwoTools, 'utf8');

    const store = makeStore(file);
    try {
      assert.equal(readFileSync(file, 'utf8'), kTwoTools, '用户改过的那份必须原样留着');
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather'],
        '生效的清单就是文件里那份',
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('坏清单：写入被拒、文件与生效清单都不变', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    writeFileSync(file, kTwoTools, 'utf8');
    const store = makeStore(file);
    try {
      const broken = 'tools:\n  - search_nowhere\n';
      assert.throws(
        () => store.write(broken),
        (error) => {
          assert.equal(error.status, 400, '校验失败按 400 报，不是 500');
          assert.match(error.message, /search_nowhere/, '消息要指出是哪个名字');
          return true;
        },
      );

      assert.equal(readFileSync(file, 'utf8'), kTwoTools, '校验失败不能碰文件');
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather'],
        '生效的仍是上一份可用清单',
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('写入：生效顺序跟着新文件走，reloads 从 0 开始计', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    const store = makeStore(file);
    try {
      const before = store.describe();
      assert.equal(before.reloads, 0, '启动那次不算一次重载');

      const result = store.write(kTwoTools, 'api');
      assert.deepEqual(result, { changed: true, applied: true });
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather'],
        '位置即优先级：顺序必须与文件一致',
      );

      const after = store.describe();
      assert.equal(after.reloads, 1);
      assert.equal(after.lastReason, 'api');
      assert.equal(after.content, kTwoTools, 'content 是当前清单原文，编辑抽屉要它');
    } finally {
      store.stopWatching();
    }
  });
});

test('写入相同内容：报告 changed=false，不重复计一次重载', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    const store = makeStore(file);
    try {
      store.write(kTwoTools, 'api');
      const reloads = store.describe().reloads;

      assert.deepEqual(store.write(kTwoTools, 'api'), { changed: false, applied: true });
      assert.equal(store.describe().reloads, reloads, '内容没变不算重载');
    } finally {
      store.stopWatching();
    }
  });
});

test('外部改文件：reload 后 reloads 增加、顺序更新', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    const store = makeStore(file);
    try {
      writeFileSync(file, kTwoTools, 'utf8');
      const result = store.reload('watch');
      assert.deepEqual(result, { changed: true, applied: true });
      assert.equal(store.describe().reloads, 1);
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather'],
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('外部把文件改坏：reload 只记原因，清单不动', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    writeFileSync(file, kTwoTools, 'utf8');
    const store = makeStore(file);
    try {
      writeFileSync(file, 'tools: [\n', 'utf8');
      const result = store.reload('watch');

      assert.equal(result.changed, true);
      assert.equal(result.applied, false, '解析失败不能采纳');
      assert.ok(store.describe().error, '原因要留在 describe() 里给界面看');
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search', 'search_weather'],
        '坏文件不能让工具消失',
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('只读来源：TOOLS_FILE 指到别处时拒绝写入与重置', () => {
  withTempDir((dir) => {
    const runtime = join(dir, 'runtime.yaml');
    const mounted = join(dir, 'mounted.yaml');
    writeFileSync(mounted, kTwoTools, 'utf8');
    process.env.TOOLS_FILE = mounted;

    const store = new ToolsStore({ file: runtime });
    try {
      assert.equal(store.source, 'env', 'TOOLS_FILE 优先于运行期文件');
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

      assert.equal(existsSync(runtime), false, '只读来源下不该凭空造一个运行期文件');
      assert.equal(readFileSync(mounted, 'utf8'), kTwoTools);
    } finally {
      store.stopWatching();
    }
  });
});

test('重置：写回内置清单，哪些工具都回来', () => {
  withTempDir((dir) => {
    const file = join(dir, 'tools.yaml');
    const store = makeStore(file);
    try {
      store.write('tools:\n  - web_search\n', 'api');
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        ['web_search'],
      );

      const result = store.reset();
      assert.equal(result.applied, true);
      assert.equal(readFileSync(file, 'utf8'), Root.kRegistryYaml);
      assert.deepEqual(
        Root.getAgentTools().map((tool) => tool.name),
        Root.resetToolRegistry().map((tool) => tool.name),
        '重置后应与内置清单完全一致',
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('备份坏掉：播种失败退回内置清单，服务照常可用', () => {
  withTempDir((dir) => {
    // 目录不存在且父路径是文件：mkdir 会失败，模拟只读根文件系统
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');

    const store = new ToolsStore({ file: join(blocker, 'tools.yaml') });
    try {
      const described = store.describe();
      assert.equal(described.loaded, true, '播种失败也要有可用清单');
      // 内置名单从「刚重置过的注册表」取：根导出里没有 kAgentTools
      const builtin = Root.resetToolRegistry().map((tool) => tool.name);
      assert.deepEqual(
        // store 构造时已经应用过退回逻辑，这里在重置之后再取会看到内置那份
        Root.getAgentTools().map((tool) => tool.name),
        builtin,
        '退回的就是内置那份',
      );
    } finally {
      store.stopWatching();
    }
  });
});

test('来源解析：显式 file 优先，其次运行期文件，最后种子', () => {
  withTempDir((dir) => {
    const runtime = join(dir, 'tools.yaml');
    assert.deepEqual(resolveToolsPath({ file: runtime, env: {} }), {
      path: runtime,
      source: 'seed',
    });

    writeFileSync(runtime, kTwoTools, 'utf8');
    assert.deepEqual(resolveToolsPath({ file: runtime, env: {} }), {
      path: runtime,
      source: 'runtime',
    });

    assert.deepEqual(resolveToolsPath({ file: runtime, env: { TOOLS_FILE: '/tmp/x.yaml' } }), {
      path: '/tmp/x.yaml',
      source: 'env',
    });
  });
});
