import assert from 'node:assert/strict';
import test from 'node:test';

import {
  authorized,
  clearCookie,
  cookieFor,
  isSecureRequest,
  kAuthCookie,
  readCookie,
} from '../packages/server/dist/auth.js';
import { handleAuth } from '../packages/server/dist/auth-route.js';
import { createAuthSessions } from '../packages/server/dist/auth-sessions.js';

/**
 * 鉴权：Bearer 与「服务端签发的会话」两条载体。
 *
 * 这一层的错误是**全局**的：写松了所有受保护接口一起失守，写紧了登录页自己都打不开。
 * 所以逐条钉住：
 *
 * 1. Bearer 头仍逐字比对 `API_TOKEN`（脚本与外部服务不被迫登录）；
 * 2. Cookie 里放的是**服务端签发的不透明令牌**，不是 `API_TOKEN` 原文——这是本改造的核心；
 * 3. 会话有到期时间、可单条作废、换凭据后全部失效；
 * 4. `/auth/*` 三个接口的状态与副作用。
 */

const kSettings = {
  apiToken: 'secret-token-123',
  authCookieDays: 7,
  basePath: '/',
};

/** 内存会话（不碰设置库）；测试里只关心判定逻辑 */
function memorySessions(now) {
  return createAuthSessions({ now });
}

/* ---------- authorized ---------- */

test('authorized：未配置凭据时一律拒绝（未设置的实例只留「设密码」一条路）', () => {
  // 早期是「空值放行」，认为自建实例第一次打不开是硬伤；但那条放行等于把
  // 「还没设置」变成「对公网完全开放」。现在门关着就拒绝，唯一的例外在
  // `index.ts`：`POST /settings` 且只写 `apiToken`（否则自锁）。
  assert.equal(authorized({ headers: {} }, {}), false);
  assert.equal(authorized({ headers: { authorization: 'Bearer anything' } }, {}), false);  assert.equal(authorized({ headers: {} }, { apiToken: '' }), false);
});

test('authorized：Bearer 头逐字匹配', () => {
  const req = (header) => ({ headers: { authorization: header } });
  assert.equal(authorized(req('Bearer secret-token-123'), kSettings), true);
  assert.equal(authorized(req('Bearer  secret-token-123  '), kSettings), true, '前后空白要容忍');
  assert.equal(authorized(req('Bearer wrong'), kSettings), false);
  assert.equal(authorized(req('secret-token-123'), kSettings), false, '缺 Bearer 前缀不算');
  assert.equal(authorized(req(undefined), kSettings), false);
});

test('authorized：Cookie 走会话校验，原文 API_TOKEN 不再被接受', () => {
  const sessions = memorySessions();
  const token = sessions.issue(kSettings.apiToken, 7);
  const verify = (value) => sessions.verify(value, kSettings.apiToken);
  const req = (cookie) => ({ headers: { cookie } });

  assert.equal(authorized(req(`${kAuthCookie}=${token}`), kSettings, verify), true);
  assert.equal(authorized(req(`other=1; ${kAuthCookie}=${token}; x=2`), kSettings, verify), true);

  /**
   * 旧形态：Cookie 里就是 API_TOKEN。它现在必须被拒——否则「加一个颁发」毫无意义，
   * 拿不到会话的人照样能把凭据原文塞进 Cookie 一直用。
   */
  assert.equal(
    authorized(req(`${kAuthCookie}=secret-token-123`), kSettings, verify),
    false,
    'Cookie 里的原文凭据不能顶替会话',
  );
});

test('authorized：没传会话校验器时只认 Bearer 头', () => {
  assert.equal(authorized({ headers: { cookie: `${kAuthCookie}=anything` } }, kSettings), false);
});

test('authorized：头错但 Cookie 会话有效，仍然通过（两条载体是「任一」）', () => {
  const sessions = memorySessions();
  const token = sessions.issue(kSettings.apiToken, 7);
  const req = {
    headers: { authorization: 'Bearer wrong', cookie: `${kAuthCookie}=${token}` },
  };
  assert.equal(authorized(req, kSettings, (value) => sessions.verify(value, kSettings.apiToken)), true);
});

test('readCookie：值可能被编码，解不开时按原样返回而不是抛错', () => {
  assert.equal(readCookie(`${kAuthCookie}=a%20b`, kAuthCookie), 'a b');
  // 非法百分号编码：不让一个格式问题升级成 500
  assert.equal(readCookie(`${kAuthCookie}=%E0%A4%A`, kAuthCookie), '%E0%A4%A');
  // 名字必须整段相等，前缀相似的不算
  assert.equal(readCookie(`${kAuthCookie}_x=1`, kAuthCookie), undefined);
});

/* ---------- 会话本身 ---------- */

test('会话令牌是随机的：两条登录拿到不同令牌，且都不等于 API_TOKEN', () => {
  const sessions = memorySessions();
  const a = sessions.issue(kSettings.apiToken, 7);
  const b = sessions.issue(kSettings.apiToken, 7);
  assert.notEqual(a, b);
  assert.notEqual(a, kSettings.apiToken);
  assert.match(a, /^[A-Za-z0-9_-]{40,}$/, 'base64url 的不透明串');
  assert.equal(sessions.activeCount(), 2);
});

test('会话到期后失效，并在校验时被清掉', () => {
  let now = 1_000_000;
  const sessions = memorySessions(() => now);
  const token = sessions.issue(kSettings.apiToken, 1);

  assert.equal(sessions.verify(token, kSettings.apiToken), true);
  now += 24 * 60 * 60 * 1000;
  assert.equal(sessions.verify(token, kSettings.apiToken), false, '整一天后必须过期');
  assert.equal(sessions.activeCount(), 0);
});

test('会话可单条作废：退出一个浏览器不影响另一个', () => {
  const sessions = memorySessions();
  const a = sessions.issue(kSettings.apiToken, 7);
  const b = sessions.issue(kSettings.apiToken, 7);

  sessions.revoke(a);
  assert.equal(sessions.verify(a, kSettings.apiToken), false);
  assert.equal(sessions.verify(b, kSettings.apiToken), true, '别的会话不该被连带下线');
});

test('换 API_TOKEN 后旧凭据签发的会话全部失效', () => {
  const sessions = memorySessions();
  const token = sessions.issue('old-token', 7);

  assert.equal(sessions.verify(token, 'old-token'), true);
  assert.equal(sessions.verify(token, 'new-token'), false, '轮换凭据必须让旧会话失效');
  assert.equal(sessions.verify(token, 'old-token'), false, '失效的那条不再复活');
});

test('revokeAll：全部下线', () => {
  const sessions = memorySessions();
  const a = sessions.issue(kSettings.apiToken, 7);
  const b = sessions.issue(kSettings.apiToken, 7);
  sessions.revokeAll();
  assert.equal(sessions.activeCount(), 0);
  assert.equal(sessions.verify(a, kSettings.apiToken), false);
  assert.equal(sessions.verify(b, kSettings.apiToken), false);
});

/* ---------- Cookie 属性 ---------- */

test('cookieFor：HttpOnly、SameSite=Lax、Path 取挂载前缀、默认 7 天', () => {
  const value = cookieFor('tok', { basePath: '/', days: 7, secure: false });

  assert.match(value, new RegExp(`^${kAuthCookie}=tok;`));
  assert.match(value, /Max-Age=604800/);
  assert.match(value, /HttpOnly/, '脚本读不到，XSS 拿不走');
  assert.match(value, /SameSite=Lax/, '挡住跨站 POST');
  assert.match(value, /Path=\/;/, '挂在根上时 Path 就是 /');
  assert.doesNotMatch(value, /Secure/, 'http 部署里带 Secure 浏览器不会保存');
});

test('cookieFor：子路径部署时 Cookie 只发给该前缀；HTTPS 时才带 Secure', () => {
  const value = cookieFor('tok', { basePath: '/migpt', days: 1, secure: true });
  assert.match(value, /Path=\/migpt/);
  assert.match(value, /Max-Age=86400/);
  assert.match(value, /Secure/);
});

test('cookieFor：值做 URL 编码，有效期不足一天按一天算', () => {
  const value = cookieFor('a b;c', { basePath: '/', days: 0.2, secure: false });
  assert.match(value, new RegExp(`^${kAuthCookie}=a%20b%3Bc;`));
  assert.match(value, /Max-Age=86400/, '0.2 天不能算成 0（等于立刻过期）');
});

test('clearCookie：同名同路径、Max-Age=0，浏览器才会删掉', () => {
  const value = clearCookie('/migpt');
  assert.match(value, new RegExp(`^${kAuthCookie}=;`));
  assert.match(value, /Path=\/migpt/);
  assert.match(value, /Max-Age=0/);
});

test('isSecureRequest：直连 TLS 与反向代理的 X-Forwarded-Proto 都认', () => {
  assert.equal(isSecureRequest({ headers: {}, socket: { encrypted: true } }), true);
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https' } }), true);
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https, http' } }), true);
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'http' } }), false);
  assert.equal(isSecureRequest({ headers: {} }), false);
});

/* ---------- /auth/* 路由 ---------- */

/** 最小响应桩：记下状态、头与正文 */
function fakeRes() {
  const state = { status: 0, headers: {}, body: '' };
  return {
    state,
    headersSent: false,
    setHeader(key, value) {
      state.headers[key.toLowerCase()] = value;
    },
    writeHead(status, headers = {}) {
      state.status = status;
      for (const [key, value] of Object.entries(headers)) state.headers[key.toLowerCase()] = value;
      this.headersSent = true;
    },
    end(payload) {
      state.body = payload === undefined ? '' : String(payload);
    },
  };
}

/** 最小请求桩：可给方法、Cookie、Authorization 与请求体 */
function fakeReq({ method = 'GET', cookie, authorization, body } = {}) {
  const listeners = {};
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (authorization) headers.authorization = authorization;
  const req = {
    method,
    headers,
    on(event, fn) {
      listeners[event] = fn;
      return req;
    },
  };
  // 等调用方挂好监听器再喂数据：`readBody` 是「挂监听 → 等 end」
  if (body !== undefined) {
    setTimeout(() => {
      listeners.data?.(Buffer.from(body));
      listeners.end?.();
    }, 0);
  }
  return req;
}

const jsonOf = (res) => JSON.parse(res.state.body);

/** 从 `Set-Cookie` 里取出会话令牌 */
const tokenOf = (res) => readCookie(res.state.headers['set-cookie'], kAuthCookie);

function routeOptions(sessions = memorySessions(), settings = kSettings) {
  return { settings: () => settings, sessions };
}

test('/auth/session：不鉴权，按会话报登录状态', async () => {
  const sessions = memorySessions();
  const token = sessions.issue(kSettings.apiToken, 7);
  const options = routeOptions(sessions);

  const signedIn = fakeRes();
  await handleAuth(
    fakeReq({ cookie: `${kAuthCookie}=${token}` }),
    signedIn,
    '/auth/session',
    options,
  );
  assert.equal(signedIn.state.status, 200);
  assert.deepEqual(jsonOf(signedIn), {
    ok: true,
    enabled: true,
    authenticated: true,
    days: 7,
  });

  const signedOut = fakeRes();
  await handleAuth(fakeReq(), signedOut, '/auth/session', options);
  assert.equal(jsonOf(signedOut).authenticated, false);

  // 响应里绝不能出现凭据值：HttpOnly 就白设了
  assert.doesNotMatch(signedIn.state.body, /secret-token-123/);
});

test('/auth/session：Cookie 里的原文凭据不算登录', async () => {
  const res = fakeRes();
  await handleAuth(
    fakeReq({ cookie: `${kAuthCookie}=secret-token-123` }),
    res,
    '/auth/session',
    routeOptions(),
  );
  assert.equal(jsonOf(res).authenticated, false, '旧形态的 Cookie 必须被拒');
});

test('/auth/session：带正确 Bearer 头也算已登录（脚本视角）', async () => {
  const res = fakeRes();
  await handleAuth(
    fakeReq({ authorization: 'Bearer secret-token-123' }),
    res,
    '/auth/session',
    routeOptions(),
  );
  assert.equal(jsonOf(res).authenticated, true);
});

test('/auth/session：服务端没开鉴权时 enabled=false、authenticated=false', async () => {
  // 未设置密码的实例没有任何已登录状态：页面据此渲染首次设置页，而不是直接进
  // 控制台（旧行为给 true，进去后满屏 401）。
  const res = fakeRes();
  await handleAuth(fakeReq(), res, '/auth/session', {
    settings: () => ({ ...kSettings, apiToken: undefined }),
    sessions: memorySessions(),
  });
  assert.deepEqual(jsonOf(res), { ok: true, enabled: false, authenticated: false, days: 7 });
});

test('/auth/login：凭据正确时签发会话，Cookie 里不是 API_TOKEN 原文', async () => {
  const sessions = memorySessions();
  const res = fakeRes();
  await handleAuth(
    fakeReq({ method: 'POST', body: JSON.stringify({ token: 'secret-token-123' }) }),
    res,
    '/auth/login',
    routeOptions(sessions),
  );

  assert.equal(res.state.status, 200);
  const cookie = res.state.headers['set-cookie'];
  assert.doesNotMatch(cookie, /secret-token-123/, 'Cookie 里不能出现凭据原文');
  assert.match(cookie, /Max-Age=604800/);
  assert.match(cookie, /HttpOnly/);
  assert.deepEqual(jsonOf(res), { ok: true, enabled: true, days: 7 });

  // 签发出来的令牌确实能通过校验；库里存的是哈希（activeCount 只说明有一条）
  const token = tokenOf(res);
  assert.ok(token);
  assert.equal(sessions.verify(token, kSettings.apiToken), true);
  assert.equal(sessions.activeCount(), 1);
});

test('/auth/login：两次登录签发两条独立会话', async () => {
  const sessions = memorySessions();
  const tokens = [];
  for (let i = 0; i < 2; i += 1) {
    const res = fakeRes();
    await handleAuth(
      fakeReq({ method: 'POST', body: JSON.stringify({ token: 'secret-token-123' }) }),
      res,
      '/auth/login',
      routeOptions(sessions),
    );
    tokens.push(tokenOf(res));
  }
  assert.notEqual(tokens[0], tokens[1]);
  assert.equal(sessions.activeCount(), 2, '两台设备各一条，退出一个不影响另一个');
});

test('/auth/login：凭据错误时 401 且不种 Cookie', async () => {
  const sessions = memorySessions();
  const res = fakeRes();
  await handleAuth(
    fakeReq({ method: 'POST', body: JSON.stringify({ token: 'wrong' }) }),
    res,
    '/auth/login',
    routeOptions(sessions),
  );

  assert.equal(res.state.status, 401);
  assert.equal(res.state.headers['set-cookie'], undefined);
  assert.match(jsonOf(res).error, /凭据无效/);
  assert.equal(sessions.activeCount(), 0);
});

test('/auth/login：服务端没开鉴权时不种 Cookie，明确回 authDisabled', async () => {
  const res = fakeRes();
  await handleAuth(
    fakeReq({ method: 'POST', body: JSON.stringify({ token: 'anything' }) }),
    res,
    '/auth/login',
    {
      settings: () => ({ ...kSettings, apiToken: undefined }),
      sessions: memorySessions(),
    },
  );

  assert.equal(res.state.status, 200);
  assert.equal(jsonOf(res).authDisabled, true);
  assert.equal(
    res.state.headers['set-cookie'],
    undefined,
    '任何输入都「成功」时不能种 Cookie——那等于给首次设置页留后门',
  );
});

test('/auth/login：请求体不是 JSON 时 400，而不是当成空凭据', async () => {
  const res = fakeRes();
  await handleAuth(fakeReq({ method: 'POST', body: 'not-json' }), res, '/auth/login', {
    settings: () => kSettings,
    sessions: memorySessions(),
  });
  assert.equal(res.state.status, 400);
});

test('/auth/login：凭据去首尾空白后比对（与服务端存库的 trim 规则一致）', async () => {
  const res = fakeRes();
  await handleAuth(
    fakeReq({ method: 'POST', body: JSON.stringify({ token: '  secret-token-123  ' }) }),
    res,
    '/auth/login',
    routeOptions(),
  );
  assert.equal(res.state.status, 200);
});

test('/auth/logout：作废当前会话并清 Cookie（Max-Age=0），不需要鉴权', async () => {
  const sessions = memorySessions();
  const token = sessions.issue(kSettings.apiToken, 7);

  const res = fakeRes();
  await handleAuth(
    fakeReq({ method: 'POST', cookie: `${kAuthCookie}=${token}` }),
    res,
    '/auth/logout',
    routeOptions(sessions),
  );

  assert.equal(res.state.status, 200);
  assert.match(res.state.headers['set-cookie'], /Max-Age=0/);
  assert.equal(sessions.verify(token, kSettings.apiToken), false, '退出后旧令牌必须作废');
});

test('/auth/logout：没带 Cookie 也照常清空，不抛错', async () => {
  const res = fakeRes();
  await handleAuth(fakeReq({ method: 'POST' }), res, '/auth/logout', routeOptions());
  assert.equal(res.state.status, 200);
  assert.match(res.state.headers['set-cookie'], /Max-Age=0/);
});

test('/auth/session 与 /auth/login、/auth/logout 只接受各自的方法', async () => {
  const sessionPost = fakeRes();
  await handleAuth(fakeReq({ method: 'POST' }), sessionPost, '/auth/session', routeOptions());
  assert.equal(sessionPost.state.status, 405);

  const loginGet = fakeRes();
  await handleAuth(fakeReq({ method: 'GET' }), loginGet, '/auth/login', routeOptions());
  assert.equal(loginGet.state.status, 405);
});

test('非 /auth/* 路径不接管，交给后续路由', async () => {
  for (const rel of ['/auth', '/auth/other', '/settings', '/health']) {
    const res = fakeRes();
    const handled = await handleAuth(fakeReq(), res, rel, routeOptions());
    assert.equal(handled, false, rel);
    assert.equal(res.state.status, 0, `${rel} 不该写响应`);
  }
});
