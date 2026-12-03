import { parse as parseYaml } from 'yaml';

import { homeDeviceTool } from './home-device.js';
import { marketQuoteTool } from './market-quote.js';
import { placeSearchTool } from './place-search.js';
import registryYaml from './registry.yaml';
import { routeSearchTool } from './route-search.js';
import type { AgentTool, ToolContext } from './types.js';
import { weatherSearchTool } from './weather-search.js';
import { webSearchTool } from './web-search.js';

/**
 * 内置工具注册表。
 *
 * 成员和规则优先级声明在同目录的 `registry.yaml` 里，**列表位置就是优先级**：
 * 多个工具的规则同时命中一句话时，用排在前面的那个。所以越具体的工具越要往上放。
 *
 * 增删和排序只改 YAML；工具实现本身在 TypeScript 里，按 `name` 对应。
 * 登记了没有实现的名称、或者实现与公开函数名对不上，解析时直接报错——
 * 发布前检查（tests/tool-registry.test.mjs 从构建产物加载）靠它把关。
 *
 * 和 `intent.yaml` 一样，YAML 由 tsup 的 `.yaml: text` 内联进产物，
 * 运行时不再读磁盘，所以它跟着镜像一起走。
 */

/** 清单本身有结构性问题（语法、结构、空名、重名、未知名、绑定不一致） */
export class ToolRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolRegistryError';
  }
}

/** 清单在仓库里的位置：报错时带上，否则只看到「第 2 项」不知道去哪改 */
const kRegistryFile = 'packages/openai/src/tools/registry.yaml';

/**
 * 已实现的工具。
 *
 * 这里只放**实现**，不放成员也不放顺序——成员和顺序全在 YAML 里。
 * 加一个工具：来这里登记实现，再在 YAML 里写它的名字。
 */
export const kToolImplementations: AgentTool[] = [
  placeSearchTool,
  routeSearchTool,
  weatherSearchTool,
  marketQuoteTool,
  homeDeviceTool,
  webSearchTool,
];

/** 实现索引：公开名称 → 实现。只用于解析 YAML 引用，不参与选成员或排序。 */
function buildIndex(implementations: AgentTool[]) {
  const index = new Map<string, AgentTool>();
  for (const tool of implementations) {
    const name = String(tool?.name ?? '').trim();
    if (!name) {
      throw new ToolRegistryError(
        `工具实现缺少 name，无法登记：${kRegistryFile} 里无法引用它。检查 packages/openai/src/tools 下新增的实现。`,
      );
    }
    if (index.has(name)) {
      throw new ToolRegistryError(
        `实现名称冲突：有两个工具实现都叫「${name}」，YAML 里只能引用其中一个，必须改名。`,
      );
    }
    index.set(name, tool);
  }
  return index;
}

/** 校验用最小上下文：只求 `describe` 能给出一个函数名 */
const kValidationCtx: ToolContext = { location: '' };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 取实现公开的函数名，用来核对「登记名 = 模型看到的函数名」 */
function describedName(tool: AgentTool): string {
  try {
    const described = tool.describe(kValidationCtx) as any;
    return String(described?.function?.name ?? '');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `(describe 抛错: ${message})`;
  }
}

/**
 * 解析并校验一份清单。
 *
 * 每一项都要落在一个实现上，且实现的函数名必须等于登记名——否则模型看到的是 A、
 * 我们按 B 查找，永远对不上，而且错得很安静。所以这里宁可整体报错也不跳过某一项。
 *
 * 抛出 `ToolRegistryError`，消息里带文件、条目序位和具体原因。
 */
export function parseToolRegistry(
  raw: string,
  implementations: AgentTool[] = kToolImplementations,
): AgentTool[] {
  const index = buildIndex(implementations);

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolRegistryError(`清单不是合法 YAML：${kRegistryFile}\n${message}`);
  }

  if (!isPlainObject(parsed)) {
    throw new ToolRegistryError(`清单顶层必须是对象（形如 tools: [...]）：${kRegistryFile}`);
  }

  const entries = parsed.tools;
  if (!Array.isArray(entries)) {
    throw new ToolRegistryError(
      `清单缺少 tools 序列，或 tools 不是数组：${kRegistryFile}。想关掉全部工具请写 tools: []`,
    );
  }

  const seen = new Set<string>();
  const tools: AgentTool[] = [];

  entries.forEach((entry, position) => {
    const at = `tools 第 ${position + 1} 项`;

    if (typeof entry !== 'string') {
      throw new ToolRegistryError(
        `${at} 必须是工具名字符串，实际是 ${entry === null ? 'null' : typeof entry}：${kRegistryFile}`,
      );
    }

    const name = entry.trim();
    if (!name) {
      throw new ToolRegistryError(`${at} 是空名称：${kRegistryFile}`);
    }
    if (seen.has(name)) {
      throw new ToolRegistryError(`${at} 重复登记了「${name}」：${kRegistryFile}`);
    }
    seen.add(name);

    const tool = index.get(name);
    if (!tool) {
      const known = [...index.keys()].join('、') || '(无)';
      throw new ToolRegistryError(
        `${at} 登记了未实现的工具「${name}」：${kRegistryFile}。已实现的有：${known}`,
      );
    }

    const actual = describedName(tool);
    if (actual !== name) {
      throw new ToolRegistryError(
        `${at}「${name}」与实现的公开函数名「${actual || '(空)'}」不一致：${kRegistryFile}。模型看到的函数名来自 describe()，两处必须完全相同。`,
      );
    }

    tools.push(tool);
  });

  return tools;
}

/**
 * 构建产物里那份 YAML 解析出来的有序集合。
 *
 * 解析失败也不让服务起不来——退化成空清单，普通问答照常工作，只打错误日志。
 * 这类问题应该被发布前检查挡在构建阶段，走到这里说明检查被绕过了。
 */
export const kAgentTools: AgentTool[] = (() => {
  try {
    return parseToolRegistry(registryYaml);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[openai] 工具清单无法使用，本次启动没有内置工具：${message}`);
    return [];
  }
})();

/** 当前生效的清单。初始化时是构建产物里那份，测试可整体替换。 */
let activeTools: AgentTool[] = kAgentTools;

/**
 * 换成另一份清单并让它立即生效。
 *
 * 与初始化共用 `parseToolRegistry`，所以「校验通过」和「实际生效」是同一套判断。
 * 测试用它验证空清单和顺序优先级；生产路径只调用一次（模块初始化）。
 */
export function applyToolRegistry(
  raw: string,
  implementations: AgentTool[] = kToolImplementations,
): AgentTool[] {
  activeTools = parseToolRegistry(raw, implementations);
  return activeTools;
}

/** 恢复成构建产物里那份清单 */
export function resetToolRegistry() {
  activeTools = kAgentTools;
  return activeTools;
}

/** 当前清单里的工具（按声明顺序） */
export function getAgentTools() {
  return activeTools;
}

/** 启动日志用：清单来自哪里、注册了哪些工具 */
export function describeRegistry() {
  return {
    source: 'tools/registry.yaml（内置）',
    tools: activeTools.map((tool) => tool.name),
  };
}

/**
 * 本次请求可用的工具（按清单顺序）。
 *
 * 启用条件来自实现自己（`enabled`，比如联网搜索读 `webSearch.enabled`）。
 * 规则匹配、挂给模型的工具列表和按名执行都必须走这里，三处才会一致：
 * 只有一份集合，就不会出现「模型能选到、执行时找不到」或「已关掉但规则还命中」。
 */
export function getAvailableTools(ctx: ToolContext): AgentTool[] {
  return activeTools.filter((tool) => tool.enabled?.(ctx) ?? true);
}

/**
 * 按名字找工具（模型返回的 `tool_calls[].function.name` 用它反查）。
 *
 * 给了 `ctx` 就只在**本次可用**的工具里找：被关掉的工具不能靠模型报个名字
 * 就执行起来。查找不看规则，规则在 `matchToolByRule`。
 */
export function findTool(name: string | undefined, ctx?: ToolContext) {
  if (!name) return undefined;
  const pool = ctx ? getAvailableTools(ctx) : activeTools;
  return pool.find((tool) => tool.name === name);
}

/**
 * 规则层：找出这次提问**一定**要用到的工具。
 *
 * 按清单顺序返回第一个「本请求可用且规则命中」的工具；都没命中返回 undefined，
 * 交给模型决定。这里只跑本地正则，不发请求，所以可以每次都算。
 */
export function matchToolByRule(messages: any[], ctx: ToolContext) {
  return getAvailableTools(ctx).find((tool) => tool.matchRule?.(messages, ctx));
}

/** 挂给模型看的全部工具定义（只含本请求可用的） */
export function describeTools(ctx: ToolContext) {
  return getAvailableTools(ctx).map((tool) => tool.describe(ctx));
}
