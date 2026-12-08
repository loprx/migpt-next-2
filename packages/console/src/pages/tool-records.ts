/**
 * 「调用记录」抽屉。
 *
 * # 为什么从常驻卡片改成抽屉
 *
 * 这块原来是页面底部的常驻卡片。工具清单一长，它就被推到很下面；点某一行的
 * 「记录」只把那一块筛一行，读者还得滚下去。而「看这条工具最近被用过没有」与
 * 「管理清单」本来就是两件事——抽屉从右侧滑出、盖在当前页上，关掉就回到清单。
 *
 * # 为什么按工具查要走服务端
 *
 * 筛到某一条时请求 `GET /tools/<name>/calls`，不在前端过滤一页数据：自己过滤会在
 * 记录很多时显示「最近 50 条里没有」，而那与「从来没被调用过」是两个结论。
 *
 * # 四种「没有」必须分开
 *
 * 记录关闭、按工具筛后为空、整体为空、读取失败——下一步各不相同（去开开关 / 切回
 * 全部工具 / 多用几次 / 重试）。关闭态尤其**绝不能用空表表达**，那看起来像
 * 「没人调用过」。
 */

import {
  ApiError,
  type ToolCallItem,
  UnauthorizedError,
  fetchToolCalls,
  fetchToolCallsOf,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatClock, formatDuration } from '../format.js';
import { settingLink } from '../setting-links.js';
import { openDrawer } from '../trace-drawer.js';
import { badge, code, empty, loading } from '../ui.js';

/** 调用记录一页取多少条：够看清最近的调用，又不至于把表格刷得很长 */
const kPageSize = 50;

/** 一条调用记录 */
export function callRow(call: ToolCallItem): HTMLElement {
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

function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) return `服务返回 ${error.status}：${error.message}`;
  return (error as Error)?.message ?? '未知错误';
}

/** 记录区的内容：三态（关闭 / 空 / 有数据）必须分开呈现 */
export function callsBody(
  state:
    | { kind: 'loading' }
    | { kind: 'disabled'; reason?: string }
    | { kind: 'error'; message: string }
    | { kind: 'list'; calls: ToolCallItem[]; total: number; tool?: string },
  actions: { onRetry: () => void },
): { body: Child; desc: string } {
  if (state.kind === 'loading')
    return { body: loading('正在读取调用记录…'), desc: '只存摘要，不存入参与正文' };

  if (state.kind === 'disabled') {
    // 关闭态绝不能用空表表达：那样看起来像「没人调用过」
    return {
      desc: '记录功能关闭：工具照常执行，只是不留痕',
      body: empty(
        '调用记录已关闭。',
        h(
          'div',
          null,
          state.reason ? `${state.reason}。` : '',
          '工具照常执行，只是不留痕。要打开记录，请到设置页「记录与缓存」组打开',
          settingLink('tools.records.enabled', '「工具调用记录」'),
          '，保存即生效。',
        ),
      ),
    };
  }

  if (state.kind === 'error') {
    return {
      desc: '读取失败，可重试',
      body: h(
        'div',
        { class: 'stack', style: 'gap:8px' },
        empty('读取调用记录失败。', h('div', null, state.message)),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            { class: 'btn btn--outline btn--sm', type: 'button', onclick: actions.onRetry },
            '重试',
          ),
        ),
      ),
    };
  }

  if (state.calls.length === 0) {
    // 空表有两种：「一次都还没调过」与「这条工具没被调过」。合并成一句会让人以为
    // 记录功能坏了，或者反过来以为这条工具已经被模型用过
    return {
      desc: '只存摘要，不存入参与正文',
      body: state.tool
        ? empty(
            `「${state.tool}」还没有调用记录。`,
            h(
              'div',
              null,
              '它被对话用到之后，这里会出现一条记录；其它工具的记录请把筛选切回「全部工具」。',
            ),
          )
        : empty('还没有调用记录。', h('div', null, '下一次工具被调用后，这里会出现一条记录。')),
    };
  }

  return {
    desc: `${state.tool ? `已按「${state.tool}」筛选：` : ''}最近 ${state.calls.length} 条 / 共 ${state.total} 条（只存摘要，不存入参与正文）`,
    body: h(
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
    ),
  };
}

export interface ToolRecordsOptions {
  /** 打开时就筛到这一条工具；`undefined` 表示看全部 */
  tool?: string;
  /** 下拉里可选的工具名（按清单顺序） */
  toolNames: string[];
  onUnauthorized: () => void;
}

/**
 * 打开「调用记录」抽屉，返回关闭函数。
 *
 * 初始按 `tool` 查；切换下拉后重新请求。每条结论只属于这一个抽屉：关闭即结束，
 * 抽屉之间不共享状态（同时只会有一只）。
 */
export function openToolRecordsDrawer(options: ToolRecordsOptions): () => void {
  let filter = options.tool ?? '';
  let state:
    | { kind: 'loading' }
    | { kind: 'disabled'; reason?: string }
    | { kind: 'error'; message: string }
    | { kind: 'list'; calls: ToolCallItem[]; total: number; tool?: string } = { kind: 'loading' };

  const content = h('div');
  const descSlot = h('div');
  const closed = false;

  const load = async () => {
    state = { kind: 'loading' };
    paint();
    try {
      /**
       * 两条不是重复：按工具的那条让「这一条被用过没有」成为服务端的一个查询条件，
       * 页面不必先取一页再自己过滤。
       */
      const page = filter
        ? await fetchToolCallsOf(filter, { limit: kPageSize })
        : await fetchToolCalls({ limit: kPageSize });
      if (closed) return;
      if (page.disabled) {
        state = { kind: 'disabled', reason: page.reason };
      } else {
        state = {
          kind: 'list',
          calls: page.calls ?? [],
          total: page.total ?? 0,
          tool: filter || undefined,
        };
      }
    } catch (error) {
      if (closed) return;
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        close();
        return;
      }
      state = { kind: 'error', message: describeFailure(error) };
    }
    paint();
  };

  const paint = () => {
    const { body, desc } = callsBody(state, { onRetry: () => void load() });
    render(content, body);
    // 说明随筛选走：抽屉标题下的那行字要能回答「这是哪一段记录」
    render(
      descSlot,
      h(
        'div',
        { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
        h(
          'select',
          {
            class: 'input',
            onchange: (event: Event) => {
              filter = (event.target as HTMLSelectElement).value;
              void load();
            },
          },
          h('option', { value: '', selected: !filter }, '全部工具'),
          ...options.toolNames.map((name) =>
            h('option', { value: name, selected: filter === name }, name),
          ),
        ),
        h('span', { class: 'small muted' }, desc),
      ),
    );
  };

  const close = openDrawer({
    // 标题固定：筛到哪一条由下拉与说明行表达，切筛选时标题不该跳来跳去
    title: '调用记录',
    subtitle: '工具平时有没有被模型用到，看它；试调用不写进来',
    render: (body) => {
      // 标题也要随筛选更新：抽屉已打开时切下拉不能只换内容、标题还停在旧工具
      render(body, h('div', { class: 'stack', style: 'gap:10px' }, descSlot, content));
      void load();
    },
  });

  return close;
}
