/**
 * 记忆注入片段的拼装（P1 / design D8）。
 *
 * # 为什么单独一层
 *
 * 「事实」和「情节」来自两处存储，各自的召回方式完全不同（前者是当前生效的一小
 * 撮，后者是按本轮提问检索出来的若干条）。但**注入预算是一份**，谁都不能超。
 * 如果让两边各自拼各自的串再相加，预算就没人守——`fragment` 是每一轮都要调用的
 * 热路径，多注入 200 字就是每轮多花 200 字。
 *
 * # 分层与截断顺序（D8 的硬约定）
 *
 * ```
 * system(既有) + L2 事实(≤400) + L1 情节(≤400) + L0 工作记忆(剩余全部)
 * ```
 *
 * L0 不在这里——它就是 `history` 本身，由 `ChatBot` 直接拼进消息列表，永远排在
 * 本片段之后、永远不会被这里挤掉。这一点是刻意的：指代解析（「那个再大点」）只能
 * 靠最近窗口，被事实挤掉就是硬 bug。
 *
 * 本层要守的是前两层：各自不超配额，且**合计**不超过 `totalChars`。超了先砍事实、
 * 再砍情节——情节是按本轮问题检索出来的，与当前对话的相关性更高。
 *
 * # 没有记忆时不能留下空段落
 *
 * 提示词的任何多余变化都会改变模型的回答风格。所以无可用记忆时返回空串，调用方
 * 那个 `.filter(Boolean).join('\n\n')` 会把它自然去掉，系统提示词与引入记忆层之前
 * 逐字相同。
 */
import type { Fact } from './facts.js';

const kFactsHeader = '【关于用户的长期信息】';
const kEpisodeHeader = '【可能相关的往事，来自更早的对话】';

/**
 * 字符预算（design D8）。
 *
 * 单独一层类型而不是并进 `ComposeOptions`：预算来自配置里的 `memory.budget`
 * （纯字符数，与事实的条数/置信度规则毫无关系），置信度门槛来自
 * `memory.facts.minConfidence`。合成一个类型会让配置那边被迫在两个地方
 * 重复同一个数——`/memory/stats` 与 `/health` 分别读这两处，一旦不一致
 * 就会出现「统计说进了、提示词里没有」的谜团。
 */
export interface MemoryBudget {
  /** L2 事实的字符配额 */
  factsChars: number;
  /** L1 情节的字符配额 */
  episodeChars: number;
  /** 两层合计的硬上限 */
  totalChars: number;
}

export interface ComposeOptions extends MemoryBudget {
  /** 低于该置信度的事实不注入（spec: 低置信事实不参与注入） */
  minConfidence: number;
}

export interface ComposeInput {
  /** 已按置信度与新旧排好序的事实；本层不再排序 */
  facts: Fact[];
  /**
   * 情节召回已拼好的逐行文本；空串表示没召回。
   *
   * **带不带表头都行**：`recall()` 返回的是给人看的一整段（自带表头），而这一层
   * 自己也要加表头。早先按「不含表头」的约定写死，实际链路两端各加一次，每轮
   * 提示词里都出现两行重复表头，配额也被表头吃掉一条。所以这里主动剥掉表头，
   * 两种形态都收敛到同一种。
   */
  episodes: string;
}

/**
 * 按配额截断一段逐行文本。
 *
 * 整行取舍而不是硬切字符：半句话比没有更误导（与 `retrieval.ts` 的取舍一致）。
 * 一条都放不下时返回空串——宁可这一层不出声，也不要只留半句。
 */
function clipLines(lines: string[], budget: number): string[] {
  const picked: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + 1;
    if (used + cost > budget) continue;
    picked.push(line);
    used += cost;
  }
  return picked;
}

/** 事实 → 逐行文本。只写键值，不暴露置信度这类内部字段给模型 */
function factLines(facts: Fact[], minConfidence: number): string[] {
  return facts
    .filter((fact) => fact.confidence >= minConfidence)
    .map((fact) => `- ${fact.key}：${fact.value}`);
}

export interface Composed {
  /** 可直接追加到系统提示词后的片段；空串表示无可用记忆 */
  text: string;
  /** 实际用掉的事实行数 / 情节行数，供 `/memory/stats` 与测试核对 */
  factsUsed: number;
  episodesUsed: number;
}

/** 拼装注入片段 */
export function composeMemoryFragment(input: ComposeInput, options: ComposeOptions): Composed {
  const factsBudget = Math.max(0, options.factsChars);
  const episodeBudget = Math.max(0, options.episodeChars);
  const totalBudget = Math.max(0, options.totalChars);

  /**
   * 先剥掉可能的表头，再当逐行文本用。
   *
   * 只看**首行**是否恰好是表头：情节正文自己不会以这个标题开头，而某条往事里
   * 恰好提到这几个字（用户复述过）不该被误删。
   */
  const episodeBody = input.episodes.replace(/^﻿/, '').replace(/^\s*\n/, '');
  const withoutHeader = episodeBody.startsWith(kEpisodeHeader)
    ? episodeBody.slice(kEpisodeHeader.length)
    : episodeBody;
  const episodeList = withoutHeader
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // 先按各自配额裁一遍，再按总预算裁第二遍：两级都要过，缺一层就会出现
  // 「各自都没超、加起来超了」——那正是提示词被悄悄撑长的原因。
  const factsPicked = clipLines(factLines(input.facts, options.minConfidence), factsBudget);
  const episodesPicked = clipLines(episodeList, episodeBudget);

  /** 两层各自成段；空的那一层整段消失，不留空行 */
  const assemble = (facts: string[], episodes: string[]) =>
    [
      facts.length ? [kFactsHeader, ...facts].join('\n') : '',
      episodes.length ? [kEpisodeHeader, ...episodes].join('\n') : '',
    ]
      .filter(Boolean)
      .join('\n\n');

  let finalFacts = factsPicked;
  let finalEpisodes = episodesPicked;
  let text = assemble(finalFacts, finalEpisodes);

  // 超总预算：先砍事实，再砍情节（D8 的截断顺序）
  if (text.length > totalBudget) {
    const withoutFacts = assemble([], finalEpisodes);
    if (withoutFacts.length <= totalBudget) {
      // 事实整块放弃就够：直接返回只剩情节的版本
      return { text: withoutFacts, factsUsed: 0, episodesUsed: finalEpisodes.length };
    }
    const room = Math.max(0, totalBudget - kEpisodeHeader.length - 1);
    finalEpisodes = clipLines(finalEpisodes, room);
    finalFacts = [];
    text = assemble(finalFacts, finalEpisodes);
  }

  return { text, factsUsed: finalFacts.length, episodesUsed: finalEpisodes.length };
}

export { kEpisodeHeader, kFactsHeader };
