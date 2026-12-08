/**
 * 列模型：把「这个地址 + 这把 Key 能用哪些模型」问出来。
 *
 * # 为什么不是 `client.models.list()`
 *
 * 用 SDK 也能问，但这一步只想发一个 `GET <baseURL>/models`、读一份 JSON。走 SDK
 * 需要把它的 `fetch` 换成测试桩、还要绕开它默认的重试（`maxRetries = 2`，超时时
 * 一次请求会变成三次），而这里要的是「一次就问清，问不到立刻说为什么」。所以直接
 * 用 `fetch`，和声明式工具（`tools/http-tool.ts`）同一条路。
 *
 * # 为什么不套地址策略
 *
 * `http-tool.ts` 挡内网地址，是因为**模型**可以自己拼请求地址；这里的地址是管理员
 * 在设置页填的模型请求地址，也正是每一轮对话真正发往的那台主机。对它套内网黑名单
 * 会把「LM Studio 跑在 192.168.x.x」这类完全正常的自建部署挡在门外，而且与对话
 * 链路的口径不一致（对话能发、列表却说不行）。这道接口在鉴权门之后，与 `/settings`
 * 同档。
 *
 * # 兼容面
 *
 * 只承诺 OpenAI 兼容的 `{ data: [{ id }] }`；对少数供应商的 `{ models: [...] }`
 * 与字符串数组也认。认不出来时返回 `bad-response`，由调用方提示「手动填写模型名」
 * ——列不出来不是错误，模型名本来就可以手填。
 */

/** 一次列模型要用的连接参数；全部现取，热加载后立刻生效 */
export interface ModelListTarget {
  baseURL: string;
  apiKey: string;
  /** 单次请求超时；不填按 10 秒 */
  timeoutMs?: number;
}

/**
 * 机器原因码。
 *
 * 服务端据此给出人话，页面据此决定「要不要保留手动输入」——两者都需要一个稳定的
 * 判别依据，而 `error.message` 是供应商原话，不能当分支条件。
 */
export type ModelListReason =
  | 'missing-base-url'
  | 'missing-api-key'
  | 'unauthorized'
  | 'not-found'
  | 'timeout'
  | 'network'
  | 'bad-response';

export type ModelListResult =
  | { ok: true; models: string[] }
  | {
      ok: false;
      reason: ModelListReason;
      /** 上游 HTTP 状态；网络层失败时没有 */
      status?: number;
      /** 供应商给的原文（截断过），只用于排障，不含请求头 */
      error?: string;
    };

export interface ModelListDeps {
  /** 测试注入用；默认全局 `fetch` */
  fetchImpl?: typeof fetch;
}

const kDefaultTimeoutMs = 10_000;
/** 响应体上限：模型清单是名字列表，1 MB 已经远超任何正常返回 */
const kMaxBytes = 1024 * 1024;

function timeoutSignal(ms: number): AbortSignal {
  const timeout = (AbortSignal as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof timeout === 'function') return timeout.call(AbortSignal, ms);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return controller.signal;
}

/** 从各种常见形状里取模型名：`{data:[{id}]}` / `{models:[...]}` / `['a']` */
export function extractModelIds(raw: unknown): string[] {
  const pick = (item: unknown): string | undefined => {
    if (typeof item === 'string') return item;
    if (!item || typeof item !== 'object') return undefined;
    const record = item as Record<string, unknown>;
    for (const key of ['id', 'name', 'model']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
    return undefined;
  };

  let list: unknown[] | undefined;
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    for (const key of ['data', 'models']) {
      if (Array.isArray(record[key])) {
        list = record[key] as unknown[];
        break;
      }
    }
  }
  if (!list) return [];

  const seen = new Set<string>();
  for (const item of list) {
    const id = pick(item)?.trim();
    if (id) seen.add(id);
  }
  // 按名字排序：供应商的返回顺序没有含义，稳定的顺序才好在下拉里找
  return [...seen].sort((a, b) => a.localeCompare(b));
}

/**
 * 问一次模型列表。
 *
 * 永不抛错：所有失败都折叠成 `{ ok: false, reason }`——调用方是页面上的一个按钮，
 * 它要的是「为什么没列出来」，而不是一个要再翻译一遍的异常。
 */
export async function listModels(
  target: ModelListTarget,
  deps: ModelListDeps = {},
): Promise<ModelListResult> {
  const baseURL = (target.baseURL ?? '').trim();
  const apiKey = (target.apiKey ?? '').trim();
  if (!baseURL) return { ok: false, reason: 'missing-base-url' };
  if (!apiKey) return { ok: false, reason: 'missing-api-key' };

  /**
   * 拼接方式与 SDK 一致：`baseURL` 末尾的 `/` 去掉再补 `/models`。
   * 设置页的说明已经要求以 `/v1` 结尾，这里只兜住多写一个斜杠的常见手误。
   */
  const url = `${baseURL.replace(/\/+$/, '')}/models`;
  const doFetch = deps.fetchImpl ?? fetch;
  if (typeof doFetch !== 'function') return { ok: false, reason: 'network' };

  let response: Response;
  try {
    response = await doFetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: timeoutSignal(target.timeoutMs ?? kDefaultTimeoutMs),
    });
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === 'AbortError' || name === 'TimeoutError') return { ok: false, reason: 'timeout' };
    return { ok: false, reason: 'network', error: (error as Error)?.message };
  }

  if (response.status === 401 || response.status === 403) {
    return { ok: false, reason: 'unauthorized', status: response.status };
  }
  if (response.status === 404) {
    return { ok: false, reason: 'not-found', status: response.status };
  }
  if (!response.ok) {
    return {
      ok: false,
      reason: 'bad-response',
      status: response.status,
      error: (await response.text().catch(() => '')).slice(0, 500),
    };
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { ok: false, reason: 'network', error: (error as Error)?.message };
  }
  if (text.length > kMaxBytes)
    return { ok: false, reason: 'bad-response', status: response.status };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      reason: 'bad-response',
      status: response.status,
      error: text.slice(0, 500),
    };
  }

  const models = extractModelIds(parsed);
  if (models.length === 0) {
    return {
      ok: false,
      reason: 'bad-response',
      status: response.status,
      error: text.slice(0, 500),
    };
  }
  return { ok: true, models };
}
