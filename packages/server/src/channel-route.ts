/**
 * `/channel` 接口：读通道状态、启动、重启。
 *
 * # 为什么单独一个模块
 *
 * 与 `devices-route.ts`、`memory/routes.ts` 同一条理由：藏在 `index.ts` 的 handler
 * 里就只能靠起真进程来验证，而 `index.ts` 一被 import 就会 `main()` 起服务、连小米。
 * 抽出来后状态码与响应体可以直接断言。
 *
 * # 三个动作的语义为什么不同
 *
 * - `GET`：只读状态。页面轮询它来显示「启动中 / 已就绪 / 失败」。
 * - `POST /channel/start`：**幂等**的「确保在跑」。已就绪不重来、在途不排队，
 *   直接回当前状态——连点两次不能起出第二条轮询（spec「并发操作收敛为一次」）。
 * - `POST /channel/restart`：显式换一次。先停旧循环再按当前配置登录。
 *
 * 状态码：
 * - 200：动作完成或无需动作，响应体带当前状态；
 * - 202：启动进行中（登录还没完成），页面据此显示「启动中」并禁用按钮；
 * - 409：缺配置，**没有尝试启动**，`missing` 列出缺哪几项；
 * - 500：组装或登录失败的真实原因（落进通道状态，服务本身仍在线）。
 *
 * 鉴权不在这里做：`index.ts` 在调用本模块之前已统一判过（与 `/settings` 同档）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type Channel, ChannelNotConfigured } from './channel.js';

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * 处理 `/channel*` 请求。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物）
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export async function handleChannel(
  req: IncomingMessage,
  res: ServerResponse,
  rel: string,
  channel: Channel,
): Promise<boolean> {
  if (rel === '/channel') {
    if (req.method === 'GET') {
      json(res, 200, { ok: true, ...channel.status() });
      return true;
    }
    json(res, 405, {
      ok: false,
      error: '只支持 GET /channel（启动请用 POST /channel/start，重启用 POST /channel/restart）',
    });
    return true;
  }

  if (rel !== '/channel/start' && rel !== '/channel/restart') return false;

  if (req.method !== 'POST') {
    json(res, 405, { ok: false, error: '请用 POST' });
    return true;
  }

  try {
    const status = rel === '/channel/restart' ? await channel.restart() : await channel.start();
    json(res, status.state === 'starting' ? 202 : 200, { ok: true, ...status });
  } catch (error) {
    if (error instanceof ChannelNotConfigured) {
      // 缺配置不是服务端故障：页面要照着 `missing` 给出补配置的入口
      json(res, 409, { ok: false, error: error.message, missing: error.missing });
      return true;
    }
    const message = (error as Error)?.message ?? String(error);
    json(res, 500, { ok: false, error: message });
  }
  return true;
}
