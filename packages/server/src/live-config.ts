/**
 * 热加载把新配置送进正在运行的引擎。
 *
 * # 为什么单独一个模块
 *
 * 这段逻辑原来写在 `store.onReload` 回调里，而 `index.ts` 一被 import 就会
 * `main()` 起服务——想断言「通道就绪时才调 `applyConfig`」只能起真进程、连真米家。
 * 抽出来后用假的 `applyConfig` 直接断言。
 *
 * # 三条约束
 *
 * 1. **通道没就绪就不送**：`applyConfig` 会重建 `ChatBot`，而没启动时那份配置
 *    还没人用；启动时会按当时的快照重新组装，不会漏掉这次保存。
 * 2. **只有凭据真的变了才重置客户端**：`OpenAI.init` 里是 `this._client ??= ...`，
 *    客户端一旦存在新 Key 就被忽略；但每次都重建会白断连接池。由指纹判定。
 * 3. **组装失败不弄坏在跑的引擎**：留着旧配置继续跑，把原因打出来。
 */
import type { MiGPTConfig } from '@mi-gpt/next';

import type { ChannelState } from './channel.js';
import type { AppSettings } from './config.js';

export interface LiveConfigLogger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

export interface LiveConfigDeps {
  /** 重载后的新快照 */
  settings: AppSettings;
  /** 通道当前状态；不是 `ready` 就跳过 */
  channelState: ChannelState;
  /** 按新快照组装引擎配置；可以抛错（例如模型名被清空） */
  createConfig(): MiGPTConfig;
  /** 把配置送进引擎 */
  applyConfig(config: MiGPTConfig, options: { credentialsChanged: boolean }): void;
  /** 新快照的凭据指纹；与 `currentFingerprint` 不同才重置客户端 */
  fingerprint(): string;
  /** 引擎当前生效的指纹 */
  currentFingerprint: string;
  log: LiveConfigLogger;
}

export interface LiveConfigResult {
  /** 是否真的送进了引擎；false 时不要更新 `currentFingerprint` */
  applied: boolean;
  /** 本次是否重置了模型客户端 */
  credentialsChanged: boolean;
  /** 新快照的指纹；`applied` 后才应写回 */
  fingerprint: string;
  /** 未应用时的原因，便于调用方打日志 */
  skipped?: 'channel-not-ready' | 'assembly-failed';
}

export function applyLiveConfig(deps: LiveConfigDeps): LiveConfigResult {
  const fingerprint = deps.fingerprint();
  const credentialsChanged = fingerprint !== deps.currentFingerprint;

  if (deps.channelState !== 'ready') {
    return { applied: false, credentialsChanged: false, fingerprint, skipped: 'channel-not-ready' };
  }

  try {
    // 组装失败（比如模型名被清空）不能把在跑的引擎弄坏：留着旧配置继续跑
    deps.applyConfig(deps.createConfig(), { credentialsChanged });
  } catch (error) {
    deps.log.error('新配置无法应用到音箱通道，继续用旧配置', { err: error });
    return { applied: false, credentialsChanged: false, fingerprint, skipped: 'assembly-failed' };
  }

  deps.log.info('音箱通道已按新配置生效（轮询未中断）', {
    credentialsChanged: credentialsChanged || undefined,
  });
  return { applied: true, credentialsChanged, fingerprint };
}
