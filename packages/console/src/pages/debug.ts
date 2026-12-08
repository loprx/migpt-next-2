/**
 * 调试页。
 *
 * 两个动作页签各自复用既有接口：提问走 `POST /ask`、播报走 `POST /say`（proposal 的边界：
 * 不新增任何后端路由）。这一页的价值是「验证一次改动真的生效」的最短路径，
 * 所以每个细节都围绕一件事：**界面显示必须和服务端实际做的事一致**。
 *
 * 三处刻意的克制：
 * - `speak` 永远显式传，不依赖服务端默认值 true，否则开关关了但请求里没这个字段，
 *   界面就会说谎（spec 明确要求）；
 * - 播报成功只写「播报请求已发出」，不写「已播放完成」——接口返回成功只代表指令发出；
 * - 记录只存模块级数组（design D5），刷新即清空，文案不暗示「已保存」。
 */

import { ApiError, type Health, UnauthorizedError, ask, fetchHealth, say } from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatClock, formatDuration } from '../format.js';
import { currentTarget, navigate, onSubLocation, replaceSub } from '../router.js';
import { settingLink } from '../setting-links.js';
import { openTraceDrawer } from '../trace-drawer.js';
import { badge, card, empty, notice } from '../ui.js';

type RecordKind = 'ask' | 'say';

interface DebugRecord {
  id: number;
  kind: RecordKind;
  at: number;
  /** 用户提交的原文 */
  text: string;
  /** 成功时的回答（仅 ask） */
  answer?: string;
  /** 本次是否真的让音箱朗读（仅 ask） */
  spoke?: boolean;
  /** 失败原因；有值表示这条记录没成功 */
  error?: string;
  durationMs: number;
  /**
   * 本次请求的链路标识。
   *
   * 成功与失败都可能有：服务端在响应体里给了就用它，失败时从 `ApiError` 上取。
   * 老版本服务端没有这个字段，记录里就是 `undefined`——那时不渲染跳转按钮，
   * 而不是渲染一个点了没反应的按钮。
   */
  traceId?: string;
}

/**
 * 本次会话的调试记录。
 *
 * 只放在内存里（design D5）：服务端还没有请求记录接口，前端若存进 localStorage
 * 就会造出一个「看着像持久日志、其实是浏览器缓存」的东西，与后续真正的记录功能语义冲突。
 *
 * 条数上限**不写死数字**：它跟着 `/health` 的 `requests.records.maxRows`（设置页
 * 「请求记录保留条数」）走，页面上看到的「最多保留 N 条」与服务端真正会留下的条数
 * 同源。读不到时才退回 50——那说明服务端是老版本或 `/health` 此刻不可用，页面至少
 * 不能因为一个数字而打不开。
 */
const records: DebugRecord[] = [];
const kFallbackMaxRecords = 50;
let maxRecords = kFallbackMaxRecords;
/** 上限是否真的来自服务端；决定说明文案里能不能写「跟随…」 */
let maxRecordsFromServer = false;

/**
 * 用 `/health` 的生效配置校准页面上限。
 *
 * 不读 `GET /settings`：它需要鉴权，而调试页本身可以在只开 `/api` 的实例上使用；
 * `/health` 免鉴权且已经在别处承担「实际生效值」的角色（`maxRows` 被钳到上限时
 * 也由它给出真实值）。
 */
function applyRecordsLimit(health: Health) {
  const value = health.requests?.records?.maxRows;
  const known = typeof value === 'number' && Number.isFinite(value) && value >= 1;
  maxRecords = known ? Math.floor(value as number) : kFallbackMaxRecords;
  maxRecordsFromServer = known;
  if (records.length > maxRecords) records.length = maxRecords;
}

/** 读不到 `/health` 时回到「没有服务端值」的状态，说明文案不能继续冒充跟随设置 */
function resetRecordsLimit() {
  maxRecords = kFallbackMaxRecords;
  maxRecordsFromServer = false;
  if (records.length > maxRecords) records.length = maxRecords;
}

let nextId = 1;

/**
 * 朗读开关的当前状态。
 *
 * 默认关闭：调试时最常做的是「问一句看回答对不对」，不该每次都惊动音箱。
 * 存在模块级而不是 DOM 里，是为了切到别的页面再回来时保持用户上次的选择，
 * 而开关本身始终在界面上可见（spec 要求状态可直接读出）。
 */
let speakEnabled = false;

function pushRecord(record: Omit<DebugRecord, 'id'>) {
  records.unshift({ ...record, id: nextId++ });
  if (records.length > maxRecords) records.length = maxRecords;
}

/** 把异常翻译成用户能照着做的下一步，而不是只丢一句 message */
function describeFailure(error: unknown): { tone: 'bad' | 'warn'; title: string; detail: string } {
  if (error instanceof ApiError && error.status === 0) {
    return {
      tone: 'bad',
      title: '请求没有发出。',
      detail: '网络或服务连接失败，请确认服务仍在运行、地址没变。',
    };
  }

  if (error instanceof ApiError) {
    /**
     * 503 有**两处**来源，下一步完全不同，不能合成一句话说：
     *
     * 1. `assertConfigured()`——缺环境变量，message 里带着缺哪几个。这一步的下一步
     *    是去应用设置里补齐；
     * 2. `speak()`——音箱通道没就绪（MiNA / MiOT 都没初始化，通常是小米账号没登录
     *    成功）。配置其实是齐的，让用户去补环境变量等于指错方向。
     *
     * 区分依据是 message 里有没有「配置不完整」这个 `assertConfigured` 的前缀。
     * 不靠状态码是因为两处都是 503；也不靠「有没有列变量名」，那句提示的措辞一变
     * 判断就失效——所以这里跟着服务端那句固定的前缀走。
     */
    if (error.status === 503) {
      const isConfig = /配置不完整/.test(error.message);
      return isConfig
        ? { tone: 'warn', title: '服务拒绝执行：配置不完整。', detail: error.message }
        : {
            tone: 'warn',
            title: '音箱通道还没就绪。',
            detail: `${error.message}。多半是小米账号没登录成功，先看概览页的「音箱通道」状态；只想要文字回答可以把「请音箱朗读」关掉。`,
          };
    }
    return { tone: 'bad', title: `服务返回 ${error.status}。`, detail: error.message };
  }

  return { tone: 'bad', title: '提交失败。', detail: (error as Error)?.message ?? '未知错误' };
}

/** 失败时统一补一句「输入还在」，避免用户以为要重打一遍 */
function failureNotice(error: unknown): HTMLElement {
  const { tone, title, detail } = describeFailure(error);
  return notice(
    tone,
    h(
      'div',
      null,
      h('div', null, title),
      h('div', { class: 'small', style: 'margin-top:4px' }, detail),
      h('div', { class: 'small', style: 'margin-top:6px' }, '输入内容已保留，可直接修改后重试。'),
    ),
  );
}

/* ---------- 提问面板 ---------- */

function askPanel(options: { onUnauthorized: () => void; afterChange: () => void }): HTMLElement {
  const input = h('textarea', {
    class: 'textarea',
    rows: '3',
    placeholder: '例如：今天北京天气怎么样',
    spellcheck: 'false',
  }) as HTMLTextAreaElement;

  const submit = h(
    'button',
    { class: 'btn btn--primary', type: 'submit' },
    '发送问题',
  ) as HTMLButtonElement;

  // 开关状态直接显示在标签文字里，不让人回忆上次的取值
  const switchLabel = h('span');
  const checkbox = h('input', {
    type: 'checkbox',
    checked: speakEnabled,
    onchange: (event: Event) => {
      speakEnabled = (event.target as HTMLInputElement).checked;
      paintSwitch();
    },
  }) as HTMLInputElement;

  function paintSwitch() {
    switchLabel.textContent = speakEnabled
      ? '用音箱朗读回复（已开启）'
      : '用音箱朗读回复（已关闭）';
  }
  paintSwitch();

  const toggle = h(
    'label',
    { class: 'switch-row' },
    h(
      'span',
      { class: 'switch' },
      checkbox,
      h('span', { class: 'switch__track' }),
      h('span', { class: 'switch__thumb' }),
    ),
    switchLabel,
  );

  const result = h('div', { class: 'stack', style: 'gap:10px' });

  const setBusy = (busy: boolean) => {
    submit.disabled = busy;
    input.disabled = busy;
    submit.textContent = busy ? '正在生成回复…' : '发送问题';
  };

  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) {
          render(result, notice('warn', '请先输入一个问题。'));
          input.focus();
          return;
        }

        setBusy(true);
        render(
          result,
          notice('info', '正在生成回复，请稍候。这一句可能要等几秒（联网搜索会更久）。'),
        );

        const startedAt = Date.now();
        try {
          // speak 严格取自开关（spec 要求「关闭时不占用音箱」必须真的体现在请求里）
          const data = await ask(text, speakEnabled);
          const durationMs = Date.now() - startedAt;

          pushRecord({
            kind: 'ask',
            at: startedAt,
            text,
            answer: data.answer,
            spoke: data.spoke,
            durationMs,
            traceId: data.traceId,
          });

          render(
            result,
            notice(
              'ok',
              h(
                'div',
                null,
                h(
                  'div',
                  { class: 'row', style: 'gap:6px' },
                  badge('ok', '已回复'),
                  data.spoke
                    ? badge('neutral', '已请音箱朗读')
                    : badge('neutral', '仅文字，未占用音箱'),
                  h('span', { class: 'small' }, `耗时 ${formatDuration(durationMs)}`),
                ),
                h('div', { class: 'small', style: 'margin-top:8px' }, '问题'),
                h('div', { class: 'record__body' }, text),
                h('div', { class: 'small', style: 'margin-top:8px' }, '回答'),
                h('div', { class: 'record__body' }, data.answer),
              ),
            ),
          );
          options.afterChange();
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            options.onUnauthorized();
            return;
          }
          pushRecord({
            kind: 'ask',
            at: startedAt,
            text,
            error: (error as Error)?.message,
            durationMs: Date.now() - startedAt,
            // 失败那次最需要看链路：错误响应同样带着服务端分配的标识
            traceId: error instanceof ApiError ? error.traceId : undefined,
          });
          // 不清空输入框：spec 要求失败后问题保持不变
          render(result, failureNotice(error));
          options.afterChange();
        } finally {
          setBusy(false);
        }
      },
    },
    h('div', { class: 'field' }, input),
    h('div', { class: 'row row--between' }, toggle, submit),
    result,
  );

  return form;
}

/* ---------- 播报面板 ---------- */

function sayPanel(options: { onUnauthorized: () => void; afterChange: () => void }): HTMLElement {
  const input = h('textarea', {
    class: 'textarea',
    rows: '2',
    placeholder: '例如：现在几点啦',
    spellcheck: 'false',
  }) as HTMLTextAreaElement;

  const submit = h(
    'button',
    { class: 'btn btn--outline', type: 'submit' },
    '播报文本',
  ) as HTMLButtonElement;
  const result = h('div', { class: 'stack', style: 'gap:10px' });

  const setBusy = (busy: boolean) => {
    submit.disabled = busy;
    input.disabled = busy;
    submit.textContent = busy ? '正在发送…' : '播报文本';
  };

  const form = h(
    'form',
    {
      class: 'stack',
      onsubmit: async (event: Event) => {
        event.preventDefault();
        const text = input.value.trim();
        if (!text) {
          render(result, notice('warn', '请先输入要播报的文本。'));
          input.focus();
          return;
        }

        setBusy(true);
        render(result, notice('info', '正在发送播报请求…'));

        const startedAt = Date.now();
        try {
          const data = await say(text);
          const durationMs = Date.now() - startedAt;
          pushRecord({ kind: 'say', at: startedAt, text, durationMs, traceId: data.traceId });

          // 只说「请求已发出」：接口成功返回的是「指令已发出」，
          // 音箱有没有真的出声、有没有播完，这里拿不到证据，就不能替它承诺。
          render(
            result,
            notice(
              'ok',
              h(
                'div',
                null,
                h(
                  'div',
                  { class: 'row', style: 'gap:6px' },
                  badge('ok', '播报请求已发出'),
                  h('span', { class: 'small' }, `耗时 ${formatDuration(durationMs)}`),
                ),
                h('div', { class: 'small', style: 'margin-top:8px' }, '播报文本'),
                h('div', { class: 'record__body' }, data.spoke ?? text),
                h(
                  'div',
                  { class: 'small', style: 'margin-top:6px' },
                  '接口的「成功」只代表播放指令已发出。音箱是否真的出声，以现场为准。',
                ),
              ),
            ),
          );
          options.afterChange();
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            options.onUnauthorized();
            return;
          }
          pushRecord({
            kind: 'say',
            at: startedAt,
            text,
            error: (error as Error)?.message,
            durationMs: Date.now() - startedAt,
            traceId: error instanceof ApiError ? error.traceId : undefined,
          });
          render(result, failureNotice(error));
          options.afterChange();
        } finally {
          setBusy(false);
        }
      },
    },
    h('div', { class: 'field' }, input),
    h('div', { class: 'row' }, submit),
    result,
  );

  return form;
}

/* ---------- 临时记录 ---------- */

function recordsCard(options: { onUnauthorized: () => void }): HTMLElement {
  const rows: Child[] =
    records.length === 0
      ? [
          empty(
            '本次会话还没有调试记录。',
            '在上面的面板提交一次提问或播报，结果会追加到这里。记录只存在当前页面内存里，刷新即清空。',
          ),
        ]
      : records.map((item) =>
          h(
            'div',
            { class: 'record' },
            h(
              'div',
              { class: 'record__head' },
              badge('neutral', item.kind === 'ask' ? '提问' : '播报'),
              item.error ? badge('bad', '失败') : badge('ok', '成功'),
              item.kind === 'ask' && !item.error
                ? badge('neutral', item.spoke ? '已朗读' : '未朗读')
                : null,
              h('span', null, formatClock(item.at)),
              h('span', null, formatDuration(item.durationMs)),
            ),
            h('div', { class: 'record__label' }, item.kind === 'ask' ? '问题' : '文本'),
            h('div', { class: 'record__body' }, item.text),
            item.answer
              ? h('div', { class: 'record__label', style: 'margin-top:6px' }, '回答')
              : null,
            item.answer ? h('div', { class: 'record__body' }, item.answer) : null,
            item.error
              ? h(
                  'div',
                  { class: 'record__label', style: 'margin-top:6px' },
                  `失败原因：${item.error}`,
                )
              : null,
            /**
             * 「查看本次调用」：在右侧抽屉里就地打开这一次，不跳页。
             *
             * 成功与失败都渲染（失败时服务端同样给了标识），拿不到标识时**不渲染**：
             * 一个点了没反应的按钮比没有按钮更糟。
             */
            item.traceId
              ? h(
                  'div',
                  { class: 'row', style: 'gap:8px;margin-top:8px;flex-wrap:wrap' },
                  h(
                    'button',
                    {
                      class: 'btn btn--outline btn--sm',
                      type: 'button',
                      // 抽屉而不是跳页：刚问完这一句，输入框与结果都还在原位，
                      // 跳走会把「刚才那条」的位置丢掉
                      onclick: () =>
                        openTraceDrawer({
                          traceId: item.traceId as string,
                          subtitle: item.kind === 'ask' ? '提问' : '播报',
                          onUnauthorized: options.onUnauthorized,
                        }),
                    },
                    '查看本次调用',
                  ),
                  h('span', { class: 'small muted mono' }, item.traceId),
                )
              : null,
          ),
        );

  return card(
    {
      title: '本次会话记录',
      desc: maxRecordsFromServer
        ? `仅本次会话，刷新即清空（最多保留 ${maxRecords} 条，跟随设置页「请求记录保留条数」）`
        : `仅本次会话，刷新即清空（最多保留 ${maxRecords} 条）`,
      flush: true,
    },
    h(
      'div',
      { class: 'stack', style: 'gap:12px; padding:12px 16px' },
      notice(
        'info',
        h(
          'div',
          null,
          h(
            'div',
            null,
            '上面的记录只活在当前页面里，刷新即清空；但每次提问都会写入服务端的请求记录，可点「查看本次调用」在右侧抽屉里看这一次。',
          ),
          h(
            'div',
            { class: 'small', style: 'margin-top:4px' },
            h(
              'div',
              null,
              '抽屉里能看到这次实际发给模型的 JSON（模型名、messages、tools）、模型输出、每次工具调用的完整入参与结果、以及最终回答。逐字内容由「请求上下文」采集，关着时抽屉里只有摘要——那时去设置页「记录与缓存」组打开',
              settingLink('requests.context.enabled', '「请求上下文」'),
              '，保存即生效。',
            ),
          ),
        ),
      ),
    ),
    ...rows,
  );
}

/* ---------- 页面 ---------- */

/**
 * 动作页签。
 *
 * 顺序即页签顺序。新增调试动作只往这个数组里追加一项——页面高度不随动作数量增长，
 * 这正是从「上下摞卡片」改成页签的原因。
 *
 * `desc` 写在卡片说明里而不是页签上：页签要短，接口路径这类信息跟着当前选中项走。
 */
const tabs = [
  {
    id: 'ask' as const,
    label: '提问',
    desc: '调用 POST /api/ask：和音箱听到一句话时走同一条链路（工具与联网搜索都生效）',
    panel: askPanel,
  },
  {
    id: 'say' as const,
    label: '播报',
    desc: '调用 POST /api/say：只让音箱念一段文字，不经过模型',
    panel: sayPanel,
  },
];

export function renderDebug(container: HTMLElement, options: { onUnauthorized: () => void }) {
  // 记录变化后只重绘记录卡片，不重绘页签里的面板——否则输入框和刚出的结果都会丢
  const recordsSlot = h('div');
  const paintRecords = () => render(recordsSlot, recordsCard(options));
  paintRecords();

  /**
   * 用 `/health` 校准「最多保留 N 条」。
   *
   * 失败不影响这一页：读不到就沿用上一次的上限（首次为 50）并把记录卡重画一次，
   * 让说明文案回到「没拿到服务端值」的样子。不在这里弹告警——调试页的主线是
   * 提问与播报，一个只影响说明文案的请求失败不值得占着版面。
   */
  void fetchHealth()
    .then((health) => {
      applyRecordsLimit(health);
      paintRecords();
    })
    .catch(() => {
      resetRecordsLimit();
      paintRecords();
    });

  /**
   * 首屏页签：地址栏里的子定位（`#/debug/say`）优先，认不出就用「提问」。
   *
   * 页签选中态写进 URL 是为了「复制给同事」和「刷新后还停在那一页」——两者都靠
   * 地址栏。地址里是个不认识的键时不报错，回落到第一个页签。
   */
  const firstTabId = tabs[0]?.id ?? 'ask';
  const subFromUrl = (sub: string | undefined) =>
    tabs.find((tab) => tab.id === sub)?.id ?? firstTabId;
  let active: (typeof tabs)[number]['id'] = subFromUrl(currentTarget().sub);

  /**
   * 两个面板只构建一次、始终挂在 DOM 上，切换只翻 `hidden`。
   *
   * 与 JSON 树的「树/原文」切换同一条理由：重建面板会丢掉用户正在打的字和上一次的
   * 结果，而「切过去看一眼别的、再切回来接着改」正是调试时最常见的动作。
   */
  const panels = tabs.map((tab) => ({
    id: tab.id,
    el: h(
      'div',
      { hidden: tab.id !== active, 'data-panel': tab.id },
      tab.panel({ onUnauthorized: options.onUnauthorized, afterChange: paintRecords }),
    ),
  }));

  const descSlot = h('p', { class: 'card__desc' });
  const tabList = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '调试动作' });

  const paintTabs = () => {
    render(
      tabList,
      ...tabs.map((tab) =>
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
              // 选中态同步进地址栏：复制链接、刷新都回到同一个动作。
              // 用 replace 而不是新增历史：连点几下页签不该堆出一串「后退」记录
              replaceSub('debug', tab.id === firstTabId ? undefined : tab.id);
              paintTabs();
            },
          },
          tab.label,
        ),
      ),
    );

    for (const panel of panels) panel.el.hidden = panel.id !== active;
    descSlot.textContent = tabs.find((tab) => tab.id === active)?.desc ?? '';
  };
  paintTabs();

  /**
   * 页面已经在屏幕上时，别处 `navigate('debug', false, 'say')` 只切页签、不整页重画。
   * 与设置页同一条回调协议：重画会丢掉输入框里的问题。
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
      h(
        'div',
        { class: 'page-head' },
        h(
          'div',
          null,
          h('h1', { class: 'page-head__title' }, '调试'),
          h('p', { class: 'page-head__desc' }, '直接驱动音箱：问一句看它答什么，或让它念一段文字'),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn btn--ghost btn--sm',
              type: 'button',
              onclick: () => navigate('overview'),
            },
            '去概览看通道状态',
          ),
        ),
      ),
      // 页签与请求记录页用同一种排法：页签条在卡片外面、内容在卡片里。
      // 两页的页签长一样、位置也一样，用户不必分辨「这一页的页签是浮在卡片角上还是贴在上面」
      h('div', { class: 'row' }, tabList),
      card(
        // 标题由页签承担：卡片里再写一次「提问」会出现两个同名标题
        { descNode: descSlot },
        h('div', { class: 'stack', style: 'gap:12px' }, ...panels.map((panel) => panel.el)),
      ),
      recordsSlot,
    ),
  );
}
