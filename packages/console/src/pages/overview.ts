/**
 * 概览页。
 *
 * 数据源只有 `/health`（免鉴权，任何时候都能读）。运行期配置的详情在设置页，
 * 概览只展示存放位置、可用性与最近一次加载的结果。
 *
 * 一条贯穿全页的判断：**`/health` 返回 200 不等于一切正常**。真正的健康由
 * `configured`（配置齐不齐）与 `speaker.ready`（音箱通道通不通）分别决定，
 * 二者必须分开呈现——配置齐全但通道没起来，和配置不全，是两种完全不同的故障。
 */

import {
  ApiError,
  ChannelNotConfiguredError,
  type ChannelStatus,
  type Health,
  fetchChannel,
  fetchHealth,
  startChannel,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatTime, formatUptime } from '../format.js';
import { settingLink, settingPathForEnv } from '../setting-links.js';
import { card, code, empty, kv, loading, notice, refreshButton, stateDot } from '../ui.js';

/** 配置存放位置到人话的映射 */
function describeStorage(storage: string | undefined): string {
  switch (storage) {
    case 'settings.db':
      return '设置库（与密钥同库的 /data/settings.db）';
    default:
      return storage ?? '未知';
  }
}

/** 把异常翻译成给用户看的下一步，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '服务没有响应，可能是网络中断或服务已停止。';
  }
  if (error instanceof ApiError) {
    return `服务返回 ${error.status}：${error.message}`;
  }
  return (error as Error)?.message ?? '未知错误';
}

/** 缺失项按「补完怎么生效」分三组的文案与入口 */
const kFixGroups: Record<
  'channel' | 'model' | 'tool',
  { title: string; hint: string; action?: string }
> = {
  channel: {
    title: '小米账号与音箱',
    hint: '在设置页「音箱与设备」里填好，然后点「启动通道」——保存本身不会换账号。',
    action: '去设置页',
  },
  model: {
    title: '大模型',
    hint: '在设置页「大模型」里填好，保存即生效，不需要重启。',
    action: '去设置页',
  },
  tool: {
    title: '工具配置',
    hint: '在工具页展开对应工具的面板填写，保存即生效。',
    action: '去工具页',
  },
};

export interface OverviewHandlers {
  /** 跳到别的页面（设置页可带分组的子定位） */
  goto?: (id: string, sub?: string) => void;
  /** 启动 / 重启音箱通道；由页面注入具体请求，卡片只负责画按钮 */
  onStartChannel?: (mode: 'start' | 'restart') => void;
}

/**
 * 通道状态卡的文案。
 *
 * 五种处境的下一步完全不同：补配置 / 点启动 / 等 / 看错误 / 什么都不用做。
 * 合并成「未就绪」会让用户在三件错事里猜一件。
 */
function describeChannel(status: ChannelStatus | undefined, configured: boolean) {
  if (!status) {
    return configured
      ? { tone: 'idle' as const, text: '通道未启动', canStart: true }
      : { tone: 'idle' as const, text: '通道未启动（配置不完整）', canStart: false };
  }
  switch (status.state) {
    case 'ready':
      return { tone: 'ok' as const, text: '已就绪', canStart: false };
    case 'starting':
      return { tone: 'warn' as const, text: '启动中', canStart: false };
    case 'failed':
      return { tone: 'bad' as const, text: '启动失败', canStart: true };
    case 'unconfigured':
      return { tone: 'idle' as const, text: '配置不齐，未启动', canStart: false };
    default:
      return { tone: 'warn' as const, text: '未启动', canStart: true };
  }
}

/**
 * 健康卡。
 *
 * `channel` 由页面自己维护一份实时状态：`/health` 是请求那一刻的快照，而「启动中 →
 * 已就绪」是页面点完按钮后要盯着的迁移。两处合并时以页面这份为准（更新鲜）。
 */
export function healthCard(
  health: Health,
  channel: ChannelStatus | undefined,
  handlers: OverviewHandlers = {},
): HTMLElement {
  const configured = health.configured;
  const channelView = describeChannel(channel, configured);

  const configState = configured ? stateDot('ok', '配置完整') : stateDot('bad', '配置不完整');
  const speakerState = stateDot(channelView.tone, channelView.text);

  const children: Child[] = [
    kv([
      ['总体状态', health.ok ? stateDot('ok', '正常') : stateDot('warn', '异常')],
      ['配置', configState],
      ['音箱通道', speakerState],
      ['运行时长', `${formatUptime(health.uptimeSeconds)}（进程内计数，重启归零）`],
      ['已处理消息', `${health.messagesHandled} 条（进程内计数，重启归零）`],
      ['地区', health.location || '（未配置）'],
    ]),
  ];

  // 缺失项：只列变量名，绝不展示取值（spec 明确要求）。按「补完怎么生效」分组
  const missing =
    health.missingDetail ?? health.missingEnv.map((name) => ({ name, fix: 'model' as const }));
  const byFix = new Map<'channel' | 'model' | 'tool', string[]>();
  for (const item of missing) {
    const list = byFix.get(item.fix) ?? [];
    list.push(item.name);
    byFix.set(item.fix, list);
  }

  for (const key of ['channel', 'model', 'tool'] as const) {
    const names = byFix.get(key);
    if (!names || names.length === 0) continue;
    const group = kFixGroups[key];
    children.push(
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, `缺少：${group.title}`),
          h(
            'ul',
            { class: 'list-reset' },
            ...names.map((name) => {
              // 能认出是哪个设置项就做成可点项名；认不出时保留变量名（它仍是可照办的线索）
              const path = settingPathForEnv(name);
              return h(
                'li',
                null,
                path ? settingLink(path) : code(name),
                path ? null : h('span', { class: 'small muted' }, `（${name}）`),
              );
            }),
          ),
          h('div', { class: 'small', style: 'margin-top:6px' }, group.hint),
          group.action
            ? h(
                'div',
                { class: 'row', style: 'margin-top:8px' },
                h(
                  'button',
                  {
                    class: 'btn btn--outline btn--sm',
                    type: 'button',
                    onclick: () => {
                      if (key === 'tool') handlers.goto?.('tools');
                      else if (key === 'channel') handlers.goto?.('settings', '音箱与设备');
                      else handlers.goto?.('settings', '大模型');
                    },
                  },
                  group.action,
                ),
              )
            : null,
        ),
      ),
    );
  }

  // 通道错误：原样显示服务端给的原因，它通常已说明是登录失败还是播放失败
  if (channel?.state === 'failed' && channel.error) {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '通道状态说明：'),
          h('div', { class: 'small' }, channel.error),
        ),
      ),
    );
  }

  // 配置齐全但通道没在跑：给「启动通道」入口，而不是让他去冷启动一次 Pod
  if (channelView.canStart) {
    children.push(
      h(
        'div',
        { class: 'row', style: 'gap:10px;align-items:center;flex-wrap:wrap' },
        h(
          'button',
          {
            class: 'btn btn--primary btn--sm',
            type: 'button',
            'data-action': 'channel-start',
            onclick: () =>
              handlers.onStartChannel?.(channel?.state === 'failed' ? 'restart' : 'start'),
          },
          channel?.state === 'failed' ? '重试启动' : '启动通道',
        ),
        channel?.state === 'ready'
          ? h(
              'button',
              {
                class: 'btn btn--outline btn--sm',
                type: 'button',
                'data-action': 'channel-restart',
                onclick: () => handlers.onStartChannel?.('restart'),
              },
              '重新启动通道',
            )
          : null,
      ),
    );
  }

  return card(
    { title: '服务健康', desc: '配置与音箱通道是两个独立状态，都正常才代表能完整工作' },
    h('div', { class: 'stack' }, ...children),
  );
}

export function runtimeConfigCard(health: Health): HTMLElement {
  const runtime = health.runtimeConfig ?? {};
  const basePath = health.basePath ?? '/';
  const children: Child[] = [
    kv([
      ['存放位置', code(describeStorage(runtime.storage))],
      ['可保存', runtime.available ? stateDot('ok', '是') : stateDot('warn', '库不可用')],
      ['配置版本', `${runtime.revision ?? 0}`],
      ['成功热加载', `${runtime.reloads ?? 0} 次`],
      ['最近热加载', formatTime(runtime.lastReloadAt)],
      ['触发来源', runtime.lastReasonLabel ?? runtime.lastReason ?? '—'],
      ['设置库最近改动', formatTime(runtime.lastReloadAt)],
    ]),
    /**
     * 挂载前缀单独一组：它不属于「配置改了什么」，而是「服务认为自己在哪」。
     * 反向代理与 `BASE_PATH` 没配对时，现象是页面打开 404 或静态资源 404，
     * 把这两个值直接显示出来，比让人去猜前缀快得多。
     */
    kv([
      // 不能写成 `${code('/')}（站点根）`：模板字符串会把元素对象变成 "[object HTMLElement]"
      ['页面前缀', basePath === '/' ? h('span', null, code('/'), '（站点根）') : code(basePath)],
      ['接口前缀', health.apiPrefix ? code(health.apiPrefix) : '—'],
    ]),
  ];

  if (runtime.available === false) {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '设置库不可用，当前只能读默认值与环境变量。'),
          h(
            'div',
            { class: 'small' },
            '页面上保存会被拒绝。检查 /data 是否可写、运行时是否带 node:sqlite。',
          ),
        ),
      ),
    );
  }

  const legacy = runtime.legacyFiles ?? [];
  if (legacy.length > 0) {
    // 路径要逐个渲染成 `code` 节点，分隔符必须是**独立子节点**：对节点数组调
    // `join('、')` 会先把每个节点转成字符串，页面上就变成一串 `[object HTMLElement]`
    const fileNodes: Child[] = [];
    legacy.forEach((file, index) => {
      if (index > 0) fileNodes.push('、');
      fileNodes.push(code(file));
    });
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '检测到旧版本的配置文件，本版本不再读取：'),
          h('div', { class: 'small' }, ...fileNodes),
          h(
            'div',
            { class: 'small' },
            '确认设置页里的值无误后可以删除这些文件；改配置请到设置页。',
          ),
        ),
      ),
    );
  }

  // 最近一次写入未被采纳：服务仍在用上一份好配置，这点必须说清，
  // 否则「我改了但没生效」会被误判成热加载坏了
  if (runtime.error) {
    children.push(
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, '最近一次配置改动未被采纳：'),
          h('div', { class: 'small' }, runtime.error),
          h('div', { class: 'small', style: 'margin-top:6px' }, '服务仍在沿用上一份可用的配置。'),
        ),
      ),
    );
  }

  return card(
    { title: '运行期配置', desc: '改配置进设置页，保存即生效，不必重建 Pod' },
    h('div', { class: 'stack' }, ...children),
  );
}

function invalidCard(health: Health): HTMLElement {
  const invalid = health.invalidConfig ?? [];

  if (invalid.length === 0) {
    return card({ title: '配置项校验' }, stateDot('ok', '没有发现写错的项'));
  }

  return card(
    { title: '配置项校验', desc: `有 ${invalid.length} 项写错了，已回落默认值` },
    notice(
      'warn',
      h(
        'div',
        null,
        h('div', null, '以下项的类型或取值不符合要求，服务按默认值运行：'),
        h('ul', { class: 'list-reset' }, ...invalid.map((item) => h('li', null, item))),
      ),
    ),
  );
}

/**
 * 四类词表：每类一条「来源 + 条数」。
 *
 * 汇成一行总条数是不够的：只改了设施词时，联网触发词仍是默认，用户要能逐类确认
 * 「我改的那类到底生效没有」。来源用文字而不是颜色表达（规则文档要求状态始终带文字）。
 */
function wordlistCard(health: Health): HTMLElement {
  const info = health.wordlists ?? {};
  const classes: Array<[string, string]> = [
    ['fresh', '联网触发词'],
    ['local', '本地型问题词'],
    ['location', '地区词'],
    ['facilities', '地点设施词'],
  ];

  const rows: Array<[string, Child]> = [];
  for (const [key, label] of classes) {
    const entry = info[key] as { source?: string; count?: number } | undefined;
    if (!entry) continue;
    const source = entry.source === 'settings' ? '页面配置' : '默认';
    rows.push([
      label,
      h('span', null, `${source} · ${typeof entry.count === 'number' ? `${entry.count} 条` : '—'}`),
    ]);
  }

  return card(
    {
      title: '意图判定词表',
      descNode: h(
        'p',
        { class: 'card__desc' },
        '决定一句话要不要触发某个工具；四类都在设置页',
        settingLink('wordlists.fresh', '「联网与外部服务」'),
        '组，保存即生效。',
      ),
    },
    h(
      'div',
      { class: 'stack' },
      rows.length > 0 ? kv(rows) : h('div', { class: 'small muted' }, '词表尚未装配。'),
    ),
  );
}

/** `/health` 分区：免鉴权，失败也只影响它自己 */
async function loadHealthSection(
  slot: HTMLElement,
  runtimeSlot: HTMLElement,
  state: { channel?: ChannelStatus; channelError?: string },
  handlers: OverviewHandlers,
) {
  render(slot, loading('正在读取服务状态…'));
  render(runtimeSlot, loading('正在读取运行期配置…'));

  try {
    const health = await fetchHealth();
    render(
      slot,
      h(
        'div',
        { class: 'stack' },
        healthCard(health, state.channel, handlers),
        // 启动动作的失败原因就地显示：它不属于 /health 的任何一栏
        state.channelError ? notice('bad', h('div', { class: 'small' }, state.channelError)) : null,
        h('div', { class: 'grid-2' }, invalidCard(health), wordlistCard(health)),
      ),
    );
    render(runtimeSlot, runtimeConfigCard(health));
  } catch (error) {
    render(
      slot,
      card(
        { title: '服务健康' },
        empty('读取 /health 失败。', h('div', null, describeFailure(error))),
      ),
    );
    // 健康数据拿不到时，运行期配置卡也没有数据来源
    render(
      runtimeSlot,
      card({ title: '运行期配置' }, empty('暂无数据。', '需要 /health 成功返回后才能展示这一块。')),
    );
  }
}

export async function renderOverview(
  container: HTMLElement,
  options: { onUnauthorized: () => void } & OverviewHandlers = { onUnauthorized: () => {} },
) {
  const healthSlot = h('div');
  const runtimeSlot = h('div');

  /**
   * 通道的实时状态。
   *
   * `/health` 里也有 `speaker.ready`，但它是请求那一刻的快照；这里维护一份页面自己的
   * 状态，点完「启动通道」后要先看到「启动中」，再看到「已就绪」——这中间的迁移只能
   * 靠轮询 `/channel` 观察，`/health` 不会主动变。
   */
  const state: { channel?: ChannelStatus; channelError?: string } = {};

  const loadChannel = async () => {
    // 通道接口需要鉴权；未设 token 的服务上它必然 401，不影响概览其余部分
    try {
      state.channel = await fetchChannel();
    } catch {
      // 读不到就退回 /health 的 speaker.ready 判断，不在这里报错
      state.channel = undefined;
    }
  };

  /**
   * 启动 / 重启通道。
   *
   * 进行中按钮禁用并显示「启动中」；409（缺配置）给出下一步；其余失败原因就地显示。
   * 启动后轮询 `/channel` 直到离开 `starting`——一次点击要能看到结果，而不是让用户
   * 自己反复按「刷新」。
   */
  const startChannelAction = async (mode: 'start' | 'restart') => {
    state.channelError = undefined;
    state.channel = { state: 'starting' };
    paint();
    try {
      state.channel = await startChannel(mode);
    } catch (error) {
      if (error instanceof ChannelNotConfiguredError) {
        state.channelError = `还缺配置：${error.missing.length > 0 ? error.missing.join('、') : error.message}`;
      } else {
        state.channelError = describeFailure(error);
      }
      await loadChannel();
      paint();
      return;
    }
    paint();

    // 轮询到离开 starting；最多等约 30 秒（登录通常几秒，失败会更快落到 failed）
    for (let i = 0; i < 30; i += 1) {
      if (state.channel?.state !== 'starting') break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await loadChannel();
      paint();
    }
  };

  const handlers: OverviewHandlers = {
    goto: options.goto,
    onStartChannel: (mode) => void startChannelAction(mode),
  };

  /** 只重画健康区：`/health` 与 `/channel` 两处数据一起换，避免一半新一半旧 */
  const paint = () => {
    void loadHealthSection(healthSlot, runtimeSlot, state, handlers);
  };

  /**
   * 刷新期间置真：页头按它画加载态。
   *
   * 不能只改按钮节点——`boot()` 会重画整页，按钮跟着被换掉；状态必须活在重画之外。
   */
  let refreshing = false;
  const headSlot = h('div');

  const paintHead = () => {
    render(
      headSlot,
      h(
        'div',
        { class: 'page-head' },
        h(
          'div',
          null,
          h('h1', { class: 'page-head__title' }, '概览'),
          h('p', { class: 'page-head__desc' }, '服务当前的配置与通道状态'),
        ),
        h(
          'div',
          { class: 'row' },
          refreshButton({ busy: refreshing, onclick: () => void refresh() }),
        ),
      ),
    );
  };

  const boot = async () => {
    await loadChannel();
    await loadHealthSection(healthSlot, runtimeSlot, state, handlers);
  };

  /** 刷新：进入加载态 → 读数据 → 无论成败都复位（失败原因由分区自己显示） */
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    paintHead();
    try {
      await boot();
    } finally {
      refreshing = false;
      paintHead();
    }
  };

  render(container, h('div', { class: 'stack' }, headSlot, healthSlot, runtimeSlot));

  paintHead();
  await boot();
}
