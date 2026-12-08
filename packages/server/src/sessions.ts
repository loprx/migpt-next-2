/**
 * 会话：由 `turns` 的时间戳**派生**出来的一段段对话（design D2）。
 *
 * # 为什么不建 `sessions` 表
 *
 * 会话的边界规则本来就只有一条：同一作用域内，两轮之间超过静默阈值就切一段。
 * 蒸馏已经在用同一条规则挑样本。新建一张表意味着**两处各维护一遍分段**，而它们
 * 迟早会分叉——症状是「会话页显示一段、蒸馏却按另一段」，这种自相矛盾比没有这个
 * 页面更难查。
 *
 * 派生还有一个实际好处：保留上限自动继承 `turns` 的保留期与条数裁剪，不需要第二套
 * 配置，也不会出现「轮次被裁掉了、会话还在、摘要永远对不上」。这个保留期是
 * `memory.historyRetention`（默认 7 天，可选到永久）——与「重启后接回多少上下文」的
 * `ttlSeconds` 是两个数，会话页问的是前者。
 *
 * # 会话标识必须自解释
 *
 * 标识是 `scope` + 段首时间戳的编码。这样「查一个已经不存在的会话」能分清两件事：
 * 时间戳还在保留窗口**内**却说没有 → 这个标识本来就不对；时间戳已落在窗口**外**
 * → 它的轮次被清理了。压成一个「不存在」，用户会以为是自己拼错了地址。
 *
 * # 工具集合来自 `tool_calls`
 *
 * 按会话的 `[start, end]` 时间范围查 `tool_calls`。绝不从回答文本里猜「它用了什么
 * 工具」——模型完全可能说「我查一下」而实际什么都没调。
 */
import { type MemoryLogger, normalizeScope, openMemoryDb, toNumber } from './memory/db.js';

/** 与 `turns.ts` 保持一致的失败标记位 */
const kFlagFailed = 1;

/** 单次扫描的行数上限：`turns` 本来就只有「窗口内若干条」，这里是兜底 */
const kScanMax = 5000;
/** 列表默认条数与硬上限 */
const kDefaultLimit = 20;
const kLimitMax = 100;

/** 会话里的一轮 */
export interface SessionTurn {
  ts: number;
  role: 'user' | 'assistant';
  text: string;
  /** 是否是一轮失败（模型报错、被中断）；失败轮次不计入正文条数的语义见 `SessionSummary` */
  failed: boolean;
}

/** 会话摘要：列表一行需要的最小信息 */
export interface SessionSummary {
  id: string;
  scope: string;
  /** 段首时间（毫秒） */
  start: number;
  /** 段尾时间（毫秒） */
  end: number;
  /** 正文轮次条数（不含空白标记） */
  turns: number;
  /** 其中失败的条数 */
  failed: number;
  /** 该时段内真实发生过的工具名（去重、按首次出现排序） */
  tools: string[];
}

/** 会话内一次真实工具调用 */
export interface SessionToolCall {
  ts: number;
  tool: string;
  trigger: string;
  ok: boolean;
  cached: boolean;
  durationMs: number;
  error?: string;
}

export type SessionListResult =
  | {
      kind: 'ok';
      scope: string;
      limit: number;
      offset: number;
      /** 匹配的会话总数（不受分页影响） */
      total: number;
      sessions: SessionSummary[];
    }
  | { kind: 'unavailable'; reason: string };

export type SessionReadResult =
  | { kind: 'ok'; session: SessionSummary; turns: SessionTurn[]; calls: SessionToolCall[] }
  | { kind: 'not-found'; reason: string }
  | { kind: 'evicted'; reason: string }
  | { kind: 'unavailable'; reason: string };

export interface SessionsOptions {
  /** 记忆根目录，库文件是其中的 `memory.db` */
  dir: string;
  /** 作用域，通常是 `MI_DID`；空串表示不过滤 */
  scope: string;
  /** 静默多少毫秒算「这一段结束了」。与蒸馏共用同一个配置，避免两处分段规则分叉 */
  silenceMs: number;
  /**
   * 历史保留窗口（毫秒）：会话页可见范围与「已超出保留范围」判定共用它。
   *
   * 0 表示永久保留（不按时间裁）。它与 `memory.ttlSeconds` 不是一回事：后者只是
   * 重启后接回上下文的窗口，看到这一页的人想查的是「保留多久」，不是「模型记得几句」。
   */
  ttlMs: number;
  log?: MemoryLogger;
  /** 当前时间，测试注入 */
  now?: () => number;
}

interface TurnRow {
  ts: number;
  role: string;
  text: string;
  flags: number;
}

/** 编码会话标识：`scope|start` 的 base64url，可以安全放进路径 */
export function encodeSessionId(scope: string, start: number): string {
  return Buffer.from(`${scope}|${start}`, 'utf8').toString('base64url');
}

/** 解析会话标识；形状不对返回 undefined（调用方报「不存在」而不是「已清理」） */
export function decodeSessionId(id: string): { scope: string; start: number } | undefined {
  try {
    const raw = Buffer.from(id, 'base64url').toString('utf8');
    const at = raw.lastIndexOf('|');
    if (at < 0) return undefined;
    const start = Number(raw.slice(at + 1));
    if (!Number.isFinite(start) || start <= 0) return undefined;
    return { scope: raw.slice(0, at), start };
  } catch {
    return undefined;
  }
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
 * 把正序的轮次切成会话。
 *
 * 判定只有一条：与上一轮的间隔超过静默阈值就另起一段。用 `>` 而不是 `>=`：
 * 恰好等于阈值的两轮仍属同一段，与蒸馏的判定保持一致。
 *
 * 空白文本的行（失败标记）**不单独起段**，但它会推动「上一轮时间」前进——标记本来
 * 就发生在那一轮里。
 */
function segment(
  rows: TurnRow[],
  silenceMs: number,
): Array<{ start: number; end: number; rows: TurnRow[] }> {
  const out: Array<{ start: number; end: number; rows: TurnRow[] }> = [];
  let current: { start: number; end: number; rows: TurnRow[] } | undefined;

  for (const row of rows) {
    const ts = toNumber(row.ts);
    if (!current || ts - current.end > silenceMs) {
      current = { start: ts, end: ts, rows: [row] };
      out.push(current);
      continue;
    }
    current.end = ts;
    current.rows.push(row);
  }

  return out;
}

/**
 * 建一个会话查询器。
 *
 * 与 `toolcalls.ts` 同一条原则：读失败一律退化成可用性说明，绝不抛给路由层。
 */
export function createSessions(options: SessionsOptions) {
  const { dir, log } = options;
  const now = options.now ?? (() => Date.now());
  const silenceMs = Math.max(0, options.silenceMs);
  /** 0 = 永久：窗口判定退化为「ts >= 0」，任何真实时间戳都在窗口内 */
  const ttlMs = Math.max(0, options.ttlMs);
  const wantedScope = options.scope.trim();

  /** 库不可用时的统一答复；`openMemoryDb` 每次都是缓存命中，代价可忽略 */
  const unavailable = (): { kind: 'unavailable'; reason: string } => ({
    kind: 'unavailable',
    reason: '记忆库打不开，会话记录不可用（对话本身不受影响）。',
  });

  /** 读某个作用域窗口内的全部轮次（正序）；失败返回 undefined 让调用方报不可用 */
  const loadRows = (scope: string): TurnRow[] | undefined => {
    const memory = openMemoryDb({ dir, log });
    if (!memory) return undefined;
    try {
      // 走 `turns_scope_ts`：作用域等值 + ts 范围，正是这个索引的形状。
      // 永久保留时 cutoff 为 0：不做时间过滤，扫描量仍由 `kScanMax` 兜底。
      const cutoff = ttlMs > 0 ? now() - ttlMs : 0;
      const rows = memory.db
        .prepare(
          `SELECT ts, role, text, flags FROM turns
            WHERE scope = ? AND ts >= ?
            ORDER BY ts ASC, id ASC LIMIT ?`,
        )
        .all(scope, cutoff, kScanMax) as TurnRow[];
      return rows;
    } catch (error) {
      log?.warn('会话读取失败', { error: (error as Error).message });
      return undefined;
    }
  };

  /** 该时段内真实发生过的工具调用；`tool_calls` 是全局表，按时间切窗口 */
  const loadCalls = (start: number, end: number): SessionToolCall[] => {
    const memory = openMemoryDb({ dir, log });
    if (!memory) return [];
    try {
      const rows = memory.db
        .prepare(
          `SELECT ts, tool, trigger, ok, cached, duration_ms, error FROM tool_calls
            WHERE ts >= ? AND ts <= ? ORDER BY ts ASC, id ASC`,
        )
        .all(start, end) as Array<Record<string, unknown>>;
      return rows.map((row) => {
        const error = row.error;
        return {
          ts: toNumber(row.ts),
          tool: String(row.tool ?? ''),
          trigger: String(row.trigger ?? ''),
          ok: toNumber(row.ok) === 1,
          cached: toNumber(row.cached) === 1,
          durationMs: toNumber(row.duration_ms),
          ...(typeof error === 'string' && error ? { error } : {}),
        };
      });
    } catch (error) {
      log?.warn('会话工具集合读取失败，按无调用处理', { error: (error as Error).message });
      return [];
    }
  };

  /** 作用域列表：不指定时用库里出现过的全部作用域 */
  const listScopes = (): string[] => {
    if (wantedScope) return [normalizeScope(wantedScope)];
    const memory = openMemoryDb({ dir, log });
    if (!memory) return [];
    try {
      const rows = memory.db.prepare('SELECT DISTINCT scope FROM turns').all() as Array<{
        scope?: unknown;
      }>;
      return rows.map((row) => String(row.scope ?? '')).filter(Boolean);
    } catch {
      return [];
    }
  };

  /** 把一段行变成摘要；工具集合只看这一段的时间范围 */
  const toSummary = (
    scope: string,
    seg: { start: number; end: number; rows: TurnRow[] },
  ): SessionSummary => {
    let turns = 0;
    let failed = 0;
    for (const row of seg.rows) {
      // 空白文本是失败标记，它不占正文名额（与 turns.ts 的裁剪口径一致）
      if (!row.text) {
        failed += 1;
        continue;
      }
      turns += 1;
      if (toNumber(row.flags) & kFlagFailed) failed += 1;
    }
    const tools: string[] = [];
    for (const call of loadCalls(seg.start, seg.end)) {
      if (call.tool && !tools.includes(call.tool)) tools.push(call.tool);
    }
    return {
      id: encodeSessionId(scope, seg.start),
      scope,
      start: seg.start,
      end: seg.end,
      turns,
      failed,
      tools,
    };
  };

  /** 全部分段（按开始时间正序），按作用域分别切 */
  const allSegments = (): Array<{
    scope: string;
    seg: { start: number; end: number; rows: TurnRow[] };
  }> => {
    const out: Array<{ scope: string; seg: { start: number; end: number; rows: TurnRow[] } }> = [];
    for (const scope of listScopes()) {
      const rows = loadRows(scope);
      if (!rows) continue;
      for (const seg of segment(rows, silenceMs)) out.push({ scope, seg });
    }
    // 多作用域时要整体按时间排：先按作用域拼再各自倒序，翻页就会把两台的对话掺乱
    out.sort((a, b) => a.seg.start - b.seg.start);
    return out;
  };

  return {
    /**
     * 列表：按**开始时间倒序**，支持分页。
     *
     * 上限被钳时如实回报实际采用的条数（spec: 请求条数超上限要报告）。
     */
    list(query: { limit?: unknown; offset?: unknown } = {}): SessionListResult {
      const limit = clampLimit(query.limit);
      const offset = clampOffset(query.offset);
      // 先确认库可用：库坏了不能表现成「还没有会话」
      if (!openMemoryDb({ dir, log })) return unavailable();

      const segments = allSegments();
      const total = segments.length;
      // 倒序取一页：先整体 reverse 再切片，切片的偏移才是「从最新的开始数」
      const page = segments
        .slice()
        .reverse()
        .slice(offset, offset + limit)
        .map(({ scope, seg }) => toSummary(scope, seg));

      return {
        kind: 'ok',
        scope: wantedScope || '(全部作用域)',
        limit,
        offset,
        total,
        sessions: page,
      } as SessionListResult;
    },

    /** 详情：摘要 + 正序轮次 + 该时段的真实工具调用 */
    read(id: string): SessionReadResult {
      const parsed = decodeSessionId(id);
      // 标识形状不对：这是「地址不对」，不是「已被清理」
      if (!parsed) return { kind: 'not-found', reason: '会话标识无法解析：请从列表里重新进入。' };

      if (!openMemoryDb({ dir, log })) return unavailable();

      const scope = normalizeScope(parsed.scope);
      const rows = loadRows(scope);
      if (rows === undefined) return unavailable();

      const found = segment(rows, silenceMs).find((seg) => seg.start === parsed.start);
      if (found) {
        return {
          kind: 'ok',
          session: toSummary(scope, found),
          turns: found.rows
            // 空白标记不进详情列表：它不是一轮对话，但它的时间已经由失败计数体现
            .filter((row) => !!row.text)
            .map((row) => ({
              ts: toNumber(row.ts),
              role: row.role === 'u' ? ('user' as const) : ('assistant' as const),
              text: row.text,
              failed: (toNumber(row.flags) & kFlagFailed) !== 0,
            })),
          calls: loadCalls(found.start, found.end),
        };
      }

      // 找不到：先看它的时间是否已落在保留窗口之外。
      // 永久保留（ttlMs = 0）时没有「已超出」这一说，一律按「不存在」回答。
      if (ttlMs > 0 && parsed.start < now() - ttlMs) {
        return {
          kind: 'evicted',
          reason: '这个会话已超出记忆保留范围，轮次内容已被清理。',
        };
      }
      return {
        kind: 'not-found',
        reason: '没有这个会话：它可能属于另一个作用域，或轮次已被清理。',
      };
    },
  };
}

export type Sessions = ReturnType<typeof createSessions>;
