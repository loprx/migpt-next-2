/**
 * 把链路标识带到响应上（design D9）。
 *
 * # 为什么成功和失败都要带
 *
 * 调试页要让「这条提问」直接跳到「它对应的链路」。只给成功响应加的话，
 * 恰好是最需要排查的那次（502 / 503）反而找不到——而失败时最想看的就是
 * 「模型收到了什么、卡在哪一步」。
 *
 * # 为什么放在响应头与响应体各一份
 *
 * - 响应头：调用方（curl、别的服务）不必解析正文就能接进自己的链路；
 * - 响应体：控制台页面已经解析了 JSON，多读一个字段比读头更省事，
 *   而且页面上要把它存进「本次会话记录」再渲染成跳转按钮。
 *
 * 单独成模块而不是留在 `index.ts` 的 `json()` 里：`index.ts` 一被 import 就
 * 起服务，导不进来；这里的函数可以被直接断言。
 */

import type { ServerResponse } from 'node:http';

import { currentTraceId } from './trace.js';

/** 响应头名：与入口读取的 `x-trace-id` 对称 */
export const kTraceHeader = 'X-Trace-Id';

/**
 * 给响应体加上 `traceId`。
 *
 * 只在正文是一个对象、且自己没有这个键时才加：
 * - 数组与非对象（例如纯文本探活）保持原样，不让每条中间件响应都变形；
 * - 已经有 `traceId` 的不覆盖——那是调用方自己写进去的，更权威。
 */
export function withTrace(body: unknown, traceId: string | undefined): unknown {
  if (!traceId) return body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if ('traceId' in record) return body;
  return { ...record, traceId };
}

/**
 * 写一个 JSON 响应，并把当前链路标识附在头与正文上。
 *
 * 标识在**写响应时现取**，不是进来时缓存：`/ask` 的链路在整个处理过程中都在，
 * 200 与 502 两个出口取到的是同一个值——这正是「失败那次也查得到」的实现前提。
 */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  traceId: string | undefined = currentTraceId(),
): void {
  if (traceId && !res.headersSent) res.setHeader(kTraceHeader, traceId);
  const payload = JSON.stringify(withTrace(body, traceId));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
