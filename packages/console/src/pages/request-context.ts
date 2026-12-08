/**
 * 请求详情里的「本次上下文」区。
 *
 * 单独成模块而不是塞进 `requests.ts`：那一页已经有列表、翻页、详情摘要、工具调用四块，
 * 再叠一段带自己加载态、删除确认与复制的正文区，会把它推成第二个 `index.ts`。这里只做
 * 一件事——把一条链路的段落按发生顺序摆出来，并让自己的加载与失败独立于摘要。
 *
 * # 为什么按「段」而不是按「整条链路一个 JSON」
 *
 * 一次请求会落 6–8 段（原话、首轮输入、输出、工具、注入后的输入、输出、回答），每段
 * 形状不同、长短差一个数量级。整块 JSON 既看不清「系统提示词到底进没进去」，也会把
 * 一页撑到几屏。
 *
 * # 四种「没有」必须分开
 *
 * 采集关着、存储不可用、已被清理、本来就没有——四种的下一步完全不同（开开关 / 查目录 /
 * 调大保留次数 / 什么都不用做）。服务端用 `disabled` + `reason`、`kind: 'none'` 与
 * 410 区分它们，这里逐条对应，禁止压成一句「暂无数据」。
 */

import {
  ApiError,
  type RequestContextResponse,
  type RequestContextSegment,
  UnauthorizedError,
  clearRequestContexts,
  countRequestContexts,
  deleteRequestContext,
  fetchRequestContext,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { jsonView } from '../json-tree.js';
import { settingLink } from '../setting-links.js';
import { badge, code, copyButton, empty, loading, notice } from '../ui.js';

/** 段落的种类 → 中文名。键进库，改了会破坏已有记录。 */
const kKindLabels: Record<RequestContextSegment['kind'], string> = {
  question: '用户原话',
  rule: '规则判定',
  input: '模型输入',
  output: '模型输出',
  tool: '工具调用',
  answer: '最终回答',
};

/**
 * 消息角色 → 页面上的叫法。
 *
 * 模型看到的必须是这几个字，而不是英文 `role`：用户问的是「提示词进去了吗」，
 * 一个 `system` 标签回答不了这个问题。
 */
const kRoleLabels: Record<string, string> = {
  system: '系统提示词',
  user: '用户消息',
  assistant: '助手消息',
  tool: '工具资料',
  function: '工具资料',
};

/** 超过这个长度就默认折叠：不折叠时一段提示词能把详情推走几屏 */
const kFoldChars = 800;

/** 把异常翻译成下一步，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) return `服务返回 ${error.status}：${error.message}`;
  return (error as Error)?.message ?? '未知错误';
}

/**
 * 把 `formatMessages` 的产物拆回一条条消息。
 *
 * 服务端已经按 `── [role] ──` 分隔存成一段文本（它要在库里保持可读），页面在这里再按
 * 同一标记切开，才能让系统提示词、用户消息、工具资料各自成块——spec 要求它们不能混在
 * 一个纯文本块里。没有这个标记的段落（工具结果、回答）整段返回。
 */
export function splitMessages(body: string): Array<{ role: string; text: string }> {
  const text = String(body ?? '');
  const marker = /^── \[([^\]]+)\] ──$/gm;
  const matches = [...text.matchAll(marker)];
  if (matches.length === 0) return [{ role: '', text }];

  const parts: Array<{ role: string; text: string }> = [];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    if (!match) continue;
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? (matches[i + 1]?.index ?? text.length) : text.length;
    // 段与段之间用空行分隔：切完各自去掉首尾的空行，正文里的换行保持原样
    parts.push({
      role: match[1] ?? '',
      text: text.slice(start, end).replace(/^\n/, '').replace(/\n+$/, ''),
    });
  }
  return parts;
}

/**
 * 一段可折叠正文。
 *
 * 默认折叠，只留一行预览与「展开全文」。理由：系统提示词常常上千字，全展开时
 * 「工具调用的入参在不在」要往下翻好几屏；折叠后每段一行，扫一眼就知道有哪几段。
 *
 * 复制按钮始终复制**完整原文**，不是预览——用户复制是为了拿去别处比对，
 * 复制一段被截过的文本没有意义。复制实现与 JSON 树共用 `ui.ts` 的那一份。
 */
function foldableBody(text: string, label = '正文', options: { mono?: boolean } = {}): HTMLElement {
  const content = String(text ?? '');
  /**
   * JSON 与参数用等宽：缩进本身就是结构，比例字体里「第几层」读不出来。
   * 自然语言正文则反过来——等宽中文又宽又难读。
   */
  const bodyClass = options.mono ? 'record__body trace-drawer__json' : 'record__body';

  if (content.length <= kFoldChars) {
    return h(
      'div',
      { class: 'stack', style: 'gap:6px' },
      h('div', { class: bodyClass }, content),
      h('div', { class: 'row' }, copyButton(content)),
    );
  }

  const full = h('div', { class: bodyClass, hidden: true }, content);
  const preview = h(
    'div',
    { class: `${bodyClass} small muted` },
    `${content.slice(0, 200)}…（${label}共 ${content.length} 字符，已折叠）`,
  );
  const toggle = h(
    'button',
    {
      class: 'btn btn--outline btn--sm',
      type: 'button',
      onclick: () => {
        const expanded = !full.hidden;
        full.hidden = expanded;
        preview.hidden = !expanded;
        toggle.textContent = expanded ? '展开全文' : '收起';
      },
    },
    '展开全文',
  );

  return h(
    'div',
    { class: 'stack', style: 'gap:6px' },
    preview,
    full,
    h('div', { class: 'row' }, toggle, copyButton(content)),
  );
}

/**
 * 解析一段 `input` 的正文。
 *
 * 新记录是**真正发给模型的请求 JSON**（`meta.format === 'json'`）；老记录是
 * `── [role] ──` 拼成的文本。两种都要能看，所以先试 JSON，失败再按角色切文本。
 *
 * 返回值里的 `messages` 与原始 JSON 是同一份内容的两种看法：JSON 用来核对形状
 * （`model`、`tools`、`stream` 到底传了什么），`messages` 用来读内容。库里只存
 * 一份，页面负责展开。
 */
export function parseRequestJson(segment: RequestContextSegment): {
  json?: Record<string, unknown>;
  messages: Array<{ role: string; content: unknown }>;
  raw: string;
} {
  const raw = String(segment.body ?? '');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const list = Array.isArray(record.messages)
        ? record.messages
        : Array.isArray(record.input)
          ? record.input
          : [];
      return {
        json: record,
        messages: list.map((item) => {
          const message = (item ?? {}) as { role?: unknown; content?: unknown };
          return { role: String(message.role ?? ''), content: message.content };
        }),
        raw,
      };
    }
  } catch {
    // 老记录：不是 JSON，退回按角色切
  }
  return {
    messages: splitMessages(raw).map((part) => ({ role: part.role, content: part.text })),
    raw,
  };
}

/** 消息内容 → 可读文本；数组形式（多段 content）按段拼回，保留换行 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as Array<{ text?: unknown }>)
      .map((part) => (typeof part?.text === 'string' ? part.text : JSON.stringify(part)))
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content, null, 2);
}

/**
 * 模型输入：先给「实际发出去的请求 JSON」，再按角色展开消息。
 *
 * 两段都保留：排查时先看 JSON 核对 `model` / `tools` / `stream`，再看消息读内容。
 * 只给其中一种，都会逼用户去别处对照。
 */
function messageBlocks(segment: RequestContextSegment): Child[] {
  const parsed = parseRequestJson(segment);
  const blocks: Child[] = [];

  if (parsed.json) {
    const model = segment.meta?.model ? String(segment.meta.model) : '';
    blocks.push(
      h(
        'div',
        { class: 'stack', style: 'gap:4px' },
        h(
          'div',
          { class: 'row', style: 'gap:6px;flex-wrap:wrap' },
          h('span', { class: 'record__label' }, '实际发给模型的 JSON'),
          model ? code(model) : null,
          segment.meta?.stream === true ? badge('neutral', '流式') : badge('neutral', '非流式'),
        ),
        // 请求体动辄上万字（`tools` 定义全在里面）：树让人先看清有哪几个顶层键，
        // 再只展开要核对的那一支；原文一键可达，复制永远是逐字的那份。
        jsonView(parsed.raw, { label: '请求 JSON' }),
      ),
    );
  }

  const parts = parsed.messages.map((message) => ({
    role: message.role,
    text: contentText(message.content),
  }));
  blocks.push(
    ...parts.map((part, index) => {
      const role = kRoleLabels[part.role] ?? part.role ?? '';
      return h(
        'div',
        { class: 'stack', style: 'gap:4px' },
        h(
          'div',
          { class: 'row', style: 'gap:6px' },
          h('span', { class: 'record__label' }, role || `消息 ${index + 1}`),
          h('span', { class: 'small muted' }, `${part.text.length} 字符`),
        ),
        foldableBody(part.text, role || '正文'),
      );
    }),
  );
  return blocks;
}

/** 工具调用：参数与结果都要能读全，失败时给原因而不是空结果 */
function toolBlocks(segment: RequestContextSegment): Child[] {
  const meta = segment.meta ?? {};
  const tool = String(meta.tool ?? segment.label ?? '工具');
  const trigger = meta.trigger === undefined ? undefined : String(meta.trigger);
  const ok = meta.ok !== false;
  const resultKind = meta.resultKind === undefined ? undefined : String(meta.resultKind);

  const head = h(
    'div',
    { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
    code(tool),
    ok ? badge('ok', '调用成功') : badge('bad', '调用失败'),
    trigger ? h('span', { class: 'small muted' }, trigger) : null,
    typeof meta.durationMs === 'number'
      ? h('span', { class: 'small muted' }, `${Math.round(meta.durationMs)} ms`)
      : null,
    meta.cached === true ? badge('neutral', '命中缓存') : null,
  );

  const args = meta.args;
  const argsText =
    args === undefined ? '' : typeof args === 'string' ? args : JSON.stringify(args, null, 2);

  return [
    head,
    argsText
      ? h(
          'div',
          { class: 'stack', style: 'gap:4px' },
          h('span', { class: 'record__label' }, '入参'),
          // `meta.args` 从库里读出来可能是对象也可能已经是 JSON 文本：两种都交给同一个
          // 组件，页面上长成一样的树，不需要读者分辨它原来是什么类型。
          jsonView(argsText, { label: '工具入参' }),
        )
      : null,
    h(
      'div',
      { class: 'stack', style: 'gap:4px' },
      h(
        'div',
        { class: 'row', style: 'gap:6px' },
        h('span', { class: 'record__label' }, '结果'),
        resultKind === 'context'
          ? h('span', { class: 'small muted' }, '已作为参考资料注入模型')
          : null,
        resultKind === 'reply' ? h('span', { class: 'small muted' }, '工具直接给出的答复') : null,
        resultKind === 'empty'
          ? h('span', { class: 'small muted' }, '没有可用内容，模型走普通回答')
          : null,
      ),
      segment.body
        ? resultView(segment.body)
        : h(
            'div',
            { class: 'small muted' },
            ok ? '这一次没有返回内容。' : '没有结果：见上面的失败标记。',
          ),
    ),
  ];
}

/**
 * 工具结果的呈现。
 *
 * 结果是合法 JSON 时才给树：很多工具返回的是一段给人读的资料或答复，那是自然语言，
 * 该按正文读、按正文折叠。把「恰好长得像 JSON 的文本」也做成树，等于让结果段的
 * 呈现方式随数据内容而变，读者没法预期。
 */
function resultView(body: string): HTMLElement {
  let isJson = false;
  try {
    const parsed: unknown = JSON.parse(body);
    isJson = parsed !== null && typeof parsed === 'object';
  } catch {
    isJson = false;
  }
  return isJson ? jsonView(body, { label: '工具结果' }) : foldableBody(body, '结果');
}

/**
 * 一次模型输出：正文 + 模型要求调用的工具（原始 arguments）+ 结束原因。
 *
 * 只给正文时，「它为什么去查天气」要靠人猜；`toolCalls` 是模型当时**自己写的**
 * 参数串，与工具段里的最终入参对照，才能看出是不是被规则改写成了别的东西。
 */
function outputBlocks(segment: RequestContextSegment): Child[] {
  const meta = segment.meta ?? {};
  const calls = Array.isArray(meta.toolCalls)
    ? (meta.toolCalls as Array<{ name?: unknown; arguments?: unknown }>)
    : [];

  const blocks: Child[] = [foldableBody(segment.body || '（空）', '模型输出')];

  if (meta.finishReason !== undefined) {
    blocks.push(h('div', { class: 'small muted' }, `结束原因：${String(meta.finishReason)}`));
  }

  if (calls.length > 0) {
    blocks.push(
      h(
        'div',
        { class: 'stack', style: 'gap:6px' },
        h('div', { class: 'record__label' }, '模型要求调用工具'),
        ...calls.map((call) => {
          const raw = String(call.arguments ?? '');
          return h(
            'div',
            { class: 'stack', style: 'gap:4px' },
            h('div', { class: 'row', style: 'gap:6px' }, code(String(call.name ?? ''))),
            argumentsView(raw),
          );
        }),
      ),
    );
  }

  return blocks;
}

/**
 * 模型自己写的 `arguments`。
 *
 * 正常是 JSON 对象文本；少数模型会把整个对象再包一层字符串（`"{\"city\":\"合肥\"}"`）。
 * 这种情况**只解析一次**：解析结果仍是字符串时如实注明「这是 JSON 字符串」，不自动
 * 二次解析——二次解析会让人猜不到页面上这份结构到底来自哪一层，而排查时最怕的就是
 * 「看起来对但其实多想了一层」。
 */
function argumentsView(raw: string): HTMLElement {
  if (raw.trim() === '') return h('div', { class: 'small muted' }, '（无参数）');

  let once: unknown;
  let parsed = true;
  try {
    once = JSON.parse(raw);
  } catch {
    parsed = false;
  }

  if (parsed && typeof once === 'string') {
    return h(
      'div',
      { class: 'stack', style: 'gap:4px' },
      h(
        'div',
        { class: 'small muted' },
        '这是 JSON 字符串（字符串里还包着一段 JSON），下面按它的字面内容显示。',
      ),
      jsonView(JSON.stringify(once, null, 2), { label: '工具入参' }),
    );
  }

  return jsonView(raw, { label: '工具入参' });
}

/** 一段上下文 */
function segmentItem(segment: RequestContextSegment): HTMLElement {
  const kindLabel = kKindLabels[segment.kind] ?? segment.kind;
  const head = h(
    'div',
    { class: 'record__head' },
    badge('neutral', kindLabel),
    h('span', null, segment.label || kindLabel),
    h('span', { class: 'small muted' }, `#${segment.seq}`),
    h('span', { class: 'small muted' }, `${segment.chars} 字符`),
    segment.truncated
      ? h(
          'span',
          { class: 'small' },
          h('span', { class: 'dot dot--warn' }, '已截断'),
          ` 原文 ${segment.chars} 字符，只保留了首尾；要完整查看请调大`,
          ' ',
          settingLink('requests.context.maxChars', '「单段上下文上限」'),
          '后重试这次提问',
        )
      : null,
  );

  let body: Child[];
  if (segment.kind === 'input') body = messageBlocks(segment);
  else if (segment.kind === 'output') body = outputBlocks(segment);
  else if (segment.kind === 'tool') body = toolBlocks(segment);
  else if (segment.kind === 'rule') body = [h('div', { class: 'record__body' }, segment.body)];
  else body = [foldableBody(segment.body, kindLabel)];

  return h('div', { class: 'record' }, head, ...body);
}

/* ---------- 「没有」的四种说法 ---------- */

/**
 * 四种「没有」的文案与下一步（spec: console-request-context）。
 *
 * 抽成表而不是散在分支里：这四句必须互不相同且各指对去处，放在一处才能一眼看出
 * 「已清理」与「本来就没有」有没有被写成同一句。
 */
export const kNoContextReasons = {
  /** 采集开关关着：分段摘要仍在（那是另一个开关），要说清这一点 */
  disabled: {
    title: '上下文采集已关闭。',
    hint: h(
      'div',
      null,
      '开启位置：设置页「记录与缓存」组的',
      settingLink('requests.context.enabled', '「请求上下文」'),
      '，保存即生效。关着时链路分段摘要仍然可见，但看不到逐字提示词。',
    ),
  },
  /** 存储打不开：不是「已清理」，调大保留次数解决不了 */
  unavailable: {
    title: '上下文存储不可用。',
    hint: h(
      'div',
      null,
      '记忆目录不可写或运行时缺少 node:sqlite 时会这样。记录本身可能仍在库里的可能性很大，修好存储后点「重试」；调大保留上限解决不了这一类。',
    ),
  },
  /** 被保留上限挤掉：要调大上限 */
  evicted: {
    title: '这条的上下文已被清理。',
    hint: h(
      'div',
      null,
      '它已超出请求上下文的保留范围（最近',
      settingLink('requests.context.maxTraces', '「上下文保留次数」'),
      '条）。要留得更久，请调大这一项，保存即生效；链路摘要仍在上方。',
    ),
  },
  /** 上线前产生的记录：当时还没有这个功能 */
  none: {
    title: '这条链路没有上下文记录。',
    hint: h(
      'div',
      null,
      '它可能产生于本功能上线之前，或当时上下文采集被关闭。当时没有记录，现在无法补；下一次提问就会有。',
    ),
  },
} as const;

/* ---------- 区块 ---------- */

type ContextState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'disabled'; reason: string }
  | { kind: 'none'; reason: string }
  | { kind: 'evicted'; reason: string }
  | { kind: 'loaded'; data: RequestContextResponse }
  | { kind: 'deleted'; removed: number };

export interface RequestContextSectionOptions {
  traceId: string;
  onUnauthorized: () => void;
  /** 删除成功后通知外层刷新摘要（摘要不受影响，但要让外层知道上下文已没了） */
  onChanged?: () => void;
  /**
   * 嵌在抽屉里时置 true。
   *
   * 抽屉本身已经是一个「本次调用」的容器，再套一层卡片会给抽屉镶两道边框；
   * 所以这里只换外壳（分区标题而不是卡片），内容与行为完全一致——两处共用同一份
   * 段落渲染，是这一块能被信任的前提。
   */
  embedded?: boolean;
}

/**
 * 挂一块「本次上下文」。
 *
 * 返回一个 `reload()`：外层（请求记录页）在打开另一条链路时调用它，重新拉这一段。
 * **加载与失败都只影响这一块**：摘要来自 `/requests/:id`，这里失败时摘要照常显示。
 */
export function mountRequestContext(
  container: HTMLElement,
  options: RequestContextSectionOptions,
): { reload: () => Promise<void> } {
  let state: ContextState = { kind: 'loading' };
  let confirming: 'delete' | 'clear' | undefined;
  let busy = false;
  let actionNotice: string | undefined;

  const paint = () => {
    render(container, sectionCard());
  };

  const load = async () => {
    state = { kind: 'loading' };
    paint();
    try {
      const data = await fetchRequestContext(options.traceId);
      if (data.disabled) {
        // 采集关着 / 存储不可用：靠 reason 里的开关名区分，两种下一步相反
        state = { kind: 'disabled', reason: data.reason ?? '' };
      } else if (data.kind === 'none' || (data.segments ?? []).length === 0) {
        state = { kind: 'none', reason: '' };
      } else {
        state = { kind: 'loaded', data };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      if (error instanceof ApiError && error.status === 410) {
        // 已清理：与「本来就没有」分开说，下一步是调大保留次数
        state = { kind: 'evicted', reason: error.message };
      } else {
        state = { kind: 'error', message: describeFailure(error) };
      }
    }
    paint();
  };

  const doDelete = async () => {
    busy = true;
    actionNotice = undefined;
    paint();
    try {
      const result = await deleteRequestContext(options.traceId);
      if (result.removed > 0) {
        state = { kind: 'deleted', removed: result.removed };
        actionNotice = `已删除这条链路的 ${result.removed} 段上下文。链路摘要不变。`;
        options.onChanged?.();
      } else {
        // 本来就没有：如实说，不假装删掉了
        state = { kind: 'none', reason: '删除时这条链路已经没有上下文可删。' };
        actionNotice = '没有可删的上下文。';
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      // 失败要回拉真实状态，绝不留「页面说删了、实际还在」
      actionNotice = `删除失败：${describeFailure(error)}。已重新读取真实状态。`;
      await load();
    } finally {
      busy = false;
      confirming = undefined;
      paint();
    }
  };

  const doClearAll = async () => {
    busy = true;
    actionNotice = undefined;
    paint();
    try {
      const result = await clearRequestContexts();
      if (result.disabled) {
        actionNotice = `没有清空：${result.reason ?? '上下文采集当前不可用'}。`;
        await load();
      } else {
        actionNotice = `已清空 ${result.removed ?? 0} 条链路的上下文。`;
        state = { kind: 'none', reason: '上下文已被全部清空。' };
        options.onChanged?.();
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      actionNotice = `清空失败：${describeFailure(error)}。已重新读取真实状态。`;
      await load();
    } finally {
      busy = false;
      confirming = undefined;
      paint();
    }
  };

  /** 清空全部前先问条数：「会清掉几条」是用户决定要不要按的唯一依据 */
  const prepareClear = async () => {
    confirming = 'clear';
    busy = true;
    paint();
    try {
      const data = await countRequestContexts();
      if (data.disabled) {
        actionNotice = `无法清空：${data.reason ?? '上下文采集当前不可用'}。`;
        confirming = undefined;
      } else {
        actionNotice = `将清空全部 ${data.traces ?? 0} 条链路的上下文（链路摘要不受影响）。`;
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      actionNotice = `预检失败：${describeFailure(error)}。`;
      confirming = undefined;
    } finally {
      busy = false;
      paint();
    }
  };

  const actions = (): Child => {
    if (state.kind !== 'loaded' && state.kind !== 'deleted' && state.kind !== 'none') return null;

    const deleteButton =
      confirming === 'delete'
        ? h(
            'div',
            { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
            h(
              'span',
              { class: 'small' },
              '删除后这一条链路的逐字提示词与工具入参不再可查；链路摘要（时间、结局、耗时）不受影响。',
            ),
            h(
              'button',
              {
                class: 'btn btn--primary btn--sm',
                type: 'button',
                disabled: busy,
                onclick: () => void doDelete(),
              },
              '确认删除',
            ),
            h(
              'button',
              {
                class: 'btn btn--ghost btn--sm',
                type: 'button',
                disabled: busy,
                onclick: () => {
                  confirming = undefined;
                  paint();
                },
              },
              '取消',
            ),
          )
        : h(
            'button',
            {
              class: 'btn btn--outline btn--sm',
              type: 'button',
              disabled: busy,
              onclick: () => {
                confirming = 'delete';
                actionNotice = undefined;
                paint();
              },
            },
            '删除本条上下文',
          );

    const clearButton =
      confirming === 'clear'
        ? h(
            'div',
            { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
            h(
              'button',
              {
                class: 'btn btn--primary btn--sm',
                type: 'button',
                disabled: busy,
                onclick: () => void doClearAll(),
              },
              '确认清空全部',
            ),
            h(
              'button',
              {
                class: 'btn btn--ghost btn--sm',
                type: 'button',
                disabled: busy,
                onclick: () => {
                  confirming = undefined;
                  actionNotice = undefined;
                  paint();
                },
              },
              '取消',
            ),
          )
        : h(
            'button',
            {
              class: 'btn btn--ghost btn--sm',
              type: 'button',
              disabled: busy,
              onclick: () => void prepareClear(),
            },
            '清空全部上下文',
          );

    return h('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap' }, deleteButton, clearButton);
  };

  const sectionCard = (): Child => {
    const noticeNode = actionNotice
      ? notice('info', h('div', { class: 'small' }, actionNotice))
      : undefined;

    if (state.kind === 'loading') {
      return cardBlock(loading('正在读取本次上下文…'));
    }
    if (state.kind === 'error') {
      return cardBlock(
        empty(
          '读取本次上下文失败。',
          h(
            'div',
            null,
            state.message,
            h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              '摘要仍显示在上方，可点「重试」只重试这一块。',
            ),
            h(
              'button',
              {
                class: 'btn btn--outline btn--sm',
                type: 'button',
                style: 'margin-top:8px',
                onclick: () => void load(),
              },
              '重试',
            ),
          ),
        ),
      );
    }
    if (state.kind === 'disabled') {
      const off = /REQUESTS_CONTEXT_ENABLED\s*=\s*0/.test(state.reason);
      const copy = off ? kNoContextReasons.disabled : kNoContextReasons.unavailable;
      return cardBlock(
        notice(
          off ? 'info' : 'bad',
          h(
            'div',
            null,
            h('div', null, copy.title),
            h('div', { class: 'small', style: 'margin-top:4px' }, state.reason || copy.hint),
            h('div', { class: 'small', style: 'margin-top:6px' }, copy.hint),
          ),
        ),
      );
    }
    if (state.kind === 'evicted') {
      return cardBlock(
        notice(
          'warn',
          h(
            'div',
            null,
            h('div', null, kNoContextReasons.evicted.title),
            h('div', { class: 'small', style: 'margin-top:4px' }, state.reason),
            h('div', { class: 'small', style: 'margin-top:6px' }, kNoContextReasons.evicted.hint),
          ),
        ),
      );
    }
    if (state.kind === 'none' || state.kind === 'deleted') {
      return cardBlock(
        empty(
          state.kind === 'deleted' ? '这条链路的上下文已删除。' : kNoContextReasons.none.title,
          h(
            'div',
            null,
            state.kind === 'deleted'
              ? '链路摘要不变，逐字提示词与工具入参已不再保存。'
              : state.reason || kNoContextReasons.none.hint,
            state.kind === 'none'
              ? h('div', { class: 'small', style: 'margin-top:6px' }, kNoContextReasons.none.hint)
              : null,
          ),
        ),
        noticeNode,
        actions(),
      );
    }

    const segments = state.data.segments ?? [];
    return cardBlock(
      h(
        'div',
        { class: 'stack', style: 'gap:8px' },
        h(
          'div',
          { class: 'small muted' },
          `${segments.length} 段，按发生顺序排列。系统提示词、用户与助手消息分开显示；长文本默认折叠。`,
        ),
        ...segments.map(segmentItem),
      ),
      noticeNode,
      actions(),
    );
  };

  /**
   * 统一的壳：标题与说明固定在顶部。
   *
   * 抽屉里（`embedded`）不套卡片：抽屉本身已经是那个容器，再镶一层边框只会
   * 在窄屏上白白吃掉两侧空间。内容、顺序与操作完全相同。
   */
  const cardBlock = (...body: Child[]): HTMLElement => {
    const head = h(
      'div',
      { class: options.embedded ? 'trace-drawer__section-head' : 'card__head' },
      h(
        'div',
        null,
        h('h2', { class: 'card__title' }, '本次上下文'),
        h(
          'p',
          { class: 'card__desc' },
          '逐字记录模型收到的提示词、每次工具调用的入参与结果、模型的输出与最终回答',
        ),
      ),
    );
    if (options.embedded) {
      return h('section', { class: 'trace-drawer__section' }, head, ...body);
    }
    return h('section', { class: 'card' }, head, h('div', { class: 'card__body stack' }, ...body));
  };

  paint();
  return {
    reload: () => load(),
  };
}
