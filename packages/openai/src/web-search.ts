import { readFileSync } from 'node:fs';

import defaultRules from './web-search-rules.json' with { type: 'json' };

export interface WebSearchSource {
  title: string;
  url: string;
}

export interface WebSearchResult {
  text: string;
  searched: boolean;
  sources: WebSearchSource[];
}

/**
 * 联网搜索触发规则。
 *
 * 也可以运行时用 `loadWebSearchRules(path)` 换成外部 JSON 文件，
 * 这样改关键词不需要重新构建镜像。
 */
export interface WebSearchRules {
  /** 是否把「当前年份」出现当作需要联网的信号 */
  matchCurrentYear?: boolean;
  /** 显式要求联网的说法 */
  explicit?: {
    /** 前缀词，与动词组合：`网上` + `查` */
    prefixes?: string[];
    /** 动词：查 / 搜 / 搜索 */
    verbs?: string[];
    /** 独立短语，直接命中即算 */
    phrases?: string[];
  };
  /** 答案客观存在于网络的领域关键词 */
  keywords?: string[];
  /** 易变职位 */
  roles?: {
    titles?: string[];
    /** 与 titles 组合：`总统` + `是谁` */
    questions?: string[];
    /** 前置问法：`谁是` + `总统` */
    prefixQuestions?: string[];
  };
}

interface CompiledRules {
  explicit?: RegExp;
  keywords?: RegExp;
  roles?: RegExp;
  matchCurrentYear: boolean;
}

/** 正则里出现特殊字符时转义，避免外部 JSON 写坏规则 */
function escapeRegex(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 把字符串数组拼成安全的 `(a|b|c)` 分组；空数组返回 undefined */
function toGroup(words: unknown) {
  if (!Array.isArray(words)) return undefined;
  const items = words
    .filter((word): word is string => typeof word === 'string')
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
    .map(escapeRegex);
  return items.length > 0 ? `(?:${items.join('|')})` : undefined;
}

/**
 * 校验并编译规则。
 *
 * 任何字段缺失或类型不对都不抛错，只是该条判断失效——
 * 外部配置文件写坏了，最坏退化成「不联网」，不能把服务搞挂。
 */
export function compileWebSearchRules(rules: WebSearchRules): CompiledRules {
  const explicit = rules?.explicit ?? {};
  const prefixGroup = toGroup(explicit.prefixes);
  const verbGroup = toGroup(explicit.verbs);
  const phraseGroup = toGroup(explicit.phrases);

  const explicitParts: string[] = [];
  if (prefixGroup && verbGroup) {
    explicitParts.push(`${prefixGroup}.{0,6}${verbGroup}`);
  }
  if (phraseGroup) {
    explicitParts.push(phraseGroup);
  }

  const keywords = toGroup(rules?.keywords);

  const roles = rules?.roles ?? {};
  const titleGroup = toGroup(roles.titles);
  const questionGroup = toGroup(roles.questions);
  const prefixQuestionGroup = toGroup(roles.prefixQuestions);

  const roleParts: string[] = [];
  if (titleGroup && questionGroup) {
    roleParts.push(`${titleGroup}.{0,8}${questionGroup}`);
  }
  if (prefixQuestionGroup && titleGroup) {
    roleParts.push(`${prefixQuestionGroup}.{0,8}${titleGroup}`);
  }

  return {
    explicit: explicitParts.length > 0 ? new RegExp(explicitParts.join('|'), 'i') : undefined,
    keywords: keywords ? new RegExp(keywords, 'i') : undefined,
    roles: roleParts.length > 0 ? new RegExp(roleParts.join('|'), 'i') : undefined,
    matchCurrentYear: rules?.matchCurrentYear !== false,
  };
}

let activeRules: WebSearchRules = defaultRules as WebSearchRules;
let compiled: CompiledRules = compileWebSearchRules(activeRules);

/** 当前生效的规则（只读用途，比如 /health 展示） */
export function getWebSearchRules() {
  return activeRules;
}

/**
 * 替换生效规则。
 *
 * 传 `undefined` 恢复内置默认值。
 */
export function setWebSearchRules(rules?: WebSearchRules) {
  activeRules = rules ?? (defaultRules as WebSearchRules);
  compiled = compileWebSearchRules(activeRules);
  return activeRules;
}

/**
 * 从 JSON 文件加载规则。
 *
 * 返回 `true` 表示已生效；文件不存在、不是合法 JSON、或内容不是对象时返回
 * `false` 并保留原规则，由调用方决定是否告警。
 */
export function loadWebSearchRules(path: string): boolean {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }

  setWebSearchRules(parsed as WebSearchRules);
  return true;
}

/**
 * Decide locally whether the latest user question needs fresh external information.
 *
 * 只认「答案客观上存在于网上」的关键词，不做语义猜测：
 * 一旦把「今天 / 现在 / 明天」这类时间词当触发条件，定闹钟、问几点也会
 * 被拉去搜「如何设置闹钟」的教程。宁可漏搜，让人觉得需要时自己说
 * 「联网查一下」，也不要满世界乱搜。
 *
 * 规则见 `web-search-rules.json`，可在运行时通过外部 JSON 覆盖。
 */
export function shouldUseWebSearch(messages: any[]) {
  let text = '';
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user' && typeof messages[index]?.content === 'string') {
      text = messages[index].content.trim();
      break;
    }
  }
  if (!text) return false;

  if (compiled.explicit?.test(text)) return true;
  if (compiled.keywords?.test(text)) return true;
  if (compiled.roles?.test(text)) return true;
  if (compiled.matchCurrentYear && text.includes(String(new Date().getFullYear()))) return true;
  return false;
}

/**
 * 交给模型「要不要联网」的工具定义。
 *
 * 描述里必须明确排除闲聊、通识和本机操作，否则模型会把「定闹钟」「现在几点」
 * 也当成需要联网——实测换一份更啰嗦的中文描述，判对率立刻掉下来。
 */
export const kWebSearchTool = {
  type: 'function' as const,
  function: {
    name: 'web_search',
    description: [
      'Search the internet for real-time or fast-changing facts: news, weather, prices,',
      'exchange rates, stock quotes, sports scores, policies, product releases, opening hours.',
      'Do NOT call for common knowledge, explanations, chit-chat, jokes, or local device',
      'actions such as setting alarms, timers, volume or playback.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索关键词，尽量保留用户原话里的关键实体',
        },
      },
      required: ['query'],
    },
  },
};

/** 从模型的工具调用里取出搜索词；解析失败返回空串，由调用方回落到原问题 */
export function parseToolQuery(toolCall: any): string {
  try {
    const parsed = JSON.parse(toolCall?.function?.arguments ?? '{}');
    return typeof parsed?.query === 'string' ? parsed.query.trim() : '';
  } catch {
    return '';
  }
}

export function sanitizeWebSearchText(text: string) {
  return text
    .replace(/\[([^\]]+)]\(https?:\/\/[^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/【[^\]]*?†[^\]]*?】/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalize the Responses API payload into text suitable for speech plus log-only sources.
 */
export function parseWebSearchResponse(response: any): WebSearchResult {
  const output = Array.isArray(response?.output) ? response.output : [];
  const searched = output.some((item: any) => item?.type === 'web_search_call');
  const sources: WebSearchSource[] = [];
  const contentTexts: string[] = [];

  for (const item of output) {
    if (item?.type !== 'message' || !Array.isArray(item.content)) continue;

    for (const content of item.content) {
      if (content?.type === 'output_text' && typeof content.text === 'string') {
        contentTexts.push(content.text);
      }

      for (const annotation of content?.annotations ?? []) {
        if (annotation?.type !== 'url_citation') continue;
        const url = annotation.url ?? annotation.url_citation?.url;
        const title = annotation.title ?? annotation.url_citation?.title ?? url;
        if (typeof url === 'string' && url) {
          sources.push({ title: String(title), url });
        }
      }
    }
  }

  const uniqueSources = sources.filter(
    (source, index) => sources.findIndex((candidate) => candidate.url === source.url) === index,
  );
  const rawText =
    typeof response?.output_text === 'string' && response.output_text
      ? response.output_text
      : contentTexts.join('\n');

  return {
    text: sanitizeWebSearchText(rawText),
    searched,
    sources: uniqueSources,
  };
}
