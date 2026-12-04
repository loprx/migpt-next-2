import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { clientCredentialFingerprint, loadAppSettings } from '../packages/server/dist/config.js';
import { closeAllSettingsDbs } from '../packages/server/dist/settings/db.js';
import {
  getSecretResolver,
  resetSecretResolver,
} from '../packages/server/dist/settings/secrets.js';

/**
 * 热加载时「要不要重建模型客户端」的判断（tasks 2.3 / 2.4）。
 *
 * 判断的代价在两个方向上都很真实：
 *
 * - 该重建却没重建 → 换了 Key 静默失效，症状只有 401 或计费落在旧账号；
 * - 不该重建却重建 → 每改一次提示词就切断一次连接池与 keep-alive。
 *
 * 所以判据不是「有没有改配置」，而是「那几项影响客户端的凭据变没变」。
 */

const kTouched = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'EXA_API_KEY', 'AMAP_API_KEY'];

/**
 * 临时密钥库 + 干净的凭据环境。
 *
 * 必须 `await run(...)`：直接 `return run(...)` 时 `finally` 会在异步用例**跑完之前**
 * 就关库并还原环境，于是用例里读到的 Key 是空串——而症状是「桩服务收到
 * `Bearer`（后面什么都没有）」，看起来像 SDK 把 Key 吞了，其实是测试自己拆早了。
 */
async function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-key-swap-'));
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];

  const file = join(dir, 'settings.db');
  resetSecretResolver();
  const secrets = getSecretResolver({ file, env: process.env });

  try {
    return await run({ dir, secrets });
  } finally {
    resetSecretResolver();
    closeAllSettingsDbs();
    for (const name of kTouched) delete process.env[name];
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('2.3 只改提示词：指纹不变，不重建客户端', async () => {
  await withStore(({ secrets }) => {
    secrets.set('OPENAI_API_KEY', 'sk-stable-0001');
    secrets.set('OPENAI_BASE_URL', 'https://stable.example.com/v1');

    const before = clientCredentialFingerprint();
    // 提示词、开关这类装配参数改了，但凭据没动
    const settings = loadAppSettings('/nonexistent/app.yaml');
    settings.prompt.system = '换了个提示词，凭据没动';
    const after = clientCredentialFingerprint();

    assert.equal(after, before, '只有装配参数变化时不该重建客户端');
  });
});

test('2.3 换 Key：指纹变化，需要重建', async () => {
  await withStore(({ secrets }) => {
    secrets.set('OPENAI_API_KEY', 'sk-before-0001');
    const before = clientCredentialFingerprint();

    secrets.set('OPENAI_API_KEY', 'sk-after-0002');
    const after = clientCredentialFingerprint();

    assert.notEqual(after, before, '换了 Key 必须判成「需要重建」');
  });
});

test('2.3 换模型地址：同样需要重建', async () => {
  await withStore(({ secrets }) => {
    secrets.set('OPENAI_API_KEY', 'sk-same-0001');
    secrets.set('OPENAI_BASE_URL', 'https://host-a.example.com/v1');
    const before = clientCredentialFingerprint();

    secrets.set('OPENAI_BASE_URL', 'https://host-b.example.com/v1');
    assert.notEqual(clientCredentialFingerprint(), before, '换地址等于换目标服务器，必须重建');
  });
});

test('2.3 指纹不含明文，也不因取值顺序不同而误判', async () => {
  await withStore(({ secrets }) => {
    secrets.set('OPENAI_API_KEY', 'sk-secret-abcdef');
    secrets.set('EXA_API_KEY', 'exa-secret-ghijkl');

    const fingerprint = clientCredentialFingerprint();
    assert.match(fingerprint, /^[0-9a-f]{64}$/, '应当是摘要，不是明文');
    assert.equal(fingerprint.includes('secret'), false, '指纹里不能出现取值');
    // 同样的凭据再算一次必须一致，否则每次热加载都会误判成「变了」
    assert.equal(clientCredentialFingerprint(), fingerprint);
  });
});

test('2.4 端到端：设置页写新 Key 后下一次请求带新值', async () => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization ?? '');
    req.resume();
    req.on('end', () => {
      const body = JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 1,
        model: 'stub',
        choices: [{ index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }],
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    await withStore(async ({ secrets }) => {
      const { MiGPT } = await import('../packages/next/dist/index.js');
      const { OpenAI } = await import('../packages/openai/dist/index.js');

      const baseURL = `http://127.0.0.1:${port}/v1`;
      secrets.set('OPENAI_API_KEY', 'sk-first-1111');
      secrets.set('OPENAI_BASE_URL', baseURL);

      const config = () => ({
        openai: { baseURL, apiKey: secrets.get('OPENAI_API_KEY'), model: 'stub', timeoutMs: 5000 },
        prompt: { system: '你好' },
        context: { historyMaxLength: 10 },
        stream: { maxReplyLength: 100 },
      });

      let fingerprint = clientCredentialFingerprint();
      MiGPT.applyConfig(config(), { credentialsChanged: true });
      await OpenAI.complete('第一次');
      assert.match(seen.at(-1), /sk-first-1111/);

      // 设置页写入新 Key
      secrets.set('OPENAI_API_KEY', 'sk-second-2222');

      // 一次热加载：按指纹判断出凭据变了，于是重建客户端
      const next = clientCredentialFingerprint();
      const credentialsChanged = next !== fingerprint;
      fingerprint = next;
      assert.equal(credentialsChanged, true, '换 Key 后应当判成凭据已变');

      MiGPT.applyConfig(config(), { credentialsChanged });
      await OpenAI.complete('第二次');
      assert.match(seen.at(-1), /sk-second-2222/, '第二次请求必须带新 Key');
    });
  } finally {
    await new Promise((done) => server.close(done));
  }
});
