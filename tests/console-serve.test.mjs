import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handleConsole } from '../packages/server/dist/console.js';

/**
 * `/console` 静态托管。
 *
 * 这段代码把文件系统暴露给了 HTTP，所以测试的重点不是「正常文件能读到」，
 * 而是**越界必须读不到**：`/console/assets/` 是公开路径，任何一点路径处理疏忽
 * 都会变成读任意文件。三条边界各自有真实攻击面：
 *
 * 1. `../` 穿越——包括 URL 编码过的 `%2e%2e%2f`（URL 解析不会替你解开）；
 * 2. 白名单之外的扩展名——目录里若出现 `.pem`/`.env`，不能顺手按猜测的类型发出去；
 * 3. 产物缺失——本地没跑前端构建时，要给人能照着做的说明，而不是 500 或空白页。
 */

/** 造一个只够被测代码使用的响应对象，并记录实际写出的内容 */
function fakeRes() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    headersSent: false,
    writeHead(status, headers = {}) {
      state.status = status;
      state.headers = headers;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

function fakeReq(method = 'GET') {
  return { method, headers: {} };
}

/**
 * 造一个最小产物目录：index.html + assets/console.js，另放一个不该被发出去的文件。
 */
function makeDist() {
  const dir = mkdtempSync(join(tmpdir(), 'console-dist-'));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>console</title>');
  writeFileSync(join(dir, 'assets', 'console.js'), 'console.log(1)');
  writeFileSync(join(dir, 'assets', 'console.css'), 'body{}');
  // 白名单之外的类型：托管逻辑必须拒绝，即使文件真的存在
  writeFileSync(join(dir, 'assets', 'secret.pem'), 'PRIVATE KEY');
  return dir;
}

/** handleConsole 是异步写响应的（内部 void serveFile），等一轮事件循环再断言 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('未命中 /console 前缀时不接管', () => {
  const res = fakeRes();
  assert.equal(handleConsole(fakeReq(), res, '/health'), false);
  assert.equal(handleConsole(fakeReq(), res, '/consolex'), false);
  // 未接管就不该写任何响应，否则既有路由会写第二次
  assert.equal(res.state.status, 0);
});

test('/console 与 /console/ 返回 index.html', async () => {
  const dist = makeDist();
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    for (const path of ['/console', '/console/']) {
      const res = fakeRes();
      assert.equal(handleConsole(fakeReq(), res, path), true);
      await settle();
      assert.equal(res.state.status, 200, `${path} 应为 200`);
      assert.match(res.state.headers['Content-Type'], /text\/html/);
      assert.match(res.state.body, /console/);
    }
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});

test('SPA 兜底：任意子路径都回 index.html，不是 404', async () => {
  const dist = makeDist();
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    const res = fakeRes();
    assert.equal(handleConsole(fakeReq(), res, '/console/debug'), true);
    await settle();
    assert.equal(res.state.status, 200);
    assert.match(res.state.body, /console/);
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});

test('assets：按扩展名给 Content-Type', async () => {
  const dist = makeDist();
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    const cases = [
      ['/console/assets/console.js', /javascript/],
      ['/console/assets/console.css', /text\/css/],
    ];
    for (const [path, expected] of cases) {
      const res = fakeRes();
      handleConsole(fakeReq(), res, path);
      await settle();
      assert.equal(res.state.status, 200, `${path} 应为 200`);
      assert.match(res.state.headers['Content-Type'], expected);
    }
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});

test('路径穿越：../ 与 URL 编码的 %2e%2e%2f 都必须 404', async () => {
  const dist = makeDist();
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    const attacks = [
      '/console/assets/../../etc/passwd',
      '/console/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/console/assets/..%2f..%2fetc%2fpasswd',
      // 空字节试图截断路径
      '/console/assets/console.js%00.png',
      // 非法百分号编码
      '/console/assets/%zz',
    ];

    for (const path of attacks) {
      const res = fakeRes();
      handleConsole(fakeReq(), res, path);
      await settle();
      assert.equal(res.state.status, 404, `${path} 必须 404，实际 ${res.state.status}`);
      assert.doesNotMatch(res.state.body, /root:/, `${path} 泄露了系统文件`);
    }
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});

test('白名单外的扩展名：文件存在也不发', async () => {
  const dist = makeDist();
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    const res = fakeRes();
    handleConsole(fakeReq(), res, '/console/assets/secret.pem');
    await settle();
    assert.equal(res.state.status, 404);
    assert.doesNotMatch(res.state.body, /PRIVATE KEY/);
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});

test('产物缺失：返回可照做的说明页，不是 500', async () => {
  const previous = process.env.CONSOLE_DIST;
  // 指向一个不存在的目录，模拟「前端还没 build」
  process.env.CONSOLE_DIST = join(tmpdir(), `console-missing-${Date.now()}`);
  try {
    const res = fakeRes();
    handleConsole(fakeReq(), res, '/console');
    await settle();
    // 404 而不是 500：这不是服务端故障，是产物没构建
    assert.equal(res.state.status, 404);
    assert.match(res.state.headers['Content-Type'], /text\/html/);
    assert.match(res.state.body, /控制台尚未构建/);
    assert.match(res.state.body, /pnpm --filter @mi-gpt\/console build/);
    assert.match(res.state.body, /CONSOLE_DIST/);
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});

test('非 GET/HEAD 方法直接拒绝', async () => {
  const res = fakeRes();
  assert.equal(handleConsole(fakeReq('POST'), res, '/console'), true);
  assert.equal(res.state.status, 405);
});

test('HEAD 不返回响应体', async () => {
  const dist = makeDist();
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    const res = fakeRes();
    handleConsole(fakeReq('HEAD'), res, '/console/assets/console.js');
    await settle();
    assert.equal(res.state.status, 200);
    assert.equal(res.state.body, '');
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
});
