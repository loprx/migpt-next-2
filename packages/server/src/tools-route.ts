/**
 * `POST /tools/<name>/try` 与 `GET /tools/<name>/calls`：单条工具的两件事。
 *
 * # 为什么单独一个模块
 *
 * 与 `devices-route.ts`、`memory/routes.ts` 同一条理由：这里的边界值得被单独测。
 * 藏在 `index.ts` 的 handler 里就只能靠起一个真服务来验证——而那会连带拉起音箱轮询。
 *
 * # 试调用为什么走 `tool.run()`
 *
 * 「试调用」最容易做错的一步是自己另写一份请求逻辑：那样页面说「成功」，真实问
 * 答里却仍然失败（或者反过来），而这条路径存在的全部意义就是**替真实调用做验证**。
 * 所以这里直接调用工具的 `run`，也就是问答链路执行工具时调的那个函数：地址策略、
 * 超时、取值路径、结局类型全部同一套。
 *
 * 不做的只有三件事，都不影响「能不能用」这个结论：
 * 1. **不写对话历史**——试调用不是一轮问答；
 * 2. **不落请求记录**——它不是一次提问；
 * 3. **不写工具调用记录**——记录表是「真实使用」的证据，混进手动试调用就没法
 *    用它回答「这个工具平时到底有没有被模型用到」。这一点由结构保证：本模块
 *    根本拿不到记录写入端口。
 *
 * # 失败必须分开说
 *
 * 「缺变量」「地址被地址策略拒绝」「地址不可达」「目标返回非 2xx」这四种处境，
 * 用户的下一步完全不同（去填变量 / 换地址 / 查对方有没有起来 / 查对方的接口契约）。
 * 只说一句「试调用失败」等于把排查工作原样退回给用户，所以每一种都给出原因与
 * 下一步。工具自己用 `summary.reason` 表达的机器原因在这里翻译成人话。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { AgentTool, ToolContext, ToolOutcome } from '@mi-gpt/openai';

/** 与 `index.ts` 的 `json` 行为一致 */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, limit = 1024 * 64): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 一条工具在清单里的合成状态（`describeToolStates` 的产物子集） */
export interface ToolTryState {
  name: string;
  source: 'builtin' | 'declarative';
  available: boolean;
  reason?: string;
}

/** 一次试调用的结论 */
export interface ToolTryResult {
  /** 「这次拿到了可用结果」 */
  ok: boolean;
  name: string;
  /** 机器原因：`ok` / `disabled` / `missing-env` / `blocked-target` / `network` / `status` / … */
  reason: string;
  /** 面向用户的原因与下一步；成功时说明拿到了什么 */
  message: string;
  /** 成功时的结果摘要（已按声明截断） */
  text?: string;
  /** 结局类型：`reply`（工具要逐字播报）或 `context`（作为参考资料注入） */
  outcome?: 'reply' | 'context';
  /** 缺变量时的变量名；只说名字，不含取值 */
  missing?: string[];
  /** 目标返回非 2xx 时的状态码 */
  status?: number;
  /** 工具自己给的摘要，便于核对「走的是哪条分支」 */
  summary?: Record<string, unknown>;
  durationMs: number;
}

/** 结果摘要最多这么长：够看清取到了什么，又不至于把响应体整个搬进页面 */
const kMaxSummaryChars = 400;

function clip(textValue: string): string {
  const trimmed = textValue.trim();
  return trimmed.length > kMaxSummaryChars ? `${trimmed.slice(0, kMaxSummaryChars)}…` : trimmed;
}

/**
 * 机器原因 → 人话 + 下一步。
 *
 * 每一条都要能独立回答「现在该做什么」：只说「失败」的文案，用户除了反复点没有
 * 别的动作可做。
 */
export function describeTryFailure(
  reason: string,
  summary: Record<string, unknown>,
): ToolTryResult['message'] {
  switch (reason) {
    case 'missing-env': {
      const names = Array.isArray(summary.missing) ? summary.missing.map(String) : [];
      return names.length > 0
        ? `缺变量 ${names.join('、')}：在「工具变量」里填入取值（凭据只能放请求头），或改部署的环境变量。`
        : '缺变量：这条工具的请求头引用了还没填写的变量，先在「工具变量」里补上。';
    }
    case 'blocked-target':
      return `请求地址被地址策略拒绝（${String(summary.host ?? '目标主机')}）：只允许公网地址，回环、私网与集群内部域名都不能作为工具目标。`;
    case 'network':
      return `地址不可达（${String(summary.host ?? '目标主机')}）：连接超时或被拒绝。先确认对方服务的地址、端口与可达性。`;
    case 'status':
      return `目标服务返回 ${String(summary.status ?? '非 2xx')}：请求确实发出去了，是对方拒绝了它。检查接口路径、参数与对方的鉴权要求。`;
    case 'bad-url':
      return '请求地址拼不出合法 URL：检查声明里的地址与 {{参数}} 占位，参数值会按 URL 片段编码。';
    case 'bad-scheme':
      return '请求地址的协议不受支持：只允许 http:// 与 https://。';
    case 'no-fetch':
      return '当前运行环境没有可用的 fetch，无法发起出站请求。';
    case 'read':
      return '读取响应失败：对方在传输过程中断开或响应格式异常。';
    case 'too-large':
      return `响应体超过上限（${String(summary.maxBytes ?? '')} 字节），已中止。请让对方只返回需要的字段。`;
    case 'bad-json':
      return '响应不是合法 JSON，但声明里写了取值路径，因此无从取值。去掉取值路径可按原文播报，或让对方返回 JSON。';
    case 'no-value':
      return `取值路径没有取到内容（${String(summary.path ?? '')}）：检查路径是否与实际响应结构一致。`;
    case 'empty-value':
      return `取值路径取到的是空值（${String(summary.path ?? '')}）：工具会把空值当「没拿到」，不会播报空串。`;
    case 'empty-body':
      return '响应体是空的：对方返回了 2xx 但没有任何内容。';
    case 'disabled':
      return '这条工具已在清单中关闭：先点「启用」再试。';
    case 'no-tool':
      return '清单里没有这条工具：它可能刚被删掉，或名字写错了。';
    case 'clarify':
      return '工具要求补充信息才肯执行（多为缺位置、参数不足）。这类结局属于正常分支，不是配置坏了。';
    // 结局类型的值来自 `ToolReplyOutcome.reason`（下划线），不要写成连字符：
    // 写错了会静默落到 default 分支，后果是「工具自己说的话被换成模板话」
    case 'no_matches':
      return '工具执行了但没查到结果。这属于正常分支，说明配置是通的。';
    case 'unavailable':
      return '工具能跑，但它依赖的外部服务这次不可用。';
    default:
      return `工具没有拿到可用结果（${reason}）。`;
  }
}

/**
 * 把一次 `run` 的结局归一成结论。
 *
 * 两类结局都要能表达失败：`context` 为空说明「调了但没拿到」，`reply` 里
 * `clarify` / `no_matches` / `unavailable` 也不是成功——但它们的文案是工具自己
 * 给的，直接带上最准确。
 */
function toResult(
  name: string,
  outcome: ToolOutcome | undefined,
  durationMs: number,
): ToolTryResult {
  if (!outcome) {
    return {
      ok: false,
      name,
      reason: 'no-outcome',
      message: '工具没有返回任何结局：它可能被自身的开关挡掉了。',
      durationMs,
    };
  }

  const summary = (outcome.summary ?? {}) as Record<string, unknown>;

  if ('kind' in outcome && outcome.kind === 'reply') {
    if (outcome.reason === 'result') {
      return {
        ok: true,
        name,
        reason: 'ok',
        message: '拿到了结果（这条工具会把结果逐字播报，不交给模型改写）。',
        text: clip(outcome.text),
        outcome: 'reply',
        summary,
        durationMs,
      };
    }
    return {
      ok: false,
      name,
      reason: outcome.reason,
      message: outcome.text
        ? `${describeTryFailure(outcome.reason, summary)}（工具原话：${clip(outcome.text)}）`
        : describeTryFailure(outcome.reason, summary),
      outcome: 'reply',
      summary,
      durationMs,
    };
  }

  // 走到这里一定是 `ToolContextOutcome`：`ToolReplyOutcome` 在上面的分支里已经返回
  const context = 'context' in outcome ? (outcome.context ?? '') : '';
  if (context.trim()) {
    return {
      ok: true,
      name,
      reason: 'ok',
      message: '拿到了结果（作为参考资料注入提示词，由模型组织成回答）。',
      text: clip(context),
      outcome: 'context',
      summary,
      durationMs,
    };
  }

  const reason =
    typeof summary.reason === 'string' && summary.reason ? summary.reason : 'empty-context';
  return {
    ok: false,
    name,
    reason,
    message: describeTryFailure(reason, summary),
    ...(Array.isArray(summary.missing) ? { missing: summary.missing.map(String) } : {}),
    ...(typeof summary.status === 'number' ? { status: summary.status } : {}),
    summary,
    durationMs,
  };
}

/** 试调用依赖的端口 */
export interface ToolTryPorts {
  /** 按名取工具；只在**清单全量**里找（含被关闭的），据此区分「没有」与「关掉了」 */
  tool: (name: string) => AgentTool | undefined;
  /** 合成状态：可用性、来源、不可用原因 */
  state: (name: string) => ToolTryState | undefined;
  /** 工具执行上下文：每次都现取，热加载后立刻按新配置执行 */
  context: () => ToolContext;
}

/** 调用记录依赖的端口 */
export interface ToolCallsPort {
  enabled: boolean;
  available: boolean;
  list: (filter: { tool?: string; limit?: number; offset?: number }) => {
    limit: number;
    offset: number;
    total: number;
    calls: unknown[];
    error?: string;
  };
}

/** 路径形状：`/tools/<name>/try` 或 `/tools/<name>/calls` */
const kActionPath = /^\/tools\/([^/]+)\/(try|calls)$/;

/**
 * 处理单工具的试调用与调用记录。
 *
 * @param rel 已按挂载前缀归一化的路径，所以这里不必关心站点挂在 `/` 还是 `/migpt`
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export async function handleToolActions(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  rel: string,
  ports: { try: ToolTryPorts; calls: ToolCallsPort },
): Promise<boolean> {
  const matched = kActionPath.exec(rel);
  if (!matched) return false;

  const name = decodeURIComponent(matched[1] ?? '');
  const action = matched[2];

  /* ---------- 试调用 ---------- */

  if (action === 'try') {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '试调用请用 POST' });
      return true;
    }

    const state = ports.try.state(name);
    if (!state) {
      json(res, 404, { ok: false, error: `清单里没有「${name}」这条工具`, reason: 'no-tool' });
      return true;
    }

    // 关掉的工具不进可用集合，`run` 也拿不到它——先在接口层说清楚，别让它变成一句空失败
    if (state.reason === '已在清单中关闭') {
      json(res, 200, {
        ok: false,
        name,
        reason: 'disabled',
        message: describeTryFailure('disabled', {}),
        durationMs: 0,
      });
      return true;
    }

    let payload: Record<string, unknown> = {};
    if (req.method === 'POST') {
      const raw = await readBody(req).catch(() => '');
      if (raw.trim()) {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
          }
        } catch {
          json(res, 400, { ok: false, error: '请求体不是合法 JSON' });
          return true;
        }
      }
    }

    const tool = ports.try.tool(name);
    if (!tool) {
      json(res, 404, { ok: false, error: `清单里没有「${name}」这条工具`, reason: 'no-tool' });
      return true;
    }

    /**
     * 参数走工具自己的 `parseArgs`（模型那条路也是它）：少写这一层，试调用会用
     * 「模型原样给的字符串」，与真实调用的取值不同——那样「试通了」并不等于
     * 「问答里也能通」。
     */
    const given =
      payload.args && typeof payload.args === 'object' && !Array.isArray(payload.args)
        ? (payload.args as Record<string, unknown>)
        : {};
    const args = tool.parseArgs?.(JSON.stringify(given)) ?? given;

    const startedAt = Date.now();
    let outcome: ToolOutcome | undefined;
    try {
      outcome = await tool.run(args, ports.try.context());
    } catch (error) {
      json(res, 200, {
        ok: false,
        name,
        reason: 'threw',
        message: `工具执行时抛错：${(error as Error)?.message ?? String(error)}`,
        durationMs: Date.now() - startedAt,
      });
      return true;
    }

    // `...toResult` 自带自己的 `ok`（这次拿到了没有），不要在外面再写一个
    json(res, 200, toResult(name, outcome, Date.now() - startedAt));
    return true;
  }

  /* ---------- 单工具调用记录 ---------- */

  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: '调用记录请用 GET' });
    return true;
  }

  // 关闭时明确报「关了」而不是空列表：空列表看起来像「这个工具没人用过」
  if (!ports.calls.enabled || !ports.calls.available) {
    json(res, 200, {
      ok: true,
      disabled: true,
      reason: !ports.calls.enabled
        ? 'TOOLS_RECORDS_ENABLED=0'
        : '调用记录存储不可用（记忆库打不开或目录不可写）',
      tool: name,
    });
    return true;
  }

  const page = ports.calls.list({
    tool: name,
    limit: url.searchParams.get('limit') ?? undefined,
    offset: url.searchParams.get('offset') ?? undefined,
  } as Parameters<ToolCallsPort['list']>[0]);

  json(res, 200, {
    ok: true,
    tool: name,
    limit: page.limit,
    offset: page.offset,
    total: page.total,
    calls: page.calls,
    ...(page.error ? { error: page.error } : {}),
  });
  return true;
}
