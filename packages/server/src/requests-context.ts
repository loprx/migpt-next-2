import { type MemoryLogger, openMemoryDb, toNumber } from './memory/db.js';
/**
 * 请求上下文：一次对话请求「模型看到了什么」的逐段证据。
 *
 * # 它和 `requests.ts` 的分工
 *
 * `requests.ts` 记**摘要**：什么时间、什么结局、多久、用了哪个工具、走到哪一步。
 * 它回答「这次成没成」。本模块记**正文**：逐字发出去的 messages、工具的完整入参
 * 与结果、模型的输出与最终回答。它回答「为什么这么答」。两者按同一个 `traceId`
 * 关联，但彼此独立：摘要清理了正文还在、正文关掉了摘要照旧。
 *
 * # 为什么一行一段，而不是一条链路一个 JSON 列
 *
 * 详情页是按段折叠的（system 提示词常常上千字），一次拉回全部段落也要能分别显示；
 * 而写的时候一条链路可能落 6–8 段，各段形状不同（工具段带参数与结局）。一行一段
 * 让「删一条链路」只是一条 `DELETE WHERE trace_id = ?`，也让列表查询不必背着大字段。
 *
 * # 上限与淘汰都按「链路」算
 *
 * 用户的心智是「保留最近 20 次请求」，不是「保留 20 行」——一次请求本身就有
 * 6–8 行。所以淘汰按 `trace_id` 分组、按每组的最新时间保留前 N 组（design D4）。
 *
 * # 失败一律退化
 *
 * 与 `toolcalls.ts`、`requests.ts` 同一条原则：采集是增强项，写不进去最多是
 * 「这次没留痕」，绝不能让一次对话因此失败。库打不开时本对象仍然存在，
 * 所有方法都是安全空操作。
 */
import { type TraceCapture, type TraceOutcome, decodeTraceTs } from './trace.js';

/** 一段上下文的种类。键进库、进接口，改了会破坏已有记录；中文名由页面负责。 */
export type ContextKind = 'question' | 'rule' | 'input' | 'output' | 'tool' | 'answer';

/** 读出来的一段 */
export interface ContextSegment {
  seq: number;
  kind: ContextKind;
  /** 这一段的显示用途，例如「首次模型输入」「工具注入后的模型输入」 */
  label: string;
  /** 结构化附加信息：模型名、stage、工具名、参数、耗时等 */
  meta: Record<string, unknown>;
  /** 截断前的原始长度 */
  chars: number;
  truncated: boolean;
  body: string;
  ts: number;
}

/**
 * 写入用的一段。
 *
 * `body` 由调用方组装：模型输入是多条消息拼成的可读文本（`formatMessages`），
 * 而不是 JSON——页面上要看的是「模型读到的原文」，不是转义后的字符串。
 */
export interface ContextWrite {
  kind: ContextKind;
  label?: string;
  meta?: Record<string, unknown>;
  body: string;
}

/** 按 trace 读的结果 */
export type ContextReadResult =
  | { kind: 'ok'; traceId: string; segments: ContextSegment[] }
  | { kind: 'none'; reason: string }
  | { kind: 'evicted'; reason: string }
  | { kind: 'unavailable'; reason: string };

export interface ContextStore {
  /** 存储是否可用；false 时所有写都是安全空操作、读返回 unavailable */
  readonly available: boolean;
  /** 追加一段到指定链路；**永不抛错** */
  append(traceId: string, write: ContextWrite): void;
  /** 按标识读全部段落（按 seq 升序） */
  read(traceId: string): ContextReadResult;
  /** 删除一条链路的全部段落，返回删掉的段数 */
  remove(traceId: string): number;
  /** 清空全部，返回清掉的**链路数**（不是段数） */
  clear(): number;
  /** 当前链路数（日志与排障用） */
  size(): number;
  /** 收尾：把 `seq` 归一、触发淘汰。`RequestCapture.finish` 调它 */
  finish(options?: { outcome?: string; error?: string }): void;
}

export interface ContextStoreOptions {
  dir: string;
  /**
   * 现取生效中的上限。
   *
   * 用函数而不是两个数字：这两项都能在设置页改、保存即生效。构造时抓一份快照
   * 的话，用户调大 `maxChars` 之后会发现截断标记还在，只能重启——那正好是本功能
   * 最容易被当成「坏了」的地方。
   */
  resolve: () => { maxTraces: number; maxChars: number };
  /**
   * 写入前的脱敏函数（design D6）。
   *
   * 上下文正文是一个大字符串，日志层那种「按字段名打码」在这里失效——字段名
   * 是 `body`，里面装的可能是任何东西。所以由调用方提供一份「已知凭据取值 →
   * `***`」的字面替换。不提供就等于不脱敏（测试与纯本地场景）。
   */
  redact?: (text: string) => string;
  log?: MemoryLogger;
}

/**
 * 单段截断：保头 60%、保尾 40%（design D5）。
 *
 * 只保头会把**本轮最新的用户消息与刚注入的工具资料**砍掉——那恰好是要查的那段；
 * 只保尾又会丢掉系统提示词，而「提示词有没有注入成功」正是本功能的主要用途。
 * 所以两头都留，尾部配额更大。
 */
export function clipBody(
  body: string,
  maxChars: number,
): { body: string; chars: number; truncated: boolean } {
  const text = typeof body === 'string' ? body : String(body ?? '');
  const limit = Math.max(1, Math.floor(maxChars) || 1);
  if (text.length <= limit) return { body: text, chars: text.length, truncated: false };

  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  const omitted = text.length - limit;
  const marker = `\n…（已截断，原 ${text.length} 字符，省略 ${omitted} 字符）…\n`;
  return {
    body: `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`,
    chars: text.length,
    truncated: true,
  };
}

const kKinds = new Set<ContextKind>(['question', 'rule', 'input', 'output', 'tool', 'answer']);

/** 结构化字段的序列化上限：`meta` 里可能塞进完整入参，不能让它无限长 */
const kMetaMax = 4000;

function encodeMeta(meta: Record<string, unknown> | undefined): string {
  if (!meta) return '{}';
  try {
    const text = JSON.stringify(meta);
    return text.length > kMetaMax
      ? JSON.stringify({ truncated: true, preview: text.slice(0, kMetaMax) })
      : text;
  } catch {
    return '{}';
  }
}

function decodeMeta(raw: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export interface ContextStoreHandle extends ContextStore {}

/**
 * 建一个上下文存储。
 *
 * **总是返回对象**：库打不开时 `available` 为 false，所有方法退化成空操作，
 * 调用方不必判空。
 */
export function createContextStore(options: ContextStoreOptions): ContextStoreHandle {
  const { dir, log } = options;
  const redact = options.redact ?? ((text: string) => text);
  /** 每次写/淘汰都现取一次：上限是热配置 */
  const limits = () => {
    const current = options.resolve?.() ?? { maxTraces: 20, maxChars: 20000 };
    return {
      maxTraces: Math.max(1, Math.floor(current.maxTraces) || 1),
      maxChars: Math.max(1, Math.floor(current.maxChars) || 100),
    };
  };

  const memory = openMemoryDb({ dir, log });
  const db = memory?.db;

  if (!db) {
    log?.warn('请求上下文不可用：记忆库打不开，上下文采集关闭（对话照常）', { dir });
  }

  let writeFailing = false;
  /** 本进程已经淘汰到哪个时间点之后；用于区分「已清理」与「从来没有」 */
  let prunedThrough = 0;
  /**
   * 本进程淘汰掉的具体标识，用于精确回答「这一条是被清理了」。
   *
   * 光靠 `prunedThrough` 时间水位不够：同一毫秒内产生的几条链路时间戳相同，
   * 分不出哪条被删、哪条本来就没有。集合有上限——排障窗口之外的标识按水位
   * 回答，误差方向是「说成不存在」，比反过来（把拼错的地址说成已清理）安全。
   */
  const prunedIds = new Set<string>();
  const kPrunedIdsMax = 2000;
  const rememberPruned = (id: string) => {
    if (prunedIds.size >= kPrunedIdsMax) prunedIds.clear();
    prunedIds.add(id);
  };
  /** 当前链路数：靠它判断要不要淘汰，而不是每次写入都扫全表 */
  let traces = 0;

  const countTraces = (): number => {
    if (!db) return 0;
    try {
      const row = db
        .prepare('SELECT COUNT(DISTINCT trace_id) AS n FROM request_contexts')
        .all()[0] as { n?: unknown } | undefined;
      return toNumber(row?.n);
    } catch {
      return 0;
    }
  };

  /**
   * 只留最新 maxTraces 条链路，返回清完之后的真实链路数。
   *
   * 先记下将被删掉的最新一条链路的时间，作为「已超出保留范围」的分界：
   * 之后查一个不存在的标识时，比它更早的可以说「已清理」，而不是「从来没有」。
   */
  const prune = (): number => {
    if (!db) return 0;
    const { maxTraces } = limits();
    try {
      const doomed = db
        .prepare(
          `SELECT trace_id, MAX(ts) AS ts FROM request_contexts WHERE trace_id NOT IN (
             SELECT trace_id FROM request_contexts GROUP BY trace_id
             ORDER BY MAX(ts) DESC, MAX(id) DESC LIMIT ?
           ) GROUP BY trace_id`,
        )
        .all(maxTraces) as Array<{ trace_id?: unknown; ts?: unknown }>;
      for (const row of doomed) {
        const id = String(row.trace_id ?? '');
        if (id) rememberPruned(id);
        const cut = toNumber(row.ts);
        if (cut > prunedThrough) prunedThrough = cut;
      }

      db.prepare(
        `DELETE FROM request_contexts WHERE trace_id NOT IN (
           SELECT trace_id FROM request_contexts GROUP BY trace_id
           ORDER BY MAX(ts) DESC, MAX(id) DESC LIMIT ?
         )`,
      ).run(maxTraces);
    } catch (error) {
      log?.warn('请求上下文清理失败，本次跳过', { error: (error as Error).message });
    }
    return countTraces();
  };

  traces = db ? prune() : 0;

  return {
    available: !!db,

    append(traceId, write) {
      if (!db) return;
      const id = String(traceId ?? '').trim();
      if (!id) return;
      const kind: ContextKind = kKinds.has(write.kind) ? write.kind : 'input';
      try {
        const ts = Date.now();
        const { maxChars } = limits();
        // 先脱敏再截断：反过来会让凭据的一部分漏在截断点另一侧
        const clipped = clipBody(redact(String(write.body ?? '')), maxChars);
        // seq 由「本链路已有多少段」决定：并发写入同一 trace 只可能是同一请求的内部
        // 回调（同步执行），不会真的并发；退一步说，即使撞了也只会是同序的两段，
        // 读出来按 (seq, id) 排序仍然稳定。
        const row = db
          .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM request_contexts WHERE trace_id = ?')
          .all(id)[0] as { seq?: unknown } | undefined;
        const seq = toNumber(row?.seq) + 1;

        db.prepare(
          `INSERT INTO request_contexts (trace_id, ts, seq, kind, label, meta, chars, truncated, body)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          ts,
          seq,
          kind,
          String(write.label ?? '').slice(0, 80),
          encodeMeta(write.meta) === '{}' ? '{}' : redact(encodeMeta(write.meta)),
          clipped.chars,
          clipped.truncated ? 1 : 0,
          clipped.body,
        );
        writeFailing = false;
        // 新链路才 +1：同一请求的后续段落不该重复计数
        if (seq === 1) {
          traces += 1;
          if (traces > limits().maxTraces) traces = prune();
        }
      } catch (error) {
        if (!writeFailing) {
          writeFailing = true;
          log?.warn('请求上下文写入失败，本次不留痕（对话照常返回）', {
            error: (error as Error).message,
          });
        }
      }
    },

    read(traceId) {
      if (!db) {
        return { kind: 'unavailable', reason: '上下文存储不可用（记忆库打不开或目录不可写）。' };
      }
      const id = String(traceId ?? '').trim();
      if (!id) return { kind: 'none', reason: '缺少链路标识。' };

      try {
        const rows = db
          .prepare(
            'SELECT ts, seq, kind, label, meta, chars, truncated, body FROM request_contexts WHERE trace_id = ? ORDER BY seq ASC, id ASC',
          )
          .all(id) as Array<Record<string, unknown>>;

        if (rows.length === 0) {
          /**
           * 找不到时区分「已清理」与「从来没有」。
           *
           * 判据与 `requests.ts` 同一个口径：标识里带着生成时间（见 `trace.ts`），
           * 早于本进程的淘汰水位就是「已清理」。分不开的话，用户会去改一个没坏的东西。
           */
          const generatedAt = decodeTraceTs(id);
          const pruned =
            prunedIds.has(id) ||
            (prunedThrough > 0 && generatedAt !== undefined && generatedAt <= prunedThrough);
          if (pruned) {
            return {
              kind: 'evicted',
              reason: '这条的上下文已超出保留范围，已被清理。',
            };
          }
          return {
            kind: 'none',
            reason: '这条链路没有上下文记录：可能产生于本功能上线之前，或采集当时被关闭。',
          };
        }

        return {
          kind: 'ok',
          traceId: id,
          segments: rows.map((row) => ({
            seq: toNumber(row.seq),
            kind: String(row.kind ?? 'input') as ContextKind,
            label: String(row.label ?? ''),
            meta: decodeMeta(row.meta),
            chars: toNumber(row.chars),
            truncated: toNumber(row.truncated) === 1,
            body: String(row.body ?? ''),
            ts: toNumber(row.ts),
          })),
        };
      } catch (error) {
        log?.warn('请求上下文读取失败', { error: (error as Error).message });
        return { kind: 'unavailable', reason: '上下文读取失败。' };
      }
    },

    remove(traceId) {
      if (!db) return 0;
      const id = String(traceId ?? '').trim();
      if (!id) return 0;
      try {
        const result = db.prepare('DELETE FROM request_contexts WHERE trace_id = ?').run(id) as {
          changes?: number;
        };
        traces = countTraces();
        return toNumber(result?.changes);
      } catch (error) {
        log?.warn('删除请求上下文失败', { error: (error as Error).message });
        return 0;
      }
    },

    clear() {
      if (!db) return 0;
      try {
        const before = countTraces();
        db.prepare('DELETE FROM request_contexts').run();
        traces = 0;
        return before;
      } catch (error) {
        log?.warn('清空请求上下文失败', { error: (error as Error).message });
        return 0;
      }
    },

    size() {
      return countTraces();
    },

    finish(options = {}) {
      // 目前没有收尾动作：段落已经逐条落库，`seq` 也已经是最终值。
      // 保留这个方法是为了让 `RequestCapture` 的接口稳定——将来若要写一条
      // 「本次结局」尾段，只改这里，不动调用方。
      void options;
    },
  };
}

/**
 * 把一次请求的采集过程包成一个 `TraceCapture`。
 *
 * 这是服务端挂在 `trace.ts` 上的对象：`index.ts` 与 `config.ts` 在入口处
 * `attachCapture(...)`，下游（工具、模型）通过注入回调把证据交到这里的
 * `question` / `modelCall` / `toolCall` / `answer` 上。
 */
export interface RequestCapture extends TraceCapture {
  readonly traceId: string;
  /** 用户原话 */
  question(text: string): void;
  /** 一次模型调用的输入或输出（`rule` 记录规则判定结论） */
  modelCall(entry: {
    kind: 'input' | 'output' | 'rule';
    stage: string;
    model?: string;
    stream: boolean;
    tools?: string[];
    messages?: unknown[];
    /** 真正传给 SDK 的完整请求体；有就按原始 JSON 存 */
    request?: Record<string, unknown>;
    content?: string;
    /** 模型要求调用的工具（名字 + 原始 arguments） */
    toolCalls?: Array<{ name: string; arguments: string }>;
    finishReason?: string;
  }): void;
  /** 一次工具调用 */
  toolCall(entry: {
    tool: string;
    trigger: string;
    ok: boolean;
    cached?: boolean;
    durationMs: number;
    args?: unknown;
    result?: { kind: 'context' | 'reply' | 'empty'; text?: string };
    error?: string;
  }): void;
  /** 最终回答；`by` 说明是模型说的、工具直接给的，还是小爱原生答的 */
  answer(text: string, by: 'model' | 'tool' | 'native'): void;
}

/**
 * 把请求体或参数序列化成可读 JSON。
 *
 * 失败时退回一个占位而不是抛错：采集是增强项，写不进去最多是这次没留痕，
 * 不能因为某个字段含循环引用就让一轮问答失败。
 */
function safePretty(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return '[无法序列化：请求体含循环引用或不可序列化的值]';
  }
}

/**
 * 阶段的中文名。
 *
 * 键进库（`src/stream-first` 这类），显示名只在这一侧映射：改文案不必动数据。
 */
const kStageLabels: Record<string, string> = {
  'stream-first': '流式首轮',
  'stream-after-tool': '工具注入后的流式请求',
  final: '模型请求',
  probe: '工具探测',
  responses: '供应商搜索',
};

/**
 * 把消息数组摊成可读文本。
 *
 * 用「── [role] ──」分隔而不是 JSON：页面上要看的是模型读到的原文，
 * 转义后的 `\n` 会把一段系统提示词变成一行看不懂的东西。
 */
export function formatMessages(messages: unknown[] | undefined): string {
  if (!Array.isArray(messages)) return '';
  return messages
    .map((message) => {
      const item = message as { role?: unknown; content?: unknown };
      const role = String(item?.role ?? 'unknown');
      const content =
        typeof item?.content === 'string'
          ? item.content
          : Array.isArray(item?.content)
            ? (item.content as Array<{ text?: unknown }>)
                .map((part) => (typeof part?.text === 'string' ? part.text : JSON.stringify(part)))
                .join('\n')
            : JSON.stringify(item?.content ?? null);
      return `── [${role}] ──\n${content}`;
    })
    .join('\n\n');
}

/**
 * 摘要侧的分段记录器（`requests.ts` 的 `RequestTrace`）。
 *
 * 只声明用得到的形状而不是 import 实现：两者是并列的两份记录，本模块只负责
 * 「把 step/finish 转给摘要那一边」。`outcome` 的类型与 `requests.ts` 对齐，
 * 否则转发处要写一次没有意义的断言。
 */
interface SummaryTrace {
  step(name: string, options?: { ok?: boolean; durationMs?: number; detail?: string }): void;
  /** 原话/回答的摘要列：列表要能直接看出「这条问了什么、答了什么」 */
  ask?(text: string): void;
  reply?(text: string): void;
  finish(options?: { outcome?: TraceOutcome; error?: string }): void;
}

/**
 * 建一次请求的采集器。
 *
 * @param summary 摘要侧（`requests` 表）的分段记录器；给了就由这里转发 `step()`
 *   与 `finish()`。这样服务端只往 `AsyncLocalStorage` 里挂**一个**对象，
 *   下游（工具、模型）不必知道有两份记录，也不会出现「挂了一个、忘了另一个」。
 */
export function createRequestCapture(
  store: ContextStore,
  traceId: string,
  summary?: SummaryTrace,
): RequestCapture {
  const id = String(traceId ?? '').trim() || '(无标识)';

  /**
   * 本次请求里出现过的工具名与累计耗时。
   *
   * 摘要侧每个环节只留一条（`RequestTrace.step` 同名合并取最后一次），所以工具名
   * 要在这里攒成列表再写——一次请求连查两个工具时，页面上不能只看到最后一个。
   * 以前这一步是 `requests.ts` 按时间窗回查 `tool_calls` 表补的，那条路仍在（旧记录
   * 兜底），但新记录由事件当场写入，不依赖两张表的时间是否刚好对得上。
   */
  const tools: string[] = [];
  let toolMs = 0;

  return {
    traceId: id,

    step(name, options) {
      summary?.step(name, options);
    },

    question(text) {
      const body = String(text ?? '');
      // 逐字正文进上下文；同一句话的摘要进摘要表——后者是列表的「这条问了什么」，
      // 两个开关各自独立，各自都留一份才能各自可用
      summary?.ask?.(body);
      store.append(id, { kind: 'question', label: '用户原话', body });
    },

    modelCall(entry) {
      if (entry.kind === 'rule') {
        /**
         * 规则判定：只记结论。
         *
         * 它没有正文，但页面上「规则判定」那一段要靠它才有内容——否则永远显示
         * 「未发生」，而用户想问的恰恰是「这次为什么走了天气工具」。
         */
        const hit = String(entry.content ?? '').trim();
        summary?.step('rule', { detail: hit ? `命中：${hit}` : '未命中，交给模型判断' });
        store.append(id, {
          kind: 'rule',
          label: '规则判定',
          meta: { stage: 'rule', hit: hit || null },
          body: hit ? `规则命中：${hit}` : '规则未命中，交给模型判断是否调用工具。',
        });
        return;
      }
      if (entry.kind === 'input') {
        /**
         * 存**真正发出去的请求 JSON**，不是一段拼好的可读文本。
         *
         * 排查时最常问的三件事——「模型名对不对」「tools 的形状对不对」「提示词里到底
         * 有什么」——只有原始 JSON 能一次答全。可读的按角色展开交给页面做：它解析这段
         * JSON 后把 `messages` 逐条摆开，两种视角都有，库里只存一份。
         *
         * 没有 `request`（老调用点或只给了 messages）时退回 `{ messages }`，
         * 形状仍是 JSON，页面不必分叉。
         */
        const body = entry.request
          ? safePretty(entry.request)
          : safePretty({ model: entry.model, messages: entry.messages ?? [] });
        store.append(id, {
          kind: 'input',
          label: kStageLabels[entry.stage] ?? entry.stage,
          meta: {
            stage: entry.stage,
            model: entry.model,
            stream: entry.stream,
            tools: entry.tools ?? [],
            messages: Array.isArray(entry.messages) ? entry.messages.length : 0,
            format: 'json',
            hasRequest: !!entry.request,
          },
          body,
        });
        return;
      }
      store.append(id, {
        kind: 'output',
        label: `${kStageLabels[entry.stage] ?? entry.stage} · 模型输出`,
        meta: {
          stage: entry.stage,
          stream: entry.stream,
          ...(entry.toolCalls?.length ? { toolCalls: entry.toolCalls } : {}),
          ...(entry.finishReason ? { finishReason: entry.finishReason } : {}),
        },
        body: String(entry.content ?? ''),
      });
    },

    toolCall(entry) {
      const resultText = entry.result?.text ?? '';
      // 环节这一段按事件当场写：工具名列表与耗时都由真实调用累加，
      // 不再依赖 `tool_calls` 表的时间窗能否刚好盖住这次请求。
      // 同名环节只保留一条，所以 `detail` 每次重写为**全部**工具名，而不是最后一个。
      if (entry.tool) tools.push(entry.tool);
      toolMs += Math.max(0, Math.round(Number(entry.durationMs) || 0));
      const names = [...new Set(tools)];
      summary?.step('tool', {
        ok: entry.ok !== false,
        durationMs: toolMs,
        detail: names.length ? `工具：${names.join('、')}` : '工具调用',
      });
      store.append(id, {
        kind: 'tool',
        label: `工具调用：${entry.tool}`,
        meta: {
          tool: entry.tool,
          trigger: entry.trigger,
          ok: entry.ok,
          cached: entry.cached === true,
          durationMs: entry.durationMs,
          resultKind: entry.result?.kind ?? 'empty',
          args: entry.args === undefined ? undefined : entry.args,
          ...(entry.error ? { error: entry.error } : {}),
        },
        body: resultText || (entry.error ? `失败：${entry.error}` : ''),
      });
    },

    answer(text, by) {
      const body = String(text ?? '');
      // `by: 'tool'` 的回答也是用户真正听到的那句话，列表照样要显示它
      summary?.reply?.(body);
      store.append(id, {
        kind: 'answer',
        label:
          by === 'tool'
            ? '最终回答（工具直接给出）'
            : by === 'native'
              ? '最终回答（小爱原生）'
              : '最终回答',
        meta: { by },
        body,
      });
    },

    finish(options) {
      store.finish(options);
      summary?.finish(options);
    },
  };
}
