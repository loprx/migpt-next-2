/**
 * 单条声明式工具的结构化增删改（tasks 5.2）。
 *
 * # 为什么结构化编辑放在服务端
 *
 * 控制台没有 YAML 解析能力，也不该有：让浏览器理解和重写一份带声明对象的清单，
 * 等于把校验逻辑复制一份到前端，两边迟早分叉（design D5）。前端只提交「字段」，
 * 由这里改清单、再交给 `parseToolRegistry` 统一把关。
 *
 * # 为什么用 `parseDocument` 而不是 `parse`
 *
 * `parse` 得到的是一份普通对象，序列化回去会把注释与既有排版全部抹掉。而这份
 * 清单里的注释记着「为什么排在这个位置」，是用户维护它时最需要看的东西。用
 * `parseDocument` 时只改被触碰的那一项节点，其余节点连同注释原样留下。
 *
 * # 为什么改单项也要走整份校验
 *
 * 「保存成功 = 真的能用」是 `ToolsStore` 的承诺，单条编辑不能绕过它：一个名字
 * 重了、或声明缺字段的条目，只有整份编译一次才会暴露。所以这里的顺序是
 * **先在内存里改 → 整份校验 → 才 `store.write`**，校验失败时文件与生效清单都
 * 不动（spec: 校验失败不破坏现有工具）。
 */
import {
  envRefsOf,
  kToolImplementations,
  parseHttpDeclaration,
  parseToolRegistry,
} from '@mi-gpt/openai';
import { isSeq, parseDocument } from 'yaml';

import type { ToolsSource, ToolsStore } from '../tools-store.js';

/** 结构不符或校验失败：`status` 直接当 HTTP 状态码用 */
export class ToolEditError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ToolEditError';
    this.status = status;
  }
}

/** 一条清单项的来源：内置实现（只有名字）或一份声明 */
export type ToolEntryKind = 'builtin' | 'declarative';

export interface ToolEntry {
  name: string;
  kind: ToolEntryKind;
  /** 1 起的位置，即优先级顺序 */
  position: number;
  /** 是否在 `disabled` 里 */
  disabled: boolean;
  /** 声明式工具的原样声明（内置项没有） */
  declaration?: Record<string, unknown>;
}

/** 内置实现名：清单里出现这些名字就一定是对实现的引用，而不是声明 */
const kBuiltinNames = new Set(kToolImplementations.map((tool) => tool.name));

/**
 * 从清单项取出名字。
 *
 * 与 `index.ts` 里那份同名逻辑一致（YAML 允许两种等价写法：以名字为键包装，
 * 或直接写声明对象）。等控制台的启停/排序操作也迁到这里时，两处该合成一处；
 * 现在先各自留一份，避免为了复用去动一个已经在工作的路由。
 */
export function entryNameOf(entry: unknown): string {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    if (typeof record.name === 'string' && record.name.trim()) return record.name.trim();
    const keys = Object.keys(record);
    if (keys.length === 1) return String(keys[0] ?? '').trim();
  }
  return '';
}

/** 解析清单原文；结构不对时按 500 报（这不是用户这次提交的问题，是文件本身坏了） */
function loadDoc(content: string): { doc: any; tools: any } {
  if (!content.trim()) {
    throw new ToolEditError('当前清单内容为空，无法做结构化编辑', 409);
  }
  const doc = parseDocument(content);
  if (doc.errors.length > 0) {
    throw new ToolEditError(
      `当前清单无法解析：${doc.errors[0]?.message ?? '未知错误'}`,
      500,
    );
  }
  const tools = doc.get('tools', true);
  if (!isSeq(tools)) {
    throw new ToolEditError('当前清单的 tools 必须是数组（形如 tools: []）', 500);
  }
  return { doc, tools };
}

/** `disabled` 节点；没有或不是数组时返回 undefined */
function disabledNode(doc: any): any {
  const node = doc.get('disabled', true);
  return isSeq(node) ? node : undefined;
}

function readDisabled(doc: any): string[] {
  const node = disabledNode(doc);
  if (!node) return [];
  return node.items.map((item: any) => String(item?.toJSON?.() ?? '').trim()).filter(Boolean);
}

function writeDisabled(doc: any, names: string[]) {
  const node = disabledNode(doc);
  if (!node) {
    // 原本没有 disabled 键，只在确实有内容时补上：空数组会把清单写脏
    // 流式写法（`disabled: [a, b]`）与内置清单一致，也不占纵向版面
    if (names.length > 0) doc.set('disabled', doc.createNode(names, { flow: true }));
    return;
  }
  /**
   * 按 `names` **重建**节点列表，而不是过滤旧的。
   *
   * 过滤只能删、不能改：改名时 `disabled` 里留着旧名，整份校验就会报一句与改名
   * 毫无关系的「disabled 里的 X 不在 tools 列表中」。重建时复用旧节点，让没有
   * 变动的项连注释都留着。
   */
  const existing = new Map<string, any>();
  for (const item of node.items) {
    const value = String(item?.toJSON?.() ?? '').trim();
    if (value) existing.set(value, item);
  }
  node.items = names.map((name) => existing.get(name) ?? doc.createNode(name));
}

/** 整份校验：抛出的原因原样交给调用方（它已经写明「第几项、哪个字段」） */
function validate(content: string): void {
  try {
    parseToolRegistry(content);
  } catch (error) {
    throw new ToolEditError((error as Error)?.message ?? String(error), 400);
  }
}

/** 内置项只能开关，不能改实现也不能删（5.3 的在接口层的落地） */
function assertEditable(name: string): void {
  if (kBuiltinNames.has(name)) {
    throw new ToolEditError(
      `「${name}」是内置工具，实现来自代码：可以关闭，但不能修改或删除`,
      409,
    );
  }
}

function asDeclaration(declaration: unknown): Record<string, unknown> {
  if (!declaration || typeof declaration !== 'object' || Array.isArray(declaration)) {
    throw new ToolEditError('工具声明必须是一个对象', 400);
  }
  return declaration as Record<string, unknown>;
}

function indexOfName(tools: any, name: string): number {
  return tools.items.findIndex((item: any) => entryNameOf(item?.toJSON?.()) === name);
}

/** 列出清单里的全部条目（含被关闭的），按位置排序 */
export function listEntries(content: string): ToolEntry[] {
  const { doc, tools } = loadDoc(content);
  const disabled = new Set(readDisabled(doc));
  return tools.items.map((item: any, index: number) => {
    const value = item?.toJSON?.();
    const name = entryNameOf(value);
    const kind: ToolEntryKind = kBuiltinNames.has(name) ? 'builtin' : 'declarative';
    return {
      name,
      kind,
      position: index + 1,
      disabled: disabled.has(name),
      ...(kind === 'declarative' && value && typeof value === 'object'
        ? { declaration: value as Record<string, unknown> }
        : {}),
    };
  });
}

/**
 * 清单里各变量名 → 引用它的工具名（tasks 5.4）。
 *
 * **只扫 `request.headers`**：`envRefsOf` 的定义只覆盖请求头，写在 `url` 或 `body`
 * 里的 `${VAR}` 不算。这条局限必须原样告诉用户——否则他填了变量、工具仍然不可用，
 * 而界面上没有任何线索可查（design D4）。
 *
 * 解析失败的工具**跳过**而不是让整个列表为空：声明本身写坏这类问题归清单校验报，
 * 不该连累「还有哪些变量可填」这件事一起失败。
 */
export function envRefsByTool(content: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let entries: ToolEntry[];
  try {
    entries = listEntries(content);
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (!entry.declaration) continue;
    let refs: string[];
    try {
      refs = envRefsOf(parseHttpDeclaration(entry.declaration, `工具「${entry.name}」`));
    } catch {
      continue;
    }
    for (const name of refs) {
      const owners = out.get(name) ?? [];
      if (!owners.includes(entry.name)) owners.push(entry.name);
      out.set(name, owners);
    }
  }
  return out;
}

export interface ToolEditResult {
  /** 新清单原文（还没落盘） */
  content: string;
  name: string;
  /** 1 起的位置 */
  position?: number;
  /** 新增时调用方没指定位置、落到了末尾 */
  positionDefaulted?: boolean;
  /** 改名前的名字 */
  previousName?: string;
}

export interface AddToolOptions {
  /** 1 起；省略时追加到末尾，并在结果里标明 `positionDefaulted` */
  position?: number;
}

/**
 * 新增一条声明式工具。
 *
 * 位置省略时**追加到末尾**：这样不会悄悄打乱已有工具的优先级。但 spec 要求位置
 * 必须可见而不是靠猜，所以结果里带 `position` 与 `positionDefaulted`，页面据此
 * 显示「当前排在谁之后」并允许移动。
 */
export function addTool(
  content: string,
  declaration: unknown,
  options: AddToolOptions = {},
): ToolEditResult {
  const { doc, tools } = loadDoc(content);
  const decl = asDeclaration(declaration);
  const name = entryNameOf(decl);
  if (!name) throw new ToolEditError('新工具必须有 name', 400);

  const length = tools.items.length;
  const defaulted = options.position === undefined;
  const position = defaulted ? length + 1 : Math.floor(Number(options.position));
  if (!Number.isFinite(position) || position < 1 || position > length + 1) {
    throw new ToolEditError(`position 必须在 1 到 ${length + 1} 之间`, 400);
  }

  tools.items.splice(position - 1, 0, doc.createNode(decl));

  const next = String(doc);
  validate(next);
  return { content: next, name, position, positionDefaulted: defaulted };
}

/**
 * 编辑一条已有的声明式工具（原位替换）。
 *
 * 允许改名，但改名要连 `disabled` 里的旧名一起换掉：否则整份校验会报
 * 「disabled 里的旧名不在 tools 列表中」——一条看起来无关的报错。
 */
export function updateTool(
  content: string,
  name: string,
  declaration: unknown,
): ToolEditResult {
  const { doc, tools } = loadDoc(content);
  const target = String(name ?? '').trim();
  if (!target) throw new ToolEditError('缺少工具名', 400);

  const index = indexOfName(tools, target);
  if (index < 0) throw new ToolEditError(`清单里没有名为「${target}」的工具`, 404);
  assertEditable(target);

  const decl = asDeclaration(declaration);
  const nextName = entryNameOf(decl) || target;
  tools.items.splice(index, 1, doc.createNode(decl));

  if (nextName !== target) {
    const disabled = readDisabled(doc).map((item) => (item === target ? nextName : item));
    writeDisabled(doc, disabled);
  }

  const next = String(doc);
  validate(next);
  return {
    content: next,
    name: nextName,
    position: index + 1,
    ...(nextName === target ? {} : { previousName: target }),
  };
}

/**
 * 删除一条声明式工具。
 *
 * 同时把它从 `disabled` 里摘掉：留着会让整份校验报「disabled 里的 X 不在 tools
 * 列表中」，删除动作看起来失败在一件无关的事上。
 */
export function removeTool(content: string, name: string): ToolEditResult {
  const { doc, tools } = loadDoc(content);
  const target = String(name ?? '').trim();
  if (!target) throw new ToolEditError('缺少工具名', 400);

  const index = indexOfName(tools, target);
  if (index < 0) throw new ToolEditError(`清单里没有名为「${target}」的工具`, 404);
  assertEditable(target);

  tools.items.splice(index, 1);
  writeDisabled(
    doc,
    readDisabled(doc).filter((item) => item !== target),
  );

  const next = String(doc);
  validate(next);
  return { content: next, name: target, position: index + 1 };
}

/**
 * 单条工具的开关（tasks 5.3）。
 *
 * 内置工具的**唯一**可变项就是这个：实现来自代码，删不掉也改不了，所以「不想用
 * 它」只能表达成 `disabled`。刻意不复用「从 tools 里删掉」来表达关闭——删掉会连
 * 位置一起丢，重新打开时只能追加到末尾，而位置就是优先级，开关一次就把规则顺序
 * 悄悄改了。
 *
 * `disabled` 里的名字必须在 `tools` 里出现（校验会拦），所以先确认名字存在：
 * 否则一次拼错会让「关掉了」这件事静默失效。
 */
export function setToolEnabled(
  content: string,
  name: string,
  enabled: boolean,
): ToolEditResult {
  const { doc, tools } = loadDoc(content);
  const target = String(name ?? '').trim();
  if (!target) throw new ToolEditError('缺少工具名', 400);

  const index = indexOfName(tools, target);
  if (index < 0) throw new ToolEditError(`清单里没有名为「${target}」的工具`, 404);

  const current = readDisabled(doc);
  const isDisabled = current.includes(target);

  // 已经是目标状态：返回原内容，让 `store.write` 报 changed=false（不白计一次重载）
  if (isDisabled === !enabled) {
    return { content, name: target, position: index + 1 };
  }

  const next = enabled
    ? current.filter((item) => item !== target)
    : [...current, target];

  writeDisabled(doc, next);
  const serialized = String(doc);
  validate(serialized);
  return { content: serialized, name: target, position: index + 1 };
}

/** 走完 `store.write` 之后的结果：既有落盘状态，也有新的清单原文 */
export interface ToolsEditorOutcome {
  ok: boolean;
  changed: boolean;
  applied: boolean;
  name: string;
  position?: number;
  positionDefaulted?: boolean;
  previousName?: string;
  source: ToolsSource;
  content: string;
  error?: string;
}

export interface ToolsEditor {
  add(declaration: unknown, options?: AddToolOptions): ToolsEditorOutcome;
  update(name: string, declaration: unknown): ToolsEditorOutcome;
  remove(name: string): ToolsEditorOutcome;
  /** 开关单条工具（内置工具唯一的可变项） */
  setEnabled(name: string, enabled: boolean): ToolsEditorOutcome;
}

/**
 * 把结构化编辑接到 `ToolsStore` 上。
 *
 * 落盘与生效一律交给 `store.write`：只读来源（`TOOLS_FILE`）在那里就已经是 409，
 * 这里不必再判一次，判两处只会有两套说法。
 */
export function createToolsEditor(store: ToolsStore): ToolsEditor {
  const commit = (result: ToolEditResult, reason: string): ToolsEditorOutcome => {
    const written = store.write(result.content, reason);
    const described = store.describe();
    return {
      ok: true,
      changed: written.changed,
      applied: written.applied,
      name: result.name,
      position: result.position,
      positionDefaulted: result.positionDefaulted,
      previousName: result.previousName,
      source: described.source,
      content: described.content,
      ...(written.error ? { error: written.error } : {}),
    };
  };

  return {
    add(declaration, options = {}) {
      return commit(addTool(store.describe().content, declaration, options), 'api');
    },
    update(name, declaration) {
      return commit(updateTool(store.describe().content, name, declaration), 'api');
    },
    remove(name) {
      return commit(removeTool(store.describe().content, name), 'api');
    },
    setEnabled(name, enabled) {
      return commit(setToolEnabled(store.describe().content, name, enabled), 'api');
    },
  };
}
