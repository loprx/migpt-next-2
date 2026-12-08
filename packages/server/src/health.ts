import type { WordlistsDescription } from '@mi-gpt/openai';

import { apiBase } from './base-path.js';
import type { AppSettings } from './config.js';
import type { ConfigDescription } from './runtime.js';
import type { ToolsSource } from './tools-store.js';

/**
 * `/health` 的响应体。
 *
 * # 为什么单独一个文件
 *
 * 这个接口是运维唯一的免鉴权观测点，也是 spec 里三条承诺的落点：
 *
 * - 「配置状态可观测」（runtime-config）：加载没有、改过几次、最近一次是怎么来的；
 * - 「改日志级别立即生效」（runtime-config）：`log.level` 读的是 logger 的实时状态；
 * - 「词表可通过健康检查观测」（intent-wordlists）：每类词表的来源与条数。
 *
 * 这些字段以前直接写在 `index.ts` 请求处理里，而 `index.ts` 一被 import 就会
 * `main()` 起服务，于是三个场景都只能靠肉眼验证。抽成纯函数后，测试可以构造
 * 任意状态直接断言响应体，不必真的跑起进程。
 *
 * 入参全部是**已经算好的值**，这里不读环境变量、不查模块状态：调用方（请求处理）
 * 负责取实时值，本函数只负责拼装与保持字段形状稳定。
 */

/** 凭据来源：只有名字与来源，绝不含掩码或明文（`/health` 免鉴权） */
export interface HealthCredentialSource {
  name: string;
  configured: boolean;
  source: 'env' | 'store' | 'missing';
}

/** 日志的当前生效设置（不含任何凭据） */
export interface HealthLogSettings {
  level: string;
  format: string;
  maxField: number;
  llmDump: boolean;
}

/** 工具清单的状态；只取拼装响应需要的字段 */
export interface HealthToolsState {
  source: ToolsSource;
  /** 只读挂载的路径；清单来自设置库时没有这项 */
  path?: string;
  hotReload: boolean;
  reloads: number;
  error?: string;
  /** 当前可用工具数 */
  available: number;
}

export interface HealthInput {
  settings: AppSettings;
  /** `ConfigStore.describe()` 的结果 */
  described: ConfigDescription;
  /** 配置不全时缺失的环境变量名（只有名字） */
  missing: string[];
  /**
   * 同一批缺失项，带「补完之后做什么才生效」。
   *
   * 页面据此分组：`channel` 项配完要点「启动通道」，`model` 项保存即生效。
   * 缺省时响应里给空数组——老调用方只读 `missingEnv`，不受影响。
   */
  missingDetail?: Array<{ name: string; fix: string }> /** 当前配置里写错、已回落默认值的项 */;
  invalid: string[];
  /** 词表尚未装配时为 `undefined` */
  wordlists?: WordlistsDescription;
  credentialSources: HealthCredentialSource[];
  log: HealthLogSettings;
  tools: HealthToolsState;
  /** 请求记录存储是否可用（决定 `tools.records.enabled`） */
  recordsAvailable: boolean;
  speakerReady: boolean;
  speakerError?: string;
  startedAtMs: number;
  messagesHandled: number;
  /** 注入当前时间，测试可断言 `uptimeSeconds`；缺省取 `Date.now()` */
  nowMs?: number;
}

/**
 * 拼出 `/health` 的响应体。
 *
 * 字段形状就是接口契约：键名、`null` 与缺省的用法都不能随意改，控制台按它们
 * 判断要不要显示告警（例如 `tools.lastError` 显式给 `null` 而不是省略键）。
 */
export function buildHealth(input: HealthInput): Record<string, unknown> {
  const {
    settings,
    described,
    missing,
    missingDetail,
    invalid,
    wordlists,
    credentialSources,
    log,
    tools,
    recordsAvailable,
    speakerReady,
    speakerError,
    startedAtMs,
    messagesHandled,
  } = input;
  const nowMs = input.nowMs ?? Date.now();
  const configured = missing.length === 0;

  return {
    ok: configured && speakerReady,
    configured,
    missingEnv: missing,
    missingDetail: missingDetail ?? [],
    credentialSources,
    configFile: settings.configFile,
    runtimeConfig: {
      storage: described.storage,
      available: described.available,
      revision: described.revision,
      reloads: described.reloads,
      lastReloadAt: described.lastReloadAt,
      lastReason: described.lastReason,
      /** 与 `lastReason` 同一件事的页面可读名；没有改过时为 `undefined` */
      lastReasonLabel: describeReloadReason(described.lastReason),
      error: described.error,
      legacyFiles: described.legacyFiles,
    },
    invalidConfig: invalid,
    log,
    location: settings.profile.location || '(未配置)',
    wordlists: wordlists ?? { source: 'builtin', total: 0 },
    tools: {
      source: tools.source,
      path: tools.path,
      hotReload: tools.hotReload,
      reloads: tools.reloads,
      lastError: tools.error ?? null,
      count: tools.available,
      records: { enabled: settings.tools.records.enabled && recordsAvailable },
    },
    /**
     * 请求记录与上下文采集的生效配置。
     *
     * 放在这里而不是只留在设置页：`maxChars` / `maxTraces` 被钳到上限时，用户
     * 需要能看到「实际生效的是多少」，否则调大之后没变化，只会以为功能坏了。
     */
    requests: {
      records: { enabled: settings.requests.enabled, maxRows: settings.requests.maxRows },
      context: {
        enabled: settings.requests.context.enabled,
        maxTraces: settings.requests.context.maxTraces,
        maxChars: settings.requests.context.maxChars,
      },
    },
    uptimeSeconds: Math.round((nowMs - startedAtMs) / 1000),
    speaker: { ready: speakerReady, error: speakerError },
    messagesHandled,
    basePath: settings.basePath,
    apiPrefix: apiBase(settings.basePath),
  };
}

/**
 * 重载来源的页面可读名。
 *
 * spec 要求 `/health` 能看出「最近一次改动的来源」。库里存的 reason 是内部标识
 * （`settings` / `settings-secrets` / `manual`），直接给人看等于让人去翻代码；
 * 这里在响应里补一份说明，同时保留原始值供排障检索。
 *
 * 环境变量不触发重载（要重启），所以不存在 `env` 这一档。
 */
export function describeReloadReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const map: Record<string, string> = {
    boot: '启动装载',
    settings: '页面保存',
    'settings-secrets': '页面保存密钥',
    manual: '手动触发',
  };
  return map[reason];
}
