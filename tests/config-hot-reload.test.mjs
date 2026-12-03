import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ConfigStore,
  ensureSeeded,
  kRuntimeConfigFile,
  resolveConfigPath,
} from '../packages/server/dist/runtime.js';

/**
 * 运行期配置的热更新。
 *
 * 盯住的是几条「出错就很难查」的规则：
 *
 * 1. **坏文件永不生效** —— 写坏了继续用上一份好的配置，而不是整体退回默认值；
 * 2. **内容没变不重载** —— 编辑器的重复保存、kubelet 的重复事件不该重建日志与模型客户端；
 * 3. **写入立即生效** —— 落盘后当场重读，不等下一轮监听。
 *
 * 全部用例都在临时目录里跑，不碰 /etc/migpt 与 /data。
 */

const kTouchedEnv = ['CONFIG_FILE', 'LOCATION', 'AMAP_ENABLED', 'LOG_LEVEL'];

/**
 * 临时目录 + 干净的 CONFIG_FILE / LOCATION 等环境，用例结束即还原。
 *
 * 必须 `await run(dir)`：异步用例里直接 return 的话，finally 会在用例跑完
 * **之前**就删掉目录，后续读文件全是 ENOENT。
 */
async function withSandbox(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-runtime-'));
  const saved = new Map(kTouchedEnv.map((name) => [name, process.env[name]]));
  delete process.env.CONFIG_FILE;
  delete process.env.LOCATION;
  delete process.env.LOG_LEVEL;
  delete process.env.AMAP_ENABLED;
  try {
    return await run(dir);
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

const kSeedYaml = `profile:
  location: 合肥
log:
  level: info
`;

const kEditedYaml = `profile:
  location: 上海
log:
  level: debug
`;

test('选择配置文件：CONFIG_FILE 优先，其次持久卷，最后 ConfigMap 种子', () => {
  withSandbox((dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(seedFile, kSeedYaml, 'utf8');

    // 持久卷上那份还不存在 → 用种子
    assert.deepEqual(resolveConfigPath({ runtimeFile, seedFile, env: {} }), {
      path: seedFile,
      source: 'seed',
    });

    // 持久卷上有了 → 用运行期那份
    writeFileSync(runtimeFile, kEditedYaml, 'utf8');
    assert.deepEqual(resolveConfigPath({ runtimeFile, seedFile, env: {} }), {
      path: runtimeFile,
      source: 'runtime',
    });

    // 显式环境变量永远第一：它存在的意义就是「临时指到别处」
    assert.deepEqual(
      resolveConfigPath({ runtimeFile, seedFile, env: { CONFIG_FILE: '/tmp/explicit.yaml' } }),
      { path: '/tmp/explicit.yaml', source: 'env' },
    );
  });
});

test('种子只复制一次：已有运行期配置时绝不覆盖', () => {
  withSandbox((dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(seedFile, kSeedYaml, 'utf8');

    const first = ensureSeeded({ runtimeFile, seedFile, env: {} });
    assert.equal(first.seeded, true);
    assert.equal(readFileSync(runtimeFile, 'utf8'), kSeedYaml);

    // 用户改过之后重启：不能被种子盖回老样子
    writeFileSync(runtimeFile, kEditedYaml, 'utf8');
    const second = ensureSeeded({ runtimeFile, seedFile, env: {} });
    assert.equal(second.seeded, false);
    assert.equal(readFileSync(runtimeFile, 'utf8'), kEditedYaml);

    // 显式 CONFIG_FILE 时不动持久卷
    writeFileSync(seedFile, kSeedYaml, 'utf8');
    rmSync(runtimeFile, { force: true });
    const third = ensureSeeded({ runtimeFile, seedFile, env: { CONFIG_FILE: seedFile } });
    assert.equal(third.seeded, false);
  });
});

test('运行期文件上的配置优先于种子，并标记为可热更新', () => {
  withSandbox((dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(seedFile, kSeedYaml, 'utf8');
    writeFileSync(runtimeFile, kEditedYaml, 'utf8');

    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });
    assert.equal(store.source, 'runtime');
    assert.equal(store.hotReload, true);
    assert.equal(store.current.profile.location, '上海');
    assert.equal(store.current.log.level, 'debug');
    assert.equal(store.current.configFile.loaded, true);
  });
});

test('内容没变不重载：重复保存不会触发订阅者', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(runtimeFile, kSeedYaml, 'utf8');

    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });
    const seen = [];
    store.onReload((settings) => seen.push(settings.profile.location));

    // 文件一个字节都没动
    const same = await store.reload('watch');
    assert.equal(same.changed, false);
    assert.equal(same.applied, false);
    assert.deepEqual(seen, []);

    writeFileSync(runtimeFile, kEditedYaml, 'utf8');
    const changed = await store.reload('watch');
    assert.equal(changed.changed, true);
    assert.equal(changed.applied, true);
    assert.deepEqual(seen, ['上海']);
    assert.equal(store.describe().reloads, 1);
  });
});

test('坏文件永不生效：语法坏、根节点非映射都保留上一份好的配置', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(runtimeFile, kSeedYaml, 'utf8');

    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });
    const seen = [];
    store.onReload((settings) => seen.push(settings.profile.location));

    // YAML 语法坏
    writeFileSync(runtimeFile, 'profile:\n  location: 合肥\n   bad indent: x\n', 'utf8');
    const broken = await store.reload('watch');
    assert.equal(broken.changed, true);
    assert.equal(broken.applied, false, '语法坏的内容不能被采纳');
    assert.match(broken.error, /无法解析配置文件/);
    assert.equal(store.current.profile.location, '合肥', '仍然是上一份好的配置');
    assert.deepEqual(seen, [], '没有通知订阅者');
    assert.equal(store.describe().reloads, 0);

    // 根节点是数组而不是映射
    writeFileSync(runtimeFile, '- a\n- b\n', 'utf8');
    const wrongShape = await store.reload('watch');
    assert.equal(wrongShape.applied, false);
    assert.match(wrongShape.error, /根节点必须是 YAML 映射/);
    assert.equal(store.current.profile.location, '合肥');

    // 改回合法内容后能恢复
    writeFileSync(runtimeFile, kEditedYaml, 'utf8');
    const recovered = await store.reload('watch');
    assert.equal(recovered.applied, true);
    assert.equal(store.current.profile.location, '上海');
    assert.equal(store.describe().error, undefined, '恢复后不该再报错');
  });
});

test('写入接口：合法内容立即生效，坏内容当场拒绝且不改文件', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(runtimeFile, kSeedYaml, 'utf8');

    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });

    // 语法坏：抛 400，文件保持原样 —— 写进去只会让服务退回默认值
    await assert.rejects(
      () => store.write('profile:\n  location: 合肥\n   bad: x\n'),
      (error) => error.status === 400 && /YAML 解析失败/.test(error.message),
    );
    assert.equal(readFileSync(runtimeFile, 'utf8'), kSeedYaml);

    // 根节点非映射：同样拒绝
    await assert.rejects(
      () => store.write('- a\n'),
      (error) => error.status === 400 && /根节点必须是 YAML 映射/.test(error.message),
    );

    // 合法内容：写进文件并立即生效
    const result = await store.write(kEditedYaml, 'api');
    assert.equal(result.applied, true);
    assert.equal(store.current.profile.location, '上海');
    assert.equal(readFileSync(runtimeFile, 'utf8'), kEditedYaml);
    assert.equal(store.describe().lastReason, 'api');
  });
});

test('单项类型写错仍然写入：回落默认值并记进 invalid', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(runtimeFile, kSeedYaml, 'utf8');

    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });

    // log.level 不是允许的枚举值：按既有约定保留默认值，但要让用户看见
    const result = await store.write('log:\n  level: verbose\n');
    assert.equal(result.applied, true);
    assert.equal(store.current.log.level, 'info', '回落默认值');
    assert.equal(result.invalid.length, 1);
    assert.match(result.invalid[0], /log\.level/);
  });
});

test('重置：丢弃运行期改动，回到种子内容', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(seedFile, kSeedYaml, 'utf8');
    writeFileSync(runtimeFile, kEditedYaml, 'utf8');

    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });
    assert.equal(store.current.profile.location, '上海');

    const result = await store.reset();
    assert.equal(result.applied, true);
    assert.equal(store.current.profile.location, '合肥', '回到种子的地区');
    assert.equal(readFileSync(runtimeFile, 'utf8'), kSeedYaml);
  });
});

test('ConfigMap 种子来源不可写：拒绝而不是写进去再让人困惑', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'missing', 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(seedFile, kSeedYaml, 'utf8');

    // 持久卷上那份还不存在 → 当前是种子来源
    const store = new ConfigStore({ runtimeFile, seedFile, env: {} });
    assert.equal(store.source, 'seed');
    assert.equal(store.hotReload, false);

    await assert.rejects(
      () => store.write(kEditedYaml),
      (error) => error.status === 409 && /不支持写入/.test(error.message),
    );
    await assert.rejects(
      () => store.reset(),
      (error) => error.status === 409,
    );
    assert.equal(readFileSync(seedFile, 'utf8'), kSeedYaml, '种子文件不该被改动');
  });
});

test('CONFIG_FILE 来源可写但不可重置：绝不删用户自己的文件', async () => {
  withSandbox(async (dir) => {
    const runtimeFile = join(dir, 'app.yaml');
    const seedFile = join(dir, 'seed.yaml');
    writeFileSync(seedFile, kSeedYaml, 'utf8');
    writeFileSync(runtimeFile, kSeedYaml, 'utf8');

    const store = new ConfigStore({
      runtimeFile,
      seedFile,
      env: { CONFIG_FILE: runtimeFile },
    });
    assert.equal(store.source, 'env');
    assert.equal(store.hotReload, true, '显式指定的文件是可以热更新的');

    // 可以写：这份文件就是用户点名要读的
    const result = await store.write(kEditedYaml);
    assert.equal(result.applied, true);

    // 但不能重置：那是把用户自己的文件删掉换成种子
    await assert.rejects(
      () => store.reset(),
      (error) => error.status === 409 && /不归这里管/.test(error.message),
    );
    assert.equal(readFileSync(runtimeFile, 'utf8'), kEditedYaml, '文件必须还在');
  });
});

test('默认运行期路径就是持久卷 /data/app.yaml', () => {
  assert.equal(kRuntimeConfigFile, '/data/app.yaml');
});
