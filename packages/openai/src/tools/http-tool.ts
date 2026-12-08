/**
 * 声明式 HTTP 工具：用一份声明描述一次外部请求，编译成标准 `AgentTool`。
 *
 * # 为什么需要它
 *
 * 接一个自己的数据源（公司内部接口、自建服务）本该是一分钟的事，现在得写一个
 * 完整实现（`describe`/`matchRule`/`ruleArgs`/`run`，参考 `weather-search.ts`）。
 * 绝大多数需求只是「GET 一个 JSON 接口，取某个字段播报」，不值得为此写插件。
 *
 * # 两条刻意的边界
 *
 * 1. **不执行任何用户提供的代码**。声明里只有字段模板与取值路径，没有函数体、
 *    没有脚本。`{{param}}` 是字符串替换，`${ENV}` 是环境变量引用，两者都在本文件
 *    里被硬编码实现，声明无法扩展它们。
 * 2. **出站地址受限于公网**。回环、链路本地、私网、集群内部域名一律拒绝，且不
 *    建立连接（见 `kBlocked*` 与 `assertPublicTarget`）。集群里跑着数据库与内部
 *    服务，一句手滑的 `http://tour:3306` 就能把它当数据源读——而用户完全可能在
 *    不知情的情况下被诱导这么配。
 *
 * 这是**尽力而为**的防护：DNS 重绑定可以绕过（先解析成公网 IP、连的时候返回
 * 内网地址）。彻底解法需要「解析一次、连同一个 IP」，Node 的 `fetch` 不暴露这一
 * 层。它挡住的是误配置与简单诱导，不是一个多租户安全边界——能改清单的人本来
 * 就持有 `API_TOKEN`。
 *
 * # 凭据只走环境变量
 *
 * 与 `config.ts` 里 `AMAP_API_KEY` 只能来自环境变量同源：清单文件在持久卷上，
 * 会被备份、会被贴进 issue。所以 `request.headers` 里的凭据只能是 `${ENV_NAME}`，
 * 写字面量在校验阶段就被拒绝，且拒绝消息里**不回显**那个字面量。
 */
import { lookup as dnsLookup } from 'node:dns/promises';

import { createLogger } from '@mi-gpt/utils/log';

import type { AgentTool, ToolContext, ToolOutcome } from './types.js';

const log = createLogger('openai');

/** 声明本身有问题（结构、字段、凭据写法）。与「请求失败」是两件事 */
export class HttpToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HttpToolError';
  }
}

/** 参数类型：只支持能塞进 JSON Schema 且能转成字符串的几种 */
export type HttpParamType = 'string' | 'number' | 'integer' | 'boolean';

export interface HttpParam {
  type: HttpParamType;
  description?: string;
  required?: boolean;
  default?: string | number | boolean;
}

export interface HttpToolDeclaration {
  name: string;
  description: string;
  /** 参数名 → 定义。参数名同时是 `{{...}}` 占位符里的名字 */
  params: Record<string, HttpParam>;
  request: {
    method: 'GET' | 'POST';
    /** 支持 `{{param}}` 占位；参数值会按 URL 片段编码 */
    url: string;
    /** 值可用 `${ENV_NAME}` 引用环境变量，也可用 `{{param}}` 引用参数 */
    headers?: Record<string, string>;
    /** 仅 POST；必须是一段合法 JSON，其中的字符串可用 `{{param}}` 占位 */
    body?: unknown;
  };
  extract?: {
    /** 点号路径，如 `data.list.0.aqi`；数字段索引数组 */
    path?: string;
    /** 播报/注入模板，`{{value}}` 为取到的值 */
    template?: string;
  };
  /** 为真时走「直接答复」，用于必须逐字播报的数值类读数 */
  reply?: boolean;
  /** 结果缓存秒数；交给统一的 `runTool` 缓存层 */
  cacheSeconds?: number;
  /** 单次请求超时，上限 10000 */
  timeoutMs?: number;
}

/** 可注入的运行时依赖：测试要能控制环境变量、fetch 与 DNS */
export interface HttpToolDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** 域名 → IP 列表；测试用它避免真的发 DNS 查询 */
  lookup?: (host: string) => Promise<string[]>;
  /** 响应体上限（字节），默认 256 KB */
  maxResponseBytes?: number;
}

/** 默认超时：5 秒足够任意正常 JSON 接口，超过就是对方有问题 */
const kDefaultTimeoutMs = 5000;
/** 超时硬上限：声明里写再大也只按这个走 */
const kMaxTimeoutMs = 10000;
/** 响应体硬上限：JSON 接口的正常响应远小于它 */
const kDefaultMaxResponseBytes = 256 * 1024;

const kMethods = ['GET', 'POST'] as const;
const kParamTypes: HttpParamType[] = ['string', 'number', 'integer', 'boolean'];

/** 环境变量名的合法形状：声明里写错名字要在保存时报错，而不是运行时静默取空 */
const kEnvNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `${...}` 引用；不匹配的 `${` 视为写法错误 */
const kEnvRefPattern = /\$\{([^}]*)\}/g;
/** 残留的 `${` 说明有人写了别的模板语法 */
const kLooseEnvRef = /\$\{(?![A-Za-z_][A-Za-z0-9_]*\})/;

/**
 * 凭据字面量的形状。
 *
 * 只挡最常见的几种（OpenAI 风格前缀、长十六进制、`Bearer <长串>`）。不是完备的
 * 秘密检测器——真正的保障是「本工具只支持 `${ENV}` 这一种凭据写法」，这几条只是
 * 把最容易犯的错在保存时说清楚，而不是等它被贴进 issue。
 */
const kSecretLikePatterns = [
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\b[0-9a-fA-F]{32,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 校验失败统一从这里抛：消息里带条目序位与字段名，方便直接定位 */
function fail(at: string, field: string, reason: string): never {
  throw new HttpToolError(`${at}：声明式工具的 ${field} ${reason}`);
}

function assertNoSecretLiteral(at: string, field: string, value: string) {
  for (const pattern of kSecretLikePatterns) {
    if (pattern.test(value)) {
      // 刻意不回显 value：拒绝消息本身也不能成为泄漏渠道
      fail(
        at,
        field,
        '看起来写入了凭据字面量。凭据必须写成 ${ENV_NAME} 引用环境变量，不能直接写在声明里',
      );
    }
  }
}

/** 解析 ${ENV_NAME} 引用，返回用到的变量名（去重） */
export function envRefsOf(declaration: HttpToolDeclaration): string[] {
  const names = new Set<string>();
  for (const value of Object.values(declaration.request.headers ?? {})) {
    for (const match of String(value).matchAll(kEnvRefPattern)) {
      const name = match[1]?.trim();
      if (name) names.add(name);
    }
  }
  return [...names];
}

/**
 * 校验并归一化一份声明。
 *
 * `at` 是条目在清单里的位置（如「tools 第 2 项」），只用于拼错误消息——这里的
 * 每个错误都要能直接告诉人「去哪一行改什么」。
 */
export function parseHttpDeclaration(raw: unknown, at = '声明式工具'): HttpToolDeclaration {
  if (!isPlainObject(raw)) fail(at, '整体', '必须是对象（形如 { name, description, ... }）');

  const name = text(raw.name);
  if (!name) fail(at, 'name', '缺失。每个工具都必须有一个唯一名字');
  if (/\s/.test(name)) fail(at, 'name', `不能含空白字符（当前是「${name}」）`);

  const description = text(raw.description);
  if (!description) {
    fail(at, 'description', '缺失。说明要写清「什么时候该用它」，模型据此决定要不要调用');
  }

  if (!isPlainObject(raw.params)) {
    fail(at, 'params', '缺失或不是对象。没有参数也要写 params: {}');
  }

  const params: Record<string, HttpParam> = {};
  for (const [key, value] of Object.entries(raw.params)) {
    const paramName = key.trim();
    if (!paramName) fail(at, 'params', '里有一个空参数名');
    if (!isPlainObject(value)) {
      fail(at, `params.${paramName}`, '必须是对象（形如 { type: string, description: ... }）');
    }
    const type = text(value.type) as HttpParamType;
    if (!kParamTypes.includes(type)) {
      fail(at, `params.${paramName}.type`, `只支持 ${kParamTypes.join(' / ')}`);
    }
    const def = value.default;
    if (def !== undefined && !['string', 'number', 'boolean'].includes(typeof def)) {
      fail(at, `params.${paramName}.default`, '只能是字符串、数字或布尔值');
    }
    params[paramName] = {
      type,
      ...(text(value.description) ? { description: text(value.description) } : {}),
      ...(value.required === true ? { required: true } : {}),
      ...(def !== undefined ? { default: def as string | number | boolean } : {}),
    };
  }

  if (!isPlainObject(raw.request)) fail(at, 'request', '缺失或不是对象');
  const method = text(raw.request.method).toUpperCase();
  if (!kMethods.includes(method as (typeof kMethods)[number])) {
    fail(at, 'request.method', `只支持 ${kMethods.join(' / ')}`);
  }

  const url = text(raw.request.url);
  if (!url) fail(at, 'request.url', '缺失。必须给出请求地址，可用 {{参数名}} 占位');
  if (!/^https?:\/\//i.test(url)) {
    fail(at, 'request.url', '必须以 http:// 或 https:// 开头');
  }
  assertNoSecretLiteral(at, 'request.url', url);

  const headers: Record<string, string> = {};
  if (raw.request.headers !== undefined) {
    if (!isPlainObject(raw.request.headers)) fail(at, 'request.headers', '必须是对象');
    for (const [key, value] of Object.entries(raw.request.headers)) {
      const headerName = key.trim();
      if (!headerName) fail(at, 'request.headers', '里有一个空头名');
      const headerValue = String(value ?? '');
      if (kLooseEnvRef.test(headerValue)) {
        fail(
          at,
          `request.headers.${headerName}`,
          '里的 ${...} 写法不合法，环境变量名只能是字母、数字与下划线',
        );
      }
      for (const match of headerValue.matchAll(kEnvRefPattern)) {
        const envName = match[1]?.trim() ?? '';
        if (!kEnvNamePattern.test(envName)) {
          fail(at, `request.headers.${headerName}`, '引用了不合法的环境变量名');
        }
      }
      // 去掉 ${ENV} 之后再查字面量：否则「引用了环境变量」这件事本身会被误判
      assertNoSecretLiteral(
        at,
        `request.headers.${headerName}`,
        headerValue.replace(kEnvRefPattern, ''),
      );
      headers[headerName] = headerValue;
    }
  }

  let body: unknown;
  if (raw.request.body !== undefined) {
    if (method !== 'POST') fail(at, 'request.body', '只在 POST 时可用');
    if (typeof raw.request.body === 'string') {
      try {
        body = JSON.parse(raw.request.body);
      } catch {
        fail(at, 'request.body', '必须是合法 JSON（写成 YAML 对象也可以）');
      }
    } else {
      body = raw.request.body;
    }
  }

  let extract: HttpToolDeclaration['extract'];
  if (raw.extract !== undefined) {
    if (!isPlainObject(raw.extract)) fail(at, 'extract', '必须是对象（形如 { path, template }）');
    const path = text(raw.extract.path);
    const template = typeof raw.extract.template === 'string' ? raw.extract.template : '';
    if (path) {
      for (const segment of path.split('.')) {
        if (!segment.trim()) fail(at, 'extract.path', `不合法（「${path}」里有空段）`);
      }
    }
    if (path || template) {
      extract = { ...(path ? { path } : {}), ...(template ? { template } : {}) };
    }
  }

  const cacheSeconds = raw.cache_seconds;
  if (cacheSeconds !== undefined) {
    const parsed = Math.floor(Number(cacheSeconds));
    if (!Number.isFinite(parsed) || parsed < 0) {
      fail(at, 'cache_seconds', '必须是非负整数（秒）');
    }
  }

  const timeoutMs = raw.timeout_ms;
  let resolvedTimeout = kDefaultTimeoutMs;
  if (timeoutMs !== undefined) {
    const parsed = Math.floor(Number(timeoutMs));
    if (!Number.isFinite(parsed) || parsed <= 0) fail(at, 'timeout_ms', '必须是正整数（毫秒）');
    if (parsed > kMaxTimeoutMs) {
      fail(at, 'timeout_ms', `不能超过 ${kMaxTimeoutMs}（毫秒）`);
    }
    resolvedTimeout = parsed;
  }

  return {
    name,
    description,
    params,
    request: {
      method: method as 'GET' | 'POST',
      url,
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
    },
    ...(extract ? { extract } : {}),
    ...(raw.reply === true ? { reply: true } : {}),
    ...(cacheSeconds !== undefined ? { cacheSeconds: Math.floor(Number(cacheSeconds)) } : {}),
    timeoutMs: resolvedTimeout,
  };
}

/* ---------- 出站地址限制 ---------- */

/** 这些主机名一律拒绝：本机、集群内部、以及平台自己的内部域 */
const kBlockedHostSuffixes = [
  'localhost',
  '.localhost',
  '.svc',
  '.svc.cluster.local',
  '.cluster.local',
  '.internal',
  '.local',
];

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** 判断一个主机名是否被禁（还没解析 DNS，只看字面） */
export function isBlockedHost(host: string): boolean {
  const name = normalizeHost(host);
  if (!name) return true;
  /**
   * 地址字面量要就地判，不能等 DNS 复核。
   *
   * `new URL('http://[::1]/x').hostname` 回来是 `[::1]`（去掉括号是 `::1`），
   * 而 `http://10.1.2.3/` 的 hostname 就是那个 IP 本身——两者都不是「域名」，
   * 走下面的后缀名单一条也匹配不上。漏掉这一步的后果很具体：清单里直接写内网 IP
   * 时请求会真的发出去，而「先解析再复核」对已经是 IP 的目标是空操作。
   */
  if (name.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(name)) return isBlockedIp(name);
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  for (const suffix of kBlockedHostSuffixes) {
    if (name === suffix || name.endsWith(suffix)) return true;
  }
  // 平台注入的实际取值也要挡：有时清单里写的就是那个 IP
  const kubernetesHost = process.env.KUBERNETES_SERVICE_HOST?.trim();
  if (kubernetesHost && normalizeHost(kubernetesHost) === name) return true;
  return false;
}

/** 判断一个 IP 是否落在回环 / 链路本地 / 私网 / 唯一本地地址里 */
export function isBlockedIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp);
  if (!ip) return true;

  // IPv4（含 ::ffff: 映射）
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) {
    const parts = v4.split('.').map((part) => Number(part));
    if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
    const a = parts[0] ?? -1;
    const b = parts[1] ?? -1;
    if (a === 0 || a === 127) return true; // 本网络 / 回环
    if (a === 10) return true; // 私网
    if (a === 172 && b >= 16 && b <= 31) return true; // 私网
    if (a === 192 && b === 168) return true; // 私网
    if (a === 169 && b === 254) return true; // 链路本地（含云平台元数据地址）
    if (a >= 224) return true; // 组播与保留
    return false;
  }

  // IPv6
  if (ip === '::1' || ip === '::') return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true; // 链路本地 fe80::/10
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true; // 唯一本地 fc00::/7
  if (/^ff/i.test(ip)) return true; // 组播
  return false;
}

/** 默认解析器：拿到全部 A/AAAA 记录 */
async function defaultLookup(host: string): Promise<string[]> {
  const records = await dnsLookup(host, { all: true });
  return records.map((record) => record.address);
}

/**
 * 请求发出前的地址检查。
 *
 * 顺序有意为之：先查字面（挡 `localhost`、`*.svc` 这类根本不需要解析的名字），
 * 再解析并复核每一个 IP（挡「公网域名解析到内网地址」）。任一条不过就不建连接。
 */
async function assertPublicTarget(host: string, lookup: (host: string) => Promise<string[]>) {
  if (isBlockedHost(host)) {
    throw new HttpToolError(`目标主机「${normalizeHost(host)}」属于本机或集群内部地址，已拒绝请求`);
  }
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch (error) {
    throw new HttpToolError(
      `无法解析目标主机「${normalizeHost(host)}」：${(error as Error).message}`,
    );
  }
  if (addresses.length === 0) {
    throw new HttpToolError(`目标主机「${normalizeHost(host)}」没有解析到任何地址`);
  }
  for (const address of addresses) {
    if (isBlockedIp(address)) {
      throw new HttpToolError(`目标主机「${normalizeHost(host)}」解析到内网或保留地址，已拒绝请求`);
    }
  }
}

/* ---------- 模板替换与取值 ---------- */

/** `{{name}}` 占位；只认声明的参数名，未声明的原样保留（由校验阶段挡掉） */
function fillTemplate(template: string, values: Record<string, string>, encode = false): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (whole, key: string) => {
    if (!(key in values)) return whole;
    const value = values[key] ?? '';
    return encode ? encodeURIComponent(value) : value;
  });
}

/** 把声明里的 `${ENV}` 换成实际取值；缺失的变量按空串处理（可用性判定已提前拦） */
function fillEnv(template: string, env: NodeJS.ProcessEnv): string {
  return template.replace(kEnvRefPattern, (_whole, name: string) => env[name.trim()] ?? '');
}

/**
 * 递归替换 JSON 模板里的参数占位。
 *
 * 整串就是 `{{param}}` 时保留参数的**类型**（数字仍是数字、布尔仍是布尔）——
 * 否则 `{"count": 5}` 会变成 `{"count": "5"}`，对严格校验的接口是另一回事。
 */
function fillJson(
  value: unknown,
  values: Record<string, string>,
  params: Record<string, HttpParam>,
): unknown {
  if (typeof value === 'string') {
    const sole = value.match(/^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/);
    if (sole) {
      const key = sole[1] ?? '';
      if (!key) return value;
      const raw = values[key];
      if (raw === undefined) return value;
      const type = params[key]?.type;
      if (type === 'number' || type === 'integer') {
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : raw;
      }
      if (type === 'boolean') return raw === 'true';
      return raw;
    }
    return fillTemplate(value, values);
  }
  if (Array.isArray(value)) return value.map((item) => fillJson(item, values, params));
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = fillJson(item, values, params);
    return result;
  }
  return value;
}

/**
 * 按点号路径取值。数字段索引数组，其余取对象字段。
 *
 * 取不到就返回 `undefined`——调用方据此按「这次没拿到」处理，绝不把空串当结果
 * 播报（那会让模型把一个空值当成事实）。
 */
export function pickPath(data: unknown, path: string): unknown {
  if (!path) return data;
  let current: unknown = data;
  for (const segment of path.split('.')) {
    const key = segment.trim();
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
      continue;
    }
    if (!isPlainObject(current)) return undefined;
    if (!(key in current)) return undefined;
    current = current[key];
  }
  return current;
}

/** 把取到的值转成可播报/可注入的文本 */
function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

/* ---------- 响应读取 ---------- */

/** 带体积上限的读取：超出就中止，而不是先把几百兆读进内存再判断 */
async function readLimited(response: Response, maxBytes: number): Promise<string | undefined> {
  /**
   * 先看 `Content-Length`：对方主动报了大小时，连读都不必读。
   *
   * 这条预检不能替代下面的逐块计数——很多接口（流式、chunked）不给这个头，
   * 那时只能边读边数。两者是「省一次读取」与「兜住真实体积」的关系。
   */
  const declared = Number(response.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) return undefined;

  const body = (response as unknown as { body?: AsyncIterable<Uint8Array> }).body;
  if (!body || typeof (body as any)[Symbol.asyncIterator] !== 'function') {
    const raw = await response.text();
    return Buffer.byteLength(raw, 'utf8') > maxBytes ? undefined : raw;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike);
    total += bytes.byteLength;
    if (total > maxBytes) {
      try {
        (body as unknown as { cancel?: () => void }).cancel?.();
      } catch {
        // 取消失败不影响「这次超限」的结论
      }
      return undefined;
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

function timeoutSignal(ms: number): AbortSignal {
  const timeout = (AbortSignal as any)?.timeout;
  if (typeof timeout === 'function') return timeout.call(AbortSignal, ms);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
  return controller.signal;
}

/* ---------- 编译成 AgentTool ---------- */

/**
 * 把模型给的 `arguments` JSON 收窄成本工具声明里的参数。
 *
 * 为什么不能省：模型层执行点是 `tool.parseArgs?.(raw) ?? tool.ruleArgs?.(...) ?? {}`。
 * 没有 `parseArgs` 的声明式工具会直接落到 `{}`——模型传的 `{"q":"sealos"}` 被整体
 * 丢弃，`run` 只能拿到默认值。症状很隐蔽：请求照发，但用的是空参数，调用记录里的
 * 入参摘要也永远是 `{}`，事后完全看不出模型到底传了什么。
 *
 * 只保留声明过的键、按声明的 `type` 归一，其余一律丢掉：声明里没有的参数本来
 * 也进不了 URL/body 的模板，留着只会污染缓存键与调用记录。
 * 解析失败返回 `undefined`，交回调用方按「模型没给可用参数」回落。
 */
export function parseHttpToolArgs(
  declaration: HttpToolDeclaration,
  raw: string,
): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    return undefined;
  }
  // 模型偶尔会把参数包成数组或字符串，那不是可用的入参
  if (!isPlainObject(parsed)) return undefined;

  const args: Record<string, unknown> = {};
  for (const [name, param] of Object.entries(declaration.params)) {
    if (!(name in parsed)) continue;
    const value = (parsed as Record<string, unknown>)[name];
    if (value === undefined || value === null) continue;

    if (param.type === 'string') {
      if (typeof value === 'string') args[name] = value;
      else if (typeof value === 'number' || typeof value === 'boolean') args[name] = String(value);
      continue;
    }
    if (param.type === 'boolean') {
      if (typeof value === 'boolean') args[name] = value;
      else if (value === 'true') args[name] = true;
      else if (value === 'false') args[name] = false;
      continue;
    }
    // number / integer：数字直接留，数字字符串转过去（模型常把数字写成字符串）
    const numeric = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(numeric)) continue;
    args[name] = param.type === 'integer' ? Math.trunc(numeric) : numeric;
  }
  return args;
}

/** 给模型看的函数定义：参数直接转成 JSON Schema */
export function describeHttpTool(declaration: HttpToolDeclaration) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, param] of Object.entries(declaration.params)) {
    properties[name] = {
      type: param.type,
      ...(param.description ? { description: param.description } : {}),
      ...(param.default !== undefined ? { default: param.default } : {}),
    };
    if (param.required) required.push(name);
  }
  return {
    type: 'function' as const,
    function: {
      name: declaration.name,
      description: declaration.description,
      parameters: {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
      },
    },
  };
}

/**
 * 把一份（已校验的）声明编译成一个标准工具。
 *
 * 编译发生在**解析期**（清单保存时），不是执行期：名字冲突、字段缺失这类问题
 * 必须在那时就暴露，而不是等到某次提问才炸。
 */
export function createHttpTool(
  declaration: HttpToolDeclaration,
  deps: HttpToolDeps = {},
): AgentTool {
  const env = deps.env ?? process.env;
  const lookup = deps.lookup ?? defaultLookup;
  const maxBytes = deps.maxResponseBytes ?? kDefaultMaxResponseBytes;
  const envRefs = envRefsOf(declaration);

  /** 缺哪些环境变量 */
  const missingEnv = () => envRefs.filter((name) => !env[name]?.trim());

  return {
    name: declaration.name,

    ...(declaration.cacheSeconds !== undefined ? { cacheSeconds: declaration.cacheSeconds } : {}),

    // 声明里没有开关（开关在清单层），所以只缺凭据时才算不可用
    enabled: () => missingEnv().length === 0,

    unavailableReason: () => {
      const missing = missingEnv();
      if (missing.length === 0) return undefined;
      // 只说变量名，不说取值。变量既可在工具页这条工具的「配置」面板里填，
      // 也可来自部署环境变量——两处都要点到，否则用户会以为只能改环境变量。
      return `缺少变量 ${missing.join('、')}（在工具页这条工具的「配置」面板里填，或设环境变量）`;
    },

    parseArgs: (raw) => parseHttpToolArgs(declaration, raw),

    describe: () => describeHttpTool(declaration),

    async run(args, ctx: ToolContext): Promise<ToolOutcome | undefined> {
      const missing = missingEnv();
      if (missing.length > 0) {
        // 走到这里说明可用集合没把住；不抛错，按「这次没拿到」处理
        log.warn('声明式工具缺少凭据环境变量，跳过', {
          tool: declaration.name,
          missing,
        });
        return { context: '', summary: { reason: 'missing-env', missing } };
      }

      // 1) 参数：先用声明里的默认值，再用模型给的
      const values: Record<string, string> = {};
      for (const [name, param] of Object.entries(declaration.params)) {
        const given = args?.[name];
        const raw =
          given === undefined || given === null || given === '' ? (param.default ?? '') : given;
        values[name] = stringifyValue(raw);
      }

      // 2) 地址与请求头：参数按 URL 片段编码，环境变量按原值
      const url = fillTemplate(declaration.request.url, values, true);
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        return { context: '', summary: { reason: 'bad-url' } };
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        return { context: '', summary: { reason: 'bad-scheme' } };
      }

      const headers: Record<string, string> = {};
      for (const [name, template] of Object.entries(declaration.request.headers ?? {})) {
        headers[name] = fillEnv(fillTemplate(template, values), env);
      }

      // 3) 出站检查：任何一条不过都不建立连接
      try {
        await assertPublicTarget(target.hostname, lookup);
      } catch (error) {
        log.warn('声明式工具请求被地址策略拒绝', {
          tool: declaration.name,
          host: target.hostname,
          error: (error as Error).message,
        });
        return {
          context: '',
          summary: { reason: 'blocked-target', host: target.hostname },
        };
      }

      // 4) 发请求
      const init: RequestInit = {
        method: declaration.request.method,
        headers,
        signal: timeoutSignal(declaration.timeoutMs ?? kDefaultTimeoutMs),
      };
      if (declaration.request.method === 'POST' && declaration.request.body !== undefined) {
        const filled = fillJson(declaration.request.body, values, declaration.params);
        init.body = JSON.stringify(filled);
        if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/json';
        }
      }

      const doFetch = deps.fetchImpl ?? fetch;
      if (typeof doFetch !== 'function') {
        return { context: '', summary: { reason: 'no-fetch' } };
      }

      let response: Response;
      try {
        response = await doFetch(url, init);
      } catch (error) {
        // 超时与网络错误都归成「这次没拿到」，不影响其他工具与普通问答
        log.warn('声明式工具请求失败', {
          tool: declaration.name,
          host: target.hostname,
          error: (error as Error).message,
        });
        return { context: '', summary: { reason: 'network', host: target.hostname } };
      }

      if (!response.ok) {
        log.warn('声明式工具目标服务返回异常状态', {
          tool: declaration.name,
          host: target.hostname,
          status: response.status,
        });
        return { context: '', summary: { reason: 'status', status: response.status } };
      }

      // 5) 读响应（有体积上限）
      let raw: string | undefined;
      try {
        raw = await readLimited(response, maxBytes);
      } catch (error) {
        log.warn('声明式工具响应读取失败', {
          tool: declaration.name,
          error: (error as Error).message,
        });
        return { context: '', summary: { reason: 'read' } };
      }
      if (raw === undefined) {
        log.warn('声明式工具响应体超过上限，已中止', {
          tool: declaration.name,
          maxBytes,
        });
        return { context: '', summary: { reason: 'too-large', maxBytes } };
      }

      // 6) 取值
      const path = declaration.extract?.path ?? '';
      let parsed: unknown;
      try {
        parsed = raw ? JSON.parse(raw) : undefined;
      } catch {
        // 不是 JSON：只有「不声明取值路径」时才把原文当结果，否则无从取值
        if (!path) {
          const body = raw.trim();
          if (!body) return { context: '', summary: { reason: 'empty-body' } };
          return finish(declaration, body, ctx, { reason: 'text' });
        }
        log.warn('声明式工具响应不是合法 JSON', { tool: declaration.name });
        return { context: '', summary: { reason: 'bad-json' } };
      }

      const value: unknown = path ? pickPath(parsed, path) : parsed;
      if (value === undefined || value === null) {
        // 路径取不到：按不可用处理，绝不把空串当结果播报
        log.warn('声明式工具取值路径没有拿到内容', {
          tool: declaration.name,
          path,
        });
        return { context: '', summary: { reason: 'no-value', path } };
      }

      const body = declaration.extract?.template
        ? fillTemplate(declaration.extract.template, { value: stringifyValue(value) })
        : stringifyValue(value);

      if (!body) return { context: '', summary: { reason: 'empty-value', path } };
      return finish(declaration, body, ctx, { path: path || '(根)' });
    },
  };
}

/** 统一收尾：`reply` 走直接答复，否则拼成参考资料 */
function finish(
  declaration: HttpToolDeclaration,
  body: string,
  _ctx: ToolContext,
  summary: Record<string, unknown>,
): ToolOutcome {
  if (declaration.reply) {
    return { kind: 'reply', reason: 'result', text: body, summary: { ...summary } };
  }
  // 参考资料带上工具名与说明：模型需要知道这段内容的来源与用途
  return {
    context: `【${declaration.name}】${declaration.description}\n${body}`,
    summary: { ...summary },
  };
}
