/**
 * 工具页。
 *
 * 这一页要回答五个问题，缺一个就会退化成「一个表格」：
 *
 * 1. **这份清单从哪来、能不能改**——运行期文件可改、`TOOLS_FILE` 挂进来的只读。
 *    用户点了保存才发现不能改，比一开始就说清楚糟得多。
 * 2. **某个工具为什么没生效**——「清单里关掉了」与「开着但缺变量」是两种处境，
 *    修法完全不同（去开关 / 去填变量），所以用两套文案、两种色调。
 * 3. **这条工具是谁**——内置实现只能开关，页面新增的声明式工具可以改可以删。
 *    来源标记不是装饰：它决定这一行有没有「编辑」「删除」。
 * 4. **它缺哪个变量**——变量名与取值分开（取值在服务端另一个表里），页面只填值。
 * 5. **它到底被调用过没有**——记录区必须能把「没有记录」与「记录功能关着」分开。
 *
 * # 为什么单条编辑走服务端
 *
 * 页面不解析 YAML：单条增删改提交的是字段，服务端用 `parseDocument` 只改那一项，
 * 其余条目连同注释原样留着。这样「保存成功 = 真的能用」由同一条整份校验保证，
 * 而不是前端拼出一份看起来合理的文本。
 *
 * # 整份 YAML 为什么还在
 *
 * 声明里有页面不覆盖的东西（`reply`、`cacheSeconds`、`timeoutMs`、复杂的 `body`）。
 * 把它降级成「高级」入口而不是删掉：常见操作走表单，边角情形仍然有出路。
 */

import {
  ApiError,
  type ToolCallItem,
  type ToolEntry,
  type ToolEnvResponse,
  type ToolEnvVar,
  type ToolState,
  type ToolTryResponse,
  type ToolsResponse,
  UnauthorizedError,
  fetchToolCalls,
  fetchToolCallsOf,
  fetchToolEnv,
  fetchTools,
  resetTools,
  saveToolEntry,
  saveToolEnv,
  saveTools,
  tryTool,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatClock, formatDuration, formatTime } from '../format.js';
import { badge, card, code, empty, kv, loading, notice, stateDot } from '../ui.js';

/** 调用记录一页取多少条：够看清最近的调用，又不至于把表格刷得很长 */
const kCallPageSize = 50;

/** 清单来源到人话的映射：这里决定用户能不能点「保存」 */
function describeSource(source: string | undefined): string {
  switch (source) {
    case 'runtime':
      return '持久卷上的运行期文件（可改写、可热加载）';
    case 'env':
      return 'TOOLS_FILE 指定的文件（只读来源，不在这里改写）';
    case 'seed':
      return '镜像内置清单（尚未播种到持久卷）';
    default:
      return source ?? '未知';
  }
}

/** 把异常翻译成「下一步该做什么」，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) {
    // 400 是清单校验失败，消息里带条目序位与字段名，原样显示最有价值
    return `服务返回 ${error.status}：${error.message}`;
  }
  return (error as Error)?.message ?? '未知错误';
}

/**
 * 判断一条「不可用」是哪种处境。
 *
 * 服务端已经给了具体原因，这里只是决定用哪种色调与哪句注释：关掉的走 `idle`，
 * 缺依赖的走 `warn`——一眼就能分开「我没开」和「我开了但少点东西」。
 */
function isDisabledReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /已关闭|已在清单中关闭|enabled=false/.test(reason);
}

/* ---------- 清单状态 ---------- */

/** 清单状态卡：来源、路径、能否热更新、改过几次、最近一次为什么失败 */
function manifestCard(
  tools: ToolsResponse,
  actions: { onReset: () => void; onAdvanced: () => void; busy: boolean; advancedOpen: boolean },
): HTMLElement {
  const children: Child[] = [
    kv([
      ['来源', describeSource(tools.source)],
      ['文件', tools.path ? code(tools.path) : '—'],
      ['可热更新', tools.hotReload ? stateDot('ok', '是') : stateDot('idle', '否（只读来源）')],
      ['成功热加载', `${tools.reloads ?? 0} 次`],
      ['最近重载', formatTime(tools.lastReloadAt)],
      ['文件修改时间', formatTime(tools.mtime)],
    ]),
  ];

  if (!tools.hotReload) {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '当前清单是只读来源，这一页不能改写它。'),
          h(
            'div',
            { class: 'small' },
            '要在这里改，请去掉 TOOLS_FILE，让服务使用持久卷上的 /data/tools.yaml（首次启动会自动播种）。',
          ),
        ),
      ),
    );
  }

  // 文件里的内容没能用上，分两种时机，文案必须不同：
  // - 启动时就错：文件里那份**从未**生效过，当前跑的是内置清单；
  // - 运行中被改错：服务沿用上一份可用清单。
  if (tools.lastError && tools.fallback) {
    children.push(
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, '启动时清单文件里的内容不可用，当前按内置清单提供工具：'),
          h('div', { class: 'small' }, tools.lastError),
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '文件里那份改动因此从未生效过。修好并在「整份 YAML」里保存一次，或点「重置为内置清单」以文件为准。',
          ),
        ),
      ),
    );
  } else if (tools.lastError) {
    children.push(
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, '最近一次清单改动未被采纳：'),
          h('div', { class: 'small' }, tools.lastError),
          h('div', { class: 'small', style: 'margin-top:6px' }, '服务仍在沿用上一份可用的清单。'),
        ),
      ),
    );
  }

  return card(
    {
      title: '清单状态',
      desc: '改完立即生效，不需要重建镜像',
      actions: h(
        'div',
        { class: 'row' },
        h(
          'button',
          {
            class: 'btn btn--outline btn--sm',
            type: 'button',
            disabled: actions.busy || !tools.hotReload,
            onclick: actions.onAdvanced,
          },
          actions.advancedOpen ? '收起整份 YAML' : '整份 YAML（高级）',
        ),
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            disabled: actions.busy || !tools.hotReload,
            onclick: actions.onReset,
          },
          '重置为内置清单',
        ),
      ),
    },
    h('div', { class: 'stack' }, ...children),
  );
}

/* ---------- 单工具表单 ---------- */

/** 表单里的取值：全部是字符串，提交前再拼成声明对象 */
interface DeclarationDraft {
  name: string;
  description: string;
  method: 'GET' | 'POST';
  url: string;
  params: string;
  headers: string;
  extractPath: string;
}

const kEmptyDraft: DeclarationDraft = {
  name: '',
  description: '',
  method: 'GET',
  url: '',
  params: '{}',
  headers: '',
  extractPath: '',
};

/** 声明对象 → 表单取值；`undefined` 表示新增 */
function toDraft(declaration: Record<string, unknown> | undefined): DeclarationDraft {
  if (!declaration) return { ...kEmptyDraft };
  const request = (declaration.request ?? {}) as Record<string, unknown>;
  const extract = (declaration.extract ?? {}) as Record<string, unknown>;
  const headers = request.headers;
  return {
    name: String(declaration.name ?? ''),
    description: String(declaration.description ?? ''),
    method: String(request.method ?? 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
    url: String(request.url ?? ''),
    // 参数与请求头用 JSON 表达：它们的形状本来就是「键 → 定义对象」，做成逐个输入
    // 会让「嵌套一点的参数定义」无处可写
    params: JSON.stringify(declaration.params ?? {}, null, 2),
    headers:
      headers && Object.keys(headers as object).length > 0 ? JSON.stringify(headers, null, 2) : '',
    extractPath: String(extract.path ?? ''),
  };
}

/**
 * 表单取值 → 声明对象。
 *
 * 在**原声明**上叠加而不是从零重建：`reply`、`cacheSeconds`、`timeoutMs`、复杂的
 * `body` 这些页面不覆盖的字段必须留着，否则「改了一句说明」会顺手把它们删掉。
 */
function fromDraft(
  draft: DeclarationDraft,
  base: Record<string, unknown> | undefined,
):
  | { ok: true; declaration: Record<string, unknown> }
  | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const name = draft.name.trim();
  const url = draft.url.trim();
  if (!name) errors.name = '必须有名字：模型按它来调用';
  if (!url) errors.url = '必须填请求地址';

  let params: unknown = {};
  if (draft.params.trim()) {
    try {
      params = JSON.parse(draft.params);
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        errors.params =
          '参数必须是 JSON 对象（形如 {"city": {"type": "string"}}；没有参数就写 {}）';
      }
    } catch (error) {
      errors.params = `参数不是合法 JSON：${(error as Error).message}`;
    }
  }

  let headers: Record<string, string> | undefined;
  if (draft.headers.trim()) {
    try {
      const parsed: unknown = JSON.parse(draft.headers);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.headers = '请求头必须是 JSON 对象（形如 {"Authorization": "Bearer ${TOKEN}"}）';
      } else {
        headers = parsed as Record<string, string>;
      }
    } catch (error) {
      errors.headers = `请求头不是合法 JSON：${(error as Error).message}`;
    }
  }

  // 键顺序固定：保存后清单里字段总在同一位置，diff 才不会全是噪音
  const declaration: Record<string, unknown> = {
    ...(base ?? {}),
    name,
    description: draft.description.trim(),
    params,
    request: {
      method: draft.method,
      url,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    },
  };
  // 请求头清空 = 明确要删掉它，而不是「保留原来的」
  if (!headers || Object.keys(headers).length === 0) {
    (declaration.request as Record<string, unknown>).headers = undefined;
  }

  const extractPath = draft.extractPath.trim();
  if (extractPath) {
    const baseExtract = (base?.extract as Record<string, unknown>) ?? {};
    declaration.extract = { ...baseExtract, path: extractPath };
  } else {
    declaration.extract = undefined;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, declaration };
}

/** 一个带标签的输入行；错误就地显示在它下面 */
function formRow(
  label: string,
  hint: string,
  control: HTMLElement,
  error: string | undefined,
): HTMLElement {
  return h(
    'div',
    { class: 'field' },
    h('span', { class: 'field__label' }, label),
    hint ? h('div', { class: 'field__hint' }, hint) : null,
    control,
    error ? notice('bad', h('div', { class: 'small' }, error)) : null,
  );
}

/** 单工具表单：新增与编辑共用 */
function toolForm(options: {
  /** 编辑时的原声明；新增时没有 */
  base?: Record<string, unknown>;
  editingName?: string;
  /** 表单标题里要说明「这是内置工具，不能改」之类的前提 */
  title: string;
  busy: boolean;
  error?: string;
  onSubmit: (declaration: Record<string, unknown>) => void;
  onCancel: () => void;
}): HTMLElement {
  const draft = { ...toDraft(options.base) };
  const errors: Record<string, string> = {};
  const errorSlot = h('div');
  void errorSlot;

  const input = (props: Record<string, unknown>) =>
    h('input', { class: 'input', ...props }) as HTMLInputElement;

  const nameInput = input({ value: draft.name, placeholder: 'my_room_sensor' });
  const descInput = input({
    value: draft.description,
    placeholder: '读取房间温湿度（模型据此判断何时该用）',
  });
  const methodSelect = h(
    'select',
    { class: 'input' },
    h('option', { value: 'GET', selected: draft.method === 'GET' }, 'GET'),
    h('option', { value: 'POST', selected: draft.method === 'POST' }, 'POST'),
  ) as HTMLSelectElement;
  const urlInput = input({ value: draft.url, placeholder: 'https://sensor.example.com/current' });
  const paramsArea = h('textarea', {
    class: 'textarea',
    rows: '4',
    spellcheck: 'false',
    placeholder: '{}',
  }) as HTMLTextAreaElement;
  paramsArea.value = draft.params;
  const headersArea = h('textarea', {
    class: 'textarea',
    rows: '3',
    spellcheck: 'false',
    placeholder: '{"Authorization": "Bearer ${ROOM_SENSOR_TOKEN}"}',
  }) as HTMLTextAreaElement;
  headersArea.value = draft.headers;
  const extractInput = input({ value: draft.extractPath, placeholder: 'data.temperature' });

  const slots = {
    name: h('div'),
    url: h('div'),
    params: h('div'),
    headers: h('div'),
  };

  const paintErrors = () => {
    render(
      slots.name,
      errors.name ? notice('bad', h('div', { class: 'small' }, errors.name)) : null,
    );
    render(slots.url, errors.url ? notice('bad', h('div', { class: 'small' }, errors.url)) : null);
    render(
      slots.params,
      errors.params ? notice('bad', h('div', { class: 'small' }, errors.params)) : null,
    );
    render(
      slots.headers,
      errors.headers ? notice('bad', h('div', { class: 'small' }, errors.headers)) : null,
    );
  };

  const submit = h(
    'button',
    { class: 'btn btn--primary btn--sm', type: 'button' },
    '保存',
  ) as HTMLButtonElement;
  submit.disabled = options.busy;
  submit.addEventListener('click', () => {
    const next: DeclarationDraft = {
      name: nameInput.value,
      description: descInput.value,
      method: methodSelect.value === 'POST' ? 'POST' : 'GET',
      url: urlInput.value,
      params: paramsArea.value,
      headers: headersArea.value,
      extractPath: extractInput.value,
    };
    const built = fromDraft(next, options.base);
    if (!built.ok) {
      // 就地标错，不提交：一次注定失败的请求只会让用户多等一次往返
      for (const key of Object.keys(errors)) delete errors[key];
      Object.assign(errors, built.errors);
      paintErrors();
      return;
    }
    options.onSubmit(built.declaration);
  });

  return card(
    {
      title: options.title,
      desc: '保存后立即生效；写错会被服务端拒绝，清单保持原样',
    },
    h(
      'div',
      { class: 'stack' },
      formRow('名字', '模型按这个名字调用，不能与内置工具或已有工具重名。', nameInput, undefined),
      slots.name,
      formRow('说明', '写清「什么时候该用它」，模型据此决定要不要调用。', descInput, undefined),
      formRow('请求方法', '', methodSelect, undefined),
      formRow('请求地址', '支持 {{参数名}} 占位；参数值会按 URL 片段编码。', urlInput, undefined),
      slots.url,
      formRow('参数', 'JSON 对象：参数名 → 定义。没有参数就写 {}。', paramsArea, undefined),
      slots.params,
      formRow(
        '请求头',
        'JSON 对象。凭据必须写成 ${变量名}（变量只能用于请求头），不能把取值直接写在这里。',
        headersArea,
        undefined,
      ),
      slots.headers,
      formRow(
        '取值路径',
        '结果里的点号路径，如 data.temperature；留空表示直接播报整段结果。',
        extractInput,
        undefined,
      ),
      options.error
        ? notice('bad', h('div', { class: 'small' }, `保存失败：${options.error}`))
        : null,
      h(
        'div',
        { class: 'row' },
        submit,
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            disabled: options.busy,
            onclick: options.onCancel,
          },
          '取消',
        ),
      ),
    ),
  );
}

/* ---------- 工具列表 ---------- */

/** 把清单项与合成状态按名字对上：一个说「写了什么」，一个说「这次可用吗」 */
function joinTools(
  data: ToolsResponse,
): Array<{ entry?: ToolEntry; state?: ToolState; name: string }> {
  const entries = data.entries ?? [];
  const states = data.tools ?? [];
  const names: string[] = [];
  for (const item of entries) if (!names.includes(item.name)) names.push(item.name);
  for (const item of states) if (!names.includes(item.name)) names.push(item.name);
  return names.map((name) => ({
    name,
    entry: entries.find((item) => item.name === name),
    state: states.find((item) => item.name === name),
  }));
}

interface RowHandlers {
  onToggle: (name: string, enable: boolean) => void;
  onMove: (name: string, to: number) => void;
  onEdit: (name: string) => void;
  onDelete: (name: string) => void;
  onTry: (name: string) => void;
  onCalls: (name: string) => void;
}

/**
 * 一行工具。
 *
 * 「删除」走两步：第一次点只把这一行切成确认态并写明后果（立刻不可用、它的变量取值
 * 留在库里但不再被引用），第二次点才真的删。一点即删在这个页面上代价太高——声明是
 * 用户手写的，删掉就得重写。
 */
function toolRow(
  item: { entry?: ToolEntry; state?: ToolState; name: string },
  index: number,
  total: number,
  handlers: RowHandlers,
  context: { busy: boolean; hotReload: boolean; confirmName?: string },
): HTMLElement {
  const state = item.state;
  const entry = item.entry;
  const declarative = (entry?.kind ?? state?.source) === 'declarative';
  const disabled = entry?.disabled || (!state?.available && isDisabledReason(state?.reason));

  const status = state?.available
    ? stateDot('ok', '可用')
    : disabled
      ? stateDot('idle', '已关闭')
      : stateDot('warn', '缺少依赖');

  const canWrite = !context.busy && context.hotReload;
  const confirming = context.confirmName === item.name;

  const actions: Child[] = [
    h(
      'button',
      {
        class: 'btn btn--outline btn--sm',
        type: 'button',
        // 试调用不发写操作，只读来源下也允许：验证「这条工具到底通不通」不依赖能改清单
        disabled: context.busy,
        onclick: () => handlers.onTry(item.name),
      },
      '试调用',
    ),
    h(
      'button',
      {
        class: 'btn btn--ghost btn--sm',
        type: 'button',
        onclick: () => handlers.onCalls(item.name),
      },
      '记录',
    ),
    h(
      'button',
      {
        class: 'btn btn--ghost btn--sm',
        type: 'button',
        disabled: !canWrite,
        onclick: () => handlers.onToggle(item.name, !!disabled),
      },
      disabled ? '启用' : '关闭',
    ),
    h(
      'button',
      {
        class: 'btn btn--ghost btn--sm',
        type: 'button',
        disabled: !canWrite || index === 0,
        onclick: () => handlers.onMove(item.name, index),
      },
      '上移',
    ),
    h(
      'button',
      {
        class: 'btn btn--ghost btn--sm',
        type: 'button',
        disabled: !canWrite || index === total - 1,
        onclick: () => handlers.onMove(item.name, index + 2),
      },
      '下移',
    ),
  ];

  if (declarative) {
    actions.push(
      h(
        'button',
        {
          class: 'btn btn--ghost btn--sm',
          type: 'button',
          disabled: !canWrite,
          onclick: () => handlers.onEdit(item.name),
        },
        '编辑',
      ),
      h(
        'button',
        {
          class: 'btn btn--ghost btn--sm',
          type: 'button',
          disabled: !canWrite,
          onclick: () => handlers.onDelete(item.name),
        },
        confirming ? '确认删除' : '删除',
      ),
    );
  }

  const row = h(
    'tr',
    null,
    h('td', null, code(item.name)),
    h('td', null, declarative ? badge('neutral', '页面新增') : badge('neutral', '内置实现')),
    h('td', { class: 'mono' }, String(entry?.position ?? state?.order ?? index + 1)),
    h('td', null, status),
    // 原因单独一列：关掉只是一个词，缺变量要能读到具体变量名
    h('td', { class: 'small' }, state?.available ? '—' : (state?.reason ?? '—')),
    h('td', null, h('div', { class: 'row' }, ...actions)),
  );

  if (!confirming) return row;

  return h(
    'tbody',
    null,
    row,
    h(
      'tr',
      null,
      h(
        'td',
        { colspan: '6' },
        notice(
          'warn',
          h(
            'div',
            null,
            h('div', null, `确认删除「${item.name}」？`),
            h(
              'div',
              { class: 'small' },
              '删除后该工具立刻不可用，对话里再也不会命中它。它引用过的变量取值仍留在库里，但不再被任何工具使用。',
            ),
            h(
              'div',
              { class: 'row', style: 'margin-top:6px' },
              h(
                'button',
                {
                  class: 'btn btn--danger btn--sm',
                  type: 'button',
                  onclick: () => handlers.onDelete(item.name),
                },
                '确认删除',
              ),
              h(
                'button',
                {
                  class: 'btn btn--ghost btn--sm',
                  type: 'button',
                  onclick: () => handlers.onDelete(''),
                },
                '取消',
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

function toolsTable(
  rows: Array<{ entry?: ToolEntry; state?: ToolState; name: string }>,
  handlers: RowHandlers,
  context: { busy: boolean; hotReload: boolean; confirmName?: string },
): HTMLElement {
  if (rows.length === 0) {
    return card(
      { title: '工具清单' },
      empty(
        '清单里没有任何工具。',
        h(
          'div',
          null,
          '写成了 tools: [] 就等于「全部关掉」。要用工具，请点「新增工具」，或在「整份 YAML」里加回名字。',
        ),
      ),
    );
  }

  return card(
    {
      title: '工具清单',
      desc: '列表位置就是优先级：多个工具的规则命中同一句话时，用排在前面的那个',
    },
    h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'table' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, '名字'),
            h('th', null, '来源'),
            h('th', null, '顺序'),
            h('th', null, '状态'),
            h('th', null, '原因'),
            h('th', null, '操作'),
          ),
        ),
        ...rows.map((item, index) => toolRow(item, index, rows.length, handlers, context)),
      ),
    ),
  );
}

/* ---------- 变量 ---------- */

/** 一条变量的填写行 */
function envRow(
  variable: ToolEnvVar,
  handlers: { onSave: (name: string, value: string) => void; onClear: (name: string) => void },
  busy: boolean,
): HTMLElement {
  const input = h('input', {
    class: 'input',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: variable.configured
      ? `已配置 ${variable.masked ? `（${variable.masked}）` : ''}，留空表示不改`
      : '未配置，填入取值后保存',
  }) as HTMLInputElement;
  if (variable.source === 'env') {
    // 环境变量优先：页面写了也压不过它，所以直接禁填并说明去哪儿改
    input.disabled = true;
  }

  return h(
    'div',
    { class: 'field' },
    h(
      'div',
      { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
      code(variable.name),
      variable.configured
        ? stateDot('ok', variable.source === 'env' ? '来自环境变量' : '已填')
        : stateDot('warn', '未填写'),
      // 说清是哪个工具要它：变量名是用户自己起的，光看名字往往不知道用途
      h('span', { class: 'small muted' }, `被 ${variable.tools.join('、')} 使用`),
    ),
    h('div', { class: 'row', style: 'gap:8px;align-items:center' }, input),
    variable.source === 'env'
      ? h(
          'div',
          { class: 'small muted' },
          `${variable.name} 已由环境变量提供，环境变量优先，页面写入不会生效。要改它，请改部署里的环境变量。`,
        )
      : null,
    h(
      'div',
      { class: 'row' },
      h(
        'button',
        {
          class: 'btn btn--outline btn--sm',
          type: 'button',
          disabled: busy || input.disabled,
          onclick: () => {
            if (!input.value.trim()) return;
            handlers.onSave(variable.name, input.value);
            input.value = '';
          },
        },
        '保存取值',
      ),
      variable.inStore
        ? h(
            'button',
            {
              class: 'btn btn--ghost btn--sm',
              type: 'button',
              disabled: busy || input.disabled,
              onclick: () => handlers.onClear(variable.name),
            },
            '清除已填取值',
          )
        : null,
    ),
  );
}

/**
 * 变量卡。
 *
 * 变量与声明分开的后果之一：清单里只有名字引用，值是另一处。所以这张卡是「工具为什么
 * 不可用」的第二个答案（第一个是清单里的开关）。
 */
function envCard(
  state:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'data'; data: ToolEnvResponse },
  handlers: { onSave: (name: string, value: string) => void; onClear: (name: string) => void },
  busy: boolean,
): HTMLElement {
  if (state.kind === 'loading') {
    return card({ title: '工具变量' }, loading('正在读取变量…'));
  }
  if (state.kind === 'error') {
    return card({ title: '工具变量' }, empty('读取变量失败。', h('div', null, state.message)));
  }

  const variables = state.data.vars ?? [];
  const body: Child[] =
    variables.length === 0
      ? [
          empty(
            '当前清单没有引用任何变量。',
            h(
              'div',
              null,
              '工具需要凭据时，在「请求头」里写 ${变量名}（例如 "Authorization": "Bearer ${MY_TOKEN}"），保存后这里会出现可填写的变量。',
            ),
          ),
        ]
      : [
          // 局限写在卡片里而不是藏进文档：填了变量、工具仍「缺变量」时，这是唯一线索
          notice(
            'info',
            h(
              'div',
              { class: 'small' },
              state.data.note ?? '变量只能用于请求头（request.headers 里的 ${NAME}）。',
            ),
          ),
          ...variables.map((variable) => envRow(variable, handlers, busy)),
        ];

  if (state.data.available === false) {
    body.unshift(
      notice(
        'warn',
        h(
          'div',
          { class: 'small' },
          '变量存储不可用（目录不可写），这一页保存不了取值；请改用环境变量。',
        ),
      ),
    );
  }

  return card(
    {
      title: '工具变量',
      desc: '取值单独存放，不写进清单，导出或分享清单不会带出取值',
      flush: false,
    },
    ...body,
  );
}

/* ---------- 调用记录 ---------- */

/**
 * 试调用结果卡。
 *
 * 一次试调用只留一条结论，四种结局分别呈现：正在跑、拿到了结果、没拿到（带服务端
 * 按原因写好的下一步）、请求本身失败。最后那种与「工具报错」必须分开——前者是
 * 页面连不上服务，后者是服务连不上目标，误判会让人去改一个没坏的东西。
 *
 * 结果卡不放历史：历史在下面的调用记录区，那里才是「平时有没有被用到」的证据。
 */
function tryCard(
  state:
    | { kind: 'running'; name: string }
    | { kind: 'done'; name: string; result: ToolTryResponse }
    | { kind: 'error'; name: string; message: string }
    | undefined,
  handlers: { onClose: () => void },
): HTMLElement | null {
  if (!state) return null;

  const head = h(
    'div',
    { class: 'row' },
    h(
      'button',
      { class: 'btn btn--ghost btn--sm', type: 'button', onclick: handlers.onClose },
      '收起',
    ),
  );

  if (state.kind === 'running') {
    return card(
      { title: `试调用：${state.name}`, desc: '正在按声明发一次真实请求', actions: head },
      loading('正在试调用…'),
    );
  }

  if (state.kind === 'error') {
    return card(
      { title: `试调用：${state.name}`, actions: head },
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
  }

  const result = state.result;
  const body: Child[] = [
    h(
      'div',
      { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
      result.ok ? stateDot('ok', '拿到了结果') : stateDot('warn', '没有拿到结果'),
      h('span', { class: 'small muted' }, `耗时 ${formatDuration(result.durationMs)}`),
      // 原因码给出来：排障时要能把它贴给别人，文案会随版本改
      h('span', { class: 'small muted' }, `原因 ${result.reason}`),
    ),
    // 文案原样来自服务端：四种失败处境的下一步是它按原因写的，页面重写一遍只会分叉
    notice(result.ok ? 'ok' : 'warn', h('div', null, result.message)),
  ];

  if (result.text) {
    body.push(
      h(
        'div',
        { class: 'stack', style: 'margin-top:8px' },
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

  body.push(
    h(
      'div',
      { class: 'small muted', style: 'margin-top:8px' },
      '试调用不发进对话、不写调用记录：它只回答「这条工具现在通不通」。',
    ),
  );

  return card({ title: `试调用：${state.name}`, actions: head }, ...body);
}

/** 一条调用记录 */
function callRow(call: ToolCallItem): HTMLElement {
  return h(
    'tr',
    null,
    h('td', { class: 'mono' }, formatClock(call.ts)),
    h('td', null, code(call.tool)),
    h('td', { class: 'small' }, call.trigger),
    h('td', { class: 'mono' }, formatDuration(call.durationMs)),
    h('td', null, call.cached ? badge('neutral', '命中') : badge('neutral', '未命中')),
    h(
      'td',
      null,
      call.ok ? badge('ok', '成功') : badge('warn', '未取到'),
      call.error ? h('div', { class: 'small', style: 'margin-top:4px' }, call.error) : null,
    ),
  );
}

/** 调用记录区：三态（关闭 / 空 / 有数据）必须分开呈现 */
function callsCard(
  state:
    | { kind: 'loading' }
    | { kind: 'disabled'; reason?: string }
    | { kind: 'error'; message: string }
    | { kind: 'list'; calls: ToolCallItem[]; total: number; tool?: string },
  filter: { tool: string; onChange: (tool: string) => void },
  toolNames: string[],
): HTMLElement {
  const head = h(
    'div',
    { class: 'row' },
    h(
      'select',
      {
        class: 'input',
        onchange: (event: Event) => filter.onChange((event.target as HTMLSelectElement).value),
      },
      h('option', { value: '', selected: !filter.tool }, '全部工具'),
      ...toolNames.map((name) =>
        h('option', { value: name, selected: filter.tool === name }, name),
      ),
    ),
  );

  let body: Child;
  if (state.kind === 'loading') {
    body = loading('正在读取调用记录…');
  } else if (state.kind === 'disabled') {
    // 关闭态绝不能用空表表达：那样看起来像「没人调用过」
    body = empty(
      '调用记录已关闭。',
      h(
        'div',
        null,
        state.reason ? `${state.reason}。` : '',
        '工具照常执行，只是不留痕。要打开记录，请把 /data/app.yaml 里的 tools.records.enabled 设为 true（或去掉 TOOLS_RECORDS_ENABLED=0）后重启。',
      ),
    );
  } else if (state.kind === 'error') {
    body = empty('读取调用记录失败。', h('div', null, state.message));
  } else if (state.calls.length === 0) {
    // 空表有两种：「一次都还没调过」与「这条工具没被调过」。合并成一句会让人以为
    // 记录功能坏了，或者反过来以为这条工具已经被模型用过
    body = filter.tool
      ? empty(
          `「${filter.tool}」还没有调用记录。`,
          h(
            'div',
            null,
            '它被对话用到之后，这里会出现一条记录；其它工具的记录请把筛选切回「全部工具」。',
          ),
        )
      : empty('还没有调用记录。', h('div', null, '下一次工具被调用后，这里会出现一条记录。'));
  } else {
    body = h(
      'div',
      { class: 'table-wrap' },
      h(
        'table',
        { class: 'table' },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            h('th', null, '时间'),
            h('th', null, '工具'),
            h('th', null, '触发方式'),
            h('th', null, '耗时'),
            h('th', null, '缓存'),
            h('th', null, '结局'),
          ),
        ),
        h('tbody', null, ...state.calls.map(callRow)),
      ),
    );
  }

  return card(
    {
      title: '调用记录',
      desc:
        state.kind === 'list'
          ? `${filter.tool ? `已按「${filter.tool}」筛选：` : ''}最近 ${state.calls.length} 条 / 共 ${state.total} 条（只存摘要，不存入参与正文）`
          : '只存摘要，不存入参与正文',
      actions: head,
    },
    body,
  );
}

/* ---------- 整份 YAML（高级） ---------- */

/** 「整份 YAML」抽屉：整份替换语义必须写在最上面 */
function advancedDrawer(options: {
  content: string;
  onSave: (content: string) => Promise<void>;
  onClose: () => void;
}): HTMLElement {
  const textarea = h('textarea', {
    class: 'textarea',
    rows: '18',
    spellcheck: 'false',
    style: 'font-family: ui-monospace, Menlo, monospace; font-size: 12px',
  }) as HTMLTextAreaElement;
  textarea.value = options.content;

  const result = h('div');

  const save = h(
    'button',
    { class: 'btn btn--primary btn--sm', type: 'button' },
    '保存',
  ) as HTMLButtonElement;

  save.addEventListener('click', async () => {
    save.disabled = true;
    save.textContent = '正在保存…';
    render(result, notice('info', '正在校验并写入…'));
    try {
      await options.onSave(textarea.value);
    } catch (error) {
      // 失败时保留输入内容：用户刚写的那份不能因为一次校验失败就消失
      render(
        result,
        notice(
          'bad',
          h(
            'div',
            null,
            h('div', null, '保存失败，输入内容已保留：'),
            h('div', { class: 'small' }, describeFailure(error)),
          ),
        ),
      );
    } finally {
      save.disabled = false;
      save.textContent = '保存';
    }
  });

  return h(
    'div',
    { class: 'stack', style: 'margin-top:12px' },
    notice(
      'warn',
      h(
        'div',
        null,
        h('div', null, '保存会整份替换当前清单，注释以外的排版也会被重写。'),
        h(
          'div',
          { class: 'small' },
          '被删掉的条目立刻不可用；重名、缺字段、凭据写成字面量等问题会在保存时被拒绝，文件不会变。只想改一条工具时请用上面的表单。',
        ),
      ),
    ),
    textarea,
    h(
      'div',
      { class: 'row' },
      save,
      h(
        'button',
        { class: 'btn btn--ghost btn--sm', type: 'button', onclick: options.onClose },
        '收起',
      ),
    ),
    result,
  );
}

/* ---------- 页面主体 ---------- */

/**
 * 页面主体。
 *
 * 每次写操作之后都重新拉一次 `GET /tools` 刷新整表（而不是就地改那一行）：
 * 服务端才是真相——它可能顺手改了顺序、可能拒绝了这次改动、也可能发现文件
 * 已被别人改过。就地改一行会出现「页面显示成功、实际没变」的半改状态。
 */
export async function renderTools(container: HTMLElement, options: { onUnauthorized: () => void }) {
  let data: ToolsResponse | undefined;
  let filterTool = '';
  let busy = false;
  let advancedOpen = false;
  /** 正在编辑的工具名；空串表示「新增」；`undefined` 表示表单关着 */
  let editing: { name?: string } | undefined;
  /** 已点过一次「删除」、等待确认的工具名 */
  let confirmName: string | undefined;
  /** 最近一次写操作失败的原因；成功后清空 */
  let actionError: string | undefined;
  /** 表单自己的失败原因（服务端原话），只显示在表单里 */
  let formError: string | undefined;
  /**
   * 最近一次试调用的结论。
   *
   * 一次只留一条：试调用是「验证这一条通不通」，不是历史记录（历史在下面的
   * 调用记录区）。留着上一条会让人对着旧结果改新配置。
   */
  let tryState:
    | { kind: 'running'; name: string }
    | { kind: 'done'; name: string; result: ToolTryResponse }
    | { kind: 'error'; name: string; message: string }
    | undefined;
  let envState:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'data'; data: ToolEnvResponse } = { kind: 'loading' };
  let callsState:
    | { kind: 'loading' }
    | { kind: 'disabled'; reason?: string }
    | { kind: 'error'; message: string }
    | { kind: 'list'; calls: ToolCallItem[]; total: number; tool?: string } = { kind: 'loading' };

  const slots = {
    head: h('div'),
    manifest: h('div'),
    form: h('div'),
    advanced: h('div'),
    table: h('div'),
    // 结果卡放在清单**下面**：点某一行的「试调用」时，如果它插在清单上方，
    // 整张表会被推下去，刚才点的那一行会跑到手指外面
    try: h('div'),
    env: h('div'),
    calls: h('div'),
  };

  /**
   * 顶部动作区必须每次重画，不能只在挂载时画一次。
   *
   * 「新增工具」是否可点取决于清单来源（`TOOLS_FILE` 挂进来的是只读），而清单是
   * 异步取回来的——挂载那一刻还没有 `data`，一次性渲染的结果就是只读来源下按钮仍然
   * 亮着，点下去才被服务端拒绝。写操作失败的原因同样只能在这一区显示。
   */
  const paintHead = () => {
    render(
      slots.head,
      h(
        'div',
        { class: 'page-head' },
        h(
          'div',
          null,
          h('h1', { class: 'page-head__title' }, '工具'),
          h('p', { class: 'page-head__desc' }, '逐条管理工具、填写变量，并查看每一次调用的记录'),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn btn--primary',
              type: 'button',
              disabled: busy || !data || data.hotReload === false,
              onclick: () => {
                editing = {};
                formError = undefined;
                paint();
              },
            },
            '新增工具',
          ),
          h(
            'button',
            { class: 'btn btn--outline', type: 'button', onclick: () => void boot() },
            '刷新',
          ),
        ),
      ),
      actionError ? notice('bad', h('div', { class: 'small' }, actionError)) : null,
    );
  };

  const paint = () => {
    paintHead();
    if (!data) return;

    const rows = joinTools(data);
    const hotReload = data.hotReload === true;

    render(
      slots.manifest,
      manifestCard(data, {
        busy,
        advancedOpen,
        onReset: () => void mutate(() => resetTools()),
        onAdvanced: () => {
          advancedOpen = !advancedOpen;
          paint();
        },
      }),
    );

    const editingEntry = editing?.name
      ? (data.entries ?? []).find((item) => item.name === editing?.name)
      : undefined;

    render(
      slots.form,
      editing
        ? toolForm({
            base: editingEntry?.declaration,
            editingName: editing.name,
            title: editing.name ? `编辑工具：${editing.name}` : '新增工具',
            busy,
            error: formError,
            onSubmit: (declaration) => {
              const name = editing?.name;
              void mutate(
                () =>
                  name
                    ? saveToolEntry({ action: 'update', name, declaration })
                    : saveToolEntry({ action: 'add', declaration }),
                {
                  // 成功后收起表单；失败时留着，用户改一下就能再试
                  onSuccess: () => {
                    editing = undefined;
                    formError = undefined;
                  },
                  onFailure: (message) => {
                    formError = message;
                  },
                },
              );
            },
            onCancel: () => {
              editing = undefined;
              formError = undefined;
              paint();
            },
          })
        : null,
    );

    render(
      slots.advanced,
      advancedOpen && hotReload
        ? advancedDrawer({
            content: data.content ?? '',
            onClose: () => {
              advancedOpen = false;
              paint();
            },
            onSave: async (content) => {
              await mutate(() => saveTools({ content, reason: 'console' }));
              advancedOpen = false;
              paint();
            },
          })
        : null,
    );

    render(
      slots.table,
      toolsTable(
        rows,
        {
          onToggle: (name, enable) =>
            void mutate(() => saveToolEntry({ action: enable ? 'enable' : 'disable', name })),
          onMove: (name, to) =>
            void mutate(() =>
              saveTools({
                ops: [{ op: 'move', name, to }],
                reason: 'console',
              }),
            ),
          onEdit: (name) => {
            editing = { name };
            formError = undefined;
            paint();
          },
          onDelete: (name) => {
            // 空名等于「取消确认」：同一个按钮在两次语义之间切换，比多画一个按钮省地方
            if (!name || confirmName !== name) {
              confirmName = name || undefined;
              paint();
              return;
            }
            confirmName = undefined;
            void mutate(() => saveToolEntry({ action: 'remove', name }));
          },
          onTry: (name) => void runTry(name),
          onCalls: (name) => {
            // 「记录」只是把下面的记录区筛到这一条：记录区已经在页面上，
            // 再开一个弹窗等于让同一份数据有两个入口
            filterTool = name;
            void loadCalls();
          },
        },
        { busy, hotReload, confirmName },
      ),
    );

    render(
      slots.try,
      tryCard(tryState, {
        onClose: () => {
          tryState = undefined;
          paint();
        },
      }),
    );

    render(
      slots.env,
      envCard(
        envState,
        {
          onSave: (name, value) => void saveEnv({ set: { [name]: value } }),
          onClear: (name) => void saveEnv({ unset: [name] }),
        },
        busy,
      ),
    );

    render(
      slots.calls,
      callsCard(
        callsState,
        {
          tool: filterTool,
          onChange: (tool) => {
            filterTool = tool;
            void loadCalls();
          },
        },
        rows.map((row) => row.name),
      ),
    );
  };

  /** 执行一次写操作：成功后刷新，失败只显示原因并保持原状态 */
  const mutate = async (
    action: () => Promise<ToolsResponse>,
    hooks: { onSuccess?: () => void; onFailure?: (message: string) => void } = {},
  ) => {
    busy = true;
    actionError = undefined;
    paint();
    try {
      data = await action();
      if (data.tools) {
        // 写操作返回的响应已经带最新状态，但顺序/重载次数仍以 GET 为准
        data = { ...data, ...(await fetchTools()) };
      }
      hooks.onSuccess?.();
      await loadEnv();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      const message = describeFailure(error);
      if (hooks.onFailure) hooks.onFailure(message);
      else actionError = message;
      // 失败时重新拉一次：确保页面显示的是服务端真实状态，而不是提交前那一份
      try {
        data = await fetchTools();
      } catch {
        // 拉不回来就保留原有数据，至少错误原因已经显示
      }
    } finally {
      busy = false;
      paint();
    }
  };

  /** 写一个变量取值：与工具编辑共用 busy 与错误显示 */
  const saveEnv = async (body: { set?: Record<string, string>; unset?: string[] }) => {
    busy = true;
    actionError = undefined;
    paint();
    try {
      const result = await saveToolEnv(body);
      envState = { kind: 'data', data: result };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      actionError = describeFailure(error);
      await loadEnv();
    } finally {
      busy = false;
      paint();
    }
  };

  /**
   * 试调用一条工具。
   *
   * 与写操作分开两条路：它不改任何东西，所以成功后不需要重拉清单，失败也不该
   * 把错误挂到 `actionError`（那一区说的是「刚才那次改动没成功」，与「这条工具
   * 现在连不通」是两件事）。结论只进 `tryState`，就地显示在结果卡里。
   *
   * 也不复用 `mutate` 的 `busy`：试调用可能要等对方超时（声明里最长 10 秒），
   * 拿它去锁住整页的按钮会让人觉得页面卡死了。
   */
  const runTry = async (name: string) => {
    tryState = { kind: 'running', name };
    paint();
    try {
      const result = await tryTool(name);
      tryState = { kind: 'done', name, result };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      tryState = { kind: 'error', name, message: describeFailure(error) };
    }
    paint();
  };

  const loadEnv = async () => {
    envState = { kind: 'loading' };
    try {
      envState = { kind: 'data', data: await fetchToolEnv() };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      envState = { kind: 'error', message: describeFailure(error) };
    }
    paint();
  };

  const loadCalls = async () => {
    callsState = { kind: 'loading' };
    paint();
    try {
      /**
       * 筛到某一条时走 `/tools/<name>/calls`，否则走整表。
       *
       * 两条不是重复：按工具的那条让「这一条被用过没有」成为服务端的一个查询条件，
       * 页面不必先取一页再自己过滤——自己过滤会在记录很多时显示「最近 50 条里没有」，
       * 而那与「从来没被调用过」是完全不同的结论。
       */
      const page = filterTool
        ? await fetchToolCallsOf(filterTool, { limit: kCallPageSize })
        : await fetchToolCalls({ limit: kCallPageSize });
      if (page.disabled) {
        callsState = { kind: 'disabled', reason: page.reason };
      } else {
        callsState = {
          kind: 'list',
          calls: page.calls ?? [],
          total: page.total ?? 0,
          tool: filterTool || undefined,
        };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      callsState = { kind: 'error', message: describeFailure(error) };
    }
    paint();
  };

  const boot = async () => {
    render(slots.manifest, loading('正在读取工具清单…'));
    render(slots.form, null);
    render(slots.advanced, null);
    render(slots.table, loading());
    render(slots.env, loading('正在读取变量…'));
    render(slots.calls, loading('正在读取调用记录…'));
    paintHead();

    try {
      data = await fetchTools();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      paintHead();
      render(
        slots.manifest,
        card(
          { title: '清单状态' },
          empty(
            '读取工具清单失败。',
            h(
              'div',
              null,
              describeFailure(error),
              h('div', { class: 'small', style: 'margin-top:6px' }, '可点右上角「刷新」重试。'),
            ),
          ),
        ),
      );
      render(slots.table, null);
      render(slots.env, null);
      render(slots.calls, null);
      return;
    }

    paint();
    await Promise.all([loadEnv(), loadCalls()]);
  };

  render(
    container,
    h(
      'div',
      { class: 'stack' },
      slots.head,
      slots.manifest,
      slots.form,
      slots.advanced,
      slots.table,
      slots.try,
      slots.env,
      slots.calls,
    ),
  );

  await boot();
}
