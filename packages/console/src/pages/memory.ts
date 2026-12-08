/**
 * 记忆页。
 *
 * # 这一页要回答什么
 *
 * 「它现在到底记得我什么」——以及「记错了怎么改」。所以页面的重点不是把四个数字
 * 摆出来，而是让**每一条可纠正的内容都能在页面上被纠正**：
 *
 * 1. 长期事实逐条列出，且能删（删完自动写负样本，下一次蒸馏不会再把它抽回来）。
 * 2. 否定样本单独可见——它是「为什么这条它再也不提了」的唯一解释。
 * 3. 注入片段可预览——「它怎么突然记得这个」和「它为什么没记住」都在这里看清。
 *
 * # 为什么不把四类合成一个「共 N 条」
 *
 * 工作记忆、情节、事实是三套**独立保留期**：工作记忆只看最近 600 秒，情节按天，
 * 事实永不过期。合成一个总数后，用户看到数字变小会以为「记忆丢了」，实际只是
 * 工作记忆正常过期。所以四类各自成区、各自说明自己的保留语义。
 *
 * # 「不可用」有三种，文案必须分开
 *
 * 开关关了（`MEMORY_ENABLED=0`）、存储打不开（目录不可写、缺运行时依赖）、以及
 * 「开着但还没有内容」。前两种要去改配置，第三种只需要多用几次——服务端用
 * `disabled` + `reason` 表达前两种，用 `layers` 表达某一层没开。这一页必须把三种
 * 都区分开，否则「0 条」会被读成「功能坏了」。
 */

import {
  ApiError,
  type MemoryFact,
  type MemoryFactsResponse,
  type MemoryStats,
  UnauthorizedError,
  clearMemory,
  deleteMemoryFact,
  fetchMemoryFacts,
  fetchMemoryStats,
  previewMemoryFragment,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatTime } from '../format.js';
import { card, code, empty, kv, loading, notice, stateDot } from '../ui.js';

/** 把异常翻译成下一步，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) {
    // 400/409 的消息里带着可以直接照办的线索（缺 q 参数、值不匹配的当前值）
    return `服务返回 ${error.status}：${error.message}`;
  }
  return (error as Error)?.message ?? '未知错误';
}

/** 毫秒时间戳 → 本地时间；事实与否定样本的时间都是毫秒，不是 ISO */
function formatStamp(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return formatTime(new Date(ms).toISOString());
}

/** 置信度按百分比显示：0.6 与 0.9 的差别对判断「这句话可信吗」很关键 */
function formatConfidence(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const clamped = Math.min(1, Math.max(0, value));
  return `${Math.round(clamped * 100)}%`;
}

/**
 * 四类内容的说明。
 *
 * `switchName` 是「没开」时唯一有用的下一步，所以每一类都要带上；工作记忆跟着
 * 记忆总开关走，没有自己的开关。
 */
const kLayers = [
  {
    key: 'turns' as const,
    label: '工作记忆',
    desc: '最近若干轮对话，超过静默时长（默认 600 秒）即过期',
    switchName: 'MEMORY_ENABLED',
  },
  {
    key: 'episode' as const,
    label: '情节',
    desc: '对话结束后的摘要，按天保留，用于隔天召回',
    switchName: 'MEMORY_EPISODE_ENABLED',
  },
  {
    key: 'facts' as const,
    label: '长期事实',
    desc: '跨对话记住的属性与偏好，不过期，有置信度',
    switchName: 'MEMORY_FACTS_ENABLED',
  },
];

/** 记忆整体不可���时的说明卡：把「关了」和「打不开」分开 */
function unavailableCard(stats: MemoryStats): HTMLElement {
  const reason = stats.reason ?? '';
  // 服务端对这两种情况给的 reason 措辞不同，这里只按内容分色，不猜具体实现
  const isOff = /MEMORY_ENABLED\s*=\s*0/.test(reason);

  return card(
    { title: '记忆' },
    notice(
      isOff ? 'info' : 'bad',
      h(
        'div',
        null,
        h('div', null, isOff ? '记忆已被关闭。' : '记忆存储不可用。'),
        reason ? h('div', { class: 'small' }, reason) : null,
        h(
          'div',
          { class: 'small', style: 'margin-top:6px' },
          isOff
            ? '关闭后对话不带任何记忆，其余功能不受影响。要打开，请把 /data/app.yaml 里的 memory.enabled 设为 true（或去掉 MEMORY_ENABLED=0）后重启。'
            : '记忆目录不可写或运行时缺少 node:sqlite 时会这样。此时对话不会带上任何记忆；排查目录权限与运行时版本后再重启。',
        ),
      ),
    ),
  );
}

/** 统计区：四类各自一格，另有蒸馏预算与库位置 */
export function statsCard(
  stats: MemoryStats,
  actions: { onClearAll: () => void; onClearKeepTurns: () => void; busy: boolean },
): HTMLElement {
  const layers = stats.layers ?? { turns: true, episode: true, facts: true };
  const counts: Record<string, number | undefined> = {
    turns: stats.turns,
    episode: stats.episodes,
    facts: stats.facts,
  };

  const blocks: Child[] = kLayers.map((layer) => {
    const enabled = layers[layer.key] !== false;
    const count = counts[layer.key];
    // 没开时绝不给「0 条」：那会让人去翻库文件找一个并不存在的 bug
    const state = enabled
      ? count === undefined
        ? stateDot('idle', '—')
        : count === 0
          ? stateDot('idle', '0 条（还没有内容）')
          : stateDot('ok', `${count} 条`)
      : stateDot('warn', `未启用（${layer.switchName}）`);

    return h(
      'div',
      { class: 'stack', style: 'gap:4px' },
      h('div', { class: 'field__label' }, layer.label),
      state,
      h('div', { class: 'small muted' }, layer.desc),
    );
  });

  const negativesEnabled = layers.facts !== false;
  blocks.push(
    h(
      'div',
      { class: 'stack', style: 'gap:4px' },
      h('div', { class: 'field__label' }, '否定样本'),
      negativesEnabled
        ? (stats.negatives ?? 0) === 0
          ? stateDot('idle', '0 条（还没有否定过）')
          : stateDot('ok', `${stats.negatives} 条`)
        : stateDot('warn', '未启用（MEMORY_FACTS_ENABLED）'),
      h('div', { class: 'small muted' }, '用户明确否定过的值，用来挡住下一次蒸馏'),
    ),
  );

  const distill = stats.distill;
  const meta: Child[] = [
    kv([
      [
        '蒸馏',
        distill?.enabled
          ? stateDot('ok', `已启用，今日 ${distill.usedToday} / ${distill.dailyBudget} 次`)
          : stateDot('warn', '未启用（MEMORY_DISTILL_ENABLED）'),
      ],
      ['记忆库', stats.dir ? code(stats.dir) : '—'],
    ]),
  ];

  if (!distill?.enabled) {
    meta.push(
      notice(
        'info',
        h(
          'div',
          null,
          h('div', null, '蒸馏未启用：不会产生新的摘要与事实。'),
          h(
            'div',
            { class: 'small' },
            '工作记忆与召回仍在工作。要让它从对话里自动提取摘要与事实，请把 memory.distill.enabled 设为 true（或设 MEMORY_DISTILL_ENABLED=1）后重启。',
          ),
        ),
      ),
    );
  }

  return card(
    {
      title: '记忆概览',
      desc: '四类内容保留期不同，各自计数',
      actions: h(
        'div',
        { class: 'row' },
        h(
          'button',
          {
            class: 'btn btn--outline btn--sm',
            type: 'button',
            disabled: actions.busy,
            onclick: actions.onClearKeepTurns,
          },
          '清除摘要与事实',
        ),
        h(
          'button',
          {
            class: 'btn btn--danger btn--sm',
            type: 'button',
            disabled: actions.busy,
            onclick: actions.onClearAll,
          },
          '清除全部',
        ),
      ),
    },
    h('div', { class: 'stack' }, h('div', { class: 'grid-2' }, ...blocks), ...meta),
  );
}

/** 事实区：逐条显示键、值、可信度、时间与旧值数量，并可删除 */
export function factsCard(
  state:
    | { kind: 'loading' }
    | { kind: 'disabled'; reason?: string }
    | { kind: 'error'; message: string }
    | { kind: 'list'; data: MemoryFactsResponse },
  actions: {
    /** 点「删除」：进入待确认状态（必须显式确认，删错了它就会记错事） */
    onAskDelete: (fact: MemoryFact) => void;
    onConfirmDelete: (fact: MemoryFact) => void;
    onCancelDelete: () => void;
    pendingKey: string | undefined;
    busy: boolean;
    actionError: string | undefined;
  },
): HTMLElement {
  let body: Child;

  if (state.kind === 'loading') {
    body = loading('正在读取长期事实…');
  } else if (state.kind === 'disabled') {
    body = empty(
      '长期事实不可用。',
      h('div', null, state.reason ? `${state.reason}。` : '', '记忆或事实抽取未启用。'),
    );
  } else if (state.kind === 'error') {
    body = empty('读取长期事实失败。', h('div', null, state.message));
  } else {
    const facts = state.data.facts ?? [];
    const negatives = state.data.negatives ?? [];

    if (facts.length === 0) {
      body = empty(
        '还没有抽取到任何事实。',
        h(
          'div',
          null,
          '事实来自对话结束后的蒸馏：需要蒸馏与事实抽取都启用，并且真的聊到了值得长期记住的内容（例如「我家猫叫豆豆」）。',
        ),
      );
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
              h('th', null, '键'),
              h('th', null, '当前值'),
              h('th', null, '可信度'),
              h('th', null, '最近确认'),
              h('th', null, '旧值'),
              h('th', null, '操作'),
            ),
          ),
          h(
            'tbody',
            null,
            ...facts.map((fact) => {
              const pending = actions.pendingKey === fact.key;
              const historyCount = fact.history?.length ?? 0;

              return h(
                'tr',
                null,
                h('td', null, code(fact.key)),
                h('td', null, fact.value),
                h('td', { class: 'mono' }, formatConfidence(fact.confidence)),
                h('td', { class: 'small' }, formatStamp(fact.lastSeen)),
                h(
                  'td',
                  { class: 'small' },
                  historyCount === 0
                    ? '—'
                    : h(
                        'div',
                        null,
                        h('div', null, `${historyCount} 条`),
                        h(
                          'div',
                          { class: 'small muted' },
                          (fact.history ?? [])
                            .map((item) => `${item.value}（${formatStamp(item.at)}）`)
                            .join('、'),
                        ),
                      ),
                ),
                h(
                  'td',
                  null,
                  pending
                    ? h(
                        'div',
                        { class: 'stack', style: 'gap:6px' },
                        h(
                          'div',
                          { class: 'small' },
                          `要删除「${fact.key} = ${fact.value}」。删除后这个值会被记为否定样本，下次蒸馏不会再自动抽回来。`,
                        ),
                        h(
                          'div',
                          { class: 'row' },
                          h(
                            'button',
                            {
                              class: 'btn btn--danger btn--sm',
                              type: 'button',
                              disabled: actions.busy,
                              onclick: () => actions.onConfirmDelete(fact),
                            },
                            '确认删除',
                          ),
                          h(
                            'button',
                            {
                              class: 'btn btn--ghost btn--sm',
                              type: 'button',
                              disabled: actions.busy,
                              onclick: actions.onCancelDelete,
                            },
                            '取消',
                          ),
                        ),
                      )
                    : h(
                        'button',
                        {
                          class: 'btn btn--ghost btn--sm',
                          type: 'button',
                          disabled: actions.busy,
                          onclick: () => actions.onAskDelete(fact),
                        },
                        '删除',
                      ),
                ),
              );
            }),
          ),
        ),
      );
    }

    // 否定样本单独一段：它是「这条它为什么再也不提」的唯一解释
    if (negatives.length > 0) {
      body = h(
        'div',
        { class: 'stack' },
        body,
        h('div', null, h('div', { class: 'field__label' }, '否定样本')),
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
                h('th', null, '键'),
                h('th', null, '被否定的值'),
                h('th', null, '时间'),
              ),
            ),
            h(
              'tbody',
              null,
              ...negatives.map((item) =>
                h(
                  'tr',
                  null,
                  h('td', null, code(item.key)),
                  h('td', null, item.value),
                  h('td', { class: 'small' }, formatStamp(item.at)),
                ),
              ),
            ),
          ),
        ),
      );
    }
  }

  return card(
    {
      title: '长期事实',
      desc: '删掉一条会同时写入否定样本，避免下一次蒸馏又把它抽回来',
    },
    h(
      'div',
      { class: 'stack' },
      actions.actionError ? notice('bad', h('div', { class: 'small' }, actions.actionError)) : null,
      body,
    ),
  );
}

/** 片段预览：看「下一句话会带上什么记忆」 */
export function fragmentCard(
  state:
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'hint'; message: string }
    | { kind: 'result'; query: string; chars: number; fragment: string },
  actions: { onPreview: (query: string) => void },
): HTMLElement {
  const input = h('input', {
    class: 'input',
    type: 'text',
    placeholder: '例如：我家猫叫什么',
    'aria-label': '模拟一句用户可能说的话',
  }) as HTMLInputElement;

  const submit = () => {
    const query = input.value.trim();
    // 空查询服务端会以 400 拒绝；先在页面拦住，别把注定失败的请求发出去
    actions.onPreview(query);
  };

  input.addEventListener('keydown', (event: Event) => {
    if ((event as KeyboardEvent).key === 'Enter') submit();
  });

  let body: Child;
  if (state.kind === 'loading') {
    body = loading('正在拼装片段…');
  } else if (state.kind === 'hint') {
    body = notice('info', h('div', { class: 'small' }, state.message));
  } else if (state.kind === 'error') {
    body = empty('预览失败。', h('div', null, state.message));
  } else if (state.kind === 'result') {
    body =
      state.chars === 0
        ? empty(
            '这一段话不会带上任何记忆。',
            h(
              'div',
              null,
              '常见原因：记忆未启用、事实与情节都为空、召回没有命中，或注入预算已被用尽。上面四类的条数可以对照着看。',
            ),
          )
        : h(
            'div',
            { class: 'stack' },
            kv([
              ['模拟输入', state.query],
              ['片段字符数', `${state.chars} 字`],
            ]),
            h('pre', { class: 'code', style: 'white-space:pre-wrap;margin:0' }, state.fragment),
          );
  } else {
    body = empty(
      '输入一句话，看会带上哪些记忆。',
      h('div', null, '这就是那句话进来时，服务真正会追加到系统提示词后面的内容。'),
    );
  }

  return card(
    { title: '注入片段预览', desc: '「它怎么突然记得这个」与「它为什么没记住」都在这里看清' },
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'row' },
        h('div', { style: 'flex:1' }, input),
        h('button', { class: 'btn btn--primary', type: 'button', onclick: submit }, '预览'),
      ),
      body,
    ),
  );
}

export async function renderMemory(
  container: HTMLElement,
  options: { onUnauthorized: () => void },
) {
  const statsSlot = h('div');
  const factsSlot = h('div');
  const fragmentSlot = h('div');
  /** 确认区单独占一块，避免把整页 DOM 重排一遍（那会丢输入框内容） */
  const confirmSlot = h('div');

  let stats: MemoryStats | undefined;
  let factsState: Parameters<typeof factsCard>[0] = { kind: 'loading' };
  let fragmentState: Parameters<typeof fragmentCard>[0] = { kind: 'idle' };
  let pendingKey: string | undefined;
  let busy = false;
  let actionError: string | undefined;
  let clearError: string | undefined;

  const paint = () => {
    if (stats) {
      render(
        statsSlot,
        statsCard(stats, {
          onClearAll: () => void askClear(false),
          onClearKeepTurns: () => void askClear(true),
          busy,
        }),
        clearError ? notice('bad', h('div', { class: 'small' }, clearError)) : null,
      );
    }

    render(
      factsSlot,
      factsCard(factsState, {
        onAskDelete: (fact) => {
          pendingKey = fact.key;
          actionError = undefined;
          paint();
        },
        onCancelDelete: () => {
          pendingKey = undefined;
          paint();
        },
        onConfirmDelete: (fact) => {
          pendingKey = undefined;
          void doDelete(fact);
        },
        pendingKey,
        busy,
        actionError,
      }),
    );

    render(
      fragmentSlot,
      fragmentCard(fragmentState, {
        onPreview: (query) => {
          if (!query) {
            // 拦住空输入：服务端会 400，一条注定失败的请求没有意义
            fragmentState = { kind: 'hint', message: '请先输入一句话再预览。' };
            paint();
            return;
          }
          void doPreview(query);
        },
      }),
    );
  };

  /** 清除记忆：两种范围共用一条接口，差别只在 keepTurns */
  const askClear = async (keepTurns: boolean) => {
    // 清除是不可撤销的：用一次显式二次确认替代 window.confirm，文案里说清后果
    clearError = undefined;
    paint();
    const label = keepTurns ? '清除摘要与事实（保留最近对话）' : '清除全部（含最近的工作记忆）';
    const confirmed = await confirmInline(confirmSlot, {
      title: `确认${label}？`,
      detail: keepTurns
        ? '摘要与长期事实会被删除，否定样本保留；最近的工作记忆不动，所以紧接着的对话仍能接住上一句。'
        : '摘要、长期事实与最近的工作记忆都会被删除。之后它不会再记得这段对话，也无法撤销。',
      confirmText: '确认清除',
      danger: !keepTurns,
    });
    if (!confirmed) return;

    busy = true;
    paint();
    try {
      const result = await clearMemory({ keepTurns });
      // 响应里带的是清除**之后**的实况：直接用它，不必再查一次
      stats = result;
      factsState = { kind: 'list', data: await fetchMemoryFacts() };
      pendingKey = undefined;
      fragmentState = { kind: 'idle' };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      clearError = `清除失败：${describeFailure(error)}`;
    } finally {
      busy = false;
      paint();
    }
  };

  const doDelete = async (fact: MemoryFact) => {
    busy = true;
    actionError = undefined;
    paint();
    try {
      await deleteMemoryFact({ key: fact.key, value: fact.value });
      // 删一条会影响两类计数（事实与否定样本），重新取一遍最省心
      factsState = { kind: 'list', data: await fetchMemoryFacts() };
      stats = await fetchMemoryStats();
      pendingKey = undefined;
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      actionError = `删除失败：${describeFailure(error)}`;
      // 值不匹配（409）时页面必须显示当前值：重新拉一次以服务端为准
      try {
        factsState = { kind: 'list', data: await fetchMemoryFacts() };
      } catch {
        // 拉不回来就保留列表，至少错误原因已经显示出来
      }
      pendingKey = undefined;
    } finally {
      busy = false;
      paint();
    }
  };

  const doPreview = async (query: string) => {
    fragmentState = { kind: 'loading' };
    paint();
    try {
      const result = await previewMemoryFragment(query);
      if (result.disabled) {
        fragmentState = {
          kind: 'hint',
          message: result.reason
            ? `记忆不可用：${result.reason}`
            : '记忆当前不可用，因此不会有任何片段被注入。',
        };
      } else {
        fragmentState = {
          kind: 'result',
          query: result.query ?? query,
          chars: result.chars ?? 0,
          fragment: result.fragment ?? '',
        };
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      fragmentState = { kind: 'error', message: describeFailure(error) };
    }
    paint();
  };

  const boot = async () => {
    render(statsSlot, loading('正在读取记忆统计…'));
    render(factsSlot, loading('正在读取长期事实…'));
    render(fragmentSlot, loading());

    try {
      stats = await fetchMemoryStats();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      render(
        statsSlot,
        card(
          { title: '记忆概览' },
          empty(
            '读取记忆统计失败。',
            h(
              'div',
              null,
              describeFailure(error),
              h('div', { class: 'small', style: 'margin-top:6px' }, '可点右上角「刷新」重试。'),
            ),
          ),
        ),
      );
      render(factsSlot, null);
      render(fragmentSlot, null);
      return;
    }

    // 整体不可用时其余两区也没有数据来源：给出同样的说明，而不是留两个空壳
    if (stats.disabled) {
      render(statsSlot, unavailableCard(stats));
      factsState = { kind: 'disabled', reason: stats.reason };
      render(
        fragmentSlot,
        card(
          { title: '注入片段预览' },
          empty(
            '记忆不可用，不会有片段被注入。',
            h('div', null, stats.reason ? `${stats.reason}。` : ''),
          ),
        ),
      );
      render(
        factsSlot,
        factsCard(factsState, {
          onAskDelete: () => {},
          onConfirmDelete: () => {},
          onCancelDelete: () => {},
          pendingKey: undefined,
          busy: true,
          actionError: undefined,
        }),
      );
      return;
    }

    paint();

    try {
      factsState = { kind: 'list', data: await fetchMemoryFacts() };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      factsState = { kind: 'error', message: describeFailure(error) };
    }
    paint();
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
          h('h1', { class: 'page-head__title' }, '记忆'),
          h('p', { class: 'page-head__desc' }, '它现在记得什么、记错了怎么改'),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            { class: 'btn btn--outline', type: 'button', onclick: () => void boot() },
            '刷新',
          ),
        ),
      ),
      statsSlot,
      confirmSlot,
      factsSlot,
      fragmentSlot,
    ),
  );

  await boot();
}

/**
 * 页面内的二次确认。
 *
 * 不用 `window.confirm`：它在测试里不可用，在部分嵌入式浏览器里会被吞掉，而
 * 「点了没反应」对一个不可撤销的操作是最坏的表现。这里就地插入一段确认区，
 * 用户必须显式点「确认」。
 *
 * 挂在自己的槽位里而不是重排整页：整页 DOM 重建会把事实预览的输入框内容一起清掉，
 * 用户刚打完一句话就得重打。
 */
function confirmInline(
  slot: HTMLElement,
  options: { title: string; detail: string; confirmText: string; danger?: boolean },
): Promise<boolean> {
  return new Promise((resolve) => {
    const close = (value: boolean) => {
      // 关掉就把槽位清空：确认区不该在操作结束后继续占着位置
      render(slot, null);
      resolve(value);
    };

    render(
      slot,
      notice(
        options.danger ? 'bad' : 'warn',
        h(
          'div',
          { class: 'stack', style: 'gap:6px' },
          h('div', null, options.title),
          h('div', { class: 'small' }, options.detail),
          h(
            'div',
            { class: 'row' },
            h(
              'button',
              {
                class: options.danger ? 'btn btn--danger btn--sm' : 'btn btn--primary btn--sm',
                type: 'button',
                onclick: () => close(true),
              },
              options.confirmText,
            ),
            h(
              'button',
              {
                class: 'btn btn--ghost btn--sm',
                type: 'button',
                onclick: () => close(false),
              },
              '取消',
            ),
          ),
        ),
      ),
    );
  });
}
