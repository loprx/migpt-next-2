/**
 * 调试页。
 *
 * 两个面板各自复用既有接口：提问走 `POST /ask`、播报走 `POST /say`（proposal 的边界：
 * 不新增任何后端路由）。这一页的价值是「验证一次改动真的生效」的最短路径，
 * 所以每个细节都围绕一件事：**界面显示必须和服务端实际做的事一致**。
 *
 * 三处刻意的克制：
 * - `speak` 永远显式传，不依赖服务端默认值 true，否则开关关了但请求里没这个字段，
 *   界面就会说谎（spec 明确要求）；
 * - 播报成功只写「播报请求已发出」，不写「已播放完成」——接口返回成功只代表指令发出；
 * - 记录只存模块级数组（design D5），刷新即清空，文案不暗示「已保存」。
 */

import { ApiError, UnauthorizedError, ask, say } from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatClock, formatDuration } from '../format.js';
import { navigate } from '../router.js';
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
}

/**
 * 本次会话的调试记录。
 *
 * 上限 50 条：这一页是排障用的，不是日志系统，超过几十条之后人也不会再往下翻。
 * 只放在内存里（design D5）：服务端还没有请求记录接口，前端若存进 localStorage
 * 就会造出一个「看着像持久日志、其实是浏览器缓存」的东西，与后续真正的记录功能语义冲突。
 */
const records: DebugRecord[] = [];
const kMaxRecords = 50;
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
  if (records.length > kMaxRecords) records.length = kMaxRecords;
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

  return card(
    {
      title: '提问',
      desc: '调用 POST /api/ask：和音箱听到一句话时走同一条链路（工具与联网搜索都生效）',
    },
    form,
  );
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
          pushRecord({ kind: 'say', at: startedAt, text, durationMs });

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

  return card(
    {
      title: '播报',
      desc: '调用 POST /api/say：只让音箱念一段文字，不经过模型',
    },
    form,
  );
}

/* ---------- 临时记录 ---------- */

function recordsCard(): HTMLElement {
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
          ),
        );

  return card(
    {
      title: '本次会话记录',
      desc: `仅本次会话，刷新即清空（最多保留 ${kMaxRecords} 条）`,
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
          h('div', null, '这些记录只活在当前页面里，不会写入服务端，也没有「已保存」。'),
          h(
            'div',
            { class: 'small', style: 'margin-top:4px' },
            '完整的请求记录、工具调用与调用链属于后续变更（服务端目前没有对应接口）。本版只保留本次会话的提交结果。',
          ),
        ),
      ),
    ),
    ...rows,
  );
}

/* ---------- 页面 ---------- */

export function renderDebug(container: HTMLElement, options: { onUnauthorized: () => void }) {
  // 记录变化后只重绘记录卡片，不重绘两个面板——否则输入框和刚出的结果都会丢
  const recordsSlot = h('div');
  const paintRecords = () => render(recordsSlot, recordsCard());
  paintRecords();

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
      askPanel({ onUnauthorized: options.onUnauthorized, afterChange: paintRecords }),
      sayPanel({ onUnauthorized: options.onUnauthorized, afterChange: paintRecords }),
      recordsSlot,
    ),
  );
}
