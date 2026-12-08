/**
 * 情节检索：让「上次说的那家店」能被召回（P3 / design D9）。
 *
 * 两个决定值得先说清楚，因为它们和最初的设想不一样：
 *
 * 1. **FTS5 必须自己切词**。实测（Node v22.22）FTS5 对中文按「整段当一个 token」
 *    处理，`MATCH '药店'` 对「昨天说的那家药店几点关门」召回为空；`tokenize='trigram'`
 *    也只覆盖 ≥3 字的词，而本场景要召回的多是 2 字词。所以索引和查询两侧都先切
 *    2-gram 再进库：「那家店」→ `那家 家店`，「药店」→ `药店`，用 OR 连接。
 *
 * 2. **索引的是轮次原文，不是会话摘要**。摘要由 P1 蒸馏产出，P3 不该等它。更关键
 *    的是工作记忆只保留最近 600 秒——若不另存一份，隔天就无料可检。所以这里独立
 *    保存一份带保留期（默认 7 天）的副本，P1 落地后只需把写入的 `text` 换成摘要
 *    文本，表结构与召回逻辑不变。
 *
 * 全程本地查询，召回不发任何外部请求（3.3）。
 */
import { type MemoryLogger, normalizeScope, openMemoryDb, toNumber } from './db.js';

const kCjk = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const kCjkRun = /[\u3400-\u4dbf\u4e00-\u9fff]+|[a-zA-Z0-9]+/g;

/**
 * 把一段中文切成交叠的 2-gram；拉丁字母与数字按词切并转小写。
 *
 * 单字保持原样：「猫」这类单字词切不出 bigram，丢了就永远召回不到。
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const run of text.match(kCjkRun) ?? []) {
    if (kCjk.test(run)) {
      if (run.length === 1) out.push(run);
      else for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
    } else {
      out.push(run.toLowerCase());
    }
  }
  return [...new Set(out)];
}

/** 拼 FTS5 查询式。词只含中英数字，不存在需要转义的符号，仍用引号括起来保稳 */
function matchExpression(terms: string[]): string {
  return terms.map((term) => `"${term}"`).join(' OR ');
}

export interface EpisodeIndexOptions {
  /** 记忆根目录，库文件是其中的 `memory.db` */
  dir: string;
  /** 作用域，通常是 `MI_DID` */
  scope: string;
  /** 保留天数：超过就不参与召回，并最终删除 */
  retentionDays: number;
  /** 总条数上限：超出后淘汰最旧的 */
  maxEntries: number;
  log?: MemoryLogger;
}

export interface EpisodeIndex {
  /** 记一段原文（通常是渲染后的一轮消息） */
  remember(text: string, ts: number): void;
  /** 按本轮提问召回若干条，拼成可直接注入的片段；无相关就返回空串 */
  recall(query: string, budgetChars: number): string;
  /** 当前条数（测试、日志与看板用） */
  size(): number;
  /** 按作用域清空 */
  clear(): void;
}

/**
 * 建一个情节索引。
 *
 * 返回 `undefined` 表示本次用不了（库打不开）：调用方按「没有检索」继续跑，
 * 工作记忆照常——注意这只覆盖「建不出来」，`node:sqlite` 整体缺失时工作记忆
 * 也不启用（见 `db.ts` 的取舍说明）。
 */
export function createEpisodeIndex(options: EpisodeIndexOptions): EpisodeIndex | undefined {
  const { dir, retentionDays, maxEntries, log } = options;
  const scope = normalizeScope(options.scope);

  const memory = openMemoryDb({ dir, log });
  if (!memory) return undefined;
  const { db } = memory;

  /** 0 = 永久：不做时间裁剪，只按条数上限淘汰 */
  const retentionMs = retentionDays > 0 ? retentionDays * 24 * 60 * 60 * 1000 : 0;
  const limit = Math.max(1, maxEntries);

  /**
   * 保留期与容量上限都在写入后顺手维护：表不大，几条语句足够。
   *
   * 顺序要紧：先删正文与 FTS 里对应的行（按 id 关联），再按条数淘汰。反过来会
   * 留下「FTS 有、正文没有」的孤儿行，召回时 join 不到却在 MATCH 里占名额。
   */
  const prune = (now: number) => {
    try {
      if (retentionMs > 0) {
        const cutoff = now - retentionMs;
        db.prepare(
          'DELETE FROM episodes_fts WHERE rowid IN (SELECT id FROM episodes WHERE scope = ? AND ts < ?)',
        ).run(scope, cutoff);
        db.prepare('DELETE FROM episodes WHERE scope = ? AND ts < ?').run(scope, cutoff);
      }
      db.prepare(
        `DELETE FROM episodes_fts WHERE rowid IN (
           SELECT id FROM episodes WHERE scope = ?
            ORDER BY ts DESC LIMIT -1 OFFSET ?
         )`,
      ).run(scope, limit);
      db.prepare(
        `DELETE FROM episodes WHERE id IN (
           SELECT id FROM episodes WHERE scope = ?
            ORDER BY ts DESC LIMIT -1 OFFSET ?
         )`,
      ).run(scope, limit);
    } catch (error) {
      log?.warn('情节索引清理失败，本次跳过', { error: (error as Error).message });
    }
  };

  return {
    remember(text: string, ts: number) {
      const tokens = tokenize(text);
      if (!tokens.length || !text.trim()) return;
      try {
        const result = db
          .prepare('INSERT INTO episodes (scope, ts, text) VALUES (?, ?, ?)')
          .run(scope, ts, text) as { lastInsertRowid?: number | bigint };
        const id = toNumber(result?.lastInsertRowid);
        if (!id) return;
        db.prepare('INSERT INTO episodes_fts (rowid, tokens) VALUES (?, ?)').run(
          id,
          tokens.join(' '),
        );
        prune(Date.now());
      } catch (error) {
        log?.warn('情节写入索引失败，本轮不参与后续召回', { error: (error as Error).message });
      }
    },

    recall(query: string, budgetChars: number) {
      const terms = tokenize(query);
      // 没有可用词（纯符号、空白）就等于「不相关」，不要拿空 MATCH 去查
      if (!terms.length || budgetChars <= 0) return '';

      // 保留期在**查询侧**也要过一遍，不能只靠写入时的清理：一个只读的部署
      // （或刚重启、还没人说话）永远不会触发 `prune()`，那时超期条目仍会被召回——
      // 「三天前的对话还算往事」正是保留期要排除的情况。永久保留时退化为 0，
      // 「ts >= 0」对任何真实时间戳都成立。
      const freshSince = retentionMs > 0 ? Date.now() - retentionMs : 0;
      let rows: Array<{ text: string; ts: number; score: number }>;
      try {
        rows = db
          .prepare(
            `SELECT e.text AS text, e.ts AS ts, bm25(episodes_fts) AS score
               FROM episodes_fts f
               JOIN episodes e ON e.id = f.rowid
              WHERE episodes_fts MATCH ? AND e.scope = ? AND e.ts >= ?
              ORDER BY score
              LIMIT 20`,
          )
          .all(matchExpression(terms), scope, freshSince) as Array<{
          text: string;
          ts: number;
          score: number;
        }>;
      } catch (error) {
        // 查询式构造异常等一律退化成「这次没召回」，绝不打断对话
        log?.warn('情节召回失败，本轮不注入', { error: (error as Error).message });
        return '';
      }
      if (!rows.length) return '';

      const now = Date.now();
      const scored = rows
        .map((row) => {
          const ageDays = Math.max(0, (now - Number(row.ts)) / (24 * 60 * 60 * 1000));
          // bm25 越小越相关（FTS5 返回负数），先翻成 0..1 再加权
          const relevance = 1 / (1 + Math.max(0, Number(row.score)));
          const recency = 1 / (1 + ageDays);
          return { ...row, final: relevance * 0.6 + recency * 0.4 };
        })
        .sort((a, b) => b.final - a.final);

      const picked: string[] = [];
      let used = 0;
      for (const row of scored) {
        const line = `- ${String(row.text).trim()}`;
        if (used + line.length > budgetChars) {
          // 一条都放不下就别硬塞半句：半句比没有更误导
          if (!picked.length) break;
          continue;
        }
        picked.push(line);
        used += line.length + 1;
      }
      if (!picked.length) return '';
      return `【可能相关的往事，来自更早的对话】\n${picked.join('\n')}`;
    },

    size() {
      try {
        const row = db
          .prepare('SELECT COUNT(*) AS n FROM episodes WHERE scope = ?')
          .all(scope)[0] as { n?: unknown } | undefined;
        return toNumber(row?.n);
      } catch {
        return 0;
      }
    },

    clear() {
      try {
        // FTS 与正文分开删：`episodes_fts` 的 rowid 就是 `episodes.id`，
        // 先删虚表再删正文，避免留下孤儿行
        db.prepare(
          'DELETE FROM episodes_fts WHERE rowid IN (SELECT id FROM episodes WHERE scope = ?)',
        ).run(scope);
        db.prepare('DELETE FROM episodes WHERE scope = ?').run(scope);
      } catch (error) {
        log?.warn('情节索引清空失败', { error: (error as Error).message });
      }
    },
  };
}
