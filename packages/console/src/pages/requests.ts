/**
 * 请求记录页。
 *
 * # 这一页要回答什么
 *
 * 「刚才那一声到底发生了什么」——一次提问经过收下、规则判定、工具调用、模型作答、
 * 播报几段，哪一段慢了、哪一段失败、用了哪个工具。所以页面分成三块：列表（哪一次）、
 * 详情（那一次走了哪几步）、工具调用记录（细到每次调用）。
 *
 * # 四块「没有」必须分开说
 *
 * 1. **采集关着**（`REQUESTS_RECORDS_ENABLED=0`）：这一层根本没有数据，要去改配置；
 * 2. **存储打不开**：采集开着但库读不出来，要去查目录权限；
 * 3. **该筛选条件下没有记录**：记录是有的，只是不满足当前条件；
 * 4. **真的还没有任何请求**：说过话才会有。
 * 压成一句「暂无记录」，用户只会照着错的那条去办。
 *
 * # 「已清理」不是「不存在」
 *
 * 两种找不到在服务端是不同状态码（410 / 404）：前者记录被保留上限挤掉了，后者标识
 * 本来就不对。用户点开一条刚看过的记录时撞上前者，页面必须说「已被清理」，同时把
 * 列表里已有的摘要（时间、结局、耗时、工具）继续显示出来——摘要还在，不该丢一个空页。
 *
 * # 三区独立失败
 *
 * 列表、详情、工具调用各发各的请求、各报各的错（spec 明确要求）：详情挂了不能让列表
 * 跟着消失，因为用户下一步往往就是「换一条看」。
 */

import {
  ApiError,
  type RequestDetailResponse,
  type RequestListResponse,
  type RequestOutcome,
  type RequestRow,
  type RequestStep,
  type ToolCallItem,
  type ToolCallsResponse,
  UnauthorizedError,
  fetchRequest,
  fetchRequests,
  fetchToolCalls,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatClock, formatDuration } from '../format.js';
import { badge, card, code, empty, kv, loading, notice, stateDot } from '../ui.js';

/** 单页条数：与服务端默认值一致，翻页偏移按服务端**实际回报**的 limit 计算 */
const kPageSize = 30;

/** 工具调用视图一页取多少条：够看清最近的调用，又不至于把表格刷得很长 */
const kCallPageSize = 50;

/**
 * 环节的中文名。
 *
 * 键进了库（`receive` / `rule` / `tool` / `model` / `speak`），所以显示名只能在这一侧
 * 映射：改文案不必动数据，改了键则会破坏已有记录。
 */
const kStepLabels: Record<string, string> = {
  receive: '收到请求',
  rule: '规则判定',
  tool: '工具调用',
  model: '模型作答',
  speak: '播报',
};

/**
 * 详情里固定按这个顺序展示。
 *
 * 顺序写死而不是按记录里的顺序：一次请求实际只走了其中几段，按固定顺序排才能让
 * 「这次没走联网搜索」表现为「那一格空着」，而不是整行消失得无声无息。
 */
const kStepOrder = ['receive', 'rule', 'tool', 'model', 'speak'];

/** 结局的中文名与色调；`interrupted` 既不是成功也不是报错，单独一档 */
function outcomeOf(outcome: RequestOutcome): { text: string; tone: 'ok' | 'bad' | 'warn' } {
  if (outcome === 'ok') return { text: '成功', tone: 'ok' };
  if (outcome === 'interrupted') return { text: '被中断', tone: 'warn' };
  return { text: '失败', tone: 'bad' };
}

/** 把异常翻译成下一步，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) {
    return `服务返回 ${error.status}：${error.message}`;
  }
  return (error as Error)?.message ?? '未知错误';
}

/** 毫秒时间戳 → 本地时分秒；记录只看最近，日期没意义 */
function formatStamp(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return formatClock(ms);
}

/** 工具列：没有调用时必须明说，留空会被读成「还没加载出来」 */
function toolsCell(tools: string[] | undefined): Child {
  if (!tools || tools.length === 0) {
    return h('span', { class: 'small muted' }, '未使用工具');
  }
  return h(
    'div',
    { class: 'row', style: 'gap:4px;flex-wrap:wrap' },
    ...tools.map((tool) => code(tool)),
  );
}

/**
 * 列表 / 详情不可用时的说明。
 *
 * `disabled` 的两种来源在服务端用不同的 reason 措辞表达，这里按内容分色而不猜实现：
 * 关掉的走 `info`（是我自己要开的），存储坏了走 `bad`（是要去查的故障）。
 */
function unavailableCard(data: { reason?: string }, title: string): HTMLElement {
  const reason = data.reason ?? '';
  const isOff = /REQUESTS_RECORDS_ENABLED\s*=\s*0/.test(reason);

  return card(
    { title },
    notice(
      isOff ? 'info' : 'bad',
      h(
        'div',
        null,
        h('div', null, isOff ? '请求记录采集已关闭。' : '请求记录存储不可用。'),
        reason ? h('div', { class: 'small' }, reason) : null,
        h(
          'div',
          { class: 'small', style: 'margin-top:6px' },
          isOff
            ? '采集关着就不会写任何链路记录，所以这里没有数据可看。对话、工具与播报完全不受影响。要打开，请把 /data/app.yaml 里的 requests.records.enabled 设为 true（或去掉 REQUESTS_RECORDS_ENABLED=0）后重启。'
            : '记忆目录不可写或运行时缺少 node:sqlite 时会这样。对话本身不受影响；排查目录权限与运行时版本后再重启。',
        ),
      ),
    ),
  );
}

/** 结局筛选：切换即重新查询，并显示当前筛选条件 */
function outcomeFilter(
  current: RequestOutcome | '',
  onChange: (next: RequestOutcome | '') => void,
) {
  const options: Array<{ value: RequestOutcome | ''; label: string }> = [
    { value: '', label: '全部结局' },
    { value: 'ok', label: '只看成功' },
    { value: 'failed', label: '只看失败' },
    { value: 'interrupted', label: '只看被中断' },
  ];

  return h(
    'select',
    {
      class: 'input',
      onchange: (event: Event) =>
        onChange((event.target as HTMLSelectElement).value as RequestOutcome | ''),
    },
    ...options.map((item) =>
      h('option', { value: item.value, selected: current === item.value }, item.label),
    ),
  );
}

/** 列表卡片：倒序、每行给时间/结局/耗时/工具，并带「查看」入口 */
function listCard(
  data: RequestListResponse,
  actions: {
    outcome: RequestOutcome | '';
    onOutcome: (next: RequestOutcome | '') => void;
    onOpen: (row: RequestRow) => void;
  },
): HTMLElement {
  const rows = data.requests ?? [];
  const head = outcomeFilter(actions.outcome, actions.onOutcome);

  if (rows.length === 0) {
    // 只有真的查到了空结果才走到这里：disabled 分支在上层已经拦掉了另两种「没有」
    const filtered = actions.outcome !== '';
    return card(
      { title: '请求记录', actions: head },
      empty(
        filtered ? '该条件下没有记录。' : '还没有产生任何请求。',
        h(
          'div',
          null,
          filtered
            ? '记录是有的，只是没有符合当前筛选条件的那一条。把筛选改成「全部结局」即可看到全部。'
            : '和音箱说过话、或调用过 /api/ask 之后才会产生记录。采集开关关着时也不会产生。',
        ),
      ),
    );
  }

  return card(
    {
      title: '请求记录',
      desc: `${actions.outcome ? '已按结局筛选；' : ''}按时间倒序，点「查看」看这一次的完整链路`,
      actions: head,
      flush: true,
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
            h('th', null, '时间'),
            h('th', null, '结局'),
            h('th', null, '总耗时'),
            h('th', null, '工具'),
            h('th', null, '说明'),
            h('th', null, '操作'),
          ),
        ),
        h(
          'tbody',
          null,
          ...rows.map((row) => {
            const outcome = outcomeOf(row.outcome);
            return h(
              'tr',
              null,
              h('td', { class: 'mono small' }, formatStamp(row.ts)),
              // 结局用文字表达，不靠颜色单独传达（spec 明确要求）
              h('td', null, badge(outcome.tone, outcome.text)),
              h('td', { class: 'small' }, formatDuration(row.durationMs)),
              h('td', { class: 'small' }, toolsCell(row.tools)),
              h(
                'td',
                { class: 'small' },
                row.error ? row.error : h('span', { class: 'muted' }, '—'),
              ),
              h(
                'td',
                null,
                h(
                  'button',
                  {
                    class: 'btn btn--outline btn--sm',
                    type: 'button',
                    onclick: () => actions.onOpen(row),
                  },
                  '查看',
                ),
              ),
            );
          }),
        ),
      ),
    ),
  );
}

/** 翻页条：到末尾要说「已到末尾」，而不是给一个点了没反应的按钮 */
function pager(state: {
  limit: number;
  offset: number;
  total: number;
  busy: boolean;
  onPrev: () => void;
  onNext: () => void;
}): HTMLElement {
  const from = state.total === 0 ? 0 : state.offset + 1;
  const to = Math.min(state.offset + state.limit, state.total);
  const hasPrev = state.offset > 0;
  const hasNext = to < state.total;

  const parts: Child[] = [
    h('span', { class: 'small muted' }, `第 ${from}–${to} 条，共 ${state.total} 条`),
    h('span', { class: 'spacer' }),
    h(
      'button',
      {
        class: 'btn btn--outline btn--sm',
        type: 'button',
        disabled: state.busy || !hasPrev,
        onclick: state.onPrev,
      },
      '上一页',
    ),
  ];

  if (hasNext) {
    parts.push(
      h(
        'button',
        {
          class: 'btn btn--outline btn--sm',
          type: 'button',
          disabled: state.busy,
          onclick: state.onNext,
        },
        '下一页',
      ),
    );
  } else {
    // 到末页必须明说：一个禁用的按钮看起来像「功能坏了」
    parts.push(h('span', { class: 'small muted' }, '已到末尾'));
  }

  return h('div', { class: 'row', style: 'gap:8px' }, ...parts);
}

/** 一段环节：成功的给耗时，失败的给原因 */
function stepItem(step: RequestStep): HTMLElement {
  return h(
    'div',
    { class: 'record' },
    h(
      'div',
      { class: 'record__head' },
      h('span', null, kStepLabels[step.step] ?? step.step),
      step.ok ? badge('ok', '完成') : badge('bad', '这一步失败'),
      h('span', { class: 'small muted' }, formatDuration(step.durationMs)),
    ),
    step.detail ? h('div', { class: 'small' }, step.detail) : null,
  );
}

/**
 * 链路分段：按固定顺序排，没走到的环节**明说未发生**。
 *
 * 这一条来自 spec（「环节缺失如实标注」）：只画发生过的几段时，用户看到列表里少一行，
 * 分不清是「这次没联网搜索」还是「记录丢了一段」。
 */
function stepsBlock(steps: RequestStep[]): HTMLElement {
  const byKey = new Map(steps.map((step) => [step.step, step]));
  const known = new Set(kStepOrder);
  // 服务端将来新增的环节照旧显示在末尾，不因为页面不认识就丢掉
  const extra = steps.filter((step) => !known.has(step.step)).map((step) => step.step);
  const order = [...kStepOrder, ...extra];

  return h(
    'div',
    { class: 'stack', style: 'gap:8px' },
    ...order.map((key) => {
      const step = byKey.get(key);
      if (step) return stepItem(step);
      return h(
        'div',
        { class: 'record' },
        h(
          'div',
          { class: 'record__head' },
          h('span', { class: 'muted' }, kStepLabels[key] ?? key),
          stateDot('idle', '未发生'),
        ),
        h('div', { class: 'small muted' }, '这一次没有经过这个环节。'),
      );
    }),
  );
}

/** 请求摘要：详情顶部与「已清理」时都要显示，所以单独抽出来 */
function summaryBlock(row: RequestRow): HTMLElement {
  const outcome = outcomeOf(row.outcome);
  const rows: Array<[string, Child]> = [
    ['链路标识', code(row.traceId)],
    ['发生时间', formatStamp(row.ts)],
    ['结局', badge(outcome.tone, outcome.text)],
    ['总耗时', formatDuration(row.durationMs)],
    ['工具', toolsCell(row.tools)],
  ];
  if (row.error) rows.push(['失败原因', row.error]);
  return kv(rows);
}

/**
 * 详情卡片：摘要 + 按序分段；「已清理 / 不存在 / 读失败」各说各的。
 *
 * `loaded` 也带着列表里那一行：详情响应里可能只有 `disabled`（存储中途不可用），
 * 此时摘要仍要能从列表已有的数据画出来，而不是把整块换成一句「不可用」。
 */
function detailCard(
  state:
    | { kind: 'loading'; row: RequestRow }
    | { kind: 'error'; row: RequestRow; message: string }
    | { kind: 'unavailable'; row: RequestRow; reason: string }
    | { kind: 'evicted'; row: RequestRow; reason: string }
    | { kind: 'not-found'; row: RequestRow; message: string }
    | { kind: 'loaded'; row: RequestRow; data: RequestDetailResponse },
  actions: { onClose: () => void; onRetry: (row: RequestRow) => void },
): HTMLElement {
  const row = state.kind === 'loaded' ? (state.data.request ?? state.row) : state.row;

  const head = h(
    'div',
    { class: 'row' },
    h(
      'button',
      { class: 'btn btn--ghost btn--sm', type: 'button', onclick: actions.onClose },
      '返回列表',
    ),
    state.kind === 'error' || state.kind === 'not-found' || state.kind === 'unavailable'
      ? h(
          'button',
          {
            class: 'btn btn--outline btn--sm',
            type: 'button',
            onclick: () => actions.onRetry(state.row),
          },
          '重试',
        )
      : null,
  );

  let body: Child;

  if (state.kind === 'loading') {
    body = loading('正在读取这一条链路…');
  } else if (state.kind === 'error') {
    body = empty(
      '读取链路详情失败。',
      h(
        'div',
        null,
        state.message,
        h('div', { class: 'small', style: 'margin-top:6px' }, '列表仍然可用，可以换一条看。'),
      ),
    );
  } else if (state.kind === 'unavailable') {
    // 存储不可用与「已被清理」是两件事：前者要修目录或运行时，后者只能减少保留需求。
    // 压成「已清理」会让人去调保留条数，白忙一场。
    body = h(
      'div',
      { class: 'stack' },
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, '请求记录存储当前不可用，读不到这一条的链路详情。'),
          h('div', { class: 'small' }, state.reason),
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '记忆目录不可写或运行时缺少 node:sqlite 时会这样。记录本身仍在库里的可能性很大，修好存储后点「重试」即可。列表仍然可用。',
          ),
        ),
      ),
      row ? summaryBlock(row) : null,
    );
  } else if (state.kind === 'evicted') {
    // 410：详情被保留上限挤掉了，但摘要还在，要继续显示——
    // 只留一句「已清理」会让人以为整条记录都不见了
    body = h(
      'div',
      { class: 'stack' },
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '这一条链路的详情已被清理。'),
          h('div', { class: 'small' }, state.reason),
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '它已超出请求记录的保留范围，分段不再可查；下面的摘要来自列表里仍然保留的那一行。要留得更久，请调大 REQUESTS_MAX_ROWS 后重启。',
          ),
        ),
      ),
      row ? summaryBlock(row) : null,
    );
  } else if (state.kind === 'not-found') {
    body = empty('没有这条链路的记录。', h('div', null, state.message));
  } else {
    const data = state.data;
    const steps = data.request?.steps ?? [];
    body = h(
      'div',
      { class: 'stack' },
      summaryBlock(row as RequestRow),
      h('div', { class: 'field__label' }, '链路分段（按发生顺序）'),
      stepsBlock(steps),
      notice(
        'info',
        h(
          'div',
          { class: 'small' },
          '记录只存时间、结局、耗时与环节摘要：不存凭据，也不存完整的对话正文与工具响应。',
        ),
      ),
    );
  }

  return card(
    { title: '链路详情', desc: row ? formatStamp(row.ts) : undefined },
    h('div', { class: 'stack' }, head, body),
  );
}

/** 一次工具调用：失败的带原因，缓存的标明不是新请求 */
function callItem(call: ToolCallItem): HTMLElement {
  return h(
    'div',
    { class: 'record' },
    h(
      'div',
      { class: 'record__head' },
      code(call.tool),
      call.ok ? badge('ok', '成功') : badge('bad', '失败'),
      call.cached ? badge('neutral', '命中缓存') : null,
      h('span', { class: 'small muted' }, formatStamp(call.ts)),
      h('span', { class: 'small muted' }, formatDuration(call.durationMs)),
      h('span', { class: 'small muted' }, call.trigger),
    ),
    call.error ? h('div', { class: 'small' }, `失败原因：${call.error}`) : null,
  );
}

/** 工具调用视图：与链路分开的一块，独立失败 */
function callsCard(state: {
  kind: 'loading' | 'disabled' | 'error' | 'list';
  message?: string;
  reason?: string;
  calls?: ToolCallItem[];
  total?: number;
}): HTMLElement {
  let body: Child;

  if (state.kind === 'loading') {
    body = loading('正在读取工具调用记录…');
  } else if (state.kind === 'disabled') {
    // 关闭态绝不能用空表表达：那样看起来像「没人调用过」
    body = empty(
      '工具调用记录已关闭。',
      h(
        'div',
        null,
        state.reason ? `${state.reason}。` : '',
        '工具照常执行，只是不留痕。要打开记录，请把 /data/app.yaml 里的 tools.records.enabled 设为 true（或去掉 TOOLS_RECORDS_ENABLED=0）后重启。',
      ),
    );
  } else if (state.kind === 'error') {
    body = empty('读取工具调用记录失败。', h('div', null, state.message));
  } else if ((state.calls ?? []).length === 0) {
    body = empty('还没有调用记录。', h('div', null, '下一次工具被调用后，这里会出现一条记录。'));
  } else {
    body = h('div', { class: 'stack', style: 'gap:8px' }, ...(state.calls ?? []).map(callItem));
  }

  return card(
    {
      title: '工具调用记录',
      desc:
        state.kind === 'list'
          ? `最近 ${state.calls?.length ?? 0} 条 / 共 ${state.total ?? 0} 条（只存摘要，不存入参正文）`
          : '只存摘要，不存入参正文',
    },
    body,
  );
}

export async function renderRequests(
  container: HTMLElement,
  options: { onUnauthorized: () => void },
) {
  const listSlot = h('div');
  const pagerSlot = h('div');
  const detailSlot = h('div');
  const callsSlot = h('div');

  /** 列表状态 */
  let listState:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'loaded'; data: RequestListResponse } = { kind: 'loading' };
  /** 工具调用状态：与列表完全独立 */
  let callsState: {
    kind: 'loading' | 'disabled' | 'error' | 'list';
    message?: string;
    reason?: string;
    calls?: ToolCallItem[];
    total?: number;
  } = { kind: 'loading' };

  /** 当前偏移与筛选：翻页只改偏移，不叠加 */
  let offset = 0;
  let outcome: RequestOutcome | '' = '';
  /** 服务端实际采用的条数（被钳过就以它为准算下一页） */
  let limit = kPageSize;
  let busy = false;

  /** 详情状态；`undefined` 表示没选中任何记录 */
  let detail:
    | undefined
    | { kind: 'loading'; row: RequestRow }
    | { kind: 'error'; row: RequestRow; message: string }
    | { kind: 'unavailable'; row: RequestRow; reason: string }
    | { kind: 'evicted'; row: RequestRow; reason: string }
    | { kind: 'not-found'; row: RequestRow; message: string }
    // `loaded` 也带着列表里那一行：详情响应里的 `request` 有可能缺失（存储中途不可用），
    // 那时摘要仍要能画出来，见 `detailCard` 里 `state.data.request ?? state.row`
    | { kind: 'loaded'; row: RequestRow; data: RequestDetailResponse };

  const paintList = () => {
    if (listState.kind === 'loading') {
      render(listSlot, loading('正在读取请求记录…'));
      render(pagerSlot, null);
      return;
    }

    if (listState.kind === 'error') {
      render(
        listSlot,
        card(
          { title: '请求记录' },
          empty(
            '读取请求记录失败。',
            h(
              'div',
              null,
              listState.message,
              h('div', { class: 'small', style: 'margin-top:6px' }, '可点右上角「刷新」重试。'),
            ),
          ),
        ),
      );
      render(pagerSlot, null);
      return;
    }

    const data = listState.data;

    // 关闭 / 存储不可用：都不是「还没有请求」
    if (data.disabled) {
      render(listSlot, unavailableCard(data, '请求记录'));
      render(pagerSlot, null);
      return;
    }

    limit = data.limit && data.limit > 0 ? data.limit : kPageSize;
    render(
      listSlot,
      listCard(data, {
        outcome,
        onOutcome: (next) => {
          outcome = next;
          // 换筛选条件等于换了一份列表：偏移必须归零，否则会落在空页上
          void load(0);
        },
        onOpen: (row) => void open(row),
      }),
    );

    const total = data.total ?? 0;
    if (total > limit || offset > 0) {
      render(
        pagerSlot,
        pager({
          limit,
          offset: data.offset ?? offset,
          total,
          busy,
          onPrev: () => void load(Math.max(0, offset - limit)),
          onNext: () => void load(offset + limit),
        }),
      );
    } else {
      render(pagerSlot, null);
    }
  };

  const paintDetail = () => {
    if (!detail) {
      render(detailSlot, null);
      return;
    }
    render(
      detailSlot,
      detailCard(detail, {
        onClose: () => {
          detail = undefined;
          paintDetail();
        },
        onRetry: (row) => void open(row),
      }),
    );
  };

  const paintCalls = () => {
    render(callsSlot, callsCard(callsState));
  };

  const loadCalls = async () => {
    callsState = { kind: 'loading' };
    paintCalls();
    try {
      const page: ToolCallsResponse = await fetchToolCalls({ limit: kCallPageSize });
      if (page.disabled) {
        callsState = { kind: 'disabled', reason: page.reason };
      } else {
        callsState = {
          kind: 'list',
          calls: page.calls ?? [],
          total: page.total ?? 0,
        };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      callsState = { kind: 'error', message: describeFailure(error) };
    }
    paintCalls();
  };

  const load = async (nextOffset: number) => {
    busy = true;
    listState = { kind: 'loading' };
    paintList();
    try {
      const data = await fetchRequests({
        outcome: outcome || undefined,
        limit: kPageSize,
        offset: nextOffset,
      });
      listState = { kind: 'loaded', data };
      offset = data.offset ?? nextOffset;
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      listState = { kind: 'error', message: describeFailure(error) };
    } finally {
      busy = false;
      paintList();
    }
  };

  const open = async (row: RequestRow) => {
    detail = { kind: 'loading', row };
    paintDetail();
    try {
      const data = await fetchRequest(row.traceId);
      if (data.disabled) {
        // 存储不可用 ≠ 详情被清理：前者要修存储，后者只能调保留上限
        detail = { kind: 'unavailable', row, reason: data.reason ?? '请求记录存储当前不可用。' };
      } else {
        detail = { kind: 'loaded', row, data };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      // 410 与 404 的处置完全不同：前者是「详情被清理」，后者是「标识不对」
      if (error instanceof ApiError && error.status === 410) {
        detail = { kind: 'evicted', row, reason: error.message };
      } else if (error instanceof ApiError && error.status === 404) {
        detail = { kind: 'not-found', row, message: error.message };
      } else {
        detail = { kind: 'error', row, message: describeFailure(error) };
      }
    }
    paintDetail();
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
          h('h1', { class: 'page-head__title' }, '请求记录'),
          h('p', { class: 'page-head__desc' }, '每一次提问走了哪几步、卡在哪一段、用了哪个工具'),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn btn--outline',
              type: 'button',
              onclick: () => {
                void load(offset);
                void loadCalls();
              },
            },
            '刷新',
          ),
        ),
      ),
      listSlot,
      pagerSlot,
      detailSlot,
      callsSlot,
      notice(
        'info',
        h(
          'div',
          { class: 'small' },
          '记录只存时间、结局、耗时与环节摘要，不存凭据、完整对话正文或完整工具响应；条数按 REQUESTS_MAX_ROWS 上限淘汰最旧的。只读，不可编辑。',
        ),
      ),
    ),
  );

  // 三区各发各的：任一失败只影响自己
  await Promise.all([load(0), loadCalls()]);
}
