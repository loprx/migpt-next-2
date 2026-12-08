/**
 * `GET /devices` 接口：列设备清单、读一台的读数。
 *
 * # 为什么单独一个模块
 *
 * 与 `memory/routes.ts` 同一条理由：这里的边界值得被单独测，而藏在 `index.ts`
 * 的 handler 内部就只能靠起一个真服务来验证——那会连带拉起音箱轮询。
 *
 * 1. **只读**：非 `GET` 一律 405 并说明「开关设备不在本能力范围」。设备接口的
 *    价值是「看一眼」；一旦能被用来下发指令，它就成了一个能用 HTTP 操作家里电器的
 *    入口，那是另一个量级的权限。
 * 2. **关闭时说明关了**：返回 `disabled` 而不是空数组。空清单看起来像「账号下
 *    没有设备」，用户会去米家 App 里找，而真正要做的是改 `DEVICES_ENABLED`。
 * 3. **带 `name` 是读一台、不带是列清单**：同一个路径的两件事靠查询参数区分，
 *    不需要第二个端点。
 *
 * 鉴权不在这里做：`index.ts` 在调用本模块之前已统一判过（与 `/config`、
 * `/tools`、`/memory/*` 同一档）。这里只负责「已有权访问时怎么答」。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Devices } from './devices.js';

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
 * 处理 `/devices` 请求。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物），所以这里不必
 *   关心站点挂在 `/` 还是 `/migpt` 下
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export async function handleDevices(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rel: string,
  devices: Devices,
): Promise<boolean> {
  if (rel !== '/devices') return false;

  if (req.method !== 'GET') {
    json(res, 405, {
      ok: false,
      error: '设备接口只读：只支持 GET。开关设备、调音量这类操作不在本能力范围。',
    });
    return true;
  }

  // 带 name 参数就是读一台的读数；不带就是列清单
  const target = url.searchParams.get('name')?.trim();
  const result = target ? await devices.read(target) : await devices.list();
  json(res, 200, { ok: true, ...result });
  return true;
}
