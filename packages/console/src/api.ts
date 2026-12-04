/**
 * 接口访问层。
 *
 * 只封装既有接口，不新增任何后端路由（proposal 的边界）。所有请求都发给同源的
 * `<前缀>/api/health`、`/config`、`/say`、`/ask`——控制台由服务端同源托管，
 * 因此不需要配置 base URL，也不存在 CORS。
 *
 * 前缀从页面里的 `<meta name="migpt-base">` 读（服务端发出 HTML 时写入）：页面挂
 * 在站点根上还是 `/migpt` 这样的子路径下，由服务端的 `BASE_PATH` 决定，前端不猜。
 *
 * 凭据用既有的 `Authorization: Bearer <API_TOKEN>`（design D4）。
 */

import { apiPrefix } from './base.js';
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
    // 接口统一挂在 `<前缀>/api` 下：这里一次性拼上，下面的调用点都只写 `/health` 这类
    // 相对路径——散着拼前缀，迟早有一处漏掉，症状是那个页面莫名 404。
    response = await fetch(`${apiPrefix()}${path}`, {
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
  /** 当前生效的挂载前缀（`/` 或 `/migpt` 这类子路径） */
  basePath?: string;
  /** 当前生效的接口前缀，例如 `/api` 或 `/migpt/api` */
  apiPrefix?: string;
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

/**
 * 写入配置文件原文。
 *
 * 服务端接受两种载体：JSON `{content, reason}`，或整份 YAML 纯文本。这里发 JSON：
 * 纯文本要靠 `Content-Type` 分辨，而反代改写头部时那条路径会静默失效。
 *
 * 三种结局分开：没变（`changed: false`，200）、写进去并采纳（`applied: true`，200）、
 * 写进去但解析失败（422，服务端保留上一份可用的配置）——最后一种**必须**当成失败
 * 报给用户，否则他手里那份坏配置看起来像保存成功了。
 */
export function saveConfig(content: string, reason?: string, signal?: AbortSignal) {
  return expectOk<RemoteConfig>('/config', {
    method: 'POST',
    body: { content, reason },
    signal,
  });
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
  /** 单条清单项：来源、位置、是否关闭、声明原文（表单靠它预填） */
  entries?: ToolEntry[];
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
 * 清单里的一条工具（`GET /tools` 的 `entries`）。
 *
 * 与 `ToolState` 分开：那个说「这次可用吗、为什么不可用」，这个说「清单里写了什么、
 * 归谁所有、能不能编辑」。画单工具表单只能靠这个。
 */
export interface ToolEntry {
  name: string;
  /** `builtin` = 代码实现，只能开关；`declarative` = 声明对象，可以增删改 */
  kind: 'builtin' | 'declarative';
  /** 1 起的位置，即优先级 */
  position: number;
  disabled: boolean;
  /** 声明式工具的原样声明：表单直接用它预填 */
  declaration?: Record<string, unknown>;
}

/** 单条工具的一次写操作 */
export type ToolEntryAction = 'add' | 'update' | 'remove' | 'enable' | 'disable';

export interface ToolEntryBody {
  action: ToolEntryAction;
  name?: string;
  /** `add` / `update`：完整声明对象 */
  declaration?: Record<string, unknown>;
  /** `add`：1 起的位置，省略则追加到末尾 */
  position?: number;
  reason?: string;
}

/** 工具变量的状态（`GET /settings/tool-env`） */
export interface ToolEnvVar {
  name: string;
  configured: boolean;
  source: 'env' | 'store' | 'missing';
  /** 掩码；未配置时没有。**绝不是完整值** */
  masked?: string;
  inStore: boolean;
  /** 哪些工具的请求头引用了它 */
  tools: string[];
}

export interface ToolEnvResponse {
  ok: boolean;
  available?: boolean;
  file?: string | null;
  vars?: ToolEnvVar[];
  /** 「变量只能用于请求头」这条局限 */
  note?: string;
  results?: Array<{ name: string; ok: boolean; error?: string }>;
  error?: string;
}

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

/**
 * 单条工具的增删改与开关。
 *
 * 走服务端结构化编辑（只动清单里那一项，其余条目连同注释原样留着），因此前端
 * 不需要具备 YAML 解析能力。校验失败抛出的 `ApiError` 消息带条目序位与字段名，
 * 可以直接显示在表单上。
 */
export function saveToolEntry(body: ToolEntryBody, signal?: AbortSignal) {
  return expectOk<ToolsResponse>('/tools', { method: 'POST', body, signal });
}

/** 工具变量：读当前可填的变量与状态 */
export function fetchToolEnv(signal?: AbortSignal) {
  return expectOk<ToolEnvResponse>('/settings/tool-env', { signal });
}

/** 工具变量：写取值（空串等同清除，回落到环境变量或未配置） */
export function saveToolEnv(
  body: { set?: Record<string, string>; unset?: string[] },
  signal?: AbortSignal,
) {
  return expectOk<ToolEnvResponse>('/settings/tool-env', { method: 'PUT', body, signal });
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

/**
 * 一次试调用的结论（`POST /tools/<name>/try`）。
 *
 * `ok` 说的是「这一次拿到可用结果没有」，与 HTTP 状态无关：缺变量、地址被拒、
 * 对方返回 401 都以 200 回来，靠 `reason` 与 `message` 区分——把那三种压成一个
 * 500，页面就只能显示一句「失败」，而三种处境的下一步完全不同。
 */
export interface ToolTryResponse {
  ok: boolean;
  name: string;
  /** 机器原因：`ok` / `disabled` / `missing-env` / `blocked-target` / `network` / `status` / … */
  reason: string;
  /** 面向用户的原因与下一步（服务端已按原因写好，前端原样显示） */
  message: string;
  /** 成功时的结果摘要 */
  text?: string;
  /** `reply` = 工具要逐字播报；`context` = 作为参考资料注入 */
  outcome?: 'reply' | 'context';
  missing?: string[];
  status?: number;
  durationMs: number;
}

/**
 * 对一条工具发起试调用。
 *
 * `args` 走工具自己的参数解析，与真实调用同一条路径——试通了就代表问答里也能通。
 * 这次调用**不写对话历史、不落调用记录**：它用来验证配置，不是一次真实使用。
 */
export function tryTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) {
  return expectOk<ToolTryResponse>(`/tools/${encodeURIComponent(name)}/try`, {
    method: 'POST',
    body: { args },
    signal,
  });
}

/** 某一条工具自己的调用记录：只返回这条工具的，其余不混进来 */
export function fetchToolCallsOf(
  name: string,
  params: { limit?: number; offset?: number } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  const suffix = query.toString();
  return expectOk<ToolCallsResponse>(
    `/tools/${encodeURIComponent(name)}/calls${suffix ? `?${suffix}` : ''}`,
    { signal },
  );
}

/* ---------- /devices ---------- */

/**
 * 一台设备在清单里的样子。
 *
 * `readable` 是三态而不是布尔：`no`（查过，这型号本来就不测电，再点也没用）与
 * `unknown`（还没查过，点一下就会去解析）对用户的含义完全不同——把两者压成
 * 「不支持」，会让一台插座被误判成不测电。
 */
export interface DeviceRow {
  name: string;
  model: string;
  online: boolean;
  readable: 'yes' | 'no' | 'unknown';
}

/** 一项读数；`unit` 缺省表示单位未确认（页面据此不显示单位，也不换算） */
export interface DeviceReading {
  slot: string;
  value: number | boolean;
  unit?: string;
  unitConfirmed: boolean;
}

/** 设备清单：要么有设备，要么说明为什么没有 */
export interface DeviceListResponse {
  ok: boolean;
  kind: 'disabled' | 'unavailable' | 'failed' | 'ok';
  reason?: string;
  /** 通道未就绪时缺哪些环境变量名（只有名字，没有取值） */
  missingEnv?: string[];
  devices?: DeviceRow[];
}

/** 单台读数：失败时**不含任何数值** */
export interface DeviceReadResponse {
  ok: boolean;
  kind: 'disabled' | 'unavailable' | 'not-found' | 'failed' | 'ok';
  reason?: string;
  missingEnv?: string[];
  /** 失败发生在哪一步：offline / spec / read / did / empty… 页面据此给不同的下一步 */
  stage?: string;
  name?: string;
  model?: string;
  readings?: DeviceReading[];
  /** 数据时间（毫秒） */
  at?: number;
  /** 是否是间隔内复用的上一次读数，不是新请求 */
  cached?: boolean;
}

/** 列设备清单。不触发任何属性读取 */
export function fetchDevices(signal?: AbortSignal) {
  return expectOk<DeviceListResponse>('/devices', { signal });
}

/**
 * 读一台设备的读数。
 *
 * 目标按名称传：服务端在清单里找**唯一**一台，重名时如实报告而不是猜一个。
 */
export function fetchDeviceReading(name: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ name });
  return expectOk<DeviceReadResponse>(`/devices?${query.toString()}`, { signal });
}

/* ---------- /memory ---------- */

/* ---------- /sessions ---------- */

/**
 * 会话列表里的一行。
 *
 * 会话不是一张表，是由轮次时间戳派生的：`start`/`end` 是这一段的起止，
 * `tools` 只包含这段时间内**真实发生**的调用（模型嘴上说「我查一下」不算）。
 */
export interface SessionRow {
  id: string;
  scope: string;
  start: number;
  end: number;
  turns: number;
  failed: number;
  tools: string[];
}

export interface SessionListResponse {
  ok: boolean;
  /** 记忆关闭或存储不可用：此时**没有** `sessions`，只有原因 */
  disabled?: boolean;
  reason?: string;
  scope?: string;
  /** 服务端实际采用的条数与偏移（请求值被钳时以此为准） */
  limit?: number;
  offset?: number;
  /** 匹配的会话总数，不受分页影响 */
  total?: number;
  sessions?: SessionRow[];
}

/** 会话里的一轮，按时间正序 */
export interface SessionTurn {
  ts: number;
  role: 'user' | 'assistant';
  text: string;
  failed: boolean;
}

/** 会话内一次真实工具调用 */
export interface SessionToolCall {
  ts: number;
  tool: string;
  trigger: string;
  ok: boolean;
  cached: boolean;
  durationMs: number;
  error?: string;
}

export interface SessionDetailResponse {
  ok: boolean;
  disabled?: boolean;
  reason?: string;
  kind?: 'ok' | 'not-found' | 'evicted';
  session?: SessionRow;
  turns?: SessionTurn[];
  calls?: SessionToolCall[];
}

/** 一页会话（按开始时间倒序，最新在前） */
export function fetchSessions(
  params: { limit?: number; offset?: number } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  const suffix = query.toString();
  return expectOk<SessionListResponse>(`/sessions${suffix ? `?${suffix}` : ''}`, { signal });
}

/**
 * 读一个会话的详情。
 *
 * 两种「找不到」由调用方按 HTTP 状态区分（404 / 410），所以这里**不吞掉**错误：
 * 把「地址不对」和「已超出保留范围」压成同一句话，用户会去反复拼那个地址。
 */
export function fetchSession(id: string, signal?: AbortSignal) {
  return expectOk<SessionDetailResponse>(`/sessions/${encodeURIComponent(id)}`, { signal });
}

/* ---------- /requests ---------- */

/**
 * 链路里的一个环节。
 *
 * `step` 是固定英文键（`receive` / `rule` / `tool` / `model` / `speak`），中文名由页面
 * 负责：键进了库，改了会破坏已有记录；显示名随时可以改。
 */
export interface RequestStep {
  step: string;
  ok: boolean;
  durationMs: number;
  detail?: string;
}

/** 一次请求的结局。`interrupted` 是「被中途打断」，既不是成功也不是报错。 */
export type RequestOutcome = 'ok' | 'failed' | 'interrupted';

/** 列表里的一行：不带分段，分段是详情的活 */
export interface RequestRow {
  traceId: string;
  ts: number;
  outcome: RequestOutcome;
  durationMs: number;
  /** 该请求时段内**真实发生**的调用（回查 `tool_calls` 得出，不是从文本推断） */
  tools: string[];
  error?: string;
}

export interface RequestListResponse {
  ok: boolean;
  /** 采集关闭或存储不可用：此时**没有** `requests`，只有原因 */
  disabled?: boolean;
  reason?: string;
  /** 服务端实际采用的条数与偏移（请求值被钳时以此为准） */
  limit?: number;
  offset?: number;
  /** 匹配的总数，不受分页影响 */
  total?: number;
  requests?: RequestRow[];
}

export interface RequestDetail extends RequestRow {
  steps: RequestStep[];
}

export interface RequestDetailResponse {
  ok: boolean;
  disabled?: boolean;
  reason?: string;
  kind?: 'ok' | 'not-found' | 'evicted';
  request?: RequestDetail;
}

/** 一页请求记录（按时间倒序，最新在前），可按结局筛选 */
export function fetchRequests(
  params: { outcome?: RequestOutcome; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
) {
  const query = new URLSearchParams();
  if (params.outcome) query.set('outcome', params.outcome);
  if (params.limit !== undefined) query.set('limit', String(params.limit));
  if (params.offset !== undefined) query.set('offset', String(params.offset));
  const suffix = query.toString();
  return expectOk<RequestListResponse>(`/requests${suffix ? `?${suffix}` : ''}`, { signal });
}

/**
 * 读一条链路的完整详情。
 *
 * 两种「找不到」由调用方按 HTTP 状态区分（404 / 410），所以这里**不吞掉**错误：
 * 把「标识不对」和「已超出保留范围」压成同一句话，用户会去反复拼那个标识。
 */
export function fetchRequest(traceId: string, signal?: AbortSignal) {
  return expectOk<RequestDetailResponse>(`/requests/${encodeURIComponent(traceId)}`, { signal });
}

/**
 * 记忆统计。
 *
 * `disabled: true` 时**没有** `turns`/`facts` 这些字段，只有 `reason`——这是刻意
 * 的：关掉记忆与「记忆是空的」必须能分辨，否则「它怎么什么都不记得」会被误判成
 * 「用得还不够多」。
 */
export interface MemoryStats {
  ok: boolean;
  disabled?: boolean;
  /** 关闭或存储不可用时说明属于哪一种 */
  reason?: string;
  /** 已恢复的工作记忆条数 */
  turns?: number;
  /** 情节（蒸馏摘要）条数 */
  episodes?: number;
  /** 长期事实条数 */
  facts?: number;
  /** 用户否定过的样本条数 */
  negatives?: number;
  /** 蒸馏的开关与今日预算用量 */
  distill?: { enabled: boolean; usedToday: number; dailyBudget: number };
  /**
   * 各层是否启用。
   *
   * 条数为 0 有两种原因：这一类没开，或者开着但还没有内容。前者要改配置，后者
   * 只需要多用几次——页面靠这个字段把它们分开。
   */
  layers?: { episode: boolean; facts: boolean; turns: boolean };
  /** 记忆库所在目录 */
  dir?: string;
}

/** 一条长期事实；`history` 是被替换掉的旧值，按时间正序 */
export interface MemoryFact {
  key: string;
  value: string;
  confidence: number;
  firstSeen: number;
  lastSeen: number;
  history: Array<{ value: string; at: number }>;
}

/** 一条否定样本：用户明确说过「不是这个」的（键, 值） */
export interface MemoryNegative {
  key: string;
  value: string;
  at: number;
}

export interface MemoryFactsResponse {
  ok: boolean;
  disabled?: boolean;
  reason?: string;
  count?: number;
  facts?: MemoryFact[];
  negatives?: MemoryNegative[];
}

/** 删除一条事实的结果；`facts` 是删除后剩余条数 */
export interface MemoryDeleteResponse {
  ok: boolean;
  removed?: { key: string; value: string };
  facts?: number;
}

/** 注入片段预览：`chars` 是片段字符数，`fragment` 是会真正追加到提示词的原文 */
export interface MemoryFragmentResponse {
  ok: boolean;
  disabled?: boolean;
  reason?: string;
  query?: string;
  chars?: number;
  fragment?: string;
}

/** 清除记忆；返回清除**之后**的实况统计，不必再查一次 */
export interface MemoryClearResponse extends MemoryStats {
  keepTurns?: boolean;
}

/** 记忆统计：四类条数 + 蒸馏预算 */
export function fetchMemoryStats(signal?: AbortSignal) {
  return expectOk<MemoryStats>('/memory/stats', { signal });
}

/** 长期事实与否定样本 */
export function fetchMemoryFacts(signal?: AbortSignal) {
  return expectOk<MemoryFactsResponse>('/memory/facts', { signal });
}

/**
 * 删除一条事实。
 *
 * 必须带 `key`；`value` 也带上——服务端在值对不上时返回 409 而不是照删，
 * 因为用户否定的往往是**某个具体的旧值**，删错会让它「忘了正确的事」。
 */
export function deleteMemoryFact(params: { key: string; value?: string }, signal?: AbortSignal) {
  const query = new URLSearchParams({ key: params.key });
  if (params.value !== undefined) query.set('value', params.value);
  return expectOk<MemoryDeleteResponse>(`/memory/facts?${query.toString()}`, {
    method: 'DELETE',
    signal,
  });
}

/**
 * 预览注入片段。
 *
 * `q` 不能为空：服务端会以 400 拒绝，页面应当先拦住这一个，别把空查询发出去。
 */
export function previewMemoryFragment(q: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ q });
  return expectOk<MemoryFragmentResponse>(`/memory/fragment?${query.toString()}`, { signal });
}

/** 清除记忆；`keepTurns` 为 true 时保留最近的工作记忆 */
export function clearMemory(options: { keepTurns?: boolean } = {}, signal?: AbortSignal) {
  return expectOk<MemoryClearResponse>('/memory/clear', {
    method: 'POST',
    body: { keepTurns: options.keepTurns === true },
    signal,
  });
}

/* ---------- /settings ---------- */

/** 生效时机三档；顺序即严重程度（与服务端 `EffectiveLevel` 一致） */
export type SettingLevel = 'instant' | 'instant-interrupts' | 'restart';

/** 取值来源。`env` 压过 `file`，`store` 只用于密钥（落 `settings.db`） */
export type SettingSource = 'env' | 'store' | 'file' | 'default' | 'missing';

export type SettingType =
  | 'boolean'
  | 'number'
  | 'string'
  | 'text'
  | 'enum'
  | 'stringArray'
  | 'secret'
  | 'credential';

/**
 * 一项设置。
 *
 * 字段清单由服务端下发（见 `settings-route.ts` 文件头）：前端**不维护**第二份表，
 * 否则「页面说立即生效、实际要重启」这类不一致迟早出现。
 *
 * `editable` 与 `editableNow` 是两件事：前者是设计判断（这一项归不归页面），后者
 * 还叠加了「是否被环境变量固定」与「写它要不要登录凭据」。原因不同，文案也不同。
 */
export interface SettingsField {
  path: string;
  group: string;
  label: string;
  desc?: string;
  type: SettingType;
  level: SettingLevel;
  editable: boolean;
  /** `editable: false` 时必有，说明「为什么它不归页面」 */
  reason?: string;
  storage: 'config' | 'store' | 'env';
  env?: string;
  /** `instant-interrupts` 必有的后果说明 */
  interrupt?: string;
  options?: string[];
  min?: number;
  max?: number;
  unit?: string;
  cappedBy?: number;

  /** 当前值；密钥类是 `null`（能登录控制台不等于能拿走所有 Key） */
  value: unknown;
  /** 密钥类的掩码，只留末四位 */
  masked?: string;
  /** 密钥类：配没配 */
  configured?: boolean;
  /** 密钥类：值是否在库里（相对环境变量而言） */
  inStore?: boolean;
  source: SettingSource;
  fromEnv: boolean;
  editableNow: boolean;
  /** `editableNow: false` 时的原因，页面必须原样显示，不能只禁用一个控件 */
  lockedReason?: string;
  invalid: boolean;
  invalidReason?: string;
}

export interface SettingsGroup {
  id: string;
  title: string;
  desc: string;
}

export interface SettingsResponse {
  ok: boolean;
  groups: SettingsGroup[];
  fields: SettingsField[];
  /** 全局无效项：含无法归到任何字段上的那些 */
  invalid: string[];
  config: {
    path: string;
    source: string;
    hotReload: boolean;
    /** 保存时要原样带回：用来判断「期间被别人改过没有」 */
    mtime?: string;
    loaded: boolean;
    error: string | null;
  };
  secrets: {
    /** 库不可用时只能改环境变量，页面要说明 */
    available: boolean;
    file: string | null;
  };
  auth: {
    /** 没有登录凭据时密钥与模型地址不可写（design D3b） */
    gateOpen: boolean;
  };
}

/** 一项写入的结果；失败项带具体原因，其余项照常生效（spec: 单项无效不整体失败） */
export interface SettingsItemResult {
  path: string;
  ok: boolean;
  error?: string;
}

export interface SaveSettingsBody {
  /** 点分路径 → 新值 */
  set?: Record<string, unknown>;
  /** 要恢复默认值的路径（从 `app.yaml` 删键，或清掉库内密钥） */
  unset?: string[];
  /** `GET` 拿到的 `config.mtime`：不一致时服务端返回 409 */
  mtime?: string;
}

export interface SaveSettingsResponse extends SettingsResponse {
  results: SettingsItemResult[];
  changed: { config: boolean; secrets: string[] };
  /** 409 冲突专用：说明是并发改动，页面应提示刷新 */
  conflict?: boolean;
}

/**
 * 读设置：分组 + 字段 + 当前值 + 来源 + 无效项。
 *
 * 密钥只回掩码；小米账号凭据连掩码都不回，只有 `configured`。
 */
export function fetchSettings(signal?: AbortSignal) {
  return expectOk<SettingsResponse>('/settings', { signal });
}

/**
 * 保存设置。
 *
 * 服务端先校验完所有项才动盘，并且逐项回报——所以「部分成功」是正常结局（HTTP 207），
 * 调用方要按 `results` 逐项标红，而不是把整次保存当成失败。`expectOk` 在 207 上
 * 不会抛错（2xx 区间），正好把这个区别留给页面自己判断。
 */
export function saveSettings(body: SaveSettingsBody, signal?: AbortSignal) {
  return expectOk<SaveSettingsResponse>('/settings', { method: 'POST', body, signal });
}
