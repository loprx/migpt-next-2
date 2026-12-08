import { parse as parseYaml } from 'yaml';

import { homeDeviceTool } from './home-device.js';
import { createHttpTool, parseHttpDeclaration } from './http-tool.js';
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
 * 构建期那份清单原文。
 *
 * 服务端要拿它当**兜底清单**：设置库里没有覆盖时就用这一份（与四类词表同一条规则）。
 * 导出原文而不是解析结果，是为了让这份默认清单带着原有的注释——那些注释解释了
 * 「为什么天气排在地点后面」，丢掉它们等于丢掉改清单时最需要的上下文。
 */
export const kRegistryYaml: string = registryYaml;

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

/**
 * 声明式工具读变量的来源。
 *
 * 默认就是 `process.env`；服务端会换成「进程环境叠加库内工具变量」的视图
 * （design D4）。为什么不改声明语法：`${VAR}` 已经写进既有规格，换语法是破坏性的，
 * 而真正的问题从来不是语法，是**取值只有进程环境一个来源**。
 */
let kToolEnvProvider: () => NodeJS.ProcessEnv = () => process.env;

export function setToolEnvView(provider: (() => NodeJS.ProcessEnv) | undefined) {
  kToolEnvProvider = provider ?? (() => process.env);
}

/**
 * 传给 `createHttpTool` 的环境视图。
 *
 * 必须是**活视图**：`createHttpTool` 在构造时就把 `env` 存了下来（`const env = deps.env`），
 * 直接传一份快照的话，用户在页面上填完变量得等下一次重新解析清单才生效——而页面
 * 承诺的是「下一次命中就带新值」。所以这里用 Proxy，每次读取都现取。
 */
export const kToolEnvView: NodeJS.ProcessEnv = new Proxy({} as NodeJS.ProcessEnv, {
  get: (_target, key) => (typeof key === 'string' ? kToolEnvProvider()[key] : undefined),
  has: (_target, key) => typeof key === 'string' && key in kToolEnvProvider(),
  ownKeys: () => Reflect.ownKeys(kToolEnvProvider()),
  getOwnPropertyDescriptor: (_target, key) => {
    if (typeof key !== 'string') return undefined;
    const value = kToolEnvProvider()[key];
    // 不可枚举就拿不到 `Object.keys`，但对本用途（按键取值）已经够
    return value === undefined ? undefined : { value, enumerable: true, configurable: true };
  },
});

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
  return parseToolRegistryFull(raw, implementations).tools;
}

/** 一份清单解析出来的完整结果：工具集合 + 被关闭的名字 */
export interface ParsedToolRegistry {
  /** 清单里的工具，按位置排序（位置即优先级） */
  tools: AgentTool[];
  /**
   * 清单里登记了但被关闭的名字。
   *
   * 与「从 tools 里删掉」是两件事：删掉会连位置一起丢，重新打开只能追加到末尾，
   * 而位置就是优先级——开关一次就把规则优先级悄悄改了。分开两个列表之后，
   * `tools` 管顺序、`disabled` 管开关，互不干扰。
   */
  disabled: Set<string>;
}

/**
 * 解析并校验一份清单，同时给出「已关闭」的那一层。
 *
 * 与 `parseToolRegistry` 共用同一套校验；后者只是取 `.tools` 的便捷包装。
 */
export function parseToolRegistryFull(
  raw: string,
  implementations: AgentTool[] = kToolImplementations,
): ParsedToolRegistry {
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

  /**
   * `disabled` 是「在清单里但这次关掉」的那一层。
   *
   * 为什么不靠「从 tools 里删掉一行」来表达关闭：删掉会连位置一起丢掉，重新打开
   * 时只能追加到末尾，而**位置就是优先级**——开关一次就把某个具体工具的规则优先
   * 级悄悄改了。分成两个列表之后，`tools` 管顺序、`disabled` 管开关，两件事互不
   * 干扰，也正好对上 spec 里「在清单中且未被关闭」这两个条件。
   */
  const disabled = new Set<string>();
  const rawDisabled = parsed.disabled;
  if (rawDisabled !== undefined) {
    if (!Array.isArray(rawDisabled)) {
      throw new ToolRegistryError(
        `清单的 disabled 必须是名字序列（形如 disabled: [web_search]）：${kRegistryFile}`,
      );
    }
    rawDisabled.forEach((item, position) => {
      if (typeof item !== 'string' || !item.trim()) {
        throw new ToolRegistryError(
          `disabled 第 ${position + 1} 项必须是工具名字符串：${kRegistryFile}`,
        );
      }
      disabled.add(item.trim());
    });
  }

  const seen = new Set<string>();
  const tools: AgentTool[] = [];

  entries.forEach((entry, position) => {
    const at = `tools 第 ${position + 1} 项`;

    /**
     * 两种条目形状：内置工具名（字符串），或一份声明对象。
     *
     * 声明在这里就编译成标准 `AgentTool`——**编译发生在解析期**，不是执行期。
     * 这样「名字冲突」「声明缺字段」「凭据写了字面量」都在保存那一刻报出来，
     * 而不是等到某次提问才炸（design D2）。
     */
    const name = readEntryName(entry, at);
    if (!name) {
      throw new ToolRegistryError(`${at} 是空名称：${kRegistryFile}`);
    }
    if (seen.has(name)) {
      throw new ToolRegistryError(`${at} 重复登记了「${name}」：${kRegistryFile}`);
    }
    seen.add(name);

    tools.push(compileEntry(entry, name, at, index));
  });

  // 关掉的工具名必须在清单里出现：否则一个拼错的名字会让「关掉了」这件事静默失效
  for (const name of disabled) {
    if (!seen.has(name)) {
      throw new ToolRegistryError(
        `disabled 里的「${name}」不在 tools 列表中：${kRegistryFile}。它要么没登记，要么名字写错了。`,
      );
    }
  }

  return { tools, disabled };
}

/**
 * 取出条目声明的名字。
 *
 * YAML 里一份声明可以写成两种形状（两者在 YAML 里是等价的，选哪种纯看可读性）：
 *
 * ```yaml
 * - room_temperature: { name: room_temperature, ... }   # 以名字为键
 * - name: room_temperature                              # 直接是声明对象
 * ```

 * 第一种写法多一层嵌套，好处是单看清单就能读到名字；这里两种都收。
 */
function readEntryName(entry: unknown, at: string): string {
  if (typeof entry === 'string') return entry.trim();

  if (isPlainObject(entry)) {
    // 以名字为键的包装形式：只有一个键，且值是一个像声明的对象
    const keys = Object.keys(entry);
    if (keys.length === 1) {
      const key = keys[0] ?? '';
      const value = entry[key];
      if (isPlainObject(value)) return String(value.name ?? '').trim() || key.trim();
      return key.trim();
    }
    return String(entry.name ?? '').trim();
  }

  throw new ToolRegistryError(
    `${at} 必须是工具名字符串或声明对象，实际是 ${entry === null ? 'null' : typeof entry}：${kRegistryFile}`,
  );
}

/** 把一项（内置名字或声明）编译成工具；内置名走索引，声明当场编译 */
function compileEntry(
  entry: unknown,
  name: string,
  at: string,
  index: Map<string, AgentTool>,
): AgentTool {
  const declaration = unwrapDeclaration(entry, at);

  if (!declaration) {
    const tool = index.get(name);
    if (!tool) {
      const known = [...index.keys()].join('、') || '(无)';
      // 重名不必单独提示：seen 已经拦过了，走到这里的名字既不是内置也不是声明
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
    return tool;
  }

  // 声明不能与内置重名：两套实现同时存在时，规则命中会按位置选一个，
  // 而「模型按名字调用」那一侧只能反查到其中一个——这种半生效状态最难查。
  if (index.has(name)) {
    throw new ToolRegistryError(
      `${at} 声明式工具使用了内置工具已占用的名字「${name}」：${kRegistryFile}。给声明换一个名字，或删掉内置那一项。`,
    );
  }

  // 变量来源是「进程环境叠加库内工具变量」的活视图，不是 `process.env` 快照
  return createHttpTool(declaration, { env: kToolEnvView });
}

/** 从条目里取出声明对象；是内置名字时返回 undefined */
function unwrapDeclaration(
  entry: unknown,
  at: string,
): ReturnType<typeof parseHttpDeclaration> | undefined {
  if (typeof entry === 'string') return undefined;
  if (!isPlainObject(entry)) return undefined;

  const keys = Object.keys(entry);
  // 以名字为键的包装形式：{ room_temperature: { ...declaration } }
  if (keys.length === 1) {
    const key = keys[0] ?? '';
    const value = entry[key];
    if (isPlainObject(value)) return parseHttpDeclaration(value, at);
  }
  return parseHttpDeclaration(entry, at);
}

/**
 * 构建产物里那份 YAML 解析出来的有序集合。
 *
 * 解析失败也不让服务起不来——退化成空清单，普通问答照常工作，只打错误日志。
 * 这类问题应该被发布前检查挡在构建阶段，走到这里说明检查被绕过了。
 */
const kBuiltinParsed: ParsedToolRegistry = (() => {
  try {
    return parseToolRegistryFull(registryYaml);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[openai] 工具清单无法使用，本次启动没有内置工具：${message}`);
    return { tools: [], disabled: new Set<string>() };
  }
})();

export const kAgentTools: AgentTool[] = kBuiltinParsed.tools;

/**
 * 当前生效的**全部登记项**（含被关闭的），按清单位置排序。
 *
 * 与下面的 `activeTools` 是一对：这是「清单里写了什么」的完整视图，
 * `activeTools` 是「真的会参与分发」的那部分。两者分开是因为控制台要显示
 * 「这个工具登记了但被关掉了」——只留一份过滤后的集合，那一行会凭空消失，
 * 而「工具没了」和「工具被关了」是两件很不一样的事。
 */
let activeEntries: AgentTool[] = kAgentTools;
/**
 * 当前生效的「已关闭」名单。
 *
 * 与 `activeTools` 是一对：一个说「有哪些、什么顺序」，一个说「哪些登记了但关着」。
 * 合起来才是完整状态——`getAvailableTools` 已经不需要它（关掉的工具根本不进
 * `activeTools`），但 `describeToolStates` 要它，否则控制台上那一行会凭空消失，
 * 而让人以为「这个工具没了」和「它被关了」是两件很不一样的事。
 */
let activeDisabled: Set<string> = kBuiltinParsed.disabled;

/** 当前参与分发的清单：登记项里去掉被关闭的 */
let activeTools: AgentTool[] = activeEntries.filter((tool) => !activeDisabled.has(tool.name));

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
  const parsed = parseToolRegistryFull(raw, implementations);
  activeEntries = parsed.tools;
  activeDisabled = parsed.disabled;
  // 关掉的工具**不进** activeTools：三处共用一份可用集合（规则、挂给模型、按名执行），
  // 在入口就把它们摘掉，比在三处各判一次「关没关」更不容易漏。
  activeTools = activeEntries.filter((tool) => !activeDisabled.has(tool.name));
  return activeTools;
}

/** 恢复成构建产物里那份清单 */
export function resetToolRegistry() {
  activeEntries = kAgentTools;
  activeDisabled = kBuiltinParsed.disabled;
  activeTools = activeEntries.filter((tool) => !activeDisabled.has(tool.name));
  return activeTools;
}

/** 当前清单里的工具（按声明顺序） */
export function getAgentTools() {
  return activeTools;
}

/**
 * 按名在**清单全量**里找工具，包括被关闭的那些。
 *
 * 与 `findTool(name)` 的区别只有范围：那个只在可用集合里找（「模型报个名字就该
 * 能不能执行」这个问题的答案），这个连关掉的一起找。工具页要试调用一条**刚被
 * 关掉**的工具时，必须先拿到它才能说清「关掉了」而不是「没有这条工具」——
 * 两种处境的下一步完全不同。
 */
export function findRegisteredTool(name: string | undefined) {
  if (!name) return undefined;
  return activeEntries.find((tool) => tool.name === name);
}

/** 这条工具是否在「已关闭」名单里 */
export function isToolDisabled(name: string): boolean {
  return activeDisabled.has(name);
}

/**
 * 启动日志用：清单来自哪里、注册了哪些工具。
 *
 * `source` 由调用方传：清单现在可能在设置库里、也可能还是镜像里那份（内置）。
 * 这一层只知道自己手上是什么，不知道它是从哪读来的。
 */
export function describeRegistry(source = 'tools/registry.yaml（内置）') {
  return {
    source,
    tools: activeTools.map((tool) => tool.name),
  };
}

/** 一个工具在清单里的状态，供 `GET /tools` 与控制台直接渲染 */
export interface ToolState {
  name: string;
  /** `builtin` = 镜像里带实现的工具；`declarative` = 清单里的声明 */
  source: 'builtin' | 'declarative';
  /** 在清单里的位置（从 1 开始）：位置即优先级 */
  order: number;
  /** 这次到底能不能用 */
  available: boolean;
  /** 不可用的具体原因；可用时为 undefined */
  reason?: string;
  /**
   * 这条工具的参数声明：`describe(ctx).function.parameters` 原样。
   *
   * 为什么不在这里重新拼一份：参数定义的唯一来源就是模型看到的那份 JSON Schema。
   * 内置工具没有声明对象、只有 `describe()`；声明式工具由 `describeHttpTool` 从
   * `params` 生成。控制台拿它画「试调用」表单，画出来的必须与模型看到的一致——
   * 两处各写一套，迟早出现「页面说能填、真实调用不认」。
   *
   * `describe()` 抛错或形状不对时整个字段缺席（不是空对象）：页面据此说「这条工具
   * 没有给出参数定义」，而不是把它当成「不需要参数」。
   */
  params?: ToolParameters;
}

/** JSON Schema 的一小部分：够画标量表单即可，原样转交，不在这里收窄 */
export interface ToolParameters {
  type?: string;
  properties?: Record<string, Record<string, unknown>>;
  required?: string[];
  [key: string]: unknown;
}

/** 取一个工具声明的参数；拿不到就返回 undefined 而不是 {}（两者含义不同） */
function toolParameters(tool: AgentTool, ctx: ToolContext): ToolParameters | undefined {
  let described: unknown;
  try {
    described = tool.describe(ctx);
  } catch {
    return undefined;
  }
  const parameters = (described as { function?: { parameters?: unknown } } | undefined)?.function
    ?.parameters;
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return undefined;
  return parameters as ToolParameters;
}

/**
 * 清单里有哪些声明式工具名（内置实现里查不到的就是声明）。
 *
 * 按**清单全量**（`activeEntries`）判断，不是按可用集合：一个声明式工具被关掉之后
 * 就不在 `activeTools` 里了，若从那里推断，它会被误标成「内置」——而控制台正是靠
 * 这个字段告诉人「这条是你在清单里自己加的」。
 */
function declarativeNames(index: Map<string, AgentTool>): Set<string> {
  const names = new Set<string>();
  for (const tool of activeEntries) {
    if (!index.has(tool.name)) names.add(tool.name);
  }
  return names;
}

/**
 * 每个工具的合成状态。
 *
 * 「可用」是两件事的合取：清单里有没有它、它依赖的配置与凭据齐不齐。这两件事
 * 的修法完全不同（改清单 / 补环境变量），所以这里必须给出**具体原因**，让界面
 * 能把它们分开显示——混成一句「不可用」等于让人从头排查（见 design D6）。
 */
export function describeToolStates(
  ctx: ToolContext,
  implementations: AgentTool[] = kToolImplementations,
): ToolState[] {
  const index = buildIndex(implementations);
  const declarative = declarativeNames(index);

  /**
   * 遍历的是**清单全量**，不是可用集合。
   *
   * 这一行代码决定了「关掉一个工具」在界面上是「它变灰了」还是「它消失了」。
   * 用可用集合的话，关掉 web_search 之后它连行都不剩——用户既看不到自己关了什么，
   * 也没有把开关打回来的入口（spec: 被关闭的工具 SHALL 显示不可用并在原因中写
   * 「已在清单中关闭」）。可用集合只留给分发用（`getAvailableTools`）。
   */
  return activeEntries.map((tool, position) => {
    const source = declarative.has(tool.name) ? 'declarative' : 'builtin';
    /**
     * 参数声明每次只取一次，三个分支共用。
     *
     * 不传 `ctx` 给 `describe` 的替代方案都不可行：地图类工具的说明会写进用户位置，
     * 而用户位置就在 `ctx` 里。热加载后 `GET /tools` 本来就会重新合成，所以「这次
     * 请求的上下文」与「这条工具此刻的参数」是对得上的。
     */
    const params = toolParameters(tool, ctx);
    const withParams = params ? { params } : {};

    // 清单关掉的优先：此时它自己的 enabled() 可能仍为 true，但这次就是不参与分发
    if (activeDisabled.has(tool.name)) {
      return {
        name: tool.name,
        source,
        order: position + 1,
        available: false,
        reason: '已在清单中关闭',
        ...withParams,
      };
    }

    const enabled = tool.enabled?.(ctx) ?? true;

    // 可用时不要 reason：界面上「可用 + 一个原因」会让人以为还有隐患
    if (enabled) {
      return { name: tool.name, source, order: position + 1, available: true, ...withParams };
    }

    const reason = tool.unavailableReason?.(ctx);
    return {
      name: tool.name,
      source,
      order: position + 1,
      available: false,
      // 实现没给原因的，说明它只是被配置关掉了
      reason: reason ?? '已在清单中关闭',
      ...withParams,
    };
  });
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
