import assert from 'node:assert/strict';
import test from 'node:test';

import { applyLiveConfig } from '../packages/server/dist/live-config.js';

/**
 * 热加载把新配置送进正在运行的引擎（task 2.4）。
 *
 * 这一路以前**从未真正跑过**：`state.engineReady = true` 写在 `MiGPT.start().then()`
 * 里，而 `start()` 是永不返回的轮询循环——那一行永远不执行，`onReload` 每次都提前
 * `return`。于是「页面改提示词/开关后生效」实际上是坏的，只是没人能察觉。
 *
 * 现在「就绪」由 `onReady` 在登录完成时置真；这里直接断言重载函数本身：
 *
 * - 通道不是 `ready` 就跳过（没启动时那份配置还没人用）；
 * - 就绪时调用 `applyConfig`，提示词这类改动**不**重置客户端；
 * - 凭据指纹变了才重置客户端；
 * - 组装失败不弄坏在跑的引擎，且不把新指纹写回（否则下一次会误判「没变」）。
 */

const kLog = { info() {}, warn() {}, error() {} };

/** 造一份最小依赖，记录 applyConfig 收到的参数 */
function harness({ channelState = 'ready', fingerprint = 'fp-a', currentFingerprint = 'fp-a', fail = false } = {}) {
  const calls = { applyConfig: [], createConfig: 0 };
  const deps = {
    settings: {},
    channelState,
    createConfig() {
      calls.createConfig += 1;
      if (fail) throw new Error('缺少模型配置');
      return { prompt: { system: '新提示词' } };
    },
    applyConfig(config, options) {
      calls.applyConfig.push({ config, options });
    },
    fingerprint: () => fingerprint,
    currentFingerprint,
    log: kLog,
  };
  return { deps, calls };
}

test('通道就绪：保存提示词会送进引擎，且不重置模型客户端', () => {
  const { deps, calls } = harness();
  const result = applyLiveConfig(deps);

  assert.equal(result.applied, true);
  assert.equal(result.credentialsChanged, false);
  assert.equal(calls.applyConfig.length, 1);
  assert.deepEqual(calls.applyConfig[0].options, { credentialsChanged: false });
  assert.equal(calls.applyConfig[0].config.prompt.system, '新提示词');
});

test('通道未启动 / 启动中 / 失败：一律不送，避免重建还没人用的 ChatBot', () => {
  for (const channelState of ['idle', 'starting', 'failed', 'unconfigured']) {
    const { deps, calls } = harness({ channelState });
    const result = applyLiveConfig(deps);
    assert.equal(result.applied, false, `${channelState} 不该应用配置`);
    assert.equal(result.skipped, 'channel-not-ready');
    assert.equal(calls.createConfig, 0, '跳过时连组装都不该做');
  }
});

test('就绪且凭据变了：重置客户端（新 Key 才会被真正用上）', () => {
  const { deps, calls } = harness({ fingerprint: 'fp-new', currentFingerprint: 'fp-old' });
  const result = applyLiveConfig(deps);

  assert.equal(result.applied, true);
  assert.equal(result.credentialsChanged, true);
  assert.deepEqual(calls.applyConfig[0].options, { credentialsChanged: true });
});

test('组装失败：不弄坏在跑的引擎，也不把新指纹写回', () => {
  const { deps, calls } = harness({ fail: true, fingerprint: 'fp-new', currentFingerprint: 'fp-old' });
  const result = applyLiveConfig(deps);

  assert.equal(result.applied, false);
  assert.equal(result.skipped, 'assembly-failed');
  assert.equal(calls.applyConfig.length, 0, '组装失败时不能把半份配置送进去');
  // 指纹仍返回新值，但 `applied: false` 时调用方不写回——下次重载还会重试
  assert.equal(result.fingerprint, 'fp-new');
});

test('指纹没变时返回的 currentFingerprint 不变，供调用方原样写回', () => {
  const { deps } = harness();
  assert.equal(applyLiveConfig(deps).fingerprint, 'fp-a');
});
