import assert from 'node:assert/strict';
import test from 'node:test';

import {
  apiBase,
  apiRelativePath,
  isLegacyApiPath,
  joinBase,
  normalizeBasePath,
} from '../packages/server/dist/base-path.js';
import { loadAppSettings } from '../packages/server/dist/config.js';

/**
 * 挂载前缀的路径计算。
 *
 * 这几个函数决定了「一个请求到底进页面还是进接口」，出错的表现很难查：
 * 拼错一层就是 404，漏掉前缀就是页面拿到了 HTML 却以为是 JSON。所以把每种
 * 边界单独钉住，而不是靠端到端测试间接覆盖。
 */

test('normalizeBasePath：补前导斜杠、去尾斜杠、折叠重复斜杠', () => {
  assert.equal(normalizeBasePath('/'), '/');
  assert.equal(normalizeBasePath(''), '/', '空串就是挂在根上');
  assert.equal(normalizeBasePath('   '), '/', '只填空格等于没配');
  assert.equal(normalizeBasePath('migpt'), '/migpt', '不该要求用户记得写前导斜杠');
  assert.equal(normalizeBasePath('/migpt'), '/migpt');
  assert.equal(normalizeBasePath('/migpt/'), '/migpt');
  assert.equal(normalizeBasePath('/migpt///'), '/migpt');
  assert.equal(normalizeBasePath('//migpt'), '/migpt', '重复斜杠要折叠，否则拼出的路径能绕过前缀判断');
  assert.equal(normalizeBasePath('/a/b/'), '/a/b', '多级前缀合法');
});

test('normalizeBasePath：含空白、? 或 # 视为配置错误', () => {
  for (const raw of ['/a b', '/a?x=1', '/a#top']) {
    assert.equal(normalizeBasePath(raw), undefined, raw);
  }
});

test('normalizeBasePath：首尾空白先去掉，中间空白才是错误', () => {
  // 从环境变量抄过来常带尾随空格，这一点不该让配置失效
  assert.equal(normalizeBasePath('migpt\t'), '/migpt');
  assert.equal(normalizeBasePath('  /migpt  '), '/migpt');
});

test('joinBase：挂在根上时不产生双斜杠', () => {
  assert.equal(joinBase('/', 'assets/x.js'), '/assets/x.js');
  assert.equal(joinBase('/', ''), '/');
  assert.equal(joinBase('/migpt', 'assets/x.js'), '/migpt/assets/x.js');
  assert.equal(joinBase('/migpt', '/assets/x.js'), '/migpt/assets/x.js');
  assert.equal(joinBase('/migpt', ''), '/migpt');
});

test('apiBase：接口永远挂在前缀下的 api 段', () => {
  assert.equal(apiBase('/'), '/api');
  assert.equal(apiBase('/migpt'), '/migpt/api');
});

test('apiRelativePath：前缀内的接口换算成相对路径', () => {
  assert.equal(apiRelativePath('/api/health', '/'), '/health');
  assert.equal(apiRelativePath('/api', '/'), '/');
  assert.equal(apiRelativePath('/api/memory/stats', '/'), '/memory/stats');
  assert.equal(apiRelativePath('/migpt/api/health', '/migpt'), '/health');
});

test('apiRelativePath：页面路径返回 undefined，交给页面托管', () => {
  for (const path of ['/', '/debug', '/assets/console.js', '/migpt']) {
    assert.equal(apiRelativePath(path, '/'), undefined, path);
  }
  assert.equal(apiRelativePath('/migpt/debug', '/migpt'), undefined);
});

test('apiRelativePath：挂在子路径时不认根路径（那是别人的地盘）', () => {
  // 同一个域名下可能还有别的应用挂在 /：用户把本服务配成 /migpt 时，
  // 根路径的 /health 不该被悄悄当成我们的接口
  assert.equal(apiRelativePath('/health', '/migpt'), undefined);
  assert.equal(apiRelativePath('/api/health', '/migpt'), undefined);
});

test('apiRelativePath：挂在根上时保留旧版根路径接口', () => {
  // 线上已有部署脚本与监控在按根路径调；换前缀不能把它们一起改坏
  assert.equal(apiRelativePath('/health', '/'), '/health');
  assert.equal(apiRelativePath('/ask', '/'), '/ask');
  assert.equal(apiRelativePath('/tools/calls', '/'), '/tools/calls');
  assert.equal(apiRelativePath('/memory/stats', '/'), '/memory/stats');
});

test('isLegacyApiPath：按段匹配，不认前缀巧合', () => {
  assert.equal(isLegacyApiPath('/health'), true);
  assert.equal(isLegacyApiPath('/health/live'), true, '子路径同属这个接口族');
  assert.equal(isLegacyApiPath('/healthy'), false, '/healthy 不是 /health');
  assert.equal(isLegacyApiPath('/api/health'), false, '带前缀的走另一条判定');
  assert.equal(isLegacyApiPath('/configx'), false);
});

/** 读一次设置，结束后把环境变量恢复原样：这几个用例共用同一份进程环境 */
function withBasePath(value, fn) {
  const previous = process.env.BASE_PATH;
  if (value === undefined) delete process.env.BASE_PATH;
  else process.env.BASE_PATH = value;
  try {
    return fn(loadAppSettings());
  } finally {
    if (previous === undefined) delete process.env.BASE_PATH;
    else process.env.BASE_PATH = previous;
  }
}

test('配置接线：BASE_PATH 不设时默认挂在根上', () => {
  withBasePath(undefined, (settings) => {
    assert.equal(settings.basePath, '/');
    assert.ok(
      !settings.invalid.some((item) => item.includes('server.basePath')),
      '默认值不该被记成配置错误',
    );
  });
});

test('配置接线：BASE_PATH 归一化后才进设置', () => {
  withBasePath('migpt/', (settings) => {
    assert.equal(settings.basePath, '/migpt');
  });
});

test('配置接线：BASE_PATH 写错时回到 /，并记进 invalid', () => {
  withBasePath('/a b', (settings) => {
    // 不静默当成有效前缀：那样用户会以为配置生效了，实际访问的却是另一套地址
    assert.equal(settings.basePath, '/');
    assert.ok(
      settings.invalid.some((item) => item.includes('server.basePath')),
      `invalid 里应有 server.basePath，实际：${JSON.stringify(settings.invalid)}`,
    );
  });
});
