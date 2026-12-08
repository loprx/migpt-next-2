/**
 * `GET /requests/:traceId/context`、`DELETE /requests/:traceId/context` 与
 * `DELETE /requests/contexts` 接口。
 *
 * # 为什么与详情拆成两个请求
 *
 * 详情摘要（时间、结局、耗时、工具）是「点开就有」的；上下文可能到几十 KB、
 * 七八段。合成一个响应时，上下文一慢，摘要也跟着出不来——而用户下一步往往是
 * 「先看哪一步失败，再看那一步的原文」。拆开之后两块独立加载、独立失败，
 * 与 `console-ui` 既定的「各分区独立」同一条原则。
 *
 * # 四种「没有」必须分开
 *
 * 1. `disabled`：采集关着（`REQUESTS_CONTEXT_ENABLED=0`）——要去开开关；
 * 2. `unavailable`：存储坏了——要去查目录权限或运行时；
 * 3. `evicted`：这条链路已被保留上限挤掉——要去调大保留次数；
 * 4. `none`：这条链路本来就没有上下文（上线前产生、或当时被关掉）。
 *
 * 压成一句「暂无数据」，用户只会照着错的那条去办。
 *
 * 鉴权不在这里做：`index.ts` 在调用本模块之前已统一判过（与 `/config` 同一档）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ContextStore } from './requests-context.js';

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export interface RequestsContextRouteOptions {
  /** 上下文采集是否开启；关闭时不碰存储，直接答 `disabled` */
  enabled: boolean;
  /** 取上下文存储；`enabled` 为 false 时不调用 */
  contexts: () => ContextStore;
}

/**
 * 处理 `/requests/<id>/context` 与 `/requests/contexts`。
 *
 * @param rel 已按挂载前缀归一化的路径（`apiRelativePath` 的产物）
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export function handleRequestsContext(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rel: string,
  options: RequestsContextRouteOptions,
): boolean {
  const isClearAll = rel === '/requests/contexts';
  const isOne = rel.startsWith('/requests/') && rel.endsWith('/context');
  if (!isClearAll && !isOne) return false;

  // 清空全部既支持读「现在有多少条」也支持删；单条既支持读也支持删
  const allowed = isClearAll ? ['GET', 'DELETE'] : ['GET', 'DELETE'];
  if (!allowed.includes(req.method ?? 'GET')) {
    json(res, 405, {
      ok: false,
      error: `上下文接口只支持 ${allowed.join(' / ')}。记录由对话过程产生，不能手工写入。`,
    });
    return true;
  }

  // 采集关闭时这一层根本没有数据可言：给开关名，不给空数组
  if (!options.enabled) {
    json(res, 200, { ok: true, disabled: true, reason: 'REQUESTS_CONTEXT_ENABLED=0' });
    return true;
  }

  const contexts = options.contexts();
  if (!contexts.available) {
    // 存储不可用与「没有上下文」是两件事：前者要说原因，别让页面显示成空
    json(res, 200, {
      ok: true,
      disabled: true,
      reason: '上下文存储不可用（记忆库打不开或目录不可写），本进程没有记录任何上下文。',
    });
    return true;
  }

  if (isClearAll) {
    if (req.method === 'GET') {
      // 「清空全部」要先说清会清掉多少条：先问一次当前链路数，再让用户确认
      const traces = contexts.size();
      json(res, 200, { ok: true, traces });
      return true;
    }
    const removed = contexts.clear();
    json(res, 200, { ok: true, removed, note: `已清空 ${removed} 条链路的上下文。` });
    return true;
  }

  // 路径形如 `/requests/<id>/context`：取中间那一段
  const raw = rel.slice('/requests/'.length, rel.length - '/context'.length);
  let id = '';
  try {
    id = decodeURIComponent(raw);
  } catch {
    // 百分号编码坏了：当作「没有这条链路」，不抛 500
    id = '';
  }
  if (!id) {
    json(res, 400, { ok: false, error: '缺少链路标识' });
    return true;
  }

  if (req.method === 'DELETE') {
    const removed = contexts.remove(id);
    if (removed === 0) {
      // 删一个本来就没有的：成功但如实说「没删到」，与读接口的
      // 「不存在」/「已清理」保持同一口径
      const read = contexts.read(id);
      json(res, 200, { ok: true, removed: 0, kind: read.kind });
      return true;
    }
    json(res, 200, { ok: true, removed });
    return true;
  }

  const result = contexts.read(id);
  if (result.kind === 'unavailable') {
    json(res, 200, { ok: true, disabled: true, reason: result.reason });
    return true;
  }
  if (result.kind === 'evicted') {
    // 410：曾经存在、现在已经不在保留范围内。与 404（从来没有）分开
    json(res, 410, { ok: false, kind: 'evicted', error: result.reason });
    return true;
  }
  if (result.kind === 'none') {
    json(res, 200, { ok: true, kind: 'none', reason: result.reason, segments: [] });
    return true;
  }

  json(res, 200, {
    ok: true,
    kind: 'ok',
    traceId: result.traceId,
    segments: result.segments,
  });
  void url;
  return true;
}
