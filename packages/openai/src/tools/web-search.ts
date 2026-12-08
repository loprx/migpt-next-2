import { createLogger } from '@mi-gpt/utils/log';

import {
  type SearchHit,
  formatSearchContext,
  latestUserText,
  searchExa,
  searchWeb,
} from '../search.js';
import { createWebSearchTool, shouldUseWebSearch, withLocationQuery } from '../web-search.js';
import type { AgentTool, ToolOutcome } from './types.js';

const log = createLogger('openai');

/** 把搜索结果按条展开成便于对照的日志文本（标题 + 来源 + 完整摘要） */
export function formatHitsForLog(hits: SearchHit[]): string {
  return hits
    .map((hit, index) => {
      const lines = [`  [${index + 1}] ${hit.title}`];
      if (hit.url) lines.push(`      来源：${hit.url}`);
      if (hit.snippet) lines.push(`      摘要：${hit.snippet}`);
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * 联网搜索工具。
 *
 * 只做一件事：拿一个查询串，去 Exa 或必应取资料，拼成可注入的参考文本。
 * 「要不要搜」由规则层（`matchRule`）和模型层（`describe`）分别判断，
 * 这里不参与决策。
 */
export const webSearchTool: AgentTool = {
  name: 'web_search',

  // 联网搜索是否可用只看配置：关掉之后规则、模型工具列表和按名执行都不该再碰它。
  enabled: (ctx) => !!ctx.webSearch?.enabled,

  // 联网搜索不需要单独的凭据（Exa Key 走环境变量、必应不需要），
  // 所以不可用就只有「开关关掉了」这一种
  unavailableReason: (ctx) =>
    ctx.webSearch?.enabled ? undefined : '已关闭（openai.webSearch.enabled=false）',

  matchRule: (messages) => shouldUseWebSearch(messages),

  ruleArgs: (messages) => ({ query: latestUserText(messages) }),

  describe: (ctx) => createWebSearchTool(ctx.location),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const query = typeof parsed?.query === 'string' ? parsed.query.trim() : '';
      return query ? { query } : undefined;
    } catch {
      return undefined;
    }
  },

  async run(args, ctx): Promise<ToolOutcome | undefined> {
    const raw = typeof args?.query === 'string' ? args.query.trim() : '';
    if (!raw) return undefined;

    // 补地名放在工具内部：这是「怎么把查询串变成一次有效搜索」的细节，
    // 其他工具（比如路线规划）有自己的一套地理参数，不该共用这段逻辑。
    const query = withLocationQuery(raw, ctx.location);
    if (!query) return undefined;

    const provider = ctx.webSearch?.provider ?? 'local';
    log.info('发起联网搜索', { provider, query });

    // 先播报「我去搜一下」再真的去搜：提示语只在确定要搜索时出现。
    // 播报失败不能影响搜索本身，所以这里只等它提交、不抛错。
    try {
      await ctx.onStart?.(query, 'web_search');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('搜索提示语播报失败，继续搜索', { error: message });
    }

    const hits =
      provider === 'exa'
        ? await searchExa(query, ctx.webSearch?.exa)
        : await searchWeb(query, ctx.webSearch?.localSearch);

    if (hits.length === 0) {
      return { context: '', summary: { provider, query, count: 0 } };
    }

    return {
      context: formatSearchContext(hits),
      summary: { provider, query, count: hits.length, hits: formatHitsForLog(hits) },
    };
  },
};
