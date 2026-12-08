/**
 * 工具页。
 *
 * 这一页要回答五个问题，缺一个就会退化成「一个表格」：
 *
 * 1. **这份清单从哪来、能不能改**——清单住在设置库里可改、`TOOLS_FILE` 挂进来的只读。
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
  type SettingsResponse,
  type ToolEntry,
  type ToolEnvResponse,
  type ToolEnvVar,
  type ToolState,
  type ToolsResponse,
  UnauthorizedError,
  fetchSettings,
  fetchToolEnv,
  fetchTools,
  resetTools,
  saveSettings,
  saveToolEntry,
  saveToolEnv,
  saveTools,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatTime } from '../format.js';
import {
  badge,
  card,
  code,
  dataCell,
  empty,
  kv,
  loading,
  notice,
  refreshButton,
  stateDot,
  tableNoticeRow,
  tablePanelRow,
} from '../ui.js';
import {
  groupVariablesByTool,
  residualVariablesCard,
  toolOwnsConfig,
  toolPanel,
} from './tool-panel.js';
import { openToolRecordsDrawer } from './tool-records.js';
import { openToolTryDrawer } from './tool-try.js';

/** 清单来源到人话的映射：这里决定用户能不能点「保存」 */
function describeSource(source: string | undefined): string {
  switch (source) {
    case 'settings':
      return '设置库（与密钥同库的 /data/settings.db，可改写、改完即生效）';
    case 'env':
      return 'TOOLS_FILE 指定的文件（只读来源，不在这里改写）';
    case 'legacy':
      return '设置库（已从旧版 /data/tools.yaml 导入一次）';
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

/** 清单状态卡：来源、能否改写、改过几次、最近一次为什么失败 */
function manifestCard(
  tools: ToolsResponse,
  actions: { onReset: () => void; onAdvanced: () => void; busy: boolean; advancedOpen: boolean },
): HTMLElement {
  const readonly = tools.hotReload === false;
  const rows: Array<[string, Child]> = [
    ['来源', describeSource(tools.source)],
    ['当前清单', tools.builtin ? '镜像内置清单（库里没有覆盖）' : '页面保存的清单'],
    ['可改写', readonly ? stateDot('idle', '否（只读来源）') : stateDot('ok', '是')],
    ['成功热加载', `${tools.reloads ?? 0} 次`],
    ['最近重载', formatTime(tools.lastReloadAt)],
  ];
  // 只读挂载才需要显示它是哪个文件；设置库来源没有「文件」这件事
  if (readonly && tools.path) rows.splice(1, 0, ['挂载的文件', code(tools.path)]);

  const children: Child[] = [kv(rows)];

  if (tools.migratedFrom) {
    children.push(
      notice(
        'info',
        h(
          'div',
          null,
          h('div', null, '已从旧版清单文件导入一次'),
          h(
            'div',
            { class: 'small' },
            '服务启动时把',
            code(tools.migratedFrom),
            '里的内容复制进了设置库；那份文件原样保留，但之后不再被读取。',
          ),
        ),
      ),
    );
  }

  if (readonly) {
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
            h(
              'div',
              null,
              '清单来自环境变量 TOOLS_FILE 挂进来的文件。要在这里改，请去掉 TOOLS_FILE 并重启服务；' +
                '之后清单改由设置库保存（首次启动会把旧版 /data/tools.yaml 导入一次，没有就沿用内置清单）。',
            ),
          ),
        ),
      ),
    );
  }

  if (tools.lastError && tools.fallback) {
    children.push(
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, '启动时设置库里的清单不可用，当前按内置清单提供工具：'),
          h('div', { class: 'small' }, tools.lastError),
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '库里那份改动因此从未生效过。修好并在「整份 YAML」里保存一次，或点「重置为内置清单」回到内置版本。',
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

/**
 * 工具清单的列名。
 *
 * 表头与窄屏卡片里的列名标签都取自这里：两处各写一份的话，改了表头忘了标签，
 * 窄屏会显示上一版列名——这种偏差只在手机上出现，宽屏完全看不出来。
 */
const kToolColumns = ['名字', '来源', '顺序', '状态', '原因', '操作'];

interface RowHandlers {
  onToggle: (name: string, enable: boolean) => void;
  onMove: (name: string, to: number) => void;
  onEdit: (name: string) => void;
  onDelete: (name: string) => void;
  onTry: (name: string) => void;
  onCalls: (name: string) => void;
  /** 展开/收起配置面板：`undefined` 表示收起当前那条 */
  onConfig: (name: string | undefined) => void;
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
  context: {
    busy: boolean;
    hotReload: boolean;
    confirmName?: string;
    /** 当前展开的是哪一条 */
    openName?: string;
    /** 这条工具有没有可改的配置（有归属字段或引用变量） */
    hasConfig: boolean;
    /** 展开时插在这一行下面的面板 */
    panel?: HTMLElement;
  },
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

  const open = context.openName === item.name;
  const actions: Child[] = [];

  /**
   * 「配置」只在真的有东西可配时出现。
   *
   * 给每一行都放一个按钮、点开说「不需要配置」，用户会以为这条工具坏了；反过来
   * 只有一条工具缺 Key 却没有入口，他只能去设置页猜。
   */
  if (context.hasConfig) {
    actions.push(
      h(
        'button',
        {
          class: `btn ${open ? 'btn--primary' : 'btn--outline'} btn--sm`,
          type: 'button',
          'aria-expanded': open ? 'true' : 'false',
          onclick: () => handlers.onConfig(open ? undefined : item.name),
        },
        open ? '收起配置' : '配置',
      ),
    );
  }

  actions.push(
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
  );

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

  /*
   * 每一格都带列名标签：窄屏下这张表会变成「一行一卡」，列名由 CSS 从
   * `data-label` 取。标签与上面 `toolsTable` 里的表头同源（都取自 kToolColumns），
   * 改了表头不改进这里，窄屏会显示上一版列名。
   */
  const row = h(
    'tr',
    null,
    dataCell('名字', code(item.name)),
    dataCell('来源', declarative ? badge('neutral', '页面新增') : badge('neutral', '内置实现')),
    dataCell('顺序', { node: String(entry?.position ?? state?.order ?? index + 1), class: 'mono' }),
    dataCell('状态', status),
    // 原因单独一列：关掉只是一个词，缺变量要能读到具体变量名
    dataCell('原因', state?.available ? '—' : (state?.reason ?? '—'), 'small'),
    dataCell('操作', h('div', { class: 'row' }, ...actions)),
  );

  const pieces: Child[] = [row];

  /**
   * 配置面板紧跟在被点的那一行下面，而不是弹窗。
   *
   * 弹窗会把清单盖住，用户改完一项想对照「上面那条工具现在是什么状态」时得先关掉；
   * 内联在行下，工具名、状态、原因都还在视野里。
   */
  if (open && context.panel) {
    pieces.push(tablePanelRow(context.panel, kToolColumns.length));
  }

  if (!confirming) return h('tbody', null, ...pieces);

  pieces.push(
    tableNoticeRow(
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
      kToolColumns.length,
    ),
  );

  return h('tbody', null, ...pieces);
}

function toolsTable(
  rows: Array<{ entry?: ToolEntry; state?: ToolState; name: string }>,
  handlers: RowHandlers,
  context: {
    busy: boolean;
    hotReload: boolean;
    confirmName?: string;
    openName?: string;
    /** 给被展开那条工具的面板；其余行看不到它 */
    panel?: HTMLElement;
    hasConfig: (name: string) => boolean;
  },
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
        h('thead', null, h('tr', null, ...kToolColumns.map((column) => h('th', null, column)))),
        ...rows.map((item, index) =>
          toolRow(item, index, rows.length, handlers, {
            ...context,
            hasConfig: context.hasConfig(item.name),
          }),
        ),
      ),
    ),
  );
}

/* ---------- 变量 ---------- */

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
  let busy = false;
  /**
   * 「刷新」进行中。
   *
   * 与 `busy` 分开：`busy` 是「有写操作在飞」（表单与行内按钮都要禁用），刷新是
   * 原地重读，不该把整页锁住——用户看得见加载态即可，仍可以点开别的行。
   */
  let refreshing = false;
  let advancedOpen = false;
  /** 正在编辑的工具名；空串表示「新增」；`undefined` 表示表单关着 */
  let editing: { name?: string } | undefined;
  /** 已点过一次「删除」、等待确认的工具名 */
  let confirmName: string | undefined;
  /** 最近一次写操作失败的原因；成功后清空 */
  let actionError: string | undefined;
  /** 表单自己的失败原因（服务端原话），只显示在表单里 */
  let formError: string | undefined;
  /** 工具变量：按工具分组进各自面板，残留的单独一张卡 */
  let envState:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'data'; data: ToolEnvResponse } = { kind: 'loading' };
  /**
   * 设置字段清单：面板按 `tools` 归属从它里面筛。
   *
   * 与 `/tools`、`/settings/tool-env` 分开取，但**三份数据一起决定**面板的样子：
   * 字段有没有、变量填没填、工具开关是开是关。任一份没回来就画不出完整面板，
   * 所以面板只在全部到齐后出现。
   */
  let settingsState:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'data'; data: SettingsResponse } = { kind: 'loading' };
  /** 当前展开配置的是哪一条工具 */
  let openTool: string | undefined;
  /**
   * 是否已经做过「首次自动展开」。
   *
   * 只做一次：之后用户收起面板是他自己的选择，每次重画都再展开会让人没法收起。
   */
  let autoOpened = false;
  /** 面板里保存单项的结果：就地显示，不影响上面「工具清单」的动作错误区 */
  let panelError: string | undefined;

  const slots = {
    head: h('div'),
    manifest: h('div'),
    form: h('div'),
    advanced: h('div'),
    table: h('div'),
    env: h('div'),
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
          h(
            'p',
            { class: 'page-head__desc' },
            '逐条管理工具、填写变量；每条工具的调用记录在它自己的抽屉里',
          ),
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
          refreshButton({ busy: refreshing, onclick: () => void refresh() }),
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

    /**
     * 面板数据：字段清单与变量表都到位才筛得出「这条工具有什么可配」。
     *
     * 变量按 `vars[].tools` 分到各条工具；工具关掉时面板仍可打开——用户常常是
     * 「因为缺 Key 才不可用」，而关掉与缺依赖是两件事，都要能在这里看清。
     */
    const settings = settingsState.kind === 'data' ? settingsState.data : undefined;
    const vars = envState.kind === 'data' ? (envState.data.vars ?? []) : ([] as ToolEnvVar[]);
    const { byTool, residual } = groupVariablesByTool(vars);
    const panelData = (name: string) => toolOwnsConfig(name, settings, byTool);
    const hasConfig = (name: string) => {
      const owned = panelData(name);
      return owned.fields.length > 0 || owned.variables.length > 0;
    };

    /**
     * 首次加载时自动展开「不可用且原因看起来是缺配置」的那一条。
     *
     * 用户带着「search_places 为什么不能用」的问题进来，答案在面板里；让他再点一次
     * 「配置」才看得到，等于把答案又藏了一层。只自动展开一条，且只在用户还没手动
     * 展开/收起过时做一次（`autoOpened` 保证不反复抢焦点）。
     */
    const dataReady = settingsState.kind === 'data' && envState.kind === 'data';
    if (dataReady && !autoOpened && openTool === undefined) {
      const broken = rows.find(
        (row) =>
          row.state?.available === false &&
          !isDisabledReason(row.state?.reason) &&
          hasConfig(row.name),
      );
      if (broken) openTool = broken.name;
      // 只有「都到齐了」才算做过一次：首帧时变量/字段还在路上，这里的判定必然为空，
      // 那时就写下 `autoOpened` 会让自动展开永远不发生
      autoOpened = true;
    }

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
          onTry: (name) => {
            // 参数定义来自清单里的 `params`（工具 describe() 的原样）。拿不到声明时
            // 抽屉会说明只能发空参数，而不是把它当成「不需要参数」。
            const target = rows.find((item) => item.name === name);
            openToolTryDrawer({
              name,
              params: target?.state?.params,
              onUnauthorized: options.onUnauthorized,
            });
          },
          onCalls: (name) => {
            // 「记录」打开右侧抽屉，筛到这一条；清单留在原位，关掉就回来
            openToolRecordsDrawer({
              tool: name,
              toolNames: rows.map((item) => item.name),
              onUnauthorized: options.onUnauthorized,
            });
          },
          onConfig: (name) => {
            openTool = name;
            panelError = undefined;
            paint();
          },
        },
        {
          busy,
          hotReload,
          confirmName,
          openName: openTool,
          hasConfig,
          /**
           * 面板本身在这里现画：它依赖 `rows`（开关状态）与 `settings`（字段），
           * 两者都只在这一层拿得到。把 `toolPanel` 做成纯函数后，测试仍然可以
           * 单独构造数据验证它的渲染。
           */
          panel:
            openTool && data
              ? (() => {
                  const row = rows.find((item) => item.name === openTool);
                  const owned = panelData(openTool);
                  if (settingsState.kind === 'error') {
                    return notice(
                      'warn',
                      h('div', { class: 'small' }, `配置清单读取失败：${settingsState.message}`),
                    );
                  }
                  if (settingsState.kind === 'loading') return loading('正在读取配置项…');
                  return h(
                    'div',
                    { class: 'stack' },
                    panelError ? notice('bad', h('div', { class: 'small' }, panelError)) : null,
                    toolPanel({
                      name: openTool,
                      kind: row?.entry?.kind ?? row?.state?.source,
                      fields: owned.fields,
                      variables: owned.variables,
                      disabled: row?.entry?.disabled === true,
                      disabledReason: row?.state?.reason,
                      busy,
                      onSaveField: (field, value) => void savePanelField(field.path, value),
                      onSaveVar: (name, value) => void saveEnv({ set: { [name]: value } }),
                      onClearVar: (name) => void saveEnv({ unset: [name] }),
                      onClose: () => {
                        openTool = undefined;
                        panelError = undefined;
                        paint();
                      },
                    }),
                  );
                })()
              : undefined,
        },
      ),
    );

    /**
     * 变量区：原来那张「工具变量」大卡退场，改为「未挂到工具的变量」单列。
     *
     * 每条工具自己的变量已经进了它的面板；这里只留清单里没有任何工具引用的残留值。
     * 不静默隐藏——残留值仍是密钥，用户以为删工具时顺手清了，其实还在库里。
     */
    const envUnavailable =
      envState.kind === 'data' && envState.data.available === false
        ? notice(
            'warn',
            h(
              'div',
              { class: 'small' },
              '变量存储不可用（目录不可写），这一页保存不了取值；请改用环境变量。',
            ),
          )
        : null;
    const residualCard =
      envState.kind === 'data'
        ? residualVariablesCard(
            residual,
            {
              onSave: (name, value) => void saveEnv({ set: { [name]: value } }),
              onClear: (name) => void saveEnv({ unset: [name] }),
            },
            busy,
          )
        : null;
    render(
      slots.env,
      envState.kind === 'error'
        ? card({ title: '工具变量' }, empty('读取变量失败。', h('div', null, envState.message)))
        : envState.kind === 'loading'
          ? card({ title: '工具变量' }, loading('正在读取变量…'))
          : residualCard || envUnavailable
            ? card(
                {
                  title: '未挂到工具的变量',
                  desc: '清单里没有工具引用这些变量，但取值仍在库里；确认不用后可以清除',
                },
                envUnavailable,
                residualCard,
              )
            : null,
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

  /**
   * 面板里保存一项设置。
   *
   * 走 `POST /settings`，与设置页同一条路径：生效时机、环境变量固定、鉴权门都只有
   * 一处实现。响应里的新字段清单直接替换本地那份，面板随之按新值重画——不自己拼
   * 「保存后应该是什么样」，来源会从 default 变 store，猜一次就会差一拍。
   */
  const savePanelField = async (path: string, value: unknown) => {
    busy = true;
    panelError = undefined;
    paint();
    try {
      /**
       * `revision` 必须原样带回。
       *
       * 服务端把「带没带版本」当成一致性判断：不带（`undefined`）就永远不等于库里的
       * 版本，于是**每一次面板保存都被判成并发冲突**——项其实已经写进去了，响应却是
       * 409。实测到的症状正是「Key 显示已保存、工具仍报缺 Key」，而刷新后才恢复正常。
       * 设置页一直带这个字段，这里是漏了。
       */
      const revision =
        settingsState.kind === 'data' ? settingsState.data.config.revision : undefined;
      const response = await saveSettings({
        set: { [path]: value },
        revision,
      });
      settingsState = { kind: 'data', data: response };
      // 该路径写了但没成：把服务端原话就地显示，而不是静默重画成原值
      const failed = response.results.find((item) => item.path === path && !item.ok);
      if (failed) {
        // 服务端原话里已经有字段名；再拼一遍路径会读成两句重复的话
        panelError = failed.error ?? '这一项没有保存成功';
      } else {
        /**
         * 保存成功必须重拉 `/tools`：这一行的「可用 / 缺少依赖」是服务端按**生效配置**
         * 现算的，`POST /settings` 的响应里没有它。不重拉的话，用户填完 Key 面板显示
         * 已配置、上面那一行却还写着「缺少依赖」——正是本变更要消灭的分裂。
         */
        try {
          data = { ...data, ...(await fetchTools()) };
        } catch {
          // 拉不回来就保留原有状态：这一项已经存进去了，下次刷新也会恢复
        }
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      // 并发冲突：重拉一次清单让面板回到库里的实况，而不是让用户对着旧值再猜
      if (error instanceof ApiError && error.status === 409) {
        panelError = describeFailure(error);
        void loadSettings();
        return;
      }
      panelError = describeFailure(error);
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

  /**
   * 读设置字段清单。
   *
   * 失败不挡住整页：工具清单、变量、记录都能独立工作，只是面板画不出来。
   * 把失败原因记进 `settingsState`，面板区显示它而不是空白。
   */
  const loadSettings = async () => {
    settingsState = { kind: 'loading' };
    try {
      settingsState = { kind: 'data', data: await fetchSettings() };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      settingsState = { kind: 'error', message: describeFailure(error) };
    }
    paint();
  };

  /** 刷新：置加载态 → 重读整表 → 无论成败都复位 */
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    paintHead();
    try {
      await boot();
    } finally {
      refreshing = false;
      paintHead();
    }
  };

  const boot = async () => {
    render(slots.manifest, loading('正在读取工具清单…'));
    render(slots.form, null);
    render(slots.advanced, null);
    render(slots.table, loading());
    render(slots.env, loading('正在读取变量…'));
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
          empty('读取工具清单失败。', h('div', null, describeFailure(error))),
        ),
      );
      render(slots.table, null);
      render(slots.env, null);
      return;
    }

    paint();
    await Promise.all([loadEnv(), loadSettings()]);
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
      slots.env,
      /**
       * 底部一行指引：调用记录不再常驻在页面上，但「去哪看」必须留一句话。
       * 具体某条给的入口是行内「记录」，这里回答的是「全部工具」那个入口在哪。
       */
      h(
        'p',
        { class: 'small muted' },
        '看某条工具平时被调用过没有，点它那一行的「记录」；试调用不写进记录。',
      ),
    ),
  );

  await boot();
}
