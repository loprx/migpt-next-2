import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createConfig,
  describeMissing,
  describeSecretSources,
  describeSecrets,
  loadAppSettings,
  missingEnv,
} from '../packages/server/dist/config.js';
import { closeAllSettingsDbs } from '../packages/server/dist/settings/db.js';
import {
  getSecretResolver,
  resetSecretResolver,
} from '../packages/server/dist/settings/secrets.js';

/**
 * 密钥经解析链进入配置（tasks 1.3 / 1.4 / 1.5）。
 *
 * 这一组测试盯的是「页面配了到底算不算配」：
 *
 * - 只在密钥库里设值时，`loadAppSettings` / `createConfig` / `missingEnv` 都要认；
 * - 两边都有时环境变量赢（它是逃生口）——**登录密码例外**，页面里设过的压过环境变量；
 * - `/health` 里的来源要如实标 `env` / `store` / 缺失；
 * - 任何序列化结果里都不出现明文。
 */

/** 这些变量一旦被外部 shell 设上，就会盖掉我们注入的库内值 */
const kTouched = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'EXA_API_KEY',
  'AMAP_API_KEY',
  'API_TOKEN',
  'SETTINGS_DB_FILE',
  'MI_PASS_TOKEN',
  'MI_USER_ID',
  'MI_PASSWORD',
  'MI_DID',
];

/**
 * 每个用例：一套临时密钥库 + 一份干净的环境变量 + 一个全新的共享解析器。
 *
 * 必须 `resetSecretResolver()`：共享实例会在进程内粘住第一次的快照，
 * 不重置的话第二个用例读到的是上一个用例的库。
 */
function withStore(vars, run) {
  const dir = mkdtempSync(join(tmpdir(), 'migpt-config-secrets-'));
  const saved = new Map(kTouched.map((name) => [name, process.env[name]]));
  for (const name of kTouched) delete process.env[name];

  const file = join(dir, 'settings.db');
  process.env.SETTINGS_DB_FILE = file;

  resetSecretResolver();
  const secrets = getSecretResolver({ file, env: process.env });
  for (const [name, value] of Object.entries(vars)) secrets.set(name, value);

  try {
    return run({ dir, file, secrets });
  } finally {
    resetSecretResolver();
    closeAllSettingsDbs();
    for (const name of kTouched) delete process.env[name];
    for (const [name, value] of saved) {
      if (value !== undefined) process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('1.3 只在密钥库里设值时，apiToken 与 amap.apiKey 能被读到', () => {
  withStore({ API_TOKEN: 'store-token-1234', AMAP_API_KEY: 'store-amap-5678' }, () => {
    const settings = loadAppSettings();
    assert.equal(settings.apiToken, 'store-token-1234', '库里的登录凭据要生效');
    assert.equal(settings.openai.amap.apiKey, 'store-amap-5678', '库里的高德 Key 要生效');
  });
});

test('1.3 两边都有时环境变量赢', () => {
  withStore({ AMAP_API_KEY: 'store-amap-5678' }, () => {
    process.env.AMAP_API_KEY = 'env-amap-efgh';
    const settings = loadAppSettings();
    assert.equal(settings.openai.amap.apiKey, 'env-amap-efgh');
  });
});

/**
 * 登录密码是唯一的反例：页面里设过之后，它就是唯一说了算的地方。
 *
 * 环境变量在这项上只是「升级前的初始值」。若仍让环境变量压过页面，用户改了密码
 * 却还在用部署配置里那串旧值登录，症状与「保存没生效」一模一样。
 */
test('1.3 登录密码相反：页面里设过的压过环境变量', () => {
  withStore({ API_TOKEN: 'store-token-1234' }, () => {
    process.env.API_TOKEN = 'env-token-abcd';
    assert.equal(loadAppSettings().apiToken, 'store-token-1234', '库里的密码优先');

    // 库里清掉之后，环境变量重新作为初始值生效——老部署升级路径不变
    const resolver = getSecretResolver();
    resolver.remove('API_TOKEN');
    assert.equal(loadAppSettings().apiToken, 'env-token-abcd', '没有库内值时才用环境变量');
  });
});

test('1.3 设置库里写 Key 仍然不生效（凭据只认密钥表与环境变量）', () => {
  withStore({}, () => {
    // 行为配置表里塞一个 Key：读取器只按登记过的键取值，凭据类不走覆盖层
    const settings = loadAppSettings(
      new Map([
        ['openai.amap.enabled', true],
        ['openai.amap.apiKey', 'should-not-be-used'],
      ]),
    );
    assert.equal(settings.openai.amap.enabled, true, '开关是配置项');
    assert.equal(settings.openai.amap.apiKey, '', 'Key 不认行为配置');
  });
});

test('1.3 createConfig 认库里的模型三件套', () => {
  withStore(
    {
      OPENAI_API_KEY: 'sk-store-key-0001',
      OPENAI_BASE_URL: 'https://store.example.com/v1',
    },
    () => {
      // 小米账号刻意不进密钥库（spec: 那些凭据只从环境变量来），所以走 process.env
      process.env.MI_USER_ID = 'user';
      process.env.MI_PASSWORD = 'pass';
      process.env.MI_DID = 'did-1';
      // 模型名不是密钥，不进密钥库——它是行为配置项
      process.env.OPENAI_MODEL = 'store-model';

      const settings = loadAppSettings();
      const config = createConfig(settings, { info: () => {}, warn: () => {} });
      assert.equal(config.openai.apiKey, 'sk-store-key-0001');
      assert.equal(config.openai.baseURL, 'https://store.example.com/v1');
      assert.equal(config.openai.model, 'store-model');
    },
  );
});

test('1.3 createConfig 认库里的 EXA_API_KEY，并据此默认优先 exa', () => {
  withStore(
    {
      OPENAI_API_KEY: 'sk-store-key-0001',
      OPENAI_BASE_URL: 'https://store.example.com/v1',
      EXA_API_KEY: 'exa-store-9999',
    },
    () => {
      process.env.MI_USER_ID = 'user';
      process.env.MI_PASSWORD = 'pass';
      process.env.MI_DID = 'did-1';
      process.env.OPENAI_MODEL = 'store-model';

      const settings = loadAppSettings();
      // 只配了 Exa 的 Key、没显式指定 provider：应当自动选 exa
      assert.equal(settings.openai.webSearch.provider, 'exa');

      const config = createConfig(settings, { info: () => {}, warn: () => {} });
      assert.equal(config.openai.webSearch.exa.apiKey, 'exa-store-9999');
    },
  );
});

test('1.4 missingEnv 认库内值，不再把已配置的报成缺失', () => {
  withStore(
    {
      OPENAI_API_KEY: 'sk-store-key-0001',
      OPENAI_BASE_URL: 'https://store.example.com/v1',
    },
    () => {
      const missing = missingEnv();
      assert.ok(!missing.includes('OPENAI_API_KEY'), `不该再报缺 Key：${missing.join(',')}`);
      assert.ok(!missing.includes('OPENAI_BASE_URL'), '不该再报缺地址');
      // 小米账号与音箱名称同样走解析链，未配置时照旧报缺
      assert.ok(missing.includes('MI_DID'));
      assert.ok(missing.includes('MI_USER_ID'));
    },
  );
});

test('1.4 小米凭据也能存库：createConfig 认库里的账号，不再只认环境变量', () => {
  withStore(
    {
      MI_USER_ID: 'store-user',
      MI_PASSWORD: 'store-pass',
      OPENAI_API_KEY: 'sk-store-key-0001',
      OPENAI_BASE_URL: 'https://store.example.com/v1',
    },
    () => {
      const settings = loadAppSettings(
        new Map([
          ['mi.did', 'store-did'],
          ['openai.model', 'store-model'],
        ]),
      );
      // 不再设置任何 MI_* 环境变量
      const config = createConfig(settings, { info: () => {}, warn: () => {} });
      assert.equal(config.speaker.userId, 'store-user');
      assert.equal(config.speaker.password, 'store-pass');
      assert.equal(config.speaker.did, 'store-did');
      // 补齐之后 missingEnv 不再报这几项
      const missing = missingEnv(settings);
      assert.deepEqual(missing, [], `不该再报缺：${missing.join(',')}`);
    },
  );
});

test('1.4 describeMissing 给每一项标出生效方式', () => {
  withStore({}, () => {
    const items = describeMissing();
    const byName = new Map(items.map((item) => [item.name, item.fix]));
    assert.equal(byName.get('MI_USER_ID'), 'channel');
    assert.equal(byName.get('MI_PASSWORD'), 'channel');
    assert.equal(byName.get('MI_DID'), 'channel');
    assert.equal(byName.get('OPENAI_BASE_URL'), 'model');
    assert.equal(byName.get('OPENAI_API_KEY'), 'model');
    // 旧接口只返回名字，形状不变
    assert.deepEqual(
      missingEnv(),
      items.map((item) => item.name),
    );
  });
});

test('1.4 来源标注：env / store / 缺失 三种都要标对', () => {
  withStore(
    {
      // 库里有、环境变量也有 → env（且 inStore 为真）
      EXA_API_KEY: 'exa-store-9999',
      // 只有库里有 → store
      AMAP_API_KEY: 'amap-store-8888',
      // 两边都没有 → missing
    },
    () => {
      process.env.EXA_API_KEY = 'exa-env-1111';

      const byName = new Map(describeSecrets().map((item) => [item.name, item]));
      assert.equal(byName.get('EXA_API_KEY').source, 'env');
      assert.equal(byName.get('EXA_API_KEY').inStore, true);
      assert.equal(byName.get('AMAP_API_KEY').source, 'store');
      assert.equal(byName.get('AMAP_API_KEY').masked, '••••8888');
      assert.equal(byName.get('OPENAI_API_KEY').source, 'missing');
      assert.equal(byName.get('OPENAI_API_KEY').configured, false);
      assert.equal(byName.get('OPENAI_API_KEY').masked, undefined);

      // /health 用的那份：只有来源，没有掩码
      const sources = new Map(describeSecretSources().map((item) => [item.name, item]));
      assert.equal(sources.get('EXA_API_KEY').source, 'env');
      assert.equal(sources.get('AMAP_API_KEY').source, 'store');
      for (const item of describeSecretSources()) {
        assert.equal('masked' in item, false, '/health 不该带掩码');
      }
    },
  );
});

test('1.5 密钥不外泄：/health 的凭据段、设置页的掩码与日志都不含明文', () => {
  withStore(
    {
      OPENAI_API_KEY: 'sk-super-secret-0001',
      OPENAI_BASE_URL: 'https://secret-host.example.com/v1',
      AMAP_API_KEY: 'amap-super-secret-0002',
      EXA_API_KEY: 'exa-super-secret-0003',
      API_TOKEN: 'token-super-secret-0004',
    },
    () => {
      loadAppSettings();

      // /health 的那一段只含来源，不含掩码更不含明文
      const health = JSON.stringify(describeSecretSources());
      assert.equal(health.includes('super-secret'), false, '/health 里出现了明文');
      assert.equal(health.includes('••••'), false, '/health 不该带掩码（那是免鉴权接口）');

      // 设置页用的那一段带掩码，但不含明文
      const described = JSON.stringify(describeSecrets());
      assert.equal(described.includes('super-secret'), false, '掩码列表里出现了明文');
      assert.ok(described.includes('••••'), '设置页那段应当带掩码');
    },
  );
});

test('1.5 日志桩捕获的输出里不含明文', () => {
  withStore({ OPENAI_API_KEY: 'sk-super-secret-0001' }, () => {
    const lines = [];
    const log = {
      info: (msg, ctx) => lines.push(JSON.stringify([msg, ctx ?? null])),
      warn: (msg, ctx) => lines.push(JSON.stringify([msg, ctx ?? null])),
    };

    // 缺小米凭据时 createConfig 会抛错：错误消息里绝不能拼进 Key
    try {
      createConfig(loadAppSettings(), log);
      assert.fail('缺凭据时应当抛错');
    } catch (error) {
      assert.equal(String(error.message).includes('super-secret'), false);
    }

    // 读设置的过程本身打日志也不能带上取值
    loadAppSettings();
    describeSecrets();
    assert.equal(lines.join('\n').includes('super-secret'), false);
  });
});
