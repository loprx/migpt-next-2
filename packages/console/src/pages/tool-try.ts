/**
 * 「试调用」抽屉：按这条工具自己声明的参数填一次，再发一次真实请求。
 *
 * # 为什么必须带参数
 *
 * 试调用原本固定发 `{args: {}}`。带必填参数的工具（例如 `search_places` 的
 * `keyword`）因此只会回一句「还需要一个位置」——这条功能存在的意义是「替真实调用
 * 做验证」，而它验证的是一条注定缺参数的路径。所以抽屉的第一步是「按声明填参数」。
 *
 * # 参数定义从哪来
 *
 * 只取 `ToolState.params`，也就是工具 `describe(ctx).function.parameters` 的原样：
 * 内置工具在实现里写死，声明式工具由 `params` 生成。注册表里只有工具名、**没有
 * 示例值**，所以这里从不编造预填值——唯一会预填的是声明自带的 `default`。
 *
 * # 为什么是「表单 / JSON」两模式，而不是双向实时同步
 *
 * 双向同步在切换的瞬间会互相触发重画，还会把焦点从刚点的输入框里抢走。两模式共用
 * 一份 `draft`：切到 JSON 时把 `draft` 序列化过去，切回表单时按声明重新归一一次。
 *
 * # 重画只碰动态那几块
 *
 * 输入一个字符就重建整棵表单，会把焦点和光标从当前输入框里夺走。所以表单只画一次，
 * 输入时只刷新「将要发送」「问题提示」「结果」三块——这也是预览能跟着实时更新的原因。
 *
 * # 归一只是预检，服务端仍是唯一权威
 *
 * `normalizeArgs` 做三件事：只保留声明过的键、按声明的 `type` 转换、把不肯定的值
 * 报成问题。它保证页面不会发出一份明显发不出去的请求；真正的归一仍由服务端的
 * `tool.parseArgs` 完成（`POST /tools/<name>/try` 里就调它），所以试通了就等于
 * 问答里也能通。
 */

import {
  ApiError,
  type ToolParamSchema,
  type ToolParameters,
  type ToolTryResponse,
  UnauthorizedError,
  tryTool,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatDuration } from '../format.js';
import { openDrawer } from '../trace-drawer.js';
import { code, copyButton, loading, notice, stateDot } from '../ui.js';

/* ---------- 参数归一（纯函数，测试直接断言） ---------- */

export interface NormalizeResult {
  /** 会真正发送的参数：只含声明过的键，且类型已按声明转换 */
  args: Record<string, unknown>;
  /** 写进 draft 但声明里没有的键：它们不会发送，界面要点名 */
  dropped: string[];
  /** 值不满足声明类型的项：就地说明，不发出请求 */
  problems: Array<{ name: string; message: string }>;
}

/** 一个参数声明支持的类型（其余类型不在这里收窄，原样转交） */
type ScalarType = 'string' | 'number' | 'integer' | 'boolean';

function scalarType(schema: ToolParamSchema | undefined): ScalarType | undefined {
  const type = schema?.type;
  return type === 'string' || type === 'number' || type === 'integer' || type === 'boolean'
    ? type
    : undefined;
}

function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && !value.trim());
}

/**
 * 把用户填的东西收窄成「这条工具接受的参数」。
 *
 * 未声明的键一律丢弃并返回键名：留着它们进了请求也只会被服务端丢掉，而页面若
 * 在预览里显示它，看起来就像「发了但没生效」。类型不符的值不进 `args`，同时报成
 * `problems`——那边是「不发出请求」的依据。
 */
export function normalizeArgs(
  params: ToolParameters | undefined,
  draft: Record<string, unknown>,
): NormalizeResult {
  const properties = params?.properties ?? {};
  const args: Record<string, unknown> = {};
  const dropped: string[] = [];
  const problems: NormalizeResult['problems'] = [];

  for (const [name, raw] of Object.entries(draft)) {
    const schema = properties[name];
    if (!schema) {
      dropped.push(name);
      continue;
    }
    if (raw === undefined || raw === null) continue;

    const type = scalarType(schema);
    if (!type) {
      // 不认识的类型（对象、数组、没写 type）：原样带着，页面用 JSON 文本编辑
      args[name] = raw;
      continue;
    }

    if (type === 'string') {
      if (typeof raw === 'string') args[name] = raw;
      else if (typeof raw === 'number' || typeof raw === 'boolean') args[name] = String(raw);
      else problems.push({ name, message: `「${name}」需要一个字符串。` });
      continue;
    }

    if (type === 'boolean') {
      if (typeof raw === 'boolean') args[name] = raw;
      else if (raw === 'true' || raw === 'false') args[name] = raw === 'true';
      else problems.push({ name, message: `「${name}」只能是 true 或 false。` });
      continue;
    }

    // number / integer：数字字符串转过去（模型也常把数字写成字符串）
    const numeric = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(numeric)) {
      problems.push({ name, message: `「${name}」需要数字，当前是「${String(raw)}」。` });
      continue;
    }
    args[name] = type === 'integer' ? Math.trunc(numeric) : numeric;
  }

  return { args, dropped, problems };
}

/** 必填但没填的参数名（按声明顺序） */
export function missingRequired(
  params: ToolParameters | undefined,
  args: Record<string, unknown>,
): string[] {
  return (params?.required ?? []).filter((name) => isEmptyValue(args[name]));
}

/* ---------- 抽屉 ---------- */

/** 结果区的状态；`undefined` 表示还没提交过 */
type TryState =
  | { kind: 'running' }
  | { kind: 'done'; result: ToolTryResponse }
  | { kind: 'error'; message: string };

export interface ToolTryOptions {
  name: string;
  /** 服务端带回来的参数声明；缺席表示没能拿到（不是「不需要参数」） */
  params?: ToolParameters;
  onUnauthorized: () => void;
}

function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) return `服务返回 ${error.status}：${error.message}`;
  return (error as Error)?.message ?? '未知错误';
}

/** 声明里的默认值预填：这是唯一允许的预填来源 */
function seededDraft(params: ToolParameters | undefined): Record<string, unknown> {
  const draft: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(params?.properties ?? {})) {
    if (schema?.default !== undefined) draft[name] = schema.default;
  }
  return draft;
}

/**
 * 打开试调用抽屉，返回关闭函数。
 *
 * 提交成功或失败都留在抽屉里：试调用是「验证这一条通不通」，不是历史记录，关闭
 * 抽屉就结束。结果**不写进调用记录**——记录表只反映真实对话里的调用。
 */
export function openToolTryDrawer(options: ToolTryOptions): () => void {
  const { name, params } = options;
  const hasFields = Object.keys(params?.properties ?? {}).length > 0;

  /** 当前填写的参数（原始值，类型归一只在预览与提交时做） */
  let draft = seededDraft(params);
  let mode: 'form' | 'json' = 'form';
  /** JSON 模式里用户正在编辑的文本；切回表单时以归一后的 `draft` 重新序列化 */
  let jsonText = JSON.stringify(draft, null, 2);
  /** JSON 解析失败时的原话；有值时禁止提交 */
  let jsonError: string | undefined;
  /** 点过一次提交之后才显示必填/类型问题，避免一打开就满屏红字 */
  let attempted = false;
  let state: TryState | undefined;
  let busy = false;

  let panel: HTMLElement;
  let actionsRef: HTMLElement | undefined;
  let submitBtn: { textContent: string; disabled: boolean } | undefined;
  /** 只刷新这几块，表单本身保持不动（否则每敲一个字就丢焦点） */
  let previewSlot: HTMLElement;
  let hintsSlot: HTMLElement;
  let resultSlot: HTMLElement;

  /** 当前参数集合（JSON 模式下以文本为准；解析失败就以上次合法值为准） */
  const currentDraft = (): Record<string, unknown> => {
    if (mode === 'form' || jsonError) return draft;
    try {
      const parsed: unknown = JSON.parse(jsonText || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return draft;
      return parsed as Record<string, unknown>;
    } catch {
      return draft;
    }
  };

  /* ---------- 动态三块 ---------- */

  const renderPreview = () => {
    const { args } = normalizeArgs(params, currentDraft());
    const payload = JSON.stringify({ args }, null, 2);
    render(
      previewSlot,
      h(
        'div',
        { class: 'stack', style: 'gap:6px' },
        h(
          'div',
          { class: 'row', style: 'gap:8px;align-items:center' },
          h('div', { class: 'field__label' }, '将要发送'),
          copyButton(payload),
        ),
        h('pre', { class: 'code', style: 'white-space:pre-wrap;margin:0' }, payload),
      ),
    );
  };

  const renderHints = () => {
    const normalized = normalizeArgs(params, currentDraft());
    const missing = missingRequired(params, normalized.args);
    const showProblems = attempted && (missing.length > 0 || normalized.problems.length > 0);
    const blocks: Child[] = [];

    if (normalized.dropped.length > 0) {
      blocks.push(
        notice(
          'warn',
          h(
            'div',
            null,
            `这些键不会发送：${normalized.dropped.join('、')}。`,
            h('div', { class: 'small' }, '工具只接受声明里列出的参数，多余的键不会进入请求。'),
          ),
        ),
      );
    }

    if (jsonError) {
      blocks.push(
        notice(
          'bad',
          h(
            'div',
            null,
            '这段 JSON 解析不了，先修好再提交。',
            h('div', { class: 'small' }, jsonError),
          ),
        ),
      );
    }

    if (showProblems) {
      const lines: Child[] = normalized.problems.map((item) => h('div', null, item.message));
      if (missing.length > 0) {
        lines.push(
          h(
            'div',
            null,
            `还需要填写：${missing.join('、')}。`,
            h(
              'div',
              { class: 'small' },
              '必填参数为空时不会发出请求——那样的请求只会得到「请补充信息」。',
            ),
          ),
        );
      }
      blocks.push(notice('bad', h('div', { class: 'stack', style: 'gap:4px' }, ...lines)));
    }

    render(
      hintsSlot,
      blocks.length > 0 ? h('div', { class: 'stack', style: 'gap:8px' }, ...blocks) : null,
    );
  };

  const renderResult = () => {
    if (!state) {
      render(resultSlot, null);
      return;
    }
    if (state.kind === 'running') {
      render(resultSlot, loading('正在按声明发一次真实请求…'));
      return;
    }
    if (state.kind === 'error') {
      render(
        resultSlot,
        notice(
          'bad',
          h(
            'div',
            null,
            h('div', null, '请求没有发出去：页面没能把这个试调用送到服务端。'),
            h('div', { class: 'small' }, state.message),
          ),
        ),
      );
      return;
    }

    const result = state.result;
    const rows: Child[] = [
      h(
        'div',
        { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
        result.ok ? stateDot('ok', '拿到了结果') : stateDot('warn', '没有拿到结果'),
        h('span', { class: 'small muted' }, `耗时 ${formatDuration(result.durationMs)}`),
        h('span', { class: 'small muted' }, `原因 ${result.reason}`),
      ),
      notice(result.ok ? 'ok' : 'warn', h('div', null, result.message)),
    ];
    if (result.text) {
      rows.push(
        h(
          'div',
          { class: 'stack', style: 'gap:4px' },
          h(
            'div',
            { class: 'small muted' },
            result.outcome === 'reply'
              ? '工具自己给出的答复（问答里会逐字播报，不交给模型改写）：'
              : '取到的参考资料（问答里会注入提示词，由模型组织成回答）：',
          ),
          h('pre', { class: 'code', style: 'white-space:pre-wrap;margin:0' }, result.text),
        ),
      );
    }
    render(resultSlot, h('div', { class: 'stack', style: 'gap:8px' }, ...rows));
  };

  const refresh = () => {
    if (submitBtn) {
      submitBtn.textContent = busy ? '正在试调用…' : '发起试调用';
      submitBtn.disabled = busy || !!jsonError;
    }
    renderPreview();
    renderHints();
    renderResult();
  };

  /** 点提交后把视线送回第一个出问题的地方 */
  const focusFirstProblem = () => {
    if (mode !== 'form') return;
    const normalized = normalizeArgs(params, currentDraft());
    const missing = missingRequired(params, normalized.args);
    const first = missing[0] ?? normalized.problems[0]?.name;
    if (!first) return;
    const target = panel.querySelector?.(`[data-param="${first}"]`) as
      | HTMLElement
      | null
      | undefined;
    target?.focus?.();
  };

  /* ---------- 表单与 JSON 编辑器 ---------- */

  /** 表单模式：每个声明参数一项，必填与默认值都有明确标记 */
  const formFields = (): HTMLElement => {
    const properties = params?.properties ?? {};
    const required = new Set(params?.required ?? []);
    const rows: Child[] = [];

    for (const [paramName, schema] of Object.entries(properties)) {
      const isRequired = required.has(paramName);
      const type = scalarType(schema);
      const value = draft[paramName];

      let input: HTMLElement;
      if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const select = h(
          'select',
          {
            class: 'input',
            dataset: { param: paramName },
            'aria-required': isRequired ? 'true' : null,
          },
          h('option', { value: '' }, isRequired ? '（必填，请选择）' : '（不填）'),
          ...schema.enum.map((option) =>
            h(
              'option',
              {
                value: String(option),
                selected: value !== undefined && String(value) === String(option),
              },
              String(option),
            ),
          ),
        ) as HTMLElement & { value: string };
        select.addEventListener('change', () => {
          const picked = select.value;
          draft = { ...draft };
          if (picked === '') delete draft[paramName];
          else draft[paramName] = picked;
          refresh();
        });
        input = select;
      } else if (type === 'boolean') {
        const checkbox = h('input', {
          class: 'checkbox',
          type: 'checkbox',
          dataset: { param: paramName },
          checked: value === true,
        }) as HTMLElement & { checked: boolean };
        checkbox.addEventListener('change', () => {
          draft = { ...draft, [paramName]: !!checkbox.checked };
          refresh();
        });
        input = checkbox;
      } else {
        const textInput = h('input', {
          class: 'input',
          type: type === 'number' || type === 'integer' ? 'number' : 'text',
          dataset: { param: paramName },
          value: value === undefined ? '' : String(value),
          placeholder: typeof schema.description === 'string' ? schema.description : '',
          'aria-required': isRequired ? 'true' : null,
        }) as HTMLElement & { value: string };
        textInput.addEventListener('input', () => {
          const next = textInput.value;
          draft = { ...draft };
          if (next === '') delete draft[paramName];
          else draft[paramName] = next;
          refresh();
        });
        input = textInput;
      }

      rows.push(
        h(
          'div',
          { class: 'stack', style: 'gap:4px' },
          h(
            'div',
            { class: 'row', style: 'gap:6px;align-items:baseline;flex-wrap:wrap' },
            code(paramName),
            h('span', { class: 'small muted' }, type ?? 'json'),
            isRequired
              ? h('span', { class: 'small' }, '必填')
              : h('span', { class: 'small muted' }, '可选'),
            schema.default !== undefined
              ? h(
                  'span',
                  { class: 'small muted' },
                  `默认值 ${JSON.stringify(schema.default)}（预填，可改）`,
                )
              : null,
          ),
          typeof schema.description === 'string'
            ? h('div', { class: 'small muted' }, schema.description)
            : null,
          input,
        ),
      );
    }

    return h('div', { class: 'stack', style: 'gap:10px' }, ...rows);
  };

  /** JSON 模式：直接改整份参数；解析失败与多余键都当场说明 */
  const jsonEditor = (): HTMLElement => {
    const textarea = h('textarea', {
      class: 'textarea',
      rows: '8',
      spellcheck: 'false',
      style: 'font-family: ui-monospace, Menlo, monospace; font-size: 12px',
      dataset: { param: 'json' },
    }) as unknown as { value: string } & HTMLElement;
    textarea.value = jsonText;
    textarea.addEventListener('input', () => {
      jsonText = textarea.value;
      try {
        const parsed: unknown = JSON.parse(jsonText || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          jsonError = '参数必须是一个 JSON 对象，例如 {"keyword": "药店"}。';
        } else {
          jsonError = undefined;
          // 合法就同步回 draft：切回表单时看到的就是这份
          draft = parsed as Record<string, unknown>;
        }
      } catch (error) {
        jsonError = (error as Error).message;
      }
      refresh();
    });

    return h(
      'div',
      { class: 'stack', style: 'gap:6px' },
      h('div', { class: 'field__label' }, '参数 JSON'),
      h('div', { class: 'small muted' }, '只写声明里有的键；多余的键会被丢掉并在下面点名。'),
      textarea,
    );
  };

  /* ---------- 提交 ---------- */

  const submit = async () => {
    attempted = true;
    const normalized = normalizeArgs(params, currentDraft());
    const missing = missingRequired(params, normalized.args);

    // 必填/类型/JSON 任一不通过就不发请求：注定的失败不发，才能让「没拿到结果」有意义
    if (missing.length > 0 || normalized.problems.length > 0 || jsonError) {
      refresh();
      // 视线直接回到第一个出问题的地方；输入时不再抢焦点
      focusFirstProblem();
      return;
    }

    busy = true;
    state = { kind: 'running' };
    refresh();
    try {
      const result = await tryTool(name, normalized.args);
      state = { kind: 'done', result };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        close();
        return;
      }
      state = { kind: 'error', message: describeFailure(error) };
    } finally {
      busy = false;
      refresh();
    }
  };

  /* ---------- 组装 ---------- */

  const renderActions = () => {
    if (!actionsRef) return;
    const modeBtn = (next: 'form' | 'json', label: string) =>
      h(
        'button',
        {
          class: `btn ${mode === next ? 'btn--primary' : 'btn--outline'} btn--sm`,
          type: 'button',
          onclick: () => {
            if (mode === next) return;
            if (next === 'json') {
              jsonText = JSON.stringify(draft, null, 2);
              jsonError = undefined;
            } else {
              // 切回表单：以最后一次合法解析的结果为准，非法文本不覆盖表单里已有的值
              draft = { ...normalizeArgs(params, currentDraft()).args };
              jsonError = undefined;
            }
            mode = next;
            paint();
          },
        },
        label,
      );

    const button = h(
      'button',
      {
        class: 'btn btn--primary btn--sm',
        type: 'button',
        disabled: busy || !!jsonError,
        onclick: () => void submit(),
      },
      busy ? '正在试调用…' : '发起试调用',
    );
    submitBtn = button as unknown as { textContent: string; disabled: boolean };

    render(
      actionsRef,
      h(
        'div',
        { class: 'row', style: 'gap:8px;flex-wrap:wrap' },
        ...(hasFields ? [modeBtn('form', '表单'), modeBtn('json', 'JSON')] : []),
        button,
      ),
    );
  };

  /** 整块重画：首次、切换模式、结果区之外的结构变化 */
  const paint = () => {
    renderActions();

    previewSlot = h('div');
    hintsSlot = h('div');
    resultSlot = h('div');

    const body: Child[] = [];

    if (!params) {
      body.push(
        notice(
          'warn',
          h(
            'div',
            null,
            h('div', null, '服务端没有给出这条工具的参数定义，只能发送空参数。'),
            h(
              'div',
              { class: 'small' },
              '可能这条工具的 describe() 抛错了。空参数请求对需要输入的工具通常会回「请补充信息」。',
            ),
          ),
        ),
      );
    } else if (!hasFields) {
      body.push(notice('info', h('div', null, '这条工具不需要参数：提交即发送空参数请求。')));
    } else if (mode === 'form') {
      body.push(formFields());
    } else {
      body.push(jsonEditor());
    }

    body.push(previewSlot, hintsSlot, resultSlot);
    body.push(
      h(
        'div',
        { class: 'small muted', style: 'margin-top:8px' },
        '试调用不发进对话、不写调用记录：它只回答「这条工具现在通不通」。',
      ),
    );

    render(panel, h('div', { class: 'stack', style: 'gap:12px' }, ...body));
    refresh();
  };

  const close = openDrawer({
    title: `试调用：${name}`,
    subtitle: params
      ? '按这条工具自己声明的参数填一次；请求与真实调用走同一条解析路径'
      : '服务端没有给出这条工具的参数定义',
    render: (body, actions) => {
      panel = body;
      actionsRef = actions;
      paint();
    },
  });
  return close;
}
