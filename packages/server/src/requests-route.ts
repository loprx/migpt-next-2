/**
 * `GET /requests` 与 `GET /requests/:traceId` 接口。
 *
 * # 为什么单独一个模块
 *
 * 与 `sessions-route.ts`、`devices-route.ts` 同一条理由：边界值得被单独测，而藏在
 * `index.ts` 的 handler 内部就只能靠起一个真服务来验证——那会连带拉起音箱轮询。
 *
 * # 四条边界
 *
 * 1. **采集没开时说「采集已关闭」**：返回 `disabled` + 开关名，不是空列表。空列表
 *    看起来像「还没有请求」，用户会去翻库，而真正要做的是打开 `REQUESTS_RECORDS_ENABLED`。
 * 2. **找不到的两种原因要分开**：标识形状不对是「地址不对」，时间已超出保留上限是
 *    「已被清理」。压成一个 404，用户会以为是自己拼错了。前者 404、后者 410。
 * 3. **分页不静默截断**：上限被钳时如实回报实际采用的条数（spec 明确要求）。
 * 4. **按结局筛选要宽容**：传了不认识的值就当没传，而不是返回空页——空页看起来像
 *    「没有失败的请求」，而真相是「筛选条件写错了」。
 *
 * 鉴权不在这里做：`index.ts` 在调用本模块之前已统一判过（与 `/config` 同一档）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { RequestStore } from './requests.js';

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export interface RequestsRouteOptions {
  /** 采集是否开启（配置开关）；关闭时不碰存储，直接答 `disabled` */
  enabled: boolean;
  /** 取请求记录存储；`enabled` 为 false 时不调用 */
  requests: () => RequestStore;
}

/**
 * 处理 `/requests` 与 `/requests/<traceId>` 请求。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物）
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export function handleRequests(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rel: string,
  options: RequestsRouteOptions,
): boolean {
  const isList = rel === '/requests';
  /**
   * 详情只认 `/requests/<id>` 这一段。
   *
   * `/requests/<id>/context` 与 `/requests/contexts` 也以 `/requests/` 开头，
   * 若在这里一并接住，它们会被当成「链路标识是 `t-1/context`」的详情请求，
   * 永远回 404——上下文接口就成了一个查不出的死路。前缀重叠必须先让出去，
   * 由 `handleRequestsContext` 处理（它排在后面）。
   */
  const isContext = rel.endsWith('/context') || rel === '/requests/contexts';
  const isDetail = rel.startsWith('/requests/') && !isContext;
  if (!isList && !isDetail) return false;

  if (req.method !== 'GET') {
    json(res, 405, {
      ok: false,
      error: '请求记录只读：只支持 GET。记录由对话过程自动产生，不接受外部写入或删除。',
    });
    return true;
  }

  // 采集关闭时这一层根本没有数据可言：给开关名，不给空列表
  if (!options.enabled) {
    json(res, 200, { ok: true, disabled: true, reason: 'REQUESTS_RECORDS_ENABLED=0' });
    return true;
  }

  const requests = options.requests();

  if (isList) {
    if (!requests.available) {
      // 存储不可用与「没有请求」是两件事：前者要说原因，别让页面显示成空列表
      json(res, 200, {
        ok: true,
        disabled: true,
        reason: '请求记录存储不可用（记忆库打不开或目录不可写），本进程没有记录任何请求。',
      });
      return true;
    }

    const page = requests.list({
      outcome: url.searchParams.get('outcome') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    });
    json(res, 200, { ok: true, ...page });
    return true;
  }

  // 详情：路径里剩下的那一段就是标识（只含 URI 安全字符，不含斜杠）
  const id = decodeURIComponent(rel.slice('/requests/'.length));
  if (!id) {
    json(res, 400, { ok: false, error: '缺少链路标识' });
    return true;
  }

  const result = requests.read(id);
  if (result.kind === 'unavailable') {
    json(res, 200, { ok: true, disabled: true, reason: result.reason });
    return true;
  }
  if (result.kind === 'evicted') {
    // 410：曾经存在、现在已经不在保留范围内。与 404（从来没有）分开
    json(res, 410, { ok: false, kind: 'evicted', error: result.reason });
    return true;
  }
  if (result.kind === 'not-found') {
    json(res, 404, { ok: false, kind: 'not-found', error: result.reason });
    return true;
  }

  json(res, 200, { ok: true, ...result });
  return true;
}
