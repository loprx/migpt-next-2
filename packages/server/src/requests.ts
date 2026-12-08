/**
 * 请求链路记录：一行一个请求，分段作为 JSON 列跟随父请求（design D3）。
 *
 * # 为什么分段不单开一张表
 *
 * 「各环节耗时」只在看**一条**请求时才有人关心，从不被单独查询或筛选。为它开一张表
 * 只多一次 join。风险是行变宽，用「最多 N 段 + 每段只存名字/耗时/结局」压住。
 *
 * # 为什么工具集合是**查**出来的而不是**传**进来的
 *
 * `tool_calls` 表已经逐条记下了真实调用（含时间）。把它再沿调用链传一遍，等于同一个
 * 事实有两个来源——而两个来源迟早会分叉（漏传一个出口，页面就会显示「没用工具」而
 * 库里明明有）。所以收尾时按 `[ts, ts + duration]` 窗口**回查**，与会话的工具集合
 * 用同一条口径。
 *
 * # 失败一律退化
 *
 * 与 `toolcalls.ts` 同一条原则：记录是增强项，写不进去最多是「这次没留痕」，绝不能让
 * 一次对话因此失败（spec 明确要求）。库打不开时本对象仍然存在，只是所有方法都是安全
 * 空操作。
 */
import { type MemoryLogger, openMemoryDb, toNumber } from './memory/db.js';
import { decodeTraceTs } from './trace.js';

/** 一次请求的结局。`interrupted` 是「被中途打断」，既不是成功也不是报错。 */
export type RequestOutcome = 'ok' | 'failed' | 'interrupted';

/**
 * 链路里的一个环节。
 *
 * `step` 用固定的英文键（`receive` / `rule` / `tool` / `model` / `speak`），中文名由页面
 * 负责：键进库、进接口，改了会破坏已有记录；显示名随时可以改。
 */
export interface RequestStep {
  step: string;
  /** 这一步是否正常完成 */
  ok: boolean;
  durationMs: number;
  /** 摘要：工具名、错误原因开头之类，不含正文 */
  detail?: string;
}

/**
 * 一次请求从哪进的门。
 *
 * `http` 覆盖 `/ask` 与调试页（同一个接口）；`voice` 是音箱直接说话那一轮。
 * 以前两者在记录里长得一模一样，用户看到两条记录分不出哪条是「刚才那一声」。
 */
export type RequestSource = 'http' | 'voice';

/** 一条记录（写入用） */
export interface RequestEntry {
  traceId: string;
  ts: number;
  outcome: RequestOutcome;
  durationMs: number;
  steps: RequestStep[];
  source?: RequestSource;
  error?: string;
  /** 用户原话摘要（截断，只用于在列表里认出「这一条是哪次提问」） */
  question?: string;
  /** 最终回答摘要（截断；保留小爱原生回答时是它的原话） */
  answer?: string;
}

/** 一条记录（读出用） */
export interface RequestItem {
  traceId: string;
  ts: number;
  outcome: RequestOutcome;
  durationMs: number;
  tools: string[];
  source: RequestSource;
  error?: string;
  /** 用户原话摘要：列表直接展示，不必再打开抽屉才知道这一条问了什么 */
  question?: string;
  /** 最终回答摘要：与 `question` 一起构成「这一轮到底说了什么」 */
  answer?: string;
}

export interface RequestDetail extends RequestItem {
  steps: RequestStep[];
}

export interface RequestFilter {
  outcome?: string;
  limit?: unknown;
  offset?: unknown;
}

export interface RequestPage {
  /** 实际采用的条数（被上限钳过之后的值，如实回报） */
  limit: number;
  offset: number;
  total: number;
  requests: RequestItem[];
}

export type RequestReadResult =
  | { kind: 'ok'; request: RequestDetail }
  | { kind: 'not-found'; reason: string }
  | { kind: 'evicted'; reason: string }
  | { kind: 'unavailable'; reason: string };

export interface RequestStore {
  /** 存储是否可用；false 时 record/list/read 都是安全空操作 */
  readonly available: boolean;
  /** 记一次请求收尾；**永不抛错** */
  record(entry: RequestEntry): void;
  /** 按时间倒序取一页，可按结局筛选 */
  list(filter?: RequestFilter): RequestPage;
  /** 按标识取完整链路；区分「没这个标识」与「已超出保留范围」 */
  read(traceId: string): RequestReadResult;
  /** 当前行数（日志与排障用） */
  size(): number;
}

export interface RequestStoreOptions {
  dir: string;
  maxRows: number;
  log?: MemoryLogger;
}

/** 分页默认条数与硬上限 */
const kDefaultLimit = 30;
const kLimitMax = 100;
/** 每条记录最多保留的分段数：再多也读不动，且它只跟着父请求展示 */
const kStepsMax = 20;
/** 摘要长度上限 */
const kDetailMax = 200;

const kOutcomes = new Set<RequestOutcome>(['ok', 'failed', 'interrupted']);

function clip(value: unknown, max = kDetailMax): string {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function clampLimit(raw: unknown): number {
  const parsed = Math.floor(Number(raw));
  if (!Number.isFinite(parsed) || parsed <= 0) return kDefaultLimit;
  return Math.min(parsed, kLimitMax);
}

function clampOffset(raw: unknown): number {
  const parsed = Math.floor(Number(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * 归一化分段：只管形状，不改语义。
 *
 * 到上限时**保住最后一段**：真实链路的段数是固定的四五段（收下 → 规则 → 工具 → 模型
 * → 播报），`kStepsMax` 只是防行变宽的护栏，撞到它说明上游打点失控。这时候按顺序砍尾
 * 会把「模型作答」「播报」砍掉——恰好是判断这次到底成没成的那两段，页面就会把一次
 * 已经回答过的请求显示成「走到一半」。所以砍中间。
 */
function normalizeSteps(steps: RequestStep[] | undefined): RequestStep[] {
  const list = Array.isArray(steps) ? steps : [];
  const kept =
    list.length > kStepsMax ? [...list.slice(0, kStepsMax - 1), list[list.length - 1]] : list;

  const out: RequestStep[] = [];
  for (const step of kept) {
    const key = clip(step?.step, 40) || '(未命名)';
    out.push({
      step: key,
      ok: step?.ok !== false,
      durationMs: Math.max(0, Math.round(Number(step?.durationMs) || 0)),
      ...(step?.detail ? { detail: clip(step.detail) } : {}),
    });
    if (out.length >= kStepsMax) break;
  }
  return out;
}

/** 行 → 列表项形状：列表与详情共用，避免两处漏字段（例如只有列表带原话） */
function rowToItem(row: Record<string, unknown>): RequestItem {
  const error = row.error;
  const question = row.question;
  const answer = row.answer;
  return {
    traceId: String(row.trace_id ?? ''),
    ts: toNumber(row.ts),
    outcome: (String(row.outcome ?? 'failed') as RequestOutcome) ?? 'failed',
    durationMs: toNumber(row.duration_ms),
    tools: String(row.tools ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    source: row.source === 'voice' ? 'voice' : 'http',
    ...(typeof error === 'string' && error ? { error } : {}),
    ...(typeof question === 'string' && question ? { question } : {}),
    ...(typeof answer === 'string' && answer ? { answer } : {}),
  };
}

/**
 * 建一个请求记录存储。
 *
 * **总是返回对象**：库打不开时 `available` 为 false，所有方法退化成空操作，调用方
 * 不必判空。
 */
export function createRequestStore(options: RequestStoreOptions): RequestStore {
  const { dir, log } = options;
  const maxRows = Math.max(1, Math.floor(options.maxRows) || 1);

  const memory = openMemoryDb({ dir, log });
  const db = memory?.db;

  let writeFailing = false;
  /**
   * 本进程已经淘汰到哪个时间点。
   *
   * 用来区分「这条链路从没存在过」与「它已被上限淘汰」：标识里带着生成时间（见
   * `trace.ts` 的 `decodeTraceTs`），比这个水位更早的就是后者。只统计本进程的淘汰，
   * 所以重启后最早的一段时间里，被淘汰的标识会被说成「不存在」——这比反过来
   * （把拼错的地址说成「已清理」）安全，因为后者会让人放弃排查。
   */
  let prunedThrough = 0;

  const countRows = (): number => {
    if (!db) return 0;
    try {
      const row = db.prepare('SELECT COUNT(*) AS n FROM requests').all()[0] as
        | { n?: unknown }
        | undefined;
      return toNumber(row?.n);
    } catch {
      return 0;
    }
  };

  /** 只留最新 maxRows 行，返回清完之后的真实行数 */
  const prune = (): number => {
    if (!db) return 0;
    try {
      // 先记下将被删掉的最新一行的时间：它之后就是「已超出保留范围」的分界
      const boundary = db
        .prepare(
          `SELECT MAX(ts) AS ts FROM requests WHERE id NOT IN (
             SELECT id FROM requests ORDER BY id DESC LIMIT ?
           )`,
        )
        .all(maxRows)[0] as { ts?: unknown } | undefined;
      const cut = toNumber(boundary?.ts);
      if (cut > prunedThrough) prunedThrough = cut;

      db.prepare(
        `DELETE FROM requests WHERE id NOT IN (
           SELECT id FROM requests ORDER BY id DESC LIMIT ?
         )`,
      ).run(maxRows);
    } catch (error) {
      log?.warn('请求记录清理失败，本次跳过', { error: (error as Error).message });
    }
    return countRows();
  };

  let rows = 0;
  if (!db) {
    log?.warn('请求记录不可用：记忆库打不开，链路采集关闭（对话照常）', { dir });
  } else {
    rows = prune();
  }

  /** 按时间窗回查真实工具调用：与会话的工具集合同一条口径 */
  const toolsInWindow = (start: number, end: number): string[] => {
    if (!db) return [];
    try {
      const items = db
        .prepare('SELECT DISTINCT tool FROM tool_calls WHERE ts >= ? AND ts <= ? ORDER BY ts ASC')
        .all(start, end) as Array<{ tool?: unknown }>;
      return items.map((row) => String(row.tool ?? '')).filter(Boolean);
    } catch {
      // 工具表读不出来不是错误：只是这一条记录不带工具名单
      return [];
    }
  };

  return {
    available: !!db,

    record(entry) {
      if (!db) return;
      try {
        const ts = Math.floor(Number(entry.ts) || Date.now());
        const durationMs = Math.max(0, Math.round(Number(entry.durationMs) || 0));
        const outcome: RequestOutcome = kOutcomes.has(entry.outcome) ? entry.outcome : 'failed';
        const tools = toolsInWindow(ts, ts + durationMs);

        db.prepare(
          `INSERT INTO requests (trace_id, ts, outcome, duration_ms, tools, steps, source, error, question, answer)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          clip(entry.traceId, 64) || '(无标识)',
          ts,
          outcome,
          durationMs,
          tools.join(','),
          JSON.stringify(normalizeSteps(entry.steps)),
          entry.source === 'voice' ? 'voice' : 'http',
          entry.error ? clip(entry.error) : null,
          entry.question ? clip(entry.question) : null,
          entry.answer ? clip(entry.answer) : null,
        );

        writeFailing = false;
        rows += 1;
        if (rows > maxRows) rows = prune();
      } catch (error) {
        // 磁盘满时不要每次请求都刷屏：只告警第一次，成功一次后重置
        if (!writeFailing) {
          writeFailing = true;
          log?.warn('请求记录写入失败，本次不留痕（对话照常返回）', {
            error: (error as Error).message,
          });
        }
      }
    },

    list(filter = {}) {
      const limit = clampLimit(filter.limit);
      const offset = clampOffset(filter.offset);
      const outcome =
        typeof filter.outcome === 'string' && kOutcomes.has(filter.outcome as RequestOutcome)
          ? filter.outcome
          : '';

      if (!db) return { limit, offset, total: 0, requests: [] };

      try {
        const head =
          'SELECT trace_id, ts, outcome, duration_ms, tools, source, error, question, answer FROM requests';
        const items = outcome
          ? (db
              .prepare(`${head} WHERE outcome = ? ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
              .all(outcome, limit, offset) as Array<Record<string, unknown>>)
          : (db
              .prepare(`${head} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
              .all(limit, offset) as Array<Record<string, unknown>>);

        const countRow = (
          outcome
            ? db.prepare('SELECT COUNT(*) AS n FROM requests WHERE outcome = ?').all(outcome)
            : db.prepare('SELECT COUNT(*) AS n FROM requests').all()
        )[0] as { n?: unknown } | undefined;

        return {
          limit,
          offset,
          total: toNumber(countRow?.n),
          requests: items.map((row) => rowToItem(row)),
        };
      } catch (error) {
        log?.warn('请求记录读取失败', { error: (error as Error).message });
        return { limit, offset, total: 0, requests: [] };
      }
    },

    read(traceId) {
      if (!db) {
        return { kind: 'unavailable', reason: '请求记录存储不可用（记忆库打不开或目录不可写）。' };
      }

      const id = String(traceId ?? '').trim();
      if (!id) return { kind: 'not-found', reason: '缺少链路标识。' };

      try {
        const row = db
          .prepare(
            'SELECT trace_id, ts, outcome, duration_ms, tools, steps, source, error, question, answer FROM requests WHERE trace_id = ? ORDER BY ts DESC LIMIT 1',
          )
          .all(id)[0] as Record<string, unknown> | undefined;

        if (row) {
          let steps: RequestStep[] = [];
          try {
            const parsed = JSON.parse(String(row.steps ?? '[]'));
            if (Array.isArray(parsed)) steps = normalizeSteps(parsed as RequestStep[]);
          } catch {
            // 老记录或半行写入：分段读不出来也不该让整条详情失败
            steps = [];
          }
          return {
            kind: 'ok',
            request: { ...rowToItem(row), steps },
          };
        }

        /**
         * 找不到：看它的生成时间是否已在本进程的淘汰水位之前。
         *
         * 标识里带时间戳就是为了这一步——没有它，「已清理」与「地址拼错」只能二选一，
         * 而两种情况给用户的下一步完全相反。
         */
        const ts = decodeTraceTs(id);
        if (ts !== undefined && prunedThrough > 0 && ts <= prunedThrough) {
          return {
            kind: 'evicted',
            reason: '这条链路的详情已超出保留范围，记录已被清理。',
          };
        }

        return {
          kind: 'not-found',
          reason: '没有这条链路的记录：标识不正确，或它不在当前这条记录里。',
        };
      } catch (error) {
        log?.warn('请求记录详情读取失败', { error: (error as Error).message });
        return { kind: 'unavailable', reason: '请求记录读取失败。' };
      }
    },

    size() {
      return countRows();
    },
  };
}

export type RequestStoreHandle = ReturnType<typeof createRequestStore>;

/**
 * 一次请求的链路采集器。
 *
 * 调用方在请求开始时建一个，在关键节点打点，收尾时 `finish()` 一次写入。
 * **任何方法都不抛错**：采集是增强项，它坏了不能让对话失败。
 */
export interface RequestTrace {
  readonly traceId: string;
  /** 记一个环节；同名环节会被合并（取最后一次），避免长循环里刷出几十段 */
  step(name: string, options?: { ok?: boolean; durationMs?: number; detail?: string }): void;
  /** 记用户原话（只留摘要；逐字正文在 `request_contexts`） */
  ask(text: string): void;
  /** 记最终回答（只留摘要；保留小爱原生回答时传它的原话） */
  reply(text: string): void;
  /** 收尾并落库；`outcome` 省略按「有 error 就失败」推断 */
  finish(options?: { outcome?: RequestOutcome; error?: string }): void;
}

export function createRequestTrace(
  store: RequestStore,
  entry: { traceId: string; ts?: number; source?: RequestSource },
): RequestTrace {
  const ts = Math.floor(Number(entry.ts) || Date.now());
  const steps: RequestStep[] = [];
  /** 原话与回答只留摘要：列表要一眼看出「这条问了什么、答了什么」 */
  let question: string | undefined;
  let answer: string | undefined;
  /**
   * 只落一次。
   *
   * 调用方有两种写法：只 `trace.finish()`，或只 `capture.finish()`（后者会转发到这里）。
   * 两个都调时，一次请求会写两行——列表里出现两条一模一样、只差毫秒的记录，
   * 用户会以为是「问了两遍」。以前 `/ask` 与 `/say` 的 `finally` 恰好两个都调。
   */
  let done = false;

  return {
    traceId: entry.traceId,

    ask(text) {
      const clipped = clip(text);
      if (clipped) question = clipped;
    },

    reply(text) {
      const clipped = clip(text);
      if (clipped) answer = clipped;
    },

    step(name, options = {}) {
      const key = clip(name, 40);
      if (!key) return;
      const next: RequestStep = {
        step: key,
        ok: options.ok !== false,
        durationMs: Math.max(0, Math.round(Number(options.durationMs) || 0)),
        ...(options.detail ? { detail: clip(options.detail) } : {}),
      };
      // 同名环节只看最后一次：一个请求里可能多次播报，但链路图上是一段
      const at = steps.findIndex((item) => item.step === key);
      if (at >= 0) steps[at] = next;
      else steps.push(next);
    },

    finish(options = {}) {
      if (done) return;
      done = true;
      const error = options.error ? clip(options.error) : undefined;
      const outcome: RequestOutcome = options.outcome ?? (error ? 'failed' : 'ok');
      store.record({
        traceId: entry.traceId,
        ts,
        outcome,
        durationMs: Date.now() - ts,
        steps,
        ...(entry.source ? { source: entry.source } : {}),
        ...(error ? { error } : {}),
        ...(question !== undefined ? { question } : {}),
        ...(answer !== undefined ? { answer } : {}),
      });
    },
  };
}
