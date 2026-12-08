/**
 * `GET /sessions` 与 `GET /sessions/:id` 接口。
 *
 * # 为什么单独一个模块
 *
 * 与 `devices-route.ts`、`memory/routes.ts` 同一条理由：边界值得被单独测，而藏在
 * `index.ts` 的 handler 内部就只能靠起一个真服务来验证——那会连带拉起音箱轮询。
 *
 * # 三条边界
 *
 * 1. **记忆没启用时说「没启用」**：返回 `disabled` + 开关名，不是空列表。空列表
 *    看起来像「还没聊过」，用户会去翻库文件，而真正要做的是打开 `MEMORY_ENABLED`。
 * 2. **找不到的两种原因要分开**：标识形状不对是「地址不对」，时间已超出保留窗口是
 *    「已被清理」。压成一个 404，用户会以为是自己拼错了。
 * 3. **分页不静默截断**：上限被钳时如实回报实际采用的条数（spec 明确要求）。
 *
 * 鉴权不在这里做：`index.ts` 在调用本模块之前已统一判过（与 `/config` 同一档）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Sessions } from './sessions.js';

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export interface SessionsRouteOptions {
  /** 记忆是否启用；关闭时不建查询器，直接答 `disabled` */
  enabled: boolean;
  /** 取会话查询器；`enabled` 为 false 时不调用 */
  sessions: () => Sessions;
  /**
   * 生效的静默阈值（秒），随列表一起回报。
   *
   * 页面的空态说明要写「超过多久算分段」，这个数来自 `memory.distill.silenceSeconds`
   * 且可热改——在页面里写死一个「默认 60 秒」会在改过设置后变成假话。
   */
  silenceSeconds: number;
}

/**
 * 处理 `/sessions` 与 `/sessions/<id>` 请求。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物）
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export function handleSessions(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rel: string,
  options: SessionsRouteOptions,
): boolean {
  const isList = rel === '/sessions';
  const isDetail = rel.startsWith('/sessions/');
  if (!isList && !isDetail) return false;

  if (req.method !== 'GET') {
    json(res, 405, {
      ok: false,
      error: '会话接口只读：只支持 GET。会话由对话过程自动产生，不接受外部写入。',
    });
    return true;
  }

  // 记忆关闭时没有会话这一层可言：给开关名，不给空列表
  if (!options.enabled) {
    json(res, 200, { ok: true, disabled: true, reason: 'MEMORY_ENABLED=0' });
    return true;
  }

  const sessions = options.sessions();

  if (isList) {
    const result = sessions.list({
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    });
    if (result.kind === 'unavailable') {
      // 存储不可用与「没有会话」是两件事：前者要说原因，别让页面显示成空列表
      json(res, 200, { ok: true, disabled: true, reason: result.reason });
      return true;
    }
    json(res, 200, { ok: true, ...result, silenceSeconds: options.silenceSeconds });
    return true;
  }

  // 详情：路径里剩下的那一段就是标识（base64url，不含斜杠）
  const id = decodeURIComponent(rel.slice('/sessions/'.length));
  if (!id) {
    json(res, 400, { ok: false, error: '缺少会话标识' });
    return true;
  }

  const result = sessions.read(id);
  if (result.kind === 'unavailable') {
    json(res, 200, { ok: true, disabled: true, reason: result.reason });
    return true;
  }
  if (result.kind === 'evicted') {
    // 410：资源曾经存在、现在已经不在保留范围内。与 404（从来没有）分开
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
