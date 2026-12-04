/**
 * 蒸馏：把一段对话压成「一条摘要 + 若干长期事实」（P1 / design D8）。
 *
 * # 为什么按会话段批量做，而不是每轮
 *
 * 每轮抽一次既贵又不准：用户话还没说完时抽出来的「事实」多半是半句，比如问到
 * 「我家猫叫什么来着」的中途就会抽出一个错的值。批量做成本降一个数量级，而且能
 * 拿到完整上下文判断「这句话到底是在陈述还是在提问」。
 *
 * 所以触发条件是**静默**：一段对话结束（默认 60 秒没有新轮次）才对这一段做一次。
 *
 * # 三条硬约束
 *
 * 1. **蒸馏失败不影响对话**：它跑在定时器里，与请求链路完全解耦，抛错只记告警。
 * 2. **每日预算**：超了当天直接跳过，不报错（spec: 超出预算时跳过且不报错）。
 * 3. **抽取范围受限**：设备控制指令、一次性数值、金融/健康数值都不许进长期事实
 *    （spec 的「事实抽取范围受限」与「金融与健康数值不进入长期记忆」）。这条放在
 *    **本地**判，不只靠提示词——模型偶尔会不听话，而写进长期记忆的错误很难被
 *    用户发现、更难被清除。
 *
 * # 模型调用是从外面注入的
 *
 * `complete` 是一个 `(prompt) => Promise<string>`。这样这一层不依赖 `openai` 包、
 * 不依赖配置形状，测试里塞一个假函数就能断言「静默前零调用、静默后恰好一次」。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type MemoryLogger, normalizeScope, openMemoryDb, toNumber } from './db.js';
import type { FactStore } from './facts.js';

/** 蒸馏产出的一条事实 */
export interface DistilledFact {
  key: string;
  value: string;
  confidence: number;
}

/** 一次蒸馏的产出 */
export interface DistillResult {
  summary: string;
  facts: DistilledFact[];
  /** 本次喂进去的轮次数 */
  turns: number;
  /** 被判为不可入库而丢弃的事实条数（排障用） */
  dropped: number;
}

export interface DistillerOptions {
  /** 记忆根目录（库与预算文件都在这里） */
  dir: string;
  /** 作用域，通常是 `MI_DID` */
  scope: string;
  /** 长期事实存储；不可用时蒸馏仍会产摘要，只是事实写不进去 */
  facts: FactStore;
  /** 静默多久算「这一段结束」（毫秒） */
  silenceMs: number;
  /** 每日蒸馏次数上限 */
  dailyBudget: number;
  /** 一段最多喂多少条轮次：太长会把提示词撑爆，也没必要 */
  maxTurns: number;
  /** 低于该置信度的事实不写入 */
  minConfidence: number;
  /**
   * 模型调用。
   *
   * 返回**原始文本**，解析与校验在本层做——这样供应商换了、模型换了，本层都不用改。
   */
  complete: (prompt: string) => Promise<string>;
  log?: MemoryLogger;
  /** 时钟注入（测试用假时钟断言静默阈值） */
  now?: () => number;
}

export interface Distiller {
  /** 记一轮对话发生（只更新「最后一次活动时间」，不触发任何调用） */
  noteTurn(text: string, ts?: number): void;
  /**
   * 检查一次是否该蒸馏，需要就做。
   *
   * 定时器调它；测试也直接调它，用假时钟控制「静默够了没有」。
   */
  tick(): Promise<DistillResult | undefined>;
  /** 今天已用掉的次数 */
  usedToday(): number;
  /** 停止定时器（端口 release 时调） */
  stop(): void;
}

const kBudgetFile = 'distill-budget.json';
/** 轮次原文单条上限：与 `turns.ts` 的上限一致 */
const kMaxTurnText = 2000;
/** 摘要单条上限：它会进 FTS5 索引并可能被召回 */
const kMaxSummary = 400;

/**
 * 设备控制类动词。
 *
 * 这些是**指令**，不是用户的长期属性——「帮我打开插座」不说明任何关于人的事，
 * 记下来只会在下次对话里凭空冒出「用户的插座是开着的」。
 *
 * 「开灯」「关灯」「放首歌」是 spec 场景里点名的三类输入（tasks 2.5），词表必须
 * 覆盖它们的**说法**而不只是动词：只说「放首歌」时句子里没有「播放」二字。
 */
const kDeviceCommand =
  /(打开|关闭|关掉|开启|开灯|关灯|开空调|关空调|调高|调低|调大|调小|调到|播放|暂停|停止|放首|放个|放首歌|放音乐|来一首|设成|切换到)/;

/**
 * 一次性数值查询的特征。
 *
 * 「今天几度」「现在功耗多少」这类结果只对当下有意义；抽成事实就等于让三天后的
 * 回答引用三天前的温度。
 *
 * 末尾那个 `\d` 是必须的：提问说的是「今天几度」，回答说的是「今天 18 度」——
 * 只认疑问词的话，正常的一问一答就完全漏过去了（spec 的场景恰恰是这个）。
 * 时点词 + 数字的组合就是读数，不管它出现在问句还是答句里。
 */
const kOneShotQuery = /(今天|现在|当前|此刻|刚才|实时|最新).{0,8}(几度|多少|多少钱|怎么样|如何|\d)/;

/**
 * 金融与健康数值（spec 明确排除）。
 *
 * 这里判的是**值本身长得像不像具体行情/账户/健康数字**：股价、汇率、金价、
 * 电价、血压、心率、体重……长期记住这些既没用又敏感。
 */
const kSensitiveValue =
  /(股价|股票|基金|净值|汇率|金价|油价|电价|涨|跌|收益|市值|市盈率|收盘价|开盘价|账户|余额|本金|利息|血压|心率|血糖|体重|体脂|体温|病历|身份证|银行卡|密码|验证码)/;

/** 占位值：模型没抽到东西时常写这些，写进长期记忆就是噪音 */
const kPlaceholder = /^(无|没有|null|none|unknown|未知|暂无|-|—)$/i;

/**
 * 判断一个值是否出现在某轮对话里。
 *
 * 去掉空白再比：模型常把「18 度」写成「18度」、把「美式 咖啡」写成「美式咖啡」，
 * 空格差异不该让一条有依据的事实被判成「原文里没有」。
 */
function sameText(turn: string, value: string) {
  const strip = (text: string) => text.replace(/\s+/g, '');
  return strip(turn).includes(strip(value));
}

/**
 * 判断一条事实该不该入库。
 *
 * 返回 `undefined` 表示可以，返回字符串表示拒绝原因（写日志用）。
 *
 * 这是**本地**的最后一道闸：提示词里已经写明规则，但模型会不听话，而长期记忆里
 * 的错误比一次错误回答严重得多——用户不会知道它被记错了，也没有地方改。
 */
export function rejectFact(fact: DistilledFact, sourceTurns: string[]): string | undefined {
  const value = fact.value.trim();
  if (!fact.key.trim() || !value) return '键或值为空';
  if (kPlaceholder.test(value) || kPlaceholder.test(fact.key.trim())) return '占位值';
  if (value.length > 120) return '值过长';

  // 在对话原文里找这句话，确认它不是在指令或一次性查询的语境里出现的
  let grounded = false;
  for (const turn of sourceTurns) {
    if (!sameText(turn, value)) continue;
    grounded = true;
    if (kDeviceCommand.test(turn) || kOneShotQuery.test(turn)) return '来源是指令或一次性查询';
    // 敏感话题按**整句**判：值本身可能只是「70公斤」，露馅的是那句「我体重 70公斤」
    if (kSensitiveValue.test(turn)) return '金融或健康数值';
  }
  /**
   * 原文依据：值必须真的在对话里出现过。
   *
   * 模型偶尔会把「今天天气怎么样」这类上下文里的常识补成一条具体读数（实测会给
   * `18 度`），而这一条在原文里根本没有——长期记住一个凭空出现的数字，比不记
   * 严重得多。这条闸门也顺带挡住模型对数值的任何「合理推测」。
   */
  if (!grounded) return '原文里没有这个值';
  if (kSensitiveValue.test(value) || kSensitiveValue.test(fact.key)) return '金融或健康数值';

  /**
   * 一次性查询的读数：值往往**不在提问句里**。
   *
   * spec 的场景是「用户问『今天几度』，回答给出具体气温」——提问句里没有 `18度`
   * 这个字面量，上面那个 `turn.includes(value)` 就永远匹配不上。所以这里看整段：
   * 一段对话里出现了一次性查询、值里又带数字，那就当读数处理。
   *
   * 只对带数字的值生效：同一段对话里说过的「我家猫叫球球」不该被牵连。
   */
  if (/\d/.test(value) && kOneShotQuery.test(sourceTurns.join('\n'))) return '来源是一次性查询';
  return undefined;
}

interface BudgetData {
  date: string;
  used: number;
}

/** 以 UTC+8 的日期为准：用户与设备都在这个时区，跨零点不该错算 */
function budgetDate(now: number): string {
  return new Date(now + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * 蒸馏提示词。
 *
 * 刻意**不**解释「为什么」，只给规则与输出格式：解释会占掉预算，而且对输出没有
 * 帮助。输出要 JSON 是因为它要能被程序解析，而自然语言让模型自由发挥的结果无法
 * 稳定提取——这一点在「要求返回 JSON」这件事上比措辞更重要。
 */
const kDistillPrompt = `你是一个记忆整理器。下面是一段用户与语音助手的对话。请从中整理出值得**长期记住**的内容。

只输出 JSON，不要任何解释文字，格式：
{"summary":"一句话概括这段对话在谈什么","facts":[{"key":"分类.属性","value":"值","confidence":0.8}]}

规则（必须遵守）：
1. 只记用户的**长期属性与偏好**：称呼、家人、宠物、住址所在城市、职业、饮食习惯、常听的音乐类型等。
2. **不要**记：设备控制指令（打开/关闭/播放…）、一次性查询结果（今天几度、现在功耗多少）、行情与健康数值（股价、金价、血压、体重）。
3. key 用「分类.属性」的形式，全程小写英文或中文短词，例如 pet.cat.name、user.preference.drink。
4. value 只写值本身，不要写「用户说」这类前缀。
5. confidence 是你对这个判断的确定程度，0 到 1 之间的小数；只是猜测就给 0.4 以下。
6. 没有值得记的内容时，facts 给空数组，summary 仍然要写。`;

/** 把轮次拼成给模型的对话正文 */
function renderTurns(rows: Array<{ role: string; text: string }>): string {
  return rows
    .map((row) => `${row.role === 'u' ? '用户' : '助手'}：${row.text.slice(0, kMaxTurnText)}`)
    .join('\n');
}

/** 从模型输出里取出 JSON：允许它包在 ```json 代码块里（实测很常见） */
export function parseDistillOutput(raw: string): { summary: string; facts: DistilledFact[] } {
  const text = String(raw ?? '');
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return { summary: '', facts: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return { summary: '', facts: [] };
  }
  if (!parsed || typeof parsed !== 'object') return { summary: '', facts: [] };

  const record = parsed as Record<string, unknown>;
  const summary =
    typeof record.summary === 'string' ? record.summary.trim().slice(0, kMaxSummary) : '';
  const facts: DistilledFact[] = [];
  if (Array.isArray(record.facts)) {
    for (const item of record.facts) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const key = typeof entry.key === 'string' ? entry.key.trim().slice(0, 64) : '';
      const value = typeof entry.value === 'string' ? entry.value.trim().slice(0, 120) : '';
      if (!key || !value) continue;
      const confidence = Number(entry.confidence);
      facts.push({
        key,
        value,
        confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0.5,
      });
    }
  }
  return { summary, facts };
}

/**
 * 建一个蒸馏器。
 *
 * 定时器只做「到点检查一次」这一件轻活；真正的模型调用在 `tick()` 里异步发生，
 * 与请求链路完全无关——语音链路上多等 2 秒蒸馏是不可接受的。
 */
export function createDistiller(options: DistillerOptions): Distiller {
  const { dir, facts, log } = options;
  const scope = normalizeScope(options.scope);
  const now = options.now ?? Date.now;
  const silenceMs = Math.max(1000, options.silenceMs);
  const maxTurns = Math.max(2, options.maxTurns);
  const dailyBudget = Math.max(0, Math.floor(options.dailyBudget));
  const minConfidence = Math.min(1, Math.max(0, options.minConfidence));
  const budgetFile = join(dir, kBudgetFile);

  let lastActivityAt = 0;
  let lastText = '';
  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const readBudget = (): BudgetData => {
    const today = budgetDate(now());
    try {
      if (!existsSync(budgetFile)) return { date: today, used: 0 };
      const parsed = JSON.parse(readFileSync(budgetFile, 'utf8')) as Partial<BudgetData>;
      // 日期对不上就是新的一天：次数归零，不需要单独的清零任务
      if (parsed?.date !== today) return { date: today, used: 0 };
      return { date: today, used: Math.max(0, Math.floor(Number(parsed.used) || 0)) };
    } catch {
      return { date: today, used: 0 };
    }
  };

  const writeBudget = (data: BudgetData) => {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(budgetFile, JSON.stringify(data), 'utf8');
    } catch (error) {
      log?.warn('蒸馏预算写入失败，本次按未用额度继续', {
        error: (error as Error).message,
      });
    }
  };

  /** 取这一段的轮次：上次活动时间往前，取最近 maxTurns 条有正文的 */
  const loadSegment = (): Array<{ id: number; ts: number; role: string; text: string }> => {
    const memory = openMemoryDb({ dir, log });
    if (!memory) return [];
    try {
      return (
        memory.db
          .prepare(
            `SELECT id, ts, role, text FROM turns
              WHERE scope = ? AND text <> ''
              ORDER BY ts DESC, id DESC LIMIT ?`,
          )
          .all(scope, maxTurns) as Array<Record<string, unknown>>
      )
        .map((row) => ({
          id: toNumber(row.id),
          ts: toNumber(row.ts),
          role: String(row.role ?? ''),
          text: String(row.text ?? ''),
        }))
        .reverse();
    } catch (error) {
      log?.warn('蒸馏读取轮次失败，本次跳过', { error: (error as Error).message });
      return [];
    }
  };

  /** 摘要进情节索引：这样「上次说的那家店」也能靠摘要召回（D9 的落地形态） */
  const rememberSummary = (summary: string, ts: number) => {
    const memory = openMemoryDb({ dir, log });
    if (!memory) return;
    try {
      const tokens = (summary.match(/[\u3400-\u4dbf\u4e00-\u9fff]+|[a-zA-Z0-9]+/g) ?? []).flatMap(
        (run) => {
          if (!/[\u3400-\u4dbf\u4e00-\u9fff]/.test(run)) return [run.toLowerCase()];
          if (run.length === 1) return [run];
          const grams: string[] = [];
          for (let i = 0; i + 1 < run.length; i++) grams.push(run.slice(i, i + 2));
          return grams;
        },
      );
      const unique = [...new Set(tokens)];
      if (!unique.length) return;
      const result = memory.db
        .prepare('INSERT INTO episodes (scope, ts, text) VALUES (?, ?, ?)')
        .run(scope, ts, summary) as { lastInsertRowid?: number | bigint };
      const id = toNumber(result?.lastInsertRowid);
      if (!id) return;
      memory.db
        .prepare('INSERT INTO episodes_fts (rowid, tokens) VALUES (?, ?)')
        .run(id, unique.join(' '));
    } catch (error) {
      // 摘要进不了索引只是「召回不到」，不影响事实与控制台
      log?.warn('摘要写入情节索引失败，仅保留事实', { error: (error as Error).message });
    }
  };

  const tick = async (): Promise<DistillResult | undefined> => {
    if (stopped || running) return undefined;
    if (!lastActivityAt) return undefined;
    // 静默没到：说明对话还在继续，这时候抽出来的事实多半是半句
    if (now() - lastActivityAt < silenceMs) return undefined;

    const budget = readBudget();
    if (budget.used >= dailyBudget) {
      // 超出预算只跳过一次，不报错（spec 明确要求）。把 lastActivityAt 清掉，
      // 免得预算耗尽后又对同一段反复触发检查。
      lastActivityAt = 0;
      log?.info('今日蒸馏预算已用完，本次跳过', { used: budget.used, budget: dailyBudget });
      return undefined;
    }

    const segment = loadSegment();
    if (!segment.length) {
      lastActivityAt = 0;
      return undefined;
    }

    running = true;
    // 先记预算再调用：宁可少蒸馏一次，也不要因为调用超时反复重试把预算吃穿
    writeBudget({ date: budget.date, used: budget.used + 1 });

    try {
      const prompt = `${kDistillPrompt}\n\n对话：\n${renderTurns(segment)}`;
      const raw = await options.complete(prompt);
      const parsed = parseDistillOutput(raw);

      const sourceTexts = segment.map((row) => row.text);
      let dropped = 0;
      for (const fact of parsed.facts) {
        const reason = rejectFact(fact, sourceTexts);
        if (reason) {
          dropped += 1;
          continue;
        }
        if (fact.confidence < minConfidence) {
          dropped += 1;
          continue;
        }
        const result = facts.upsert({
          key: fact.key,
          value: fact.value,
          confidence: fact.confidence,
        });
        if (result === 'rejected') dropped += 1;
      }

      if (parsed.summary) {
        rememberSummary(parsed.summary, segment[segment.length - 1]?.ts ?? now());
      }

      lastActivityAt = 0;
      log?.info('会话段蒸馏完成', {
        turns: segment.length,
        facts: parsed.facts.length - dropped,
        dropped,
        summary: parsed.summary ? parsed.summary.slice(0, 80) : '(无)',
      });
      return { summary: parsed.summary, facts: parsed.facts, turns: segment.length, dropped };
    } catch (error) {
      // 蒸馏失败只是「这段没学到东西」，对话照常
      lastActivityAt = 0;
      log?.warn('蒸馏失败，本段不产生摘要与事实', { error: (error as Error).message });
      return undefined;
    } finally {
      running = false;
    }
  };

  if (dailyBudget > 0) {
    // 每 5 秒看一眼：比静默阈值小一个数量级，既够及时又不空转
    timer = setInterval(() => {
      void tick();
    }, 5000);
    timer.unref?.();
  }

  return {
    noteTurn(text: string, ts?: number) {
      lastActivityAt = ts ?? now();
      lastText = text;
      // `lastText` 只是为了排障时能看出「上一句是什么」，不参与判定
      void lastText;
    },

    tick,

    usedToday() {
      return readBudget().used;
    },

    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
