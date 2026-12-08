import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { closeAllSettingsDbs } from '../packages/server/dist/settings/db.js';
import {
  createSecretResolver,
  maskSecret,
} from '../packages/server/dist/settings/secrets.js';

/**
 * 密钥解析链（tasks 1.2）。
 *
 * 盯的是**取值顺序**，因为这决定了故障时能不能救回来：
 *
 * - 环境变量压过库内值——库坏了、页面进不去时改环境变量重启就能恢复；
 * - 只有库内值时才用库里的；
 * - 两边都没有时是空串而不是 undefined（调用方一律当字符串用）；
 * - 掩码只留末四位，短值整份盖住。
 *
 * 另外覆盖两个失败姿态：库不可用时解析器仍然工作（只是没有库这一层），
 * 以及空串写入等同于删除（避免「未配置」出现两种表示）。
 */

/** 每个用例一套临时库 + 一份独立的环境变量视图（绝不碰 process.env） */
function withResolver(run, { env = {}, dirName = 'migpt-secrets-' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), dirName));
  const file = join(dir, 'settings.db');
  const resolver = createSecretResolver({ file, env: { ...env } });
  try {
    return run(resolver, file);
  } finally {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('环境变量压过库内值', () => {
  withResolver(
    (resolver) => {
      resolver.set('OPENAI_API_KEY', 'sk-from-store-0001');
      // 环境变量是逃生口，必须赢
      assert.equal(resolver.get('OPENAI_API_KEY'), 'sk-test');

      const status = resolver.describe('OPENAI_API_KEY');
      assert.equal(status.source, 'env');
      assert.equal(status.configured, true);
      // 同时告诉页面「库里也有一份」，否则用户会以为页面上的那次保存丢了
      assert.equal(status.inStore, true);
      // 掩码是环境变量那个值的末四位
      assert.equal(status.masked, maskSecret('sk-test'));
    },
    { env: { OPENAI_API_KEY: 'sk-test' } },
  );
});

test('只有库内值时用库里的值', () => {
  withResolver((resolver) => {
    resolver.set('EXA_API_KEY', 'exa-store-value-9999');
    assert.equal(resolver.get('EXA_API_KEY'), 'exa-store-value-9999');

    const status = resolver.describe('EXA_API_KEY');
    assert.equal(status.source, 'store');
    assert.equal(status.configured, true);
    assert.equal(status.inStore, true);
    assert.equal(status.masked, '••••9999');
  });
});

test('两边都没有时是空串，来源标 missing', () => {
  withResolver((resolver) => {
    assert.equal(resolver.get('AMAP_API_KEY'), '');
    assert.equal(resolver.has('AMAP_API_KEY'), false);

    const status = resolver.describe('AMAP_API_KEY');
    assert.deepEqual(status, {
      name: 'AMAP_API_KEY',
      configured: false,
      source: 'missing',
      inStore: false,
    });
  });
});

test('环境变量里只有空白视同未设置', () => {
  withResolver(
    (resolver) => {
      resolver.set('EXA_API_KEY', 'store-wins-1234');
      // 平台上误填一个空格不该把库里的值压没
      assert.equal(resolver.get('EXA_API_KEY'), 'store-wins-1234');
      assert.equal(resolver.describe('EXA_API_KEY').source, 'store');
    },
    { env: { EXA_API_KEY: '   ' } },
  );
});

test('写入后同一个解析器立刻读到新值', () => {
  withResolver((resolver) => {
    resolver.set('OPENAI_API_KEY', 'first-value-1111');
    assert.equal(resolver.get('OPENAI_API_KEY'), 'first-value-1111');

    resolver.set('OPENAI_API_KEY', 'second-value-2222');
    assert.equal(resolver.get('OPENAI_API_KEY'), 'second-value-2222');
    assert.equal(resolver.describe('OPENAI_API_KEY').masked, '••••2222');
  });
});

test('写入空串等同于删除，回落到环境变量或未配置', () => {
  withResolver((resolver) => {
    resolver.set('OPENAI_API_KEY', 'store-only-7777');
    resolver.set('OPENAI_API_KEY', '');
    assert.equal(resolver.get('OPENAI_API_KEY'), '');
    assert.equal(resolver.describe('OPENAI_API_KEY').inStore, false);
  });
});

test('remove 之后回落环境变量', () => {
  withResolver(
    (resolver) => {
      resolver.set('EXA_API_KEY', 'store-value-abcd');
      resolver.remove('EXA_API_KEY');
      assert.equal(resolver.get('EXA_API_KEY'), 'env-value-9999');
      assert.equal(resolver.describe('EXA_API_KEY').source, 'env');
    },
    { env: { EXA_API_KEY: 'env-value-9999' } },
  );
});

test('掩码只留末四位，短值整份盖住', () => {
  // 8 位及以上才留末四位：`sk-abc` 掩掉之后剩下的部分仍然能猜
  assert.equal(maskSecret('sk-1234567890'), '••••7890');
  assert.equal(maskSecret('12345678'), '••••5678');
  assert.equal(maskSecret('1234567'), '••••••');
  assert.equal(maskSecret('sk-abc'), '••••••');
  // 空值不产出掩码：页面据此区分「未配置」与「配了个空」
  assert.equal(maskSecret(''), '');
  // 首尾空白不该影响掩码
  assert.equal(maskSecret('  sk-abcdefgh  '), '••••efgh');
});

test('库不可用时解析器仍然工作，只认环境变量', () => {
  // 用一个文件当父目录：开库必然失败，解析器必须退化而不是抛错
  const dir = mkdtempSync(join(tmpdir(), 'migpt-secrets-broken-'));
  try {
    writeFileSync(join(dir, 'blocker'), 'x');
    const file = join(dir, 'blocker', 'settings.db');

    const resolver = createSecretResolver({ file, env: { OPENAI_API_KEY: 'env-only-1234' } });
    assert.equal(resolver.available, false);
    assert.equal(resolver.file, undefined);
    // 取值照旧
    assert.equal(resolver.get('OPENAI_API_KEY'), 'env-only-1234');
    assert.equal(resolver.describe('OPENAI_API_KEY').source, 'env');
    // 写入静默失败，但没有把值记进快照——否则会出现「页面显示成功、重启就没了」
    resolver.set('EXA_API_KEY', 'cannot-persist');
    assert.equal(resolver.get('EXA_API_KEY'), '');
  } finally {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同一路径的两个解析器写入后互不可见（快照各自持有）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-secrets-snap-'));
  const file = join(dir, 'settings.db');
  try {
    const a = createSecretResolver({ file, env: {} });
    const b = createSecretResolver({ file, env: {} });

    a.set('EXA_API_KEY', 'written-by-a-0001');
    assert.equal(a.get('EXA_API_KEY'), 'written-by-a-0001');
    // b 的快照是打开时读的：不做跨实例同步，页面刷新时重建解析器即可
    assert.equal(b.get('EXA_API_KEY'), '');
    // 但库里有值，重建解析器后就能读到
    const c = createSecretResolver({ file, env: {} });
    assert.equal(c.get('EXA_API_KEY'), 'written-by-a-0001');
  } finally {
    closeAllSettingsDbs();
    rmSync(dir, { recursive: true, force: true });
  }
});
