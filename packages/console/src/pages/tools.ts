/**
 * 工具页。
 *
 * 这一页要回答三个问题，缺一个就会退化成「一个表格」：
 *
 * 1. **这份清单从哪来、能不能改**——运行期文件可改、`TOOLS_FILE` 挂进来的只读。
 *    用户点了保存才发现不能改，比一开始就说清楚糟得多。
 * 2. **某个工具为什么没生效**——「清单里关掉了」和「开着但缺凭据」是两种处境，
 *    修法完全不同（去改清单 / 去补环境变量），所以用两套文案、两种色调，绝不合并
 *    成一句「不可用」。
 * 3. **它到底被调用过没有**——记录区必须能把「没有记录」与「记录功能关着」分开，
 *    否则关掉记录之后那一页看起来就像「工具从没被用过」。
 *
 * 所有写操作都走服务端同一套校验（先编译校验 → 再写文件 → 再生效），所以失败时
 * 服务端给的原因就是可以直接照改的下一步；页面只负责**回滚到提交前状态**，
 * 不留半改状态。
 */

import {
  ApiError,
  type ToolCallItem,
  type ToolState,
  type ToolsResponse,
  UnauthorizedError,
  fetchToolCalls,
  fetchTools,
  resetTools,
  saveTools,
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

/** 清单状态卡：来源、路径、能否热更新、改过几次、最近一次为什么失败 */
function manifestCard(
  tools: ToolsResponse,
  actions: { onReset: () => void; onEdit: () => void; busy: boolean },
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
  // 合成一句「最近一次改动未被采纳」会让前者看起来像刚改坏了一次，
  // 而真正的问题是「我上次改的其实一直没生效」。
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
            '文件里那份改动因此从未生效过。修好并在「编辑 YAML」里保存一次，或点「重置为内置清单」以文件为准。',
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
            onclick: actions.onEdit,
          },
          '编辑 YAML',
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

/** 一行工具：名字、来源徽章、顺序、状态、原因 */
function toolRow(
  tool: ToolState,
  index: number,
  total: number,
  handlers: { onToggle: (tool: ToolState) => void; onMove: (tool: ToolState, to: number) => void },
  busy: boolean,
  hotReload: boolean,
): HTMLElement {
  const disabled = !tool.available && isDisabledReason(tool.reason);

  const status = tool.available
    ? stateDot('ok', '可用')
    : disabled
      ? stateDot('idle', '已在清单中关闭')
      : stateDot('warn', '缺少依赖');

  return h(
    'tr',
    null,
    h('td', null, code(tool.name)),
    h(
      'td',
      null,
      tool.source === 'declarative' ? badge('neutral', '声明式') : badge('neutral', '内置'),
    ),
    h('td', { class: 'mono' }, String(tool.order)),
    h('td', null, status),
    // 原因单独一列：关掉只是一个词，缺依赖要能读到具体变量名
    h('td', { class: 'small' }, tool.reason ?? '—'),
    h(
      'td',
      null,
      h(
        'div',
        { class: 'row' },
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            disabled: busy || !hotReload,
            onclick: () => handlers.onToggle(tool),
          },
          tool.available ? '关闭' : '启用',
        ),
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            disabled: busy || !hotReload || index === 0,
            onclick: () => handlers.onMove(tool, tool.order - 1),
          },
          '上移',
        ),
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            disabled: busy || !hotReload || index === total - 1,
            onclick: () => handlers.onMove(tool, tool.order + 1),
          },
          '下移',
        ),
      ),
    ),
  );
}

/** 工具表 */
function toolsTable(
  tools: ToolState[],
  handlers: { onToggle: (tool: ToolState) => void; onMove: (tool: ToolState, to: number) => void },
  busy: boolean,
  hotReload: boolean,
): HTMLElement {
  if (tools.length === 0) {
    return card(
      { title: '工具清单' },
      empty(
        '清单里没有任何工具。',
        h(
          'div',
          null,
          '写成了 tools: [] 就等于「全部关掉」。要用工具，请在「编辑 YAML」里加回名字，或点「重置为内置清单」。',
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
        h(
          'tbody',
          null,
          ...tools.map((tool, index) =>
            toolRow(tool, index, tools.length, handlers, busy, hotReload),
          ),
        ),
      ),
    ),
  );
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
    body = empty('还没有调用记录。', h('div', null, '下一次工具被调用后，这里会出现一条记录。'));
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
          ? `最近 ${state.calls.length} 条 / 共 ${state.total} 条（只存摘要，不存入参与正文）`
          : '只存摘要，不存入参与正文',
      actions: head,
    },
    body,
  );
}

/** 「编辑 YAML」抽屉：整份替换语义必须写在最上面 */
function editorDrawer(options: {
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
        h('div', null, '保存会整份替换当前清单。'),
        h(
          'div',
          { class: 'small' },
          '被删掉的条目立刻不可用；重名、缺字段、凭据写成字面量等问题会在保存时被拒绝，文件不会变。',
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
  let editorOpen = false;
  let callsState:
    | { kind: 'loading' }
    | { kind: 'disabled'; reason?: string }
    | { kind: 'error'; message: string }
    | { kind: 'list'; calls: ToolCallItem[]; total: number; tool?: string } = {
    kind: 'loading',
  };
  /** 最近一次操作失败的原因；成功后清空 */
  let actionError: string | undefined;

  const slots = {
    manifest: h('div'),
    table: h('div'),
    editor: h('div'),
    calls: h('div'),
  };

  const paint = () => {
    if (!data) return;

    const tools = data.tools ?? [];
    render(
      slots.manifest,
      manifestCard(data, {
        busy,
        onReset: () => void mutate(() => resetTools()),
        onEdit: () => {
          editorOpen = !editorOpen;
          paint();
        },
      }),
    );

    render(
      slots.table,
      toolsTable(
        tools,
        {
          onToggle: (tool) =>
            void mutate(() =>
              saveTools({
                ops: [{ op: tool.available ? 'disable' : 'enable', name: tool.name }],
                reason: 'console',
              }),
            ),
          onMove: (tool, to) =>
            void mutate(() =>
              saveTools({ ops: [{ op: 'move', name: tool.name, to }], reason: 'console' }),
            ),
        },
        busy,
        data.hotReload === true,
      ),
    );

    render(
      slots.editor,
      editorOpen && data.hotReload
        ? editorDrawer({
            content: data.content ?? '',
            onClose: () => {
              editorOpen = false;
              paint();
            },
            onSave: async (content) => {
              await mutate(() => saveTools({ content, reason: 'console' }));
              editorOpen = false;
              paint();
            },
          })
        : null,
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
        tools.map((tool) => tool.name),
      ),
    );
  };

  /** 执行一次写操作：成功后刷新，失败只显示原因并保持原状态 */
  const mutate = async (action: () => Promise<ToolsResponse>) => {
    busy = true;
    actionError = undefined;
    paint();
    try {
      data = await action();
      if (data.tools) {
        // 写操作返回的响应已经带最新状态，但顺序/重载次数仍以 GET 为准
        data = { ...data, ...(await fetchTools()) };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      actionError = describeFailure(error);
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

  const loadCalls = async () => {
    callsState = { kind: 'loading' };
    paint();
    try {
      const page = await fetchToolCalls({ tool: filterTool || undefined, limit: kCallPageSize });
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

  const refresh = () => void boot();

  const boot = async () => {
    render(slots.manifest, loading('正在读取工具清单…'));
    render(slots.table, loading());
    render(slots.calls, loading('正在读取调用记录…'));

    try {
      data = await fetchTools();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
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
      render(slots.calls, null);
      return;
    }

    paint();
    await loadCalls();
  };

  render(
    container,
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'page-head' },
        h(
          'div',
          null,
          h('h1', { class: 'page-head__title' }, '工具'),
          h('p', { class: 'page-head__desc' }, '清单、启停与排序，以及每一次工具调用的记录'),
        ),
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn btn--outline', type: 'button', onclick: refresh }, '刷新'),
        ),
      ),
      actionError ? notice('bad', h('div', { class: 'small' }, actionError)) : null,
      slots.manifest,
      slots.editor,
      slots.table,
      slots.calls,
    ),
  );

  await boot();
}
