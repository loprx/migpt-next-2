/**
 * 请求记录页。
 *
 * # 这一页要回答什么
 *
 * 「刚才那一声到底发生了什么」——一次提问经过收下、规则判定、工具调用、模型作答、
 * 播报几段，哪一段慢了、哪一段失败、用了哪个工具。列表回答「哪一次」，点开任意一行
 * 由**侧边抽屉**回答「那一次到底发生了什么」：逐字发给模型的 JSON、用了哪个模型、
 * 模型输出、每次工具调用的完整入参与结果。
 *
 * # 为什么是抽屉，不是跳转
 *
 * 列表是「对照着看」的地方：看完第 3 条想再看第 2 条，跳页会把列表滚走；抽屉盖在
 * 列表上，关掉就回到刚才的位置。调试页的「查看本次调用」打开的是**同一个抽屉**，
 * 两处看到的字段与顺序由 `trace-drawer.ts` 一处定义。
 *
 * # 四块「没有」必须分开说
 *
 * 1. **采集关着**（`REQUESTS_RECORDS_ENABLED=0`）：这一层根本没有数据，要去改配置；
 * 2. **存储打不开**：采集开着但库读不出来，要去查目录权限；
 * 3. **该筛选条件下没有记录**：记录是有的，只是不满足当前条件；
 * 4. **真的还没有任何请求**：说过话才会有。
 * 压成一句「暂无记录」，用户只会照着错的那条去办。
 *
 * # 两区独立失败
 *
 * 列表与工具调用各发各的请求、各报各的错（spec 明确要求）：工具调用挂了不能让列表
 * 跟着消失，因为用户下一步往往就是「换一条看」。
 *
 * # 为什么用页签而不是上下摞两张卡
 *
 * 两区数据都在，但排查时一次只关心一边：看列表时不希望工具调用把页面撑得老长，
 * 看调用历史时也不希望翻过一页请求才够得着。页签与调试页共用同一套 `.tabs`：
 * 两个面板都只建一次、始终挂在 DOM 上，切换只翻 `hidden`——切回来时列表滚动位置、
 * 筛选状态与已加载的数据都还在，不重新发请求。
 */

import {
  type RequestListResponse,
  type RequestOutcome,
  type RequestRow,
  type ToolCallItem,
  type ToolCallsResponse,
  UnauthorizedError,
  fetchRequests,
  fetchToolCalls,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatClock, formatDuration } from '../format.js';
import { currentTarget, onSubLocation, replaceSub } from '../router.js';
import { settingLink } from '../setting-links.js';
import { openTraceDrawer } from '../trace-drawer.js';
import { badge, card, code, dataTable, empty, loading, notice, refreshButton } from '../ui.js';

/** 单页条数：与服务端默认值一致，翻页偏移按服务端**实际回报**的 limit 计算 */
const kPageSize = 30;

/** 工具调用视图一页取多少条：够看清最近的调用，又不至于把表格刷得很长 */
const kCallPageSize = 50;

/**
 * 两区页签。
 *
 * 顺序即页签顺序：先看「哪一次」，再看「这段时间调过什么」。页签名就是分区名，
 * 所以下面两张卡片不再重复写标题——一个页面里同名的标题出现三遍会让人以为
 * 是三块不同的内容。
 */
const kRequestsTabs = [
  { id: 'list' as const, label: '请求记录' },
  { id: 'calls' as const, label: '工具调用记录' },
];

type RequestsTabId = (typeof kRequestsTabs)[number]['id'];

/** 结局的中文名与色调；`interrupted` 既不是成功也不是报错，单独一档 */
function outcomeOf(outcome: RequestOutcome): { text: string; tone: 'ok' | 'bad' | 'warn' } {
  if (outcome === 'ok') return { text: '成功', tone: 'ok' };
  if (outcome === 'interrupted') return { text: '被中断', tone: 'warn' };
  return { text: '失败', tone: 'bad' };
}

/** 把异常翻译成下一步，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof Error && (error as { status?: number }).status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  const status = (error as { status?: number }).status;
  if (typeof status === 'number' && status > 0) {
    return `服务返回 ${status}：${(error as Error).message}`;
  }
  return (error as Error)?.message ?? '未知错误';
}

/** 毫秒时间戳 → 本地时分秒；记录只看最近，日期没意义 */
function formatStamp(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return formatClock(ms);
}

/** 入口：语音与接口提问在列表里必须一眼分得开 */
function sourceCell(source: RequestRow['source']): Child {
  return source === 'voice'
    ? badge('neutral', '语音')
    : h('span', { class: 'small muted' }, '接口');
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
 * 消息列：用户说了什么、答了什么。
 *
 * 以前列表只有时间、结局、耗时——排查时得逐条点开抽屉才知道这一条是哪次提问，
 * 「刚才那一声」混在一排时间戳里根本认不出来。该列只放摘要（服务端已截断到
 * 200 字符），逐字正文仍在抽屉的「本次上下文」里。
 *
 * 两者都没有时（老版本服务端、或摘要列上线前的记录）**明说**没有，
 * 而不是留空——空白会被读成「这句话是空的」。
 */
function messageCell(row: RequestRow): Child {
  const question = typeof row.question === 'string' ? row.question.trim() : '';
  const answer = typeof row.answer === 'string' ? row.answer.trim() : '';
  if (!question && !answer) {
    return h('span', { class: 'small muted' }, '未记录内容（旧记录）');
  }
  return h(
    'div',
    { class: 'cell-msg' },
    question ? h('div', { class: 'cell-msg__q', title: question }, question) : null,
    answer
      ? h(
          'div',
          { class: 'cell-msg__a' },
          h('span', { class: 'cell-msg__tag' }, '答'),
          h('span', { class: 'cell-msg__text', title: answer }, answer),
        )
      : // 有提问没回答：被中断、失败，或摘要在回答前就写完了。不写死原因，
        // 只说「没有记录到回答」——把「模型没答」与「记录没来得及写」混为一谈
        // 会让排查走错方向
        h('div', { class: 'small muted' }, '没有记录到回答'),
  );
}

/**
 * 列表不可用时的说明。
 *
 * `disabled` 的两种来源在服务端用不同的 reason 措辞表达，这里按内容分色而不猜实现：
 * 关掉的走 `info`（是我自己要开的），存储坏了走 `bad`（是要去查的故障）。
 */
function unavailableCard(data: { reason?: string }): HTMLElement {
  const reason = data.reason ?? '';
  const isOff = /REQUESTS_RECORDS_ENABLED\s*=\s*0/.test(reason);

  return card(
    {},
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
            ? h(
                'div',
                null,
                '采集关着就不会写任何链路记录，所以这里没有数据可看。对话、工具与播报完全不受影响。要打开，请到设置页「记录与缓存」组打开',
                settingLink('requests.enabled', '「请求记录」'),
                '，保存即生效。',
              )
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
      {
        desc: filtered ? '已按结局筛选' : undefined,
        actions: head,
      },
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
      // 标题由页签承担：卡片里再写一次「请求记录」会出现两个同名标题
      desc: `${actions.outcome ? '已按结局筛选；' : ''}按时间倒序，点「查看」在右侧抽屉里看这一次的完整调用`,
      actions: head,
      flush: true,
    },
    /*
     * 列名只在 `columns` 里写一次：表头与窄屏卡片里的列名标签都由它生成。
     * 两边各写一份的话，改了表头忘了标签，窄屏会显示上一版列名——这种偏差在
     * 宽屏完全看不出来。
     */
    dataTable(
      [
        { key: 'ts', label: '时间' },
        { key: 'source', label: '入口' },
        { key: 'message', label: '消息' },
        { key: 'outcome', label: '结局' },
        { key: 'duration', label: '总耗时' },
        { key: 'tools', label: '工具' },
        { key: 'error', label: '说明' },
        { key: 'action', label: '操作' },
      ],
      rows.map((row) => {
        const outcome = outcomeOf(row.outcome);
        return {
          key: `${row.ts}-${row.traceId}`,
          cells: [
            { node: formatStamp(row.ts), class: 'mono small' },
            { node: sourceCell(row.source), class: 'small' },
            // 消息列排在结局前后：先知道「问了什么」，再看「成没成」
            { node: messageCell(row), class: 'cell-msg-wrap' },
            // 结局用文字表达，不靠颜色单独传达（spec 明确要求）
            badge(outcome.tone, outcome.text),
            { node: formatDuration(row.durationMs), class: 'small' },
            { node: toolsCell(row.tools), class: 'small' },
            {
              node: row.error ? row.error : h('span', { class: 'muted' }, '—'),
              class: 'small',
            },
            h(
              'button',
              {
                class: 'btn btn--outline btn--sm',
                type: 'button',
                onclick: () => actions.onOpen(row),
              },
              '查看',
            ),
          ],
        };
      }),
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

/** 工具调用视图：与列表分开的一块，独立失败 */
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
        '工具照常执行，只是不留痕。要打开记录，请到设置页「记录与缓存」组打开',
        settingLink('tools.records.enabled', '「工具调用记录」'),
        '，保存即生效。',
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
      // 标题由页签承担；desc 还是保留「最近 N 条 / 共 M 条」——那是数据状态，
      // 不是分区名，切回来看一眼就知道手上这份数是哪一版
      desc:
        state.kind === 'list'
          ? `最近 ${state.calls?.length ?? 0} 条 / 共 ${state.total ?? 0} 条（只存摘要，完整入参与结果在抽屉里）`
          : '只存摘要，完整入参与结果在抽屉里',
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
  const callsSlot = h('div');
  const headSlot = h('div');
  /** 「刷新」进行中：列表与工具调用两段都完成才复位 */
  let refreshing = false;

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

  const paintList = () => {
    if (listState.kind === 'loading') {
      render(listSlot, loading('正在读取请求记录…'));
      render(pagerSlot, null);
      return;
    }

    if (listState.kind === 'error') {
      render(listSlot, card({}, empty('读取请求记录失败。', h('div', null, listState.message))));
      render(pagerSlot, null);
      return;
    }

    const data = listState.data;

    // 关闭 / 存储不可用：都不是「还没有请求」
    if (data.disabled) {
      render(listSlot, unavailableCard(data));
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
        onOpen: (row) => openTrace(row),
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

  const paintHead = () => {
    render(
      headSlot,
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
          refreshButton({ busy: refreshing, onclick: () => void refresh() }),
        ),
      ),
    );
  };

  /** 刷新：两段并行，都结束才复位；失败原因由各自的分区显示 */
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    paintHead();
    try {
      await Promise.allSettled([load(offset), loadCalls()]);
    } finally {
      refreshing = false;
      paintHead();
    }
  };

  /**
   * 打开一条链路：侧边抽屉，不离开列表。
   *
   * 把列表这一行一起传进去：详情读不到时（410 / 存储不可用），抽屉里的摘要仍能
   * 从列表已知的数据画出来，比一片空白诚实。
   */
  const openTrace = (row: RequestRow) => {
    openTraceDrawer({
      traceId: row.traceId,
      row,
      onUnauthorized: options.onUnauthorized,
    });
  };

  /* ---------- 页签 ---------- */

  /**
   * 首屏页签：地址栏里的子定位（`#/requests/calls`）优先，认不出就用「请求记录」。
   * 与调试页同一条规则——选中态写进 URL 才能「复制链接」与「刷新后停在同一页」。
   */
  const firstTabId: RequestsTabId = kRequestsTabs[0]?.id ?? 'list';
  const subFromUrl = (sub: string | undefined): RequestsTabId =>
    kRequestsTabs.find((tab) => tab.id === sub)?.id ?? firstTabId;
  let active: RequestsTabId = subFromUrl(currentTarget().sub);

  /**
   * 两个面板只构建一次、始终挂在 DOM 上，切换只翻 `hidden`。
   *
   * 与调试页同一条理由：切走再切回时，列表的筛选、翻页位置与已经取回的数据都还在，
   * 不会因为「看了一眼工具调用」就重新发一轮请求、把用户刚翻到的那一页冲掉。
   */
  const panels = [
    {
      id: 'list' as const,
      el: h('div', { hidden: active !== 'list', 'data-panel': 'list' }, listSlot, pagerSlot),
    },
    {
      id: 'calls' as const,
      el: h('div', { hidden: active !== 'calls', 'data-panel': 'calls' }, callsSlot),
    },
  ];

  const tabList = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '记录视图' });

  const paintTabs = () => {
    render(
      tabList,
      ...kRequestsTabs.map((tab) =>
        h(
          'button',
          {
            class: 'tabs__item',
            type: 'button',
            role: 'tab',
            'aria-selected': tab.id === active ? 'true' : 'false',
            'data-tab': tab.id,
            onclick: () => {
              active = tab.id;
              // 选中态同步进地址栏；默认页签不带子段，保持 `#/requests` 干净
              replaceSub('requests', tab.id === firstTabId ? undefined : tab.id);
              paintTabs();
            },
          },
          tab.label,
        ),
      ),
    );

    for (const panel of panels) panel.el.hidden = panel.id !== active;
  };
  paintTabs();

  /**
   * 页面已在屏幕上时，别处 `navigate('requests', false, 'calls')` 只切页签、不整页重画。
   * 与调试页、设置页同一条回调协议。
   */
  onSubLocation((sub) => {
    const next = subFromUrl(sub);
    if (next === active) return;
    active = next;
    paintTabs();
  });

  render(
    container,
    h(
      'div',
      { class: 'stack' },
      headSlot,
      h('div', { class: 'row' }, tabList),
      ...panels.map((panel) => panel.el),
      notice(
        'info',
        h(
          'div',
          { class: 'small' },
          h(
            'div',
            null,
            '摘要按',
            settingLink('requests.maxRows', '「请求记录保留条数」'),
            '保留最近若干条；「本次上下文」保存逐字提示词与工具入参，按',
            settingLink('requests.context.maxTraces', '「上下文保留次数」'),
            '条链路淘汰，可在抽屉里逐条删除。',
          ),
        ),
      ),
    ),
  );

  paintHead();
  // 两区各发各的：任一失败只影响自己
  await Promise.all([load(0), loadCalls()]);
}
