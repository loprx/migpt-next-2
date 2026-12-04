/**
 * 接口访问层。
 *
 * 只封装既有接口，不新增任何后端路由（proposal 的边界）。所有请求都发给同源的
 * `/health`、`/config`、`/say`、`/ask`——控制台由服务端在 `/console` 托管，
 * 因此不需要配置 base URL，也不存在 CORS。
 *
 * 凭据用既有的 `Authorization: Bearer <API_TOKEN>`（design D4）。
 */

import { getToken } from './token.js';

/**
 * 服务端返回 401 时的专用错误。
 *
 * 单独立一个类型而不是靠 status 判断，是为了让调用方能把它和普通的业务失败分开：
 * 只有它需要「清凭据 + 回登录页」，其余失败都留在当前页面显示原因。
 */
export class UnauthorizedError extends Error {
  constructor(message = '凭据无效或已失效') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

/** 请求失败（非 2xx 且非 401）时携带服务端说明 */
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface RequestOptions {
  method?: string;
  /** JSON 请求体；会被序列化 */
  body?: unknown;
  /** 原始文本请求体（`POST /config` 接受 YAML 原文） */
  rawBody?: string;
  contentType?: string;
  /** 覆盖凭据：登录校验时用候选 token，而不是已保存的那份 */
  token?: string | null;
  signal?: AbortSignal;
}

interface FetchResult<T> {
  status: number;
  data: T;
}

/**
 * 发一次请求并解析 JSON。
 *
 * 不论 2xx 与否都先解析响应体：这个服务的错误也是 JSON（`{ok:false, error}`），
 * 把服务端的具体说明丢掉、只报「请求失败」会让排障无从下手。
 */
async function request<T>(path: string, options: RequestOptions = {}): Promise<FetchResult<T>> {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? getToken() : options.token;

  if (token) headers.Authorization = `Bearer ${token}`;

  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
    headers['Content-Type'] = options.contentType ?? 'text/plain; charset=utf-8';
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['Content-Type'] = 'application/json; charset=utf-8';
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      body,
      signal: options.signal,
      // 同源，但显式声明便于将来换域名时行为不变
      credentials: 'same-origin',
    });
  } catch (error) {
    // 网络层失败（断网、服务未起）与 HTTP 错误分开表达，便于提示不同的下一步
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError(0, `请求未能发出：${(error as Error)?.message ?? '网络错误'}`);
  }

  const text = await response.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // 非 JSON（例如反向代理返回的 HTML 错误页）：保留原文，不要假装解析成功
      data = { ok: response.ok, raw: text };
    }
  }

  if (response.status === 401) {
    const message =
      (data as { error?: string })?.error ?? '未授权：服务端拒绝了这次请求，请检查 API_TOKEN';
    throw new UnauthorizedError(message);
  }

  return { status: response.status, data: data as T };
}

/** 期望成功；非 2xx 抛 ApiError，并带上服务端说明 */
async function expectOk<T>(path: string, options?: RequestOptions): Promise<T> {
  const { status, data } = await request<T>(path, options);
  if (status < 200 || status >= 300) {
    const message = (data as { error?: string })?.error ?? `请求失败（HTTP ${status}）`;
    throw new ApiError(status, message);
  }
  return data;
}

/* ---------- /health ---------- */

/** 词表来源与实际条数 */
export interface WordlistInfo {
  source?: string;
  total?: number;
  [key: string]: unknown;
}

export interface HealthRuntimeConfig {
  path?: string;
  source?: string;
  hotReload?: boolean;
  mtime?: string;
  reloads?: number;
  lastReloadAt?: string;
  lastReason?: string;
  error?: string;
}

export interface Health {
  ok: boolean;
  configured: boolean;
  missingEnv: string[];
  configFile?: { path?: string; loaded?: boolean; error?: string; legacyFile?: string };
  runtimeConfig: HealthRuntimeConfig;
  invalidConfig: string[];
  location: string;
  wordlists?: WordlistInfo;
  uptimeSeconds: number;
  speaker: { ready: boolean; error?: string };
  messagesHandled: number;
}

/** `/health` 免鉴权，任何情况下都能读；它也是唯一无凭据可用的数据源 */
export function fetchHealth(signal?: AbortSignal) {
  return expectOk<Health>('/health', { token: null, signal });
}

/* ---------- /config ---------- */

export interface RemoteConfig {
  ok: boolean;
  path?: string;
  source?: string;
  hotReload?: boolean;
  mtime?: string;
  bytes?: number;
  content?: string;
  loaded?: boolean;
  error?: string;
  invalid?: string[];
  reloads?: number;
  lastReloadAt?: string;
  lastReason?: string;
}

export function fetchConfig(signal?: AbortSignal) {
  return expectOk<RemoteConfig>('/config', { signal });
}

/* ---------- /ask、/say ---------- */

export interface AskResponse {
  ok: boolean;
  question: string;
  answer: string;
  /** 本次是否真的让音箱朗读了 */
  spoke: boolean;
}

/**
 * 提问。
 *
 * `speak` 显式传入而不依赖服务端默认值：接口的默认是 true，若前端省略这个字段，
 * 开关的「关闭」在请求里就无法体现，界面会与实际行为不一致（spec 明确要求）。
 */
export function ask(text: string, speak: boolean, signal?: AbortSignal) {
  return expectOk<AskResponse>('/ask', { method: 'POST', body: { text, speak }, signal });
}

export interface SayResponse {
  ok: boolean;
  spoke: string;
}

/** 让音箱播报一段文本 */
export function say(text: string, signal?: AbortSignal) {
  return expectOk<SayResponse>('/say', { method: 'POST', body: { text }, signal });
}

/* ---------- 登录校验 ---------- */

export type TokenCheck = 'valid' | 'invalid' | 'auth-disabled';

/**
 * 校验一个候选凭据。
 *
 * 用 `GET /config`：它是受保护接口、幂等、无副作用，且在任何部署形态下都存在。
 * `/health` 免鉴权不能用；`/say` 与 `/ask` 有副作用不能拿来试探（design D4）。
 *
 * **同时探测「服务未启用鉴权」**：服务端 `authorized()` 在 `API_TOKEN` 为空时对任何
 * 请求都返回 true。若只发真实凭据，此时任何输入都会「登录成功」，用户会误以为鉴权
 * 正在生效。所以这里再发一次故意错误的随机凭据——它若同样被放行，说明服务根本没设
 * `API_TOKEN`，登录页必须据此给出警告。
 */
export async function checkToken(candidate: string): Promise<TokenCheck> {
  try {
    await expectOk<RemoteConfig>('/config', { token: candidate });
  } catch (error) {
    if (error instanceof UnauthorizedError) return 'invalid';
    throw error;
  }

  // 真实凭据通过了。用一份不可能正确的凭据再试一次：它也被放行就说明鉴权没开。
  const probe = `invalid-probe-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await expectOk<RemoteConfig>('/config', { token: probe });
    return 'auth-disabled';
  } catch (error) {
    if (error instanceof UnauthorizedError) return 'valid';
    throw error;
  }
}

/* ---------- /tools ---------- */

/**
 * 一个工具在清单里的状态。
 *
 * `available: false` 时 `reason` 一定存在，但那两种处境必须分开显示：
 * 清单里关掉了（去改清单），或者开着但缺凭据（去补环境变量）。
 */
export interface ToolState {
  name: string;
  /** `builtin` = 镜像里带实现的工具；`declarative` = 清单里声明的 HTTP 工具 */
  source: 'builtin' | 'declarative';
  /** 在清单里的位置（从 1 开始）：位置即优先级 */
  order: number;
  available: boolean;
  /** 不可用的具体原因；可用时没有这个字段 */
  reason?: string;
}

export interface ToolsResponse {
  ok: boolean;
  source?: string;
  path?: string;
  hotReload?: boolean;
  mtime?: string;
  reloads?: number;
  lastReloadAt?: string;
  lastError?: string;
  /** 启动时文件里的内容就用不上，当前生效的是内置清单 */
  fallback?: boolean;
  /** 当前清单原文：编辑抽屉直接用它预填，不必再取一次 */
  content?: string;
  tools?: ToolState[];
  records?: { enabled?: boolean; maxRows?: number };
}

/** 一条工具调用记录（服务端只存摘要，不存正文） */
export interface ToolCallItem {
  ts: number;
  tool: string;
  /** `规则命中` 或 `模型判定需要` */
  trigger: string;
  ok: boolean;
  cached: boolean;
  durationMs: number;
  argsDigest: string;
  error?: string;
}

export interface ToolCallsResponse {
  ok: boolean;
  /** 记录功能关闭时为 true，此时 `reason` 说明为什么关闭 */
  disabled?: boolean;
  reason?: string;
  limit?: number;
  offset?: number;
  total?: number;
  calls?: ToolCallItem[];
  error?: string;
}

/** 一次启停/排序操作；服务端在**当前清单结构上**应用它，前端不需要解析 YAML */
export interface ToolOp {
  op: 'enable' | 'disable' | 'move';
  name: string;
  /** 仅 `move`：目标位置，从 1 开始 */
  to?: number;
}

export type SaveToolsBody =
  | { content: string; reason?: string }
  | { ops: ToolOp[]; reason?: string };

/**
 * 读工具清单与状态。
 *
 * `content` 是当前清单原文：编辑抽屉要它，否则页面得自己再请求一次。
 */
export function fetchTools(signal?: AbortSignal) {
  return expectOk<ToolsResponse>('/tools', { signal });
}

/**
 * 保存工具清单。
 *
 * 两种提交共用一条服务端路径（先编译校验 → 再写文件 → 再生效），所以校验失败
 * 抛出的 `ApiError` 消息就是可以直接照改的具体原因（带条目序位）。
 */
export function saveTools(body: SaveToolsBody, signal?: AbortSignal) {
  return expectOk<ToolsResponse>('/tools', { method: 'POST', body, signal });
}

/** 丢弃运行期改动，回到镜像内置版本 */
export function resetTools(signal?: AbortSignal) {
  return expectOk<ToolsResponse>('/tools', { method: 'DELETE', signal });
}

/** 调用记录一页；`limit` 由服务端钳到上限并在响应里如实回报 */
export function fetchToolCalls(
  params: { tool?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.tool) query.set('tool', params.tool);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  const suffix = query.toString();
  return expectOk<ToolCallsResponse>(`/tools/calls${suffix ? `?${suffix}` : ''}`, { signal });
}
