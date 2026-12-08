/**
 * 「本次调用」侧边抽屉。
 *
 * # 为什么是抽屉，不是跳页
 *
 * 用户问完一句、或点开一条记录，要的是「当场看清这一次到底发了什么」。跳到另一个
 * 页面再翻回来，把「刚才那一条」丢了；而且调试页提问后最需要对照的，正是输入框里
 * 刚打的那句话。抽屉从右侧滑出、盖在当前页上，关掉就回到原来的列表与输入框。
 *
 * # 两个页面共用同一份
 *
 * 调试页的「查看本次调用」与请求记录页的「查看」打开的是**同一个抽屉**：字段、
 * 顺序、折叠规则只有一处定义。各写一份的话，排查时两边会看到不同的东西——那正是
 * 这一块之前的问题（摘要页有分段、上下文页没内容）。
 *
 * # 抽屉里必须有的东西
 *
 * 1. **实际发给模型的 JSON**：`model`、`messages`、`tools`、`stream` 原样可读可复制；
 * 2. **用的是哪个模型**：每次调用单独标出；
 * 3. **模型输出**：正文、要求调用的工具与原始 arguments、结束原因；
 * 4. **工具怎么调的**：工具名、触发方式、完整入参 JSON、耗时、结果正文。
 *
 * 逐字内容由「本次上下文」区（`pages/request-context.ts`）负责，这里只把摘要与
 * 分段框在上面：摘要来自 `/requests/:id`，上下文来自 `/requests/:id/context`，
 * 两个请求并行、各自失败——摘要挂了仍能看到逐字提示词，反之亦然。
 */

import {
  ApiError,
  type RequestDetailResponse,
  type RequestRow,
  type RequestStep,
  UnauthorizedError,
  fetchRequest,
} from './api.js';
import { h, render } from './dom.js';
import { formatClock, formatDuration } from './format.js';
import { mountRequestContext } from './pages/request-context.js';
import { settingLink } from './setting-links.js';
import { badge, code, empty, loading, notice, stateDot } from './ui.js';

/* ---------- 抽屉外壳 ---------- */

/**
 * 从 DOM 上摘掉一个节点。
 *
 * 浏览器里是 `remove()`；测试桩只实现了 `childNodes`，所以退到「从父节点列表里
 * 过滤掉」。缺了这一层，关闭按钮在测试里会静默失效——而「关不掉」正是抽屉最需要
 * 被断言的行为。
 */
function detach(node: HTMLElement) {
  const removable = node as unknown as { remove?: () => void };
  if (typeof removable.remove === 'function') {
    removable.remove();
    return;
  }
  const parent = node.parentNode as unknown as {
    removeChild?: (child: Node) => void;
    childNodes?: Node[];
  } | null;
  if (!parent) return;
  if (typeof parent.removeChild === 'function') {
    parent.removeChild(node);
    return;
  }
  if (Array.isArray(parent.childNodes)) {
    parent.childNodes = parent.childNodes.filter((child) => child !== node);
  }
}

export interface DrawerOptions {
  title: string;
  subtitle?: string;
  /** 关闭后的回调（抽屉自己的清理已完成） */
  onClose?: () => void;
  render: (body: HTMLElement, actions: HTMLElement) => void | Promise<void>;
  /**
   * 退场动画时长（毫秒），默认 `kDrawerExitMs`。
   *
   * 开放这个参数是为了测试能把它设成 0 或很小：测试桩没有真过渡，只能靠超时
   * 兜底，默认 180 ms 会让每条「关闭后消失」的用例都真的等 180 ms。
   */
  motionMs?: number;
}

/**
 * 退场动画时长。必须与 `components.css` 里 `.trace-drawer__panel` 的
 * `transition: transform 0.18s` 一致——`tests/console-motion.test.mjs` 守着这条。
 *
 * 脚本里需要这个数只为一件事：`transitionend` 万一不触发（后台标签页、降级模式、
 * 测试桩），要有超时兜底，否则抽屉永远摘不掉。
 */
export const kDrawerExitMs = 180;

/**
 * 当前打开的抽屉。
 *
 * 同一时刻只留一只：从列表里连点两行「查看」时，第二个抽屉若叠在上面，关掉一个
 * 露出另一个，用户会以为自己看的是同一条。先关旧的再开新的。
 *
 * 顶掉旧抽屉时走「立即移除」而不是播退场：新抽屉正在入场，旧的一起滑出会让画面
 * 上两只面板同时动。旧抽屉的 `onClose` 也不触发——它没有被用户关掉，用户只是换了
 * 一条看。
 */
let activeDismiss: (() => void) | undefined;

/**
 * 打开一个右侧抽屉，返回关闭函数。
 *
 * 挂在 `document.body` 上而不是页面容器里：页面切走时抽屉不该跟着被替换掉，
 * 而且固定定位不依赖父级有没有 `overflow` / `transform`。
 */
export function openDrawer(options: DrawerOptions): () => void {
  // 先记住触发者，再关旧抽屉：旧抽屉关闭时会把焦点还给**它自己的**触发按钮，
  // 那会把刚点的那一行换掉
  const previousFocus = document.activeElement as HTMLElement | null;
  activeDismiss?.();

  const body = h('div', { class: 'trace-drawer__body' });
  const actions = h('div', { class: 'trace-drawer__actions' });

  /** 页面挂载点：抽屉打开期间给它 `inert`，关闭时摘掉（见下方） */
  let appRoot: HTMLElement | null = null;

  /**
   * 有没有动画能力。
   *
   * 以 `requestAnimationFrame` 为准而不是嗅探测试环境：入场类必须等首帧布局之后
   * 才加得上（同一帧里 `0 → 1` 不触发过渡），没有 rAF 的宿主也不可能跑 CSS 过渡。
   * 拿不到就当作「无动画」，节点挂上即完成、关闭即摘除——这正是降级行为，
   * 不是测试专用分支。
   */
  const animate = typeof globalThis.requestAnimationFrame === 'function';
  const motionMs = animate ? (options.motionMs ?? kDrawerExitMs) : 0;

  let closed = false;
  let finished = false;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  /** 真正摘节点：退场回调与「被新抽屉顶掉」两处共用，先到先得 */
  const finish = () => {
    if (finished) return;
    finished = true;
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
    panel.removeEventListener?.('transitionend', onTransitionEnd);
    detach(root);
    if (activeDismiss === dismiss) activeDismiss = undefined;
  };

  const onTransitionEnd = (event: Event) => {
    // 只认面板自己的 `transform`：卡片、按钮上的过渡会冒泡上来，提前收尾会让面板
    // 在半透明状态下被摘掉
    if ((event as TransitionEvent).target !== panel) return;
    const property = (event as TransitionEvent).propertyName;
    if (property && property !== 'transform') return;
    finish();
  };

  /** 被新抽屉顶掉：不播退场、不还焦点、不回调 `onClose`（用户没有关掉它） */
  const dismiss = () => {
    closed = true;
    finish();
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (activeDismiss === dismiss) activeDismiss = undefined;

    /*
     * 交互锁同步释放，动画只延迟「摘节点」。
     *
     * 反过来的话，用户在 180 ms 里滚动列表、点按钮都没有反应，会以为页面卡死。
     */
    document.body.classList.remove('trace-drawer-open');
    appRoot?.removeAttribute('inert');
    document.removeEventListener?.('keydown', onKey);
    previousFocus?.focus?.();
    options.onClose?.();

    if (!animate) {
      finish();
      return;
    }

    // 拨到退场态：与 `--open` 互斥，样式表据此把遮罩与面板拨回关闭值
    root.classList.remove('trace-drawer--open');
    root.classList.add('trace-drawer--closing');
    panel.addEventListener?.('transitionend', onTransitionEnd);
    exitTimer = setTimeout(finish, motionMs);
  };
  activeDismiss = dismiss;

  const onKey = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape') close();
  };

  // 抽屉关闭后焦点要回到打开它的按钮——上一个 `previousFocus` 已在函数开头取好
  const closeButton = h(
    'button',
    {
      class: 'btn btn--ghost btn--sm',
      type: 'button',
      'aria-label': '关闭',
      onclick: close,
    },
    '关闭',
  );

  const overlay = h('div', { class: 'trace-drawer__overlay', onclick: close });

  const panel = h(
    'div',
    {
      class: 'trace-drawer__panel',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': options.title,
    },
    h(
      'div',
      { class: 'trace-drawer__head' },
      h(
        'div',
        { class: 'trace-drawer__titles' },
        h('h2', { class: 'card__title' }, options.title),
        options.subtitle ? h('p', { class: 'card__desc' }, options.subtitle) : null,
      ),
      closeButton,
    ),
    actions,
    body,
  );

  const root = h('div', { class: 'trace-drawer' }, overlay, panel);
  document.body.appendChild(root);
  document.body.classList.add('trace-drawer-open');
  /**
   * 入场：挂载后**下一帧**再加 `--open`。
   *
   * 同一帧里把「关闭态」与「打开态」连着写，浏览器合并成一次样式计算，过渡不会
   * 触发——面板会直接出现在终点位置。下一帧时首帧布局已提交，`0 → 1` 才是真的变化。
   */
  if (animate) {
    globalThis.requestAnimationFrame(() => {
      // 极快的「打开又关掉」可能已经清了 `--open`：这时不要再拨回去
      if (!closed) root.classList.add('trace-drawer--open');
    });
  } else {
    root.classList.add('trace-drawer--open');
  }
  /**
   * 背景 `inert`：抽屉是模态的，Tab 与读屏都不该走到后面的列表里。
   *
   * 加在页面挂载点 `#app` 上，不是 `body`——抽屉自己也挂在 `body` 上，给 `body`
   * 加 `inert` 会把抽屉一起禁掉，连关都关不了。测试桩里取不到 `#app` 时只剩滚动锁，
   * 那一条由 `body` 的类承担。
   */
  appRoot = (document.querySelector?.('#app') as HTMLElement | null) ?? null;
  appRoot?.setAttribute?.('inert', '');
  document.addEventListener?.('keydown', onKey);
  closeButton.focus?.();

  void options.render(body, actions);
  return close;
}

/* ---------- 摘要与分段 ---------- */

/**
 * 环节的中文名。
 *
 * 键进了库（`receive` / `rule` / `tool` / `model` / `speak`），显示名只在这一侧
 * 映射：改文案不必动数据。
 */
const kStepLabels: Record<string, string> = {
  receive: '收到请求',
  rule: '规则判定',
  tool: '工具调用',
  model: '模型作答',
  speak: '播报',
};

/** 固定顺序：没走到的环节显示为「未发生」，少一行会读成「记录丢了一段」 */
const kStepOrder = ['receive', 'rule', 'tool', 'model', 'speak'];

function outcomeOf(outcome: RequestRow['outcome']): {
  text: string;
  tone: 'ok' | 'bad' | 'warn';
} {
  if (outcome === 'ok') return { text: '成功', tone: 'ok' };
  if (outcome === 'interrupted') return { text: '被中断', tone: 'warn' };
  return { text: '失败', tone: 'bad' };
}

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
 * 分段：按固定顺序排，没走到的环节**明说未发生**。
 *
 * 只画发生过的几段时，用户看到少一行，分不清是「这次没走这一步」还是「记录丢了
 * 一段」——spec 要求环节缺失如实标注。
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

/** 摘要：原话、回答、结局、耗时、工具、失败原因 */
function summaryBlock(row: RequestRow): HTMLElement {
  const outcome = outcomeOf(row.outcome);
  const question = typeof row.question === 'string' ? row.question.trim() : '';
  const answer = typeof row.answer === 'string' ? row.answer.trim() : '';

  return h(
    'div',
    { class: 'trace-drawer__summary' },
    /*
     * 原话与回答放在最上面：打开抽屉的第一件事是确认「这条是不是我要找的那次」，
     * 而那要靠内容认，不是靠时间戳。两行长文本在这里不折叠——抽屉里就是要看全；
     * 逐字的完整正文仍在下面的「本次上下文」。
     */
    question
      ? h(
          'div',
          { class: 'trace-drawer__msg' },
          h('span', { class: 'record__label' }, '用户原话'),
          h('div', { class: 'record__body' }, question),
        )
      : null,
    answer
      ? h(
          'div',
          { class: 'trace-drawer__msg' },
          h('span', { class: 'record__label' }, '最终回答'),
          h('div', { class: 'record__body' }, answer),
        )
      : null,
    h(
      'div',
      { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
      // 入口：看到一条「语音」记录时，用户就不用猜它是不是刚才对音箱说的
      row.source === 'voice' ? badge('neutral', '语音') : badge('neutral', '接口'),
      badge(outcome.tone, outcome.text),
      h('span', { class: 'small muted' }, `总耗时 ${formatDuration(row.durationMs)}`),
      row.tools.length
        ? h(
            'span',
            { class: 'row', style: 'gap:4px;flex-wrap:wrap' },
            h('span', { class: 'small muted' }, '工具：'),
            ...row.tools.map((tool) => code(tool)),
          )
        : h('span', { class: 'small muted' }, '未使用工具'),
      h('span', { class: 'small muted' }, formatClock(row.ts)),
    ),
    row.error ? notice('bad', h('div', { class: 'small' }, `失败原因：${row.error}`)) : null,
  );
}

/* ---------- 抽屉内容 ---------- */

type DetailState =
  | { kind: 'loading' }
  | { kind: 'loaded'; data: RequestDetailResponse }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'evicted'; reason: string }
  | { kind: 'not-found'; reason: string }
  | { kind: 'error'; reason: string };

export interface TraceDrawerOptions {
  traceId: string;
  onUnauthorized: () => void;
  /** 列表里已有的那一行：详情读不到时摘要仍要能画出来 */
  row?: RequestRow;
  /** 打开时的附加说明（调试页可传「刚才那句」之类） */
  subtitle?: string;
}

/**
 * 打开一条链路的抽屉。**两个页面共用的唯一入口**。
 *
 * 摘要与上下文并行加载：摘要先画出来（用户马上知道这次成没成），上下文区自己
 * 走加载/失败/删除/清空，不影响摘要。
 */
export function openTraceDrawer(options: TraceDrawerOptions): () => void {
  let detail: DetailState = { kind: 'loading' };
  let bodyEl: HTMLElement | undefined;
  let contextHandle: { reload: () => Promise<void> } | undefined;
  let contextSlot: HTMLElement | undefined;

  const paint = () => {
    if (!bodyEl || !contextSlot) return;
    // 先摘要（哪一步慢 / 失败），再逐字原文（那一步到底发了什么）
    render(bodyEl, summarySection(detail), contextSlot);
  };

  const summarySection = (state: DetailState): HTMLElement => {
    if (state.kind === 'loading') {
      return h('section', { class: 'trace-drawer__section' }, loading('正在读取链路摘要…'));
    }

    const row = state.kind === 'loaded' ? (state.data.request ?? options.row) : options.row;

    if (state.kind === 'loaded') {
      const steps = state.data.request?.steps ?? [];
      return h(
        'section',
        { class: 'trace-drawer__section' },
        row ? summaryBlock(row) : null,
        h('div', { class: 'trace-drawer__label' }, '链路分段（按发生顺序）'),
        steps.length
          ? stepsBlock(steps)
          : h('div', { class: 'small muted' }, '服务端没有返回分段。'),
      );
    }

    if (state.kind === 'unavailable') {
      return h(
        'section',
        { class: 'trace-drawer__section' },
        notice(
          'bad',
          h(
            'div',
            null,
            h('div', null, '请求记录存储当前不可用，读不到这一条的摘要与分段。'),
            h('div', { class: 'small' }, state.reason),
            h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              '记忆目录不可写或运行时缺少 node:sqlite 时会这样。逐字提示词在下面单独加载，可能仍可看。',
            ),
          ),
        ),
        row ? summaryBlock(row) : null,
      );
    }

    if (state.kind === 'evicted') {
      return h(
        'section',
        { class: 'trace-drawer__section' },
        notice(
          'warn',
          h(
            'div',
            null,
            h('div', null, '这一条链路的摘要与分段已被清理。'),
            h('div', { class: 'small' }, state.reason),
            h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              h(
                'div',
                null,
                '它已超出',
                settingLink('requests.maxRows', '「请求记录保留条数」'),
                '的保留范围。逐字提示词按另一个上限保留，可能仍在下面。',
              ),
            ),
          ),
        ),
        row ? summaryBlock(row) : null,
      );
    }

    if (state.kind === 'not-found') {
      return h(
        'section',
        { class: 'trace-drawer__section' },
        empty(
          '没有这条链路的记录。',
          h(
            'div',
            null,
            state.reason,
            h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              '标识可能属于另一个进程，或格式不对。逐字提示词在下面单独加载。',
            ),
          ),
        ),
      );
    }

    return h(
      'section',
      { class: 'trace-drawer__section' },
      empty(
        '读取链路摘要失败。',
        h(
          'div',
          null,
          state.reason,
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '逐字提示词在下面单独加载，摘要失败不影响它。',
          ),
        ),
      ),
      row ? summaryBlock(row) : null,
    );
  };

  const loadDetail = async () => {
    detail = { kind: 'loading' };
    paint();
    try {
      const data = await fetchRequest(options.traceId);
      if (data.disabled) {
        detail = { kind: 'unavailable', reason: data.reason ?? '请求记录存储当前不可用。' };
      } else {
        detail = { kind: 'loaded', data };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      // 410 与 404 的处置完全不同：前者是「被清理」，后者是「标识不对」
      if (error instanceof ApiError && error.status === 410) {
        detail = { kind: 'evicted', reason: error.message };
      } else if (error instanceof ApiError && error.status === 404) {
        detail = { kind: 'not-found', reason: error.message };
      } else {
        detail = { kind: 'error', reason: describeFailure(error) };
      }
    }
    paint();
  };

  return openDrawer({
    title: '本次调用',
    subtitle: `${options.traceId}${options.subtitle ? ` · ${options.subtitle}` : ''}`,
    render: async (body, actions) => {
      bodyEl = body;
      contextSlot = h('div');
      paint();

      // 上下文区独立加载、独立失败：摘要挂了它照样能读，反之亦然
      contextHandle = mountRequestContext(contextSlot, {
        traceId: options.traceId,
        onUnauthorized: options.onUnauthorized,
        embedded: true,
      });
      // 挂载本身只画加载态；真正拉数据要显式触发，才能让「重新读取」复用同一个句柄
      void contextHandle.reload();

      render(
        actions,
        h(
          'button',
          {
            class: 'btn btn--outline btn--sm',
            type: 'button',
            onclick: () => {
              void loadDetail();
              void contextHandle?.reload();
            },
          },
          '重新读取',
        ),
      );

      await loadDetail();
    },
  });
}

function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败';
  }
  if (error instanceof ApiError) return `服务返回 ${error.status}：${error.message}`;
  return (error as Error)?.message ?? '未知错误';
}
