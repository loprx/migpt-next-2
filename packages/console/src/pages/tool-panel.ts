/**
 * 工具页的「展开面板」：一条工具的开关、凭据、变量放在同一个地方。
 *
 * # 为什么要有这个面板
 *
 * 配置原本散在设置页「联网与外部服务」组：高德 Key 在那里，而「search_places 为什么
 * 不可用」的答案在工具页。同一份配置有两个名字、两个位置，用户看到「缺少环境变量
 * AMAP_API_KEY」时不知道该去哪——这正是本变更要消灭的那种分裂。
 *
 * 面板把「这条工具需要什么」直接挂在它下面：需要的 Key、开关、被它引用的变量。
 *
 * # 为什么复用设置页的字段
 *
 * 字段清单由服务端下发（`SettingField`），写入走 `POST /settings`。这里**不新开
 * 接口、不另写一份控件映射**：生效时机、环境变量固定、鉴权门这些判断只有一处实现。
 * 代价是工具页要多读一次 `/settings`，但换来的是「工具页填的高德 Key」与「设置页填的」
 * 完全同一条路径，不会出现一边能存一边不能。
 *
 * # 共用字段
 *
 * 高德 Key 属于三条工具。面板在 `tools.length > 1` 时写明「与 X、Y 共用同一个值」——
 * 否则用户在 `search_weather` 里改了半径，会以为只影响天气。
 */

import type { SettingType, SettingsField, SettingsResponse, ToolEnvVar } from '../api.js';
import { type Child, h } from '../dom.js';
import { secretInput } from '../secret-input.js';
import { badge, code, notice, stateDot } from '../ui.js';

/** 三档生效时机的人话（与设置页同一份口径，改一处要两处一起改） */
const kLevelText: Record<SettingsField['level'], string> = {
  instant: '立即生效',
  'instant-interrupts': '立即生效，但会中断',
  restart: '需重启',
};

/** 一条字段当前应显示的值（密钥类没有值，只有掩码） */
function currentText(field: SettingsField): string {
  if (field.type === 'secret' || field.type === 'credential') {
    if (!field.configured) return '未配置';
    return field.masked ? `已配置（${field.masked}）` : '已配置';
  }
  const value = field.value;
  if (value === null || value === undefined) return '未设置';
  if (typeof value === 'boolean') return value ? '开' : '关';
  if (Array.isArray(value)) return value.length > 0 ? value.join('、') : '（空）';
  return String(value);
}

/**
 * 按字段类型造控件。
 *
 * 与设置页的 `buildControl` 是同一套规则，但没有草稿与「部分失败标红」那套机制：
 * 工具栏里的面板是一次一项的即时编辑，改完立刻提交，不需要页签级的草稿。
 * `secret` 类：服务端在设了登录凭据时回明文，输入框预填出来可核对；没设时只给
 * 掩码、输入框留空，空输入只表示「不改」。预填值本身不算改动。
 */
function control(field: SettingsField): { el: HTMLElement; read: () => unknown } {
  const disabled = !field.editableNow;

  if (field.type === 'secret' || field.type === 'credential') {
    // 与设置页同一个「小眼睛」控件：面板里也要能核对刚填的 Key 有没有打错一位。
    // 服务端在设了登录凭据时会回明文，这里预填出来；没设时 `value` 是 null，
    // 自然退回「已配置、留空表示不改」的占位。
    const built = secretInput({
      placeholder: field.configured
        ? `已配置${field.masked ? `（${field.masked}）` : ''}，留空表示不改`
        : '未配置，填入新值后保存',
      disabled,
      value: typeof field.value === 'string' ? field.value : '',
    });
    const original = typeof field.value === 'string' ? field.value : '';
    return {
      el: built.el,
      // 预填值不算改动：没动这一项时点保存，不该把同一个值再写一遍
      read: () => {
        const next = built.input.value.trim();
        if (!next || next === original) return undefined;
        return next;
      },
    };
  }

  if (field.type === 'boolean') {
    const el = h('input', {
      type: 'checkbox',
      checked: field.value === true,
      disabled,
    }) as HTMLInputElement;
    return { el, read: () => el.checked === true };
  }

  if (field.type === 'enum') {
    const el = h(
      'select',
      { class: 'input', disabled },
      ...(field.options ?? []).map((option) =>
        h(
          'option',
          { value: option, selected: option === field.value },
          field.optionLabels?.[option] ?? option,
        ),
      ),
    ) as HTMLSelectElement;
    return { el, read: () => el.value };
  }

  if (field.type === 'number') {
    const el = h('input', {
      class: 'input',
      type: 'number',
      inputmode: 'numeric',
      disabled,
      min: field.min !== undefined ? String(field.min) : null,
      max: field.max !== undefined ? String(field.max) : null,
    }) as HTMLInputElement;
    el.value = field.value === null || field.value === undefined ? '' : String(field.value);
    return {
      el,
      // 空或非数字不提交：发一个 NaN 只会换回「应为数字」，而用户往往是还没填
      read: () => {
        const text = el.value.trim();
        if (!text) return undefined;
        const parsed = Number(text);
        return Number.isFinite(parsed) ? parsed : undefined;
      },
    };
  }

  if (field.type === 'stringArray') {
    const el = h('input', {
      class: 'input',
      placeholder: field.desc ?? '用逗号分隔',
      disabled,
    }) as HTMLInputElement;
    el.value = Array.isArray(field.value) ? field.value.join(',') : '';
    return {
      el,
      read: () =>
        el.value
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
    };
  }

  if (field.type === 'text') {
    const el = h('textarea', {
      class: 'textarea',
      rows: '3',
      spellcheck: 'false',
      disabled,
    }) as HTMLTextAreaElement;
    el.value = typeof field.value === 'string' ? field.value : '';
    return { el, read: () => el.value };
  }

  const el = h('input', { class: 'input', disabled }) as HTMLInputElement;
  el.value = typeof field.value === 'string' ? field.value : '';
  return { el, read: () => el.value };
}

/** 布尔项用勾选框 + 标签；其余给「标签在上、控件在下」的竖排 */
function fieldBlock(field: SettingsField, onCommit: (value: unknown) => void): HTMLElement {
  const built = control(field);

  const head = h(
    'div',
    { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
    h('span', { class: 'field__label' }, field.label),
    badge(
      field.level === 'instant' ? 'ok' : field.level === 'restart' ? 'neutral' : 'warn',
      kLevelText[field.level],
    ),
    field.fromEnv ? stateDot('warn', field.env ? `环境变量 ${field.env}` : '环境变量') : null,
    // 当前值放在标签旁：密钥只显示配没配，其余显示生效值，省一次「打开才知道现在是什么」
    h('span', { class: 'small muted' }, currentText(field)),
  );

  const children: Child[] = [head];
  // 解释性文字与设置页同一位置：控件上方、`.field__hint` 字号。它们是「看控件之前
  // 该知道的前提」，排在控件下方会读成操作之后的结论。
  if (field.desc) children.push(h('div', { class: 'field__hint' }, field.desc));
  if (!field.editableNow) {
    children.push(
      h(
        'div',
        { class: 'field__hint' },
        field.lockedReason ?? field.reason ?? '这一项当前不可修改。',
      ),
    );
  }

  if (field.editableNow) {
    children.push(
      h(
        'div',
        { class: 'row', style: 'gap:8px;align-items:center' },
        built.el,
        field.unit ? h('span', { class: 'small muted' }, field.unit) : null,
        h(
          'button',
          {
            class: 'btn btn--outline btn--sm',
            type: 'button',
            onclick: () => {
              const value = built.read();
              if (value === undefined) return;
              onCommit(value);
            },
          },
          '保存',
        ),
      ),
    );
  }

  if (field.needsChannelRestart) {
    children.push(
      h('div', { class: 'small' }, '保存后要点「启动通道」（概览页）才会用新凭据重新登录。'),
    );
  }

  return h('div', { class: 'field' }, ...children);
}

/** 一条工具变量：与清单里的 `${NAME}` 引用对应，取值落工具变量表 */
function variableBlock(
  variable: ToolEnvVar,
  handlers: { onSave: (name: string, value: string) => void; onClear: (name: string) => void },
  busy: boolean,
): HTMLElement {
  // 变量取值同样是密钥：给同一枚「小眼睛」，否则填完没法核对有没有打错。
  // 设了登录凭据时服务端回明文，预填成本次编辑的起点；没设时 `value` 为 null。
  const original = typeof variable.value === 'string' ? variable.value : '';
  const built = secretInput({
    placeholder: variable.configured
      ? `已配置${variable.masked ? `（${variable.masked}）` : ''}，留空表示不改`
      : '未配置，填入取值后保存',
    disabled: variable.source === 'env',
    value: original,
  });
  const input = built.input;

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
    ),
    built.el,
    variable.source === 'env'
      ? h(
          'div',
          { class: 'small muted' },
          `${variable.name} 已由环境变量提供，环境变量优先。要改它请改部署里的环境变量。`,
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
            const next = input.value.trim();
            // 空输入不提交；预填值没改也不提交（同一个值再写一遍只会多一次无意义的调用记录）
            if (!next || next === original) return;
            handlers.onSave(variable.name, next);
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

/** 面板的一句话头：这条工具是内置还是页面新增 */
function describeKind(kind: 'builtin' | 'declarative' | undefined): string {
  return kind === 'declarative' ? '页面新增的声明式工具' : '内置工具';
}

export interface ToolPanelOptions {
  name: string;
  kind: 'builtin' | 'declarative' | undefined;
  /** 归属这条工具的设置字段（服务端按下发的 `tools` 筛选后交进来） */
  fields: SettingsField[];
  /** 这条工具引用的变量（`envRefsByTool` 的产物） */
  variables: ToolEnvVar[];
  /** 同一条工具是否被清单关闭；关闭时面板顶部说清「恢复去上面」 */
  disabled?: boolean;
  disabledReason?: string;
  busy: boolean;
  /** 保存一项设置：走 `POST /settings`，与设置页同一条路径 */
  onSaveField: (field: SettingsField, value: unknown) => void;
  onSaveVar: (name: string, value: string) => void;
  onClearVar: (name: string) => void;
  /** 收起面板 */
  onClose: () => void;
}

/**
 * 一条工具的配置面板。
 *
 * 依赖都是「已经取好的数据」：字段清单与变量表由页面在 `paint()` 时传入，这样面板
 * 本身是纯函数，测试可以直接构造一份数据断言渲染结果，不必模拟两次请求。
 */
export function toolPanel(options: ToolPanelOptions): HTMLElement {
  const { name, fields, variables } = options;
  const shared = (field: SettingsField) => (field.tools ?? []).filter((tool) => tool !== name);

  const children: Child[] = [
    h(
      'div',
      { class: 'row', style: 'gap:10px;align-items:center;flex-wrap:wrap' },
      h('strong', null, `${name} 的配置`),
      badge('neutral', describeKind(options.kind)),
      h(
        'button',
        {
          class: 'btn btn--ghost btn--sm',
          type: 'button',
          onclick: options.onClose,
        },
        '收起',
      ),
    ),
  ];

  if (options.disabled) {
    children.push(
      notice(
        'info',
        h(
          'div',
          { class: 'small' },
          `这条工具在清单里是关闭状态${options.disabledReason ? `（${options.disabledReason}）` : ''}。下面能改配置，但要恢复可用请到上面那一行点「启用」。`,
        ),
      ),
    );
  }

  if (fields.length === 0 && variables.length === 0) {
    children.push(
      h('div', { class: 'small muted' }, '这条工具不需要额外配置：没有可填的开关、凭据或变量。'),
    );
    return h('div', { class: 'stack' }, ...children);
  }

  if (fields.length > 0) {
    children.push(
      h(
        'div',
        { class: 'stack' },
        ...fields.map((field) => {
          const others = shared(field);
          return h(
            'div',
            { class: 'stack' },
            fieldBlock(field, (value) => options.onSaveField(field, value)),
            others.length > 0
              ? h(
                  'div',
                  { class: 'small muted' },
                  `与 ${others.join('、')} 共用同一个值，在其中任一处修改即可。`,
                )
              : null,
          );
        }),
      ),
    );
  }

  if (variables.length > 0) {
    children.push(
      h(
        'div',
        { class: 'stack' },
        h('div', { class: 'small muted' }, '这条工具引用的变量（取值单独存放，不写进清单）：'),
        // 局限写在面板里而不是藏进文档：填了变量、工具仍「缺变量」时，这是唯一线索
        notice(
          'info',
          h(
            'div',
            { class: 'small' },
            '变量只能用于请求头（request.headers 里的 ${NAME}），不能拼进地址或请求体。',
          ),
        ),
        ...variables.map((variable) =>
          variableBlock(
            variable,
            { onSave: options.onSaveVar, onClear: options.onClearVar },
            options.busy,
          ),
        ),
      ),
    );
  }

  return h('div', { class: 'stack' }, ...children);
}

/**
 * 未挂到任何工具的变量卡。
 *
 * 删掉工具后它引用过的变量会留在这里：值仍是密钥，静默隐藏等于「以为清了其实没清」，
 * 所以单列一张卡并保留「清除」入口。
 */
export function residualVariablesCard(
  variables: ToolEnvVar[],
  handlers: { onSave: (name: string, value: string) => void; onClear: (name: string) => void },
  busy: boolean,
): HTMLElement | null {
  if (variables.length === 0) return null;
  return h(
    'div',
    { class: 'stack' },
    h(
      'div',
      { class: 'small muted' },
      '未挂到工具的变量（当前清单里没有工具引用它们，但取值仍在库里）：',
    ),
    ...variables.map((variable) => variableBlock(variable, handlers, busy)),
  );
}

/** 把变量按工具名分组：`vars[].tools` 里有谁就进谁的面板 */
export function groupVariablesByTool(vars: ToolEnvVar[]): {
  byTool: Map<string, ToolEnvVar[]>;
  residual: ToolEnvVar[];
} {
  const byTool = new Map<string, ToolEnvVar[]>();
  const residual: ToolEnvVar[] = [];
  for (const variable of vars) {
    if (variable.tools.length === 0) {
      residual.push(variable);
      continue;
    }
    for (const tool of variable.tools) {
      const list = byTool.get(tool) ?? [];
      list.push(variable);
      byTool.set(tool, list);
    }
  }
  return { byTool, residual };
}

/** 一条工具是否需要面板：有归属字段 / 有引用变量 / 可写（有字段就能改） */
export function toolOwnsConfig(
  name: string,
  settings: SettingsResponse | undefined,
  byTool: Map<string, ToolEnvVar[]>,
): { fields: SettingsField[]; variables: ToolEnvVar[] } {
  const fields = (settings?.fields ?? []).filter((field) => (field.tools ?? []).includes(name));
  return { fields, variables: byTool.get(name) ?? [] };
}

/** 设置项类型的中文名：错误信息里用它，用户不必知道 `secret` 是什么 */
export function typeName(type: SettingType): string {
  const map: Record<SettingType, string> = {
    boolean: '开关',
    number: '数字',
    string: '文本',
    text: '多行文本',
    enum: '单选',
    stringArray: '列表',
    wordlist: '词表',
    secret: '密钥',
    credential: '账号',
  };
  return map[type];
}
