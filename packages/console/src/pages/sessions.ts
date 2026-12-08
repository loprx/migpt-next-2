/**
 * 会话页。
 *
 * # 这一页要回答什么
 *
 * 「它刚才还知道我在说什么，怎么突然不记得了」——所以页面要能指出**上一段对话到
 * 哪里结束**：一段对话的开始时间、持续多久、里面有几轮、用过哪些工具、有没有失败。
 * 会话不是实体，是按静默间隔从轮次时间戳派生出来的（design D2），页面因此不提供任何
 * 写入入口，只读。
 *
 * # 三处必须分开说的「没有」
 *
 * 1. **记忆关着**（`MEMORY_ENABLED=0`）：会话这一层根本不存在，要去改配置；
 * 2. **存储打不开**：记忆开着但库读不出来，要去查目录权限；
 * 3. **真的还没有会话**：聊过才会有，多用几次就行。
 * 压成一句「暂无会话」，用户只会去翻库文件找一个并不存在的 bug。
 *
 * # 详情里的「已清理」不是「不存在」
 *
 * 两种找不到在服务端是不同状态码（410 / 404）：前者轮次被保留窗口裁掉了，后者标识
 * 本来就不对。用户点开一个自己刚看过的会话时撞上前者，页面必须说「内容已被清理」，
 * 同时把列表里已有的摘要（起止、轮次、工具）继续显示出来——摘要来自派生结果，只要
 * 轮次还在就能重算，而不是丢一个空页面。
 *
 * # 分区独立失败
 *
 * 列表与详情各发各的请求、各报各的错（spec 明确要求）：详情挂了不能让列表跟着消失，
 * 因为用户下一步要做的往往就是「换一个会话看」。
 */

import {
  ApiError,
  type SessionDetailResponse,
  type SessionListResponse,
  type SessionRow,
  type SessionToolCall,
  type SessionTurn,
  UnauthorizedError,
  fetchSession,
  fetchSessions,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatDuration, formatSeconds, formatTime } from '../format.js';
import { settingLink } from '../setting-links.js';
import { openDrawer } from '../trace-drawer.js';
import {
  badge,
  card,
  code,
  dataTable,
  empty,
  kv,
  loading,
  notice,
  refreshButton,
  stateDot,
} from '../ui.js';

/** 单页条数：与服务端默认值一致，翻页偏移按服务端**实际回报**的 limit 计算 */
const kPageSize = 20;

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

/** 毫秒时间戳 → 本地时间；会话的时间都是毫秒 */
function formatStamp(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return formatTime(new Date(ms).toISOString());
}

/**
 * 会话跨度。
 *
 * 不用 `formatDuration`：那是给单次请求耗时用的，几秒级的会话会被写成「1.7 s」，
 * 而这里要表达的是「这段对话持续了多久」，分钟级才是常态。
 */
function formatSpan(start: number, end: number): string {
  const ms = Math.max(0, end - start);
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes < 60) return restSeconds > 0 ? `${minutes} 分 ${restSeconds} 秒` : `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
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

/** 失败列：有失败要说清条数，没有也要给一个明确的「没有」 */
function failedCell(failed: number | undefined): Child {
  const count = failed ?? 0;
  return count > 0 ? badge('bad', `${count} 轮失败`) : stateDot('ok', '无失败');
}

/**
 * 列表不可用（记忆关闭 / 存储不可用）时的说明。
 *
 * `disabled` 的两种来源在服务端用不同的 reason 措辞表达，这里按内容分色而不猜实现。
 */
function listUnavailable(data: SessionListResponse): HTMLElement {
  const reason = data.reason ?? '';
  const isOff = /MEMORY_ENABLED\s*=\s*0/.test(reason);

  return card(
    { title: '会话' },
    notice(
      isOff ? 'info' : 'bad',
      h(
        'div',
        null,
        h('div', null, isOff ? '记忆未启用，因此没有会话记录。' : '会话存储不可用。'),
        reason ? h('div', { class: 'small' }, reason) : null,
        h(
          'div',
          { class: 'small', style: 'margin-top:6px' },
          isOff
            ? h(
                'div',
                null,
                '会话是按记忆里的对话轮次切分出来的，记忆关着就没有可切的内容。对话本身不受影响。要打开，请到设置页「记忆」组打开',
                settingLink('memory.enabled', '「工作记忆」'),
                '，保存即生效。',
              )
            : '记忆目录不可写或运行时缺少 node:sqlite 时会这样。对话本身不受影响；排查目录权限与运行时版本后再重启。',
        ),
      ),
    ),
  );
}

/** 列表卡片：倒序、每行给开始时间/轮次/跨度/工具/失败，并带「查看」入口 */
function listCard(
  data: SessionListResponse,
  actions: { onOpen: (row: SessionRow) => void },
): HTMLElement {
  const rows = data.sessions ?? [];

  if (rows.length === 0) {
    // 只有真的查到了空结果才允许走到这里：上面的 disabled 分支已经拦掉了另两种
    // 阈值来自服务端（可热改），写死一个数会在改过设置后变成假话；读不到就不写数
    const silence =
      typeof data.silenceSeconds === 'number' && Number.isFinite(data.silenceSeconds)
        ? formatSeconds(data.silenceSeconds)
        : undefined;
    return card(
      { title: '会话' },
      empty(
        '还没有产生任何会话。',
        h(
          'div',
          null,
          silence
            ? `会话是按记忆里的对话轮次切出来的：和音箱说过话、并且两轮之间超过静默间隔（${silence}）就会分成两段。`
            : '会话是按记忆里的对话轮次切出来的：和音箱说过话、并且两轮之间超过静默间隔就会分成两段。',
        ),
      ),
    );
  }

  return card(
    {
      title: '会话',
      desc: `${data.scope ? `作用域 ${data.scope}，` : ''}按开始时间倒序；点「查看」看这一段的轮次与工具调用`,
      flush: true,
    },
    // 列名只写一次：表头与窄屏卡片的列名标签同源（见 ui.ts 的 dataTable）
    dataTable(
      [
        { key: 'start', label: '开始时间' },
        { key: 'turns', label: '轮次' },
        { key: 'span', label: '跨度' },
        { key: 'tools', label: '工具' },
        { key: 'failed', label: '结局' },
        { key: 'action', label: '操作' },
      ],
      rows.map((row) => ({
        key: `${row.start}-${row.scope ?? ''}`,
        cells: [
          formatStamp(row.start),
          { node: `${row.turns} 条`, class: 'mono' },
          { node: formatSpan(row.start, row.end), class: 'small' },
          { node: toolsCell(row.tools), class: 'small' },
          failedCell(row.failed),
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
      })),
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

/** 一轮对话：谁说的、什么时候、是否失败、内容 */
function turnItem(turn: SessionTurn): HTMLElement {
  const isUser = turn.role === 'user';
  return h(
    'div',
    { class: 'record' },
    h(
      'div',
      { class: 'record__head' },
      badge('neutral', isUser ? '用户' : '系统'),
      turn.failed ? badge('bad', '这一轮失败') : null,
      h('span', { class: 'small muted' }, formatStamp(turn.ts)),
    ),
    h('div', { class: 'record__body' }, turn.text),
  );
}

/** 一次真实工具调用：失败的调用要带原因，缓存的要标明不是新请求 */
function callItem(call: SessionToolCall): HTMLElement {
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

/** 会话摘要：详情顶部与「已清理」时都要显示，所以单独抽出来 */
function summaryBlock(row: SessionRow): HTMLElement {
  return kv([
    ['开始时间', formatStamp(row.start)],
    ['结束时间', formatStamp(row.end)],
    ['持续', formatSpan(row.start, row.end)],
    ['轮次', `${row.turns} 条（失败 ${row.failed} 条）`],
    ['工具', toolsCell(row.tools)],
    ['作用域', row.scope ? code(row.scope) : '—'],
  ]);
}

/**
 * 详情正文：摘要 + 正序轮次 + 真实工具调用。
 *
 * 只返回内容，不套卡片、不带「返回列表」——外面是抽屉，关闭由抽屉自己负责。
 * 五种状态（加载中 / 读取失败 / 已清理 / 不存在 / 有数据）的文案都留在这里：
 * 它们只在「内容被清理」与「标识不对」之间才分得开，散到抽屉外壳里就没法维护。
 */
function detailContent(
  state:
    | { kind: 'loading'; row: SessionRow }
    | { kind: 'error'; row: SessionRow; message: string }
    | { kind: 'evicted'; row: SessionRow; reason: string }
    | { kind: 'not-found'; row: SessionRow; message: string }
    | { kind: 'loaded'; data: SessionDetailResponse },
  actions: { onRetry: (row: SessionRow) => void },
): HTMLElement {
  const row = state.kind === 'loaded' ? state.data.session : state.row;

  const retry =
    state.kind === 'error' || state.kind === 'not-found'
      ? h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn btn--outline btn--sm',
              type: 'button',
              onclick: () => actions.onRetry(state.row),
            },
            '重试',
          ),
        )
      : null;

  let body: Child;

  if (state.kind === 'loading') {
    body = loading('正在读取这一段的轮次…');
  } else if (state.kind === 'error') {
    body = empty(
      '读取会话详情失败。',
      h(
        'div',
        null,
        state.message,
        h('div', { class: 'small', style: 'margin-top:6px' }, '列表仍然可用，可以换一个会话看。'),
      ),
    );
  } else if (state.kind === 'evicted') {
    // 410：正文被清理了，但摘要来自列表已知的派生结果，要继续显示——
    // 只留一句「已清理」会让人以为整段记录都没了
    body = h(
      'div',
      { class: 'stack' },
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '这个会话的轮次内容已被清理。'),
          h('div', { class: 'small' }, state.reason),
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '它已超出「历史对话保留」的期限，轮次正文不再可查；下面的摘要来自列表里仍然保留的轮次时间戳。',
          ),
        ),
      ),
      // 摘要里的 row 可能缺字段（例如 disabled 时没有 session），有才画
      state.row ? summaryBlock(state.row) : null,
    );
  } else if (state.kind === 'not-found') {
    body = empty('没有这个会话。', h('div', null, state.message));
  } else {
    const data = state.data;
    const turns = data.turns ?? [];
    const calls = data.calls ?? [];

    body = h(
      'div',
      { class: 'stack' },
      summaryBlock(data.session ?? (row as SessionRow)),
      h('div', { class: 'field__label' }, `轮次（按时间正序，${turns.length} 条）`),
      turns.length === 0
        ? empty(
            '这一段没有可显示的轮次正文。',
            h('div', null, '轮次可能只包含失败标记，或正文已被清理。摘要与工具调用不受影响。'),
          )
        : h('div', { class: 'stack', style: 'gap:8px' }, ...turns.map(turnItem)),
      h('div', { class: 'field__label' }, `工具调用（该时段真实发生，${calls.length} 条）`),
      calls.length === 0
        ? h('div', { class: 'small muted' }, '这一段没有工具调用：问答由模型直接作答。')
        : h('div', { class: 'stack', style: 'gap:8px' }, ...calls.map(callItem)),
    );
  }

  return h('div', { class: 'stack' }, retry, body);
}

export async function renderSessions(
  container: HTMLElement,
  options: { onUnauthorized: () => void },
) {
  const listSlot = h('div');
  const pagerSlot = h('div');
  const headSlot = h('div');
  /** 「刷新」进行中：只影响页头按钮（翻页复用 `busy`，不该让刷新按钮跟着变） */
  let refreshing = false;

  /** 列表状态 */
  let listState:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'loaded'; data: SessionListResponse } = { kind: 'loading' };
  /** 当前偏移：翻页只改这一个数，不叠加 */
  let offset = 0;
  /** 服务端实际采用的条数（被钳过就以它为准算下一页） */
  let limit = kPageSize;
  let busy = false;

  const paintList = () => {
    if (listState.kind === 'loading') {
      render(listSlot, loading('正在读取会话…'));
      render(pagerSlot, null);
      return;
    }

    if (listState.kind === 'error') {
      render(
        listSlot,
        card({ title: '会话' }, empty('读取会话列表失败。', h('div', null, listState.message))),
      );
      render(pagerSlot, null);
      return;
    }

    const data = listState.data;

    // 关闭 / 存储不可用：都不是「还没有会话」
    if (data.disabled) {
      render(listSlot, listUnavailable(data));
      render(pagerSlot, null);
      return;
    }

    limit = data.limit && data.limit > 0 ? data.limit : kPageSize;
    render(listSlot, listCard(data, { onOpen: (row) => void open(row) }));

    const total = data.total ?? 0;
    // 只有一页且不在末页位置时，翻页条没有意义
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

  const paintHead = () => {
    render(
      headSlot,
      h(
        'div',
        { class: 'page-head' },
        h(
          'div',
          null,
          h('h1', { class: 'page-head__title' }, '会话'),
          h('p', { class: 'page-head__desc' }, '每一段对话从哪开始、到哪结束、用过哪些工具'),
        ),
        h(
          'div',
          { class: 'row' },
          refreshButton({ busy: refreshing, onclick: () => void refresh() }),
        ),
      ),
    );
  };

  /** 刷新当前页：置加载态 → 重读 → 无论成败都复位 */
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    paintHead();
    try {
      await load(offset);
    } finally {
      refreshing = false;
      paintHead();
    }
  };

  const load = async (nextOffset: number) => {
    busy = true;
    listState = { kind: 'loading' };
    paintList();
    try {
      const data = await fetchSessions({ limit: kPageSize, offset: nextOffset });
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

  /**
   * 打开一个会话的详情抽屉。
   *
   * 抽屉里加载与重试都只动它自己的内容：列表留在原位，关掉就回到刚才那一行。
   * 请求回来时抽屉可能已经被关掉（用户连点两行），此时写进已脱离文档的节点没有副作用。
   */
  const open = (row: SessionRow) => {
    let state:
      | { kind: 'loading'; row: SessionRow }
      | { kind: 'error'; row: SessionRow; message: string }
      | { kind: 'evicted'; row: SessionRow; reason: string }
      | { kind: 'not-found'; row: SessionRow; message: string }
      | { kind: 'loaded'; data: SessionDetailResponse } = { kind: 'loading', row };

    let content: HTMLElement | undefined;
    // `load` 定义在抽屉之前，失败时要能关掉它：用一个可变holder，避免闭包捕获未赋值的函数
    const handle: { close?: () => void } = {};

    const paint = () => {
      if (content) render(content, detailContent(state, { onRetry: (next) => void load(next) }));
    };

    const load = async (target: SessionRow) => {
      state = { kind: 'loading', row: target };
      paint();
      try {
        const data = await fetchSession(target.id);
        if (data.disabled) {
          // 存储在中途变得不可用（例如记忆被关掉）：说明原因，而不是空详情
          state = { kind: 'evicted', row: target, reason: data.reason ?? '会话存储当前不可用。' };
        } else {
          state = { kind: 'loaded', data };
        }
      } catch (error) {
        if (error instanceof UnauthorizedError) {
          options.onUnauthorized();
          handle.close?.();
          return;
        }
        // 410 与 404 的处置完全不同：前者是「内容被清理」，后者是「地址不对」
        if (error instanceof ApiError && error.status === 410) {
          state = { kind: 'evicted', row: target, reason: error.message };
        } else if (error instanceof ApiError && error.status === 404) {
          state = { kind: 'not-found', row: target, message: error.message };
        } else {
          state = { kind: 'error', row: target, message: describeFailure(error) };
        }
      }
      paint();
    };

    handle.close = openDrawer({
      title: '会话详情',
      subtitle: formatStamp(row.start),
      render: (body) => {
        content = body;
        paint();
        void load(row);
      },
    });
  };

  render(
    container,
    h(
      'div',
      { class: 'stack' },
      headSlot,
      listSlot,
      pagerSlot,
      notice(
        'info',
        h(
          'div',
          { class: 'small' },
          '会话是按对话轮次的时间切分出来的（两轮间隔超过静默时长即另起一段），只读、不可编辑；轮次超过「历史对话保留」的期限后会被清理，期限可在设置页「记忆」组修改。',
        ),
      ),
    ),
  );

  paintHead();
  await load(0);
}
