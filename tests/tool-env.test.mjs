import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';
import { handleSettings } from '../packages/server/dist/settings-route.js';
import {
  closeAllSettingsDbs,
  closeSettingsDb,
  openSettingsDb,
  settingsDbPathIn,
} from '../packages/server/dist/settings/db.js';
import { createToolEnvStore } from '../packages/server/dist/settings/tool-env.js';
import { envRefsByTool } from '../packages/server/dist/settings/tools.js';
import { ToolsStore } from '../packages/server/dist/tools-store.js';

/**
 * 工具变量的写入接口（tasks 5.4）。
 *
 * 这条路径要同时守住两件相反的事：
 *
 * 1. **填完就生效**：写进去的值必须立刻进 `env()` 视图，否则工具仍然「缺变量」；
 * 2. **不越界**：只接受清单里**请求头**引用过的名字。`envRefsOf` 只扫
 *    `request.headers`，所以写在 `url` / `body` 里的 `${VAR}` 会被拒——拒绝时要把
 *    「只能用于请求头」这句原因说清，否则用户填了不生效却无从查起（design D4）。
 *
 * 另外两条一错就变成泄漏或谎报：取值不许出现在 `/tools` 响应里；库不可用时要报
 * 冲突而不是假装成功。
 */

/** 声明里变量的三种写法：请求头（可填）、url（不可填）、body（不可填） */
const kYaml = `tools:
  - name: my_sensor
    description: 读取自建服务的读数
    params: {}
    request:
      method: GET
      url: https://sensor.example.com/now
      headers:
        Authorization: "Bearer \${SENSOR_TOKEN}"
  - name: my_url_key
    description: 变量写在 url 里
    params: {}
    request:
      method: GET
      url: https://other.example.com/now?token=\${URL_TOKEN}
`;

/** 造一个只够被测代码使用的响应对象 */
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
      state.done = true;
    },
  };
}

/** 走一次请求；`body` 会被序列化进请求流 */
async function call(method, options, body) {
  const res = fakeRes();
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method,
    headers: {},
    on(event, handler) {
      if (event === 'data' && payload) handler(Buffer.from(payload));
      if (event === 'end') handler();
      return req;
    },
    destroy() {},
  };
  const rel = '/settings/tool-env';
  const handled = await handleSettings(req, res, new URL(`http://localhost${rel}`), rel, {
    // 这个分支用不到快照与密钥，给最小实现即可（真给一份反而会掩盖接线错误）
    read: () => {
      throw new Error('不应走到 read()');
    },
    secrets: {
      describe: () => ({ name: '', configured: false, source: 'missing', inStore: false }),
      set() {},
      remove() {},
      available: true,
    },
    ...options,
  });
  return { handled, res, body: res.state.body ? JSON.parse(res.state.body) : undefined };
}

async function withHarness(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-tool-env-'));
  const saved = process.env.SENSOR_TOKEN;
  delete process.env.SENSOR_TOKEN;
  try {
    // 必须 await：用例是异步的，不 await 会让 finally 先跑，把库连接关掉，
    // 于是 `store.set()` 的写入被静默丢弃（响应仍报 200）
    return await run(dir);
  } finally {
    if (saved === undefined) delete process.env.SENSOR_TOKEN;
    else process.env.SENSOR_TOKEN = saved;
    closeAllSettingsDbs();
    Root.resetToolRegistry();
    rmSync(dir, { recursive: true, force: true });
  }
}

const makeOptions = (dir, content = kYaml) => {
  const store = createToolEnvStore({ file: join(dir, 'settings.db') });
  return {
    store,
    toolEnv: { store, refs: () => envRefsByTool(content) },
  };
};

test('envRefsByTool：只认请求头里的变量，url 里的不算', () => {
  const refs = envRefsByTool(kYaml);
  assert.deepEqual([...refs.keys()], ['SENSOR_TOKEN'], 'url 里的 ${URL_TOKEN} 不在名单里');
  assert.deepEqual(refs.get('SENSOR_TOKEN'), ['my_sensor'], '要能说清是哪个工具要它');
  assert.equal(refs.has('URL_TOKEN'), false);
});

test('GET：列出请求头引用过的变量，未配置时如实标 missing', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    const { handled, res, body } = await call('GET', options);

    assert.equal(handled, true, '这条路径必须被设置路由接走');
    assert.equal(res.state.status, 200);
    assert.equal(body.vars.length, 1, '只列请求头引用过的变量');
    assert.equal(body.vars[0].name, 'SENSOR_TOKEN');
    assert.equal(body.vars[0].configured, false);
    assert.equal(body.vars[0].source, 'missing');
    assert.deepEqual(body.vars[0].tools, ['my_sensor']);
    assert.match(body.note, /请求头/, '局限要写进响应，不能只留在文档里');
  });
});

test('PUT：写入后立刻进 env() 视图，工具因此变为可用', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    const { res, body } = await call('PUT', options, { set: { SENSOR_TOKEN: 'token-abc123' } });

    assert.equal(res.state.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);

    // 1) 视图里立刻有值——注册表读的就是它，「填完就生效」全靠这一步
    assert.equal(options.store.env().SENSOR_TOKEN, 'token-abc123');

    // 2) 声明式工具真的因此可用（与真实执行同一条判断）
    Root.setToolEnvView(() => options.store.env());
    try {
      Root.applyToolRegistry(kYaml);
      const tools = Root.describeToolStates({});
      const sensor = tools.find((item) => item.name === 'my_sensor');
      assert.equal(sensor.available, true, '填了变量就该可用');
      assert.equal(
        tools.find((item) => item.name === 'my_url_key').available,
        true,
        'url 变量从来没被当作缺变量，这里不受影响',
      );
    } finally {
      Root.setToolEnvView(undefined);
    }

    // 3) 没设登录凭据（门关着）：回读是掩码，不是明文
    assert.equal(body.vars[0].configured, true);
    assert.equal(body.vars[0].source, 'store');
    assert.match(body.vars[0].masked, /^••••/);
    assert.equal(body.vars[0].value, null, '门关着时不回明文');
    assert.ok(!res.state.body.includes('token-abc123'), '响应正文里出现了明文');
  });
});

test('设了登录凭据后变量回显明文，且不带掩码', async () => {
  await withHarness(async (dir) => {
    const store = createToolEnvStore({ file: join(dir, 'settings.db') });
    const options = {
      store,
      toolEnv: {
        store,
        refs: () => envRefsByTool(kYaml),
        revealValues: () => true,
      },
    };
    const { res, body } = await call('PUT', options, { set: { SENSOR_TOKEN: 'token-abc123' } });

    assert.equal(res.state.status, 200, JSON.stringify(body));
    assert.equal(body.vars[0].value, 'token-abc123', '门开着时回明文供页面预填核对');
    assert.equal(body.vars[0].masked, undefined, '回显时不带掩码');
  });
});

test('PUT：变量名不在请求头引用里时被拒，并说明「只能用于请求头」', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    const { res, body } = await call('PUT', options, { set: { URL_TOKEN: 'x-123456' } });

    assert.equal(res.state.status, 400);
    assert.equal(body.ok, false);
    assert.match(body.error, /URL_TOKEN/);
    assert.match(body.error, /请求头/, '要说出改法，不能只回一句不支持');
    assert.equal(options.store.env().URL_TOKEN, undefined, '被拒的取值一个都不许落库');
  });
});

test('PUT：一项不支持就整体不写，不留半生效状态', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    const { res } = await call('PUT', options, {
      set: { SENSOR_TOKEN: 'good-token-1', NOT_REFERENCED: 'nope' },
    });

    assert.equal(res.state.status, 400);
    assert.equal(
      options.store.env().SENSOR_TOKEN,
      undefined,
      '同一次提交里合法的那项也不该先落库',
    );
  });
});

test('PUT：空串与 unset 都回落到未配置', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    await call('PUT', options, { set: { SENSOR_TOKEN: 'first-token' } });
    assert.equal(options.store.env().SENSOR_TOKEN, 'first-token');

    await call('PUT', options, { set: { SENSOR_TOKEN: '   ' } });
    assert.equal(options.store.env().SENSOR_TOKEN, undefined, '清空保存应回落到未配置');

    await call('PUT', options, { set: { SENSOR_TOKEN: 'second-token' } });
    const { body } = await call('PUT', options, { unset: ['SENSOR_TOKEN'] });
    assert.equal(body.vars[0].configured, false);
    assert.equal(options.store.env().SENSOR_TOKEN, undefined);
  });
});

test('取值不出现在工具清单与 /tools 的响应内容里', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    await call('PUT', options, { set: { SENSOR_TOKEN: 'secret-token-9f8e' } });

    const store = new ToolsStore({
      db: openSettingsDb({ file: settingsDbPathIn(dir) }),
      seedContent: kYaml,
    });
    store.write(kYaml);
    // `/tools` 回来的东西就是这几样拼起来的：原文 + 每个工具的状态
    const payload = JSON.stringify({
      content: store.describe().content,
      tools: Root.describeToolStates({}),
    });
    assert.ok(!payload.includes('secret-token-9f8e'), '取值必须是另一个存储，不进清单');
    assert.match(payload, /SENSOR_TOKEN/, '声明里只有变量名引用，这是对的');
    closeSettingsDb(settingsDbPathIn(dir));
  });
});

test('库不可用时报冲突，不假装写成功', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    // 进程内的共享实例已缓存了可用的库，这里换成一个「不可用」的实现
    const broken = {
      ...options.store,
      available: false,
      set() {
        throw new Error('不该被调用');
      },
      remove() {
        throw new Error('不该被调用');
      },
    };
    const { res, body } = await call('PUT', { toolEnv: { store: broken, refs: options.toolEnv.refs } }, {
      set: { SENSOR_TOKEN: 'x' },
    });

    assert.equal(res.state.status, 409);
    assert.match(body.error, /不可用/, '要说清是存储不可用，而不是取值有问题');
    assert.match(body.error, /环境变量/, '给出可行的替代做法');
  });
});

test('没接这条入口的进程返回 404，而不是假装成功', async () => {
  await withHarness(async () => {
    const { res } = await call('GET', {});
    assert.equal(res.state.status, 404);
  });
});

test('未通过鉴权的请求返回 401，且不带任何变量名', async () => {
  await withHarness(async (dir) => {
    const options = makeOptions(dir);
    const { res, body } = await call('GET', { ...options, authorized: false });
    assert.equal(res.state.status, 401);
    assert.equal(body.vars, undefined);
  });
});
