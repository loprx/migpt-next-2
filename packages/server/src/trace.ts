/**
 * 请求链路标识。
 *
 * # 这一层要解决什么
 *
 * 「刚才那一声到底发生了什么」需要把四段——规则判定、工具执行、模型作答、播报——
 * 串成一条线。串起来的前提是它们共用一个标识，而这个标识**不能靠加参数传**：
 * 那要穿过 `chat`、`openai`、`miot` 至少三个包的公共签名，每个调用点都得改，漏一个
 * 就断链（design D5）。
 *
 * `AsyncLocalStorage` 让任意深度的下游代码都能用 `currentTraceId()` 取到当前请求的
 * 标识，**零签名改动**。代价是跨进程不传——所以外部调用方可以自带标识，本模块在
 * 进入时沿用它（`runWithTrace` 的第二个参数）。
 *
 * # 为什么未运行时返回 undefined 而不是新造一个
 *
 * 服务里有些路径确实不在任何请求里（启动自检、定时清理）。给它们凭空造一个标识，
 * 会让「这条记录属于哪个请求」变成假的——而记错的归属比没有记录更糟。所以未运行时
 * 就返回 `undefined`，调用方按「不在链路里」处理（不落库）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * 该请求的上下文采集器。
 *
 * 定义在这里而不是从 `requests-context.ts` 导入：`trace.ts` 是最底层，
 * 谁都可以依赖它，它不该反过来依赖存储。采集实现只要满足这个形状就能挂上来。
 */
/** 链路结局。与 `requests.ts` 的 `RequestOutcome` 同值，在这里声明是为了不反向依赖存储。 */
export type TraceOutcome = 'ok' | 'failed' | 'interrupted';

export interface TraceCapture {
  step(name: string, options?: { ok?: boolean; durationMs?: number; detail?: string }): void;
  finish(options?: { outcome?: TraceOutcome; error?: string }): void;
}

/**
 * 存储的形状。
 *
 * `capture` 可空：采集关闭、存储不可用、或某些内部调用根本不在对话请求里时
 * 都是 `undefined`，调用方按「这次不采集」处理，绝不因此新建一条链路。
 */
interface TraceContext {
  traceId: string;
  capture?: TraceCapture;
}

const storage = new AsyncLocalStorage<TraceContext>();

/** 标识的长度上限：外部传进来的值要进库、进日志，不能是任意长度 */
const kTraceIdMax = 64;

/**
 * 生成一个标识。
 *
 * **形状里带生成时间**（`t<base36 时间戳>-<随机段>`），理由与 `sessions.ts` 的会话标识
 * 同一条：请求记录有保留上限，被淘汰的标识查出来必须能说「已超出保留范围」，而不是
 * 「从来没有过」。没有时间戳就只能二选一，而这两种情况给用户的下一步完全相反。
 *
 * 时间戳用 base36 而不是十进制，是为了让标识短一些——它要出现在 URL 路径和页面上。
 */
function generateTraceId(): string {
  const ts = Date.now().toString(36);
  const random = randomUUID().replace(/-/g, '').slice(0, 16);
  return `t${ts}-${random}`;
}

/**
 * 从标识里取回生成时间。
 *
 * 外部调用方自带的标识通常没有这个前缀，返回 `undefined`——调用方据此按「不存在」
 * 处理，而不是硬猜一个时间出来。
 */
export function decodeTraceTs(traceId: string): number | undefined {
  const matched = /^t([0-9a-z]+)-/.exec(String(traceId ?? ''));
  if (!matched) return undefined;
  const digits = matched[1];
  if (!digits) return undefined;
  const ts = Number.parseInt(digits, 36);
  return Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

/**
 * 归一化外部标识。
 *
 * 只保留 URI 安全字符并截断：这个值会出现在 URL 路径（`/api/requests/:traceId`）里，
 * 带斜杠或空格的标识会让「查不到」变成一个查不出的问题。形状不合法时宁可**不用**
 * 外来值、改用新生成的，也不要放一个注定查不到的标识进去。
 */
function normalizeTraceId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return undefined;
  return trimmed.slice(0, kTraceIdMax);
}

/**
 * 在一个链路里执行。
 *
 * @param run 要在链路内执行的函数；同步/异步都可以，返回它的结果
 * @param incoming 外部调用方自带的标识（`X-Trace-Id` 之类）。形状不合法时忽略
 * @returns `run` 的返回值
 *
 * 嵌套调用会**沿用外层标识**，不重新生成：一次提问引发的工具执行与模型作答必须
 * 是同一条链路，否则页面上会看到两条各缺一半的请求。
 */
export function runWithTrace<T>(run: () => T, incoming?: unknown): T {
  const existing = currentTraceId();
  if (existing) return run();
  const traceId = normalizeTraceId(incoming) ?? generateTraceId();
  return storage.run({ traceId }, run);
}

/** 当前链路标识；不在任何链路里时返回 `undefined`（不是新造一个） */
export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

/**
 * 给当前链路挂上采集器。
 *
 * **只对当前 `run` 生效**，不影响别的并发请求。不在任何链路里时是安全空操作：
 * 采集是增强项，挂不上最多是这次没留痕，绝不能因此抛错打断请求。
 *
 * 调用方通常紧跟在进入 `runWithTrace` 之后挂、在 `finally` 里 `finish()`。
 */
export function attachCapture(capture: TraceCapture | undefined): void {
  const store = storage.getStore();
  if (!store) return;
  store.capture = capture;
}

/**
 * 当前链路的采集器；不在链路里、或这次没挂采集时返回 `undefined`。
 *
 * 下游代码（`@mi-gpt/openai` 的采集回调、工具执行）用它把证据归到发起它的
 * 那次请求上——不传参数，也不依赖时间窗猜测。
 *
 * 泛型参数给调用方用：挂上去的实现在 `trace.ts` 眼里只是 `TraceCapture`，
 * 但调用方（`index.ts`）知道自己挂的是 `RequestCapture`，要调 `toolCall` /
 * `modelCall`。让调用方显式说出期望类型，比在每一处 `as` 更清楚。
 */
export function currentCapture<T extends TraceCapture = TraceCapture>(): T | undefined {
  return storage.getStore()?.capture as T | undefined;
}
