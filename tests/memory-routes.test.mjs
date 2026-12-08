import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadAppSettings } from '../packages/server/dist/config.js';
import { closeAllMemoryDbs } from '../packages/server/dist/memory/db.js';
import { releaseAllMemoryPorts } from '../packages/server/dist/memory/port.js';
import { handleMemory } from '../packages/server/dist/memory/routes.js';

/**
 * `/memory/*` 接口（tasks 2.8）。
 *
 * 这组接口能读到并删除用户的长期记忆（家住哪、家里谁叫什么），所以测的不是「能
 * 返回数据」，而是几条**容易被做错的边界**：
 *
 * - 关掉记忆时必须明确说「关了」，而不是返回一份空统计——后者看起来像「从没聊过」，
 *   排查时会让人去翻库文件、查作用域，其实只是开关关了；
 * - 删除事实必须值匹配 + 写负样本，否则「删了又出现」；
 * - 清除后要能立刻看到「真的空了」，不用再查一次。
 */

const kLog = { info: () => {}, warn: () => {} };

function withTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-routes-'));
  const saved = {
    dir: process.env.MEMORY_DIR,
    enabled: process.env.MEMORY_ENABLED,
    did: process.env.MI_DID,
  };
  process.env.MEMORY_DIR = dir;
  process.env.MEMORY_ENABLED = '1';
  process.env.MI_DID = 'did-routes';
  try {
    return run(dir);
  } finally {
    for (const [name, value] of [
      ['MEMORY_DIR', saved.dir],
      ['MEMORY_ENABLED', saved.enabled],
      ['MI_DID', saved.did],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    releaseAllMemoryPorts();
    closeAllMemoryDbs();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 造一个只够被测代码使用的响应对象，记录实际写出的状态与正文 */
function fakeRes() {
  const state = { status: 0, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status) {
      state.status = status;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

/** 造一个可读的请求对象：`body` 会作为请求体在下一轮事件循环里发出 */
function fakeReq(method, body) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = {};
  if (body !== undefined) {
    setImmediate(() => {
      req.emit('data', Buffer.from(body));
      req.emit('end');
    });
  }
  return req;
}

/** 调一次接口，返回 {handled, status, body} */
async function call(settings, method, target) {
  const url = new URL(target, 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const res = fakeRes();
  const handled = handleMemory(
    fakeReq(method, method === 'POST' ? '{}' : undefined),
    res,
    url,
    path,
    settings,
    kLog,
  );
  // POST /memory/clear 是异步写响应的，等一轮事件循环
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { handled, status: res.state.status, body: res.state.body ? JSON.parse(res.state.body) : undefined };
}

/** 往这个目录的记忆端口里放一点数据（走端口，保证与接口共用同一个实例） */
async function seedFacts(settings) {
  const { createMemoryPortForSettings } = await import('../packages/server/dist/config.js');
  const port = createMemoryPortForSettings(settings, kLog);
  assert.ok(port, '造数据要能拿到记忆端口');
  port.factStore.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.9, at: Date.now() });
  port.factStore.upsert({ key: 'user.preference.drink', value: '美式', confidence: 0.8, at: Date.now() });
  return port;
}

test('未命中 /memory 前缀时不接管（既有路由继续走）', () => {
  withTempDir(() => {
    const settings = loadAppSettings();
    const res = fakeRes();
    assert.equal(handleMemory(fakeReq('GET'), res, new URL('http://x/health'), '/health', settings, kLog), false);
  });
});

test('记忆关闭时明确回答「关了」，而不是一份空统计', () => {
  withTempDir(() => {
    process.env.MEMORY_ENABLED = '0';
    const settings = loadAppSettings();
    const res = fakeRes();
    const handled = handleMemory(
      fakeReq('GET'),
      res,
      new URL('http://x/memory/stats'),
      '/memory/stats',
      settings,
      kLog,
    );
    assert.equal(handled, true);
    const body = JSON.parse(res.state.body);
    assert.equal(body.disabled, true);
    assert.match(body.reason, /MEMORY_ENABLED=0/);
    // 空统计看起来像「从没聊过」，这两种状态必须能分辨
    assert.equal(body.turns, undefined);
  });
});

test('GET /memory/stats：返回各层条数与内存目录', async () => {
  await withTempDir(async (dir) => {
    const settings = loadAppSettings();
    await seedFacts(settings);

    const { status, body } = await call(settings, 'GET', '/memory/stats');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.facts, 2);
    assert.equal(body.dir, dir);
    // 蒸馏默认关闭：这里要能看出「没开」，而不是只看 usedToday=0
    assert.equal(body.distill.enabled, false);
    // 「重启后接回多久」是可热改的设置，页面按它写说明，不能自己写死一个 10 分钟
    assert.equal(body.ttlSeconds, settings.memory.ttlSeconds);
  });
});

test('GET /memory/facts：列出事实与负样本', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    await seedFacts(settings);

    const { status, body } = await call(settings, 'GET', '/memory/facts');
    assert.equal(status, 200);
    assert.equal(body.count, 2);
    const keys = body.facts.map((fact) => fact.key).sort();
    assert.deepEqual(keys, ['pet.cat.name', 'user.preference.drink']);
    // 置信度要能看到：低置信的事实落库但不注入，排障时就看这个
    assert.equal(body.facts.find((fact) => fact.key === 'pet.cat.name').confidence, 0.9);
    assert.deepEqual(body.negatives, []);
  });
});

test('DELETE /memory/facts：删掉并写负样本，挡住下一次蒸馏', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    const port = await seedFacts(settings);

    const { status, body } = await call(
      settings,
      'DELETE',
      '/memory/facts?key=pet.cat.name&value=%E7%90%83%E7%90%83',
    );
    assert.equal(status, 200);
    assert.equal(body.removed.value, '球球');
    assert.equal(body.facts, 1);

    // 负样本要写进去：只删不挡，下一次蒸馏会把同一个值再抽回来
    assert.equal(port.factStore.isNegated('pet.cat.name', '球球'), true);
    assert.equal(
      port.factStore.upsert({ key: 'pet.cat.name', value: '球球', confidence: 0.9, at: 1 }),
      'rejected',
    );
  });
});

test('DELETE /memory/facts：值对不上时不删（否定的可能是别的值）', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    await seedFacts(settings);

    const { status, body } = await call(
      settings,
      'DELETE',
      '/memory/facts?key=pet.cat.name&value=%E5%9C%86%E5%9C%86',
    );
    assert.equal(status, 409);
    assert.equal(body.ok, false);

    const after = await call(settings, 'GET', '/memory/facts');
    assert.equal(after.body.count, 2, '删错了会让它忘掉正确的事');
  });
});

test('DELETE /memory/facts：缺 key 返回 400，键不存在返回 404', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    await seedFacts(settings);

    const missing = await call(settings, 'DELETE', '/memory/facts');
    assert.equal(missing.status, 400);

    const unknown = await call(settings, 'DELETE', '/memory/facts?key=nope');
    assert.equal(unknown.status, 404);
  });
});

test('POST /memory/clear：清完立刻能确认「真的空了」', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    await seedFacts(settings);

    const { status, body } = await call(settings, 'POST', '/memory/clear');
    assert.equal(status, 200);
    assert.equal(body.keepTurns, false);
    // 清除后的实况直接带回来：调用方不必再查一次才知道生效没有
    assert.equal(body.facts, 0);
    assert.equal(body.episodes, 0);

    const after = await call(settings, 'GET', '/memory/stats');
    assert.equal(after.body.facts, 0);
  });
});

test('GET /memory/fragment：看当前会注入什么', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    await seedFacts(settings);

    const { status, body } = await call(
      settings,
      'GET',
      `/memory/fragment?q=${encodeURIComponent('我家猫叫什么')}`,
    );
    assert.equal(status, 200);
    assert.match(body.fragment, /球球/, '记下的事实要能在预览里看到');
    assert.equal(body.chars, body.fragment.length);

    const missing = await call(settings, 'GET', '/memory/fragment');
    assert.equal(missing.status, 400, '缺 q 时要明说，不能静默返回空片段');
  });
});

test('未知子路径：列出可用接口，而不是一句「未知路径」', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    const { status, body } = await call(settings, 'GET', '/memory/nope');
    assert.equal(status, 404);
    assert.ok(Array.isArray(body.endpoints));
    assert.ok(body.endpoints.some((line) => line.includes('/memory/stats')));
  });
});

test('方法不对：405 而不是 404（路径对、方法错要能分辨）', async () => {
  await withTempDir(async () => {
    const settings = loadAppSettings();
    assert.equal((await call(settings, 'POST', '/memory/stats')).status, 405);
    assert.equal((await call(settings, 'GET', '/memory/clear')).status, 405);
  });
});
