import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handleConsole, renderPage } from '../packages/server/dist/console.js';

/**
 * 页面托管（挂在 `BASE_PATH` 上，默认 `/`）。
 *
 * 这段代码把文件系统暴露给了 HTTP，所以测试的重点不是「正常文件能读到」，
 * 而是**越界必须读不到**：`<前缀>/assets/` 是公开路径，任何一点路径处理疏忽
 * 都会变成读任意文件。三条边界各自有真实攻击面：
 *
 * 1. `../` 穿越——包括 URL 编码过的 `%2e%2e%2f`（URL 解析不会替你解开）；
 * 2. 白名单之外的扩展名——目录里若出现 `.pem`/`.env`，不能顺手按猜测的类型发出去；
 * 3. 产物缺失——本地没跑前端构建时，要给人能照着做的说明，而不是 500 或空白页。
 *
 * 另外两件与本次改动直接相关：前缀必须来自参数（不是常量），页面里的
 * `%BASE_PREFIX%` 必须换成实际前缀。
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
 * 造一个最小产物目录：index.html（带基路径占位符）+ assets/console.js，
 * 另放一个不该被发出去的文件。
 */
function makeDist() {
  const dir = mkdtempSync(join(tmpdir(), 'console-dist-'));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><title>console</title>'
      + '<link rel="icon" type="image/svg+xml" href="%BASE_PREFIX%/assets/favicon.svg">'
      + '<link href="%BASE_PREFIX%/assets/console.css">',
  );
  writeFileSync(join(dir, 'assets', 'console.js'), 'console.log(1)');
  writeFileSync(join(dir, 'assets', 'console.css'), 'body{}');
  // 标签页图标：放在 assets/ 下（服务端只托管这里），页面用带前缀的绝对路径引用
  writeFileSync(join(dir, 'assets', 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  // 白名单之外的类型：托管逻辑必须拒绝，即使文件真的存在
  writeFileSync(join(dir, 'assets', 'secret.pem'), 'PRIVATE KEY');
  return dir;
}

/** handleConsole 是异步写响应的（内部 void serveFile），等一轮事件循环再断言 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** 在指定产物目录下跑一段断言，结束后恢复 CONSOLE_DIST */
async function withDist(dist, fn) {
  const previous = process.env.CONSOLE_DIST;
  process.env.CONSOLE_DIST = dist;
  try {
    await fn();
  } finally {
    process.env.CONSOLE_DIST = previous;
  }
}

test('前缀之外不接管：挂在 /migpt 时不认根路径，也不认相似前缀', () => {
  for (const path of ['/', '/consolex', '/migptx', '/other/migpt']) {
    const res = fakeRes();
    assert.equal(handleConsole(fakeReq(), res, path, '/migpt'), false, path);
    // 未接管就不该写任何响应，否则既有路由会写第二次
    assert.equal(res.state.status, 0, path);
  }
});

test('页面前缀与 /assets：挂在根上时是 / 与 /assets/...', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    for (const path of ['/', '/debug']) {
      const res = fakeRes();
      assert.equal(handleConsole(fakeReq(), res, path), true);
      await settle();
      assert.equal(res.state.status, 200, `${path} 应为 200`);
      assert.match(res.state.headers['Content-Type'], /text\/html/);
      assert.match(res.state.body, /console/);
    }
  });
});

test('页面前缀与 /assets：挂在 /migpt 时是 /migpt 与 /migpt/assets/...', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    for (const path of ['/migpt', '/migpt/debug', '/migpt/deep/route']) {
      const res = fakeRes();
      assert.equal(handleConsole(fakeReq(), res, path, '/migpt'), true, path);
      await settle();
      assert.equal(res.state.status, 200, `${path} 应为 200`);
      assert.match(res.state.body, /console/);
    }

    const res = fakeRes();
    assert.equal(handleConsole(fakeReq(), res, '/migpt/assets/console.js', '/migpt'), true);
    await settle();
    assert.equal(res.state.status, 200);
    assert.match(res.state.headers['Content-Type'], /javascript/);
  });
});

test('基路径注入：页面里的 %BASE_PREFIX% 换成实际前缀，挂在根上时换成空串', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const root = fakeRes();
    handleConsole(fakeReq(), root, '/', '/');
    await settle();
    // 挂在根上必须是 `/assets/..`，不能是 `//assets/..`（那会被当成协议相对地址）
    assert.match(root.state.body, /href="\/assets\/console\.css"/);
    assert.doesNotMatch(root.state.body, /%BASE_PREFIX%/);

    const sub = fakeRes();
    handleConsole(fakeReq(), sub, '/migpt', '/migpt');
    await settle();
    assert.match(sub.state.body, /href="\/migpt\/assets\/console\.css"/);
    assert.doesNotMatch(sub.state.body, /%BASE_PREFIX%/);
  });
});

test('renderPage：所有占位符都替换，重复调用结果稳定', () => {
  assert.equal(renderPage('<a href="%BASE_PREFIX%/x">', '/'), '<a href="/x">');
  assert.equal(renderPage('<a href="%BASE_PREFIX%/x">', '/migpt'), '<a href="/migpt/x">');
  assert.equal(
    renderPage('%BASE_PREFIX%/a %BASE_PREFIX%/b', '/migpt'),
    '/migpt/a /migpt/b',
    '多个占位符要全部替换',
  );
});

test('assets：按扩展名给 Content-Type', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const cases = [
      ['/assets/console.js', /javascript/],
      ['/assets/console.css', /text\/css/],
    ];
    for (const [path, expected] of cases) {
      const res = fakeRes();
      handleConsole(fakeReq(), res, path);
      await settle();
      assert.equal(res.state.status, 200, `${path} 应为 200`);
      assert.match(res.state.headers['Content-Type'], expected);
    }
  });
});

test('标签页图标：挂在根上时是 /assets/favicon.svg，且按 svg 类型返回', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const page = fakeRes();
    handleConsole(fakeReq(), page, '/', '/');
    await settle();
    // 写死 `/assets/...` 而不是相对路径：页面在 /debug 刷新时相对路径会少一层前缀
    assert.match(page.state.body, /<link rel="icon"[^>]*href="\/assets\/favicon\.svg"/);
    assert.match(page.state.body, /type="image\/svg\+xml"/);

    const icon = fakeRes();
    handleConsole(fakeReq(), icon, '/assets/favicon.svg', '/');
    await settle();
    assert.equal(icon.state.status, 200);
    assert.match(icon.state.headers['Content-Type'], /image\/svg\+xml/);
  });
});

test('标签页图标：挂在 /migpt 下时引用同样带前缀', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const page = fakeRes();
    handleConsole(fakeReq(), page, '/migpt', '/migpt');
    await settle();
    assert.match(page.state.body, /href="\/migpt\/assets\/favicon\.svg"/);
    // 前缀替换不能漏：残留占位符会让浏览器去请求一个叫 %BASE_PREFIX% 的目录
    assert.doesNotMatch(page.state.body, /%BASE_PREFIX%/);

    const icon = fakeRes();
    handleConsole(fakeReq(), icon, '/migpt/assets/favicon.svg', '/migpt');
    await settle();
    assert.equal(icon.state.status, 200);
  });
});

test('路径穿越：../ 与 URL 编码的 %2e%2e%2f 都必须 404', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const attacks = [
      '/assets/../../etc/passwd',
      '/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      '/assets/..%2f..%2fetc%2fpasswd',
      // 空字节试图截断路径
      '/assets/console.js%00.png',
      // 非法百分号编码
      '/assets/%zz',
    ];

    for (const path of attacks) {
      const res = fakeRes();
      handleConsole(fakeReq(), res, path);
      await settle();
      assert.equal(res.state.status, 404, `${path} 必须 404，实际 ${res.state.status}`);
      assert.doesNotMatch(res.state.body, /root:/, `${path} 泄露了系统文件`);
    }
  });
});

test('路径穿越：挂在子路径下同样拦得住', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const res = fakeRes();
    handleConsole(fakeReq(), res, '/migpt/assets/../../etc/passwd', '/migpt');
    await settle();
    assert.equal(res.state.status, 404);
    assert.doesNotMatch(res.state.body, /root:/);
  });
});

test('白名单外的扩展名：文件存在也不发', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const res = fakeRes();
    handleConsole(fakeReq(), res, '/assets/secret.pem');
    await settle();
    assert.equal(res.state.status, 404);
    assert.doesNotMatch(res.state.body, /PRIVATE KEY/);
  });
});

test('产物缺失：返回可照做的说明页，不是 500', async () => {
  // 指向一个不存在的目录，模拟「前端还没 build」
  await withDist(join(tmpdir(), `console-missing-${Date.now()}`), async () => {
    const res = fakeRes();
    handleConsole(fakeReq(), res, '/');
    await settle();
    // 404 而不是 500：这不是服务端故障，是产物没构建
    assert.equal(res.state.status, 404);
    assert.match(res.state.headers['Content-Type'], /text\/html/);
    assert.match(res.state.body, /控制台尚未构建/);
    assert.match(res.state.body, /pnpm --filter @mi-gpt\/console build/);
    assert.match(res.state.body, /CONSOLE_DIST/);
    // 说明页要报出真实挂载点，否则用户不知道去哪儿找这份页面
    assert.match(res.state.body, /BASE_PATH/);
  });
});

test('非 GET/HEAD 方法直接拒绝', () => {
  const res = fakeRes();
  assert.equal(handleConsole(fakeReq('POST'), res, '/'), true);
  assert.equal(res.state.status, 405);
});

test('HEAD 不返回响应体', async () => {
  const dist = makeDist();
  await withDist(dist, async () => {
    const res = fakeRes();
    handleConsole(fakeReq('HEAD'), res, '/assets/console.js');
    await settle();
    assert.equal(res.state.status, 200);
    assert.equal(res.state.body, '');
  });
});
