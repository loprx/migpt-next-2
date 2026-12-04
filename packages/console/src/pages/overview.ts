/**
 * 概览页。
 *
 * 两个数据源各自独立加载、独立报错（spec: 概览按分区独立失败）：
 * - `/health` 免鉴权，任何时候都能读；
 * - `/config` 需要凭据，失败只降级这一块。
 *
 * 一条贯穿全页的判断：**`/health` 返回 200 不等于一切正常**。真正的健康由
 * `configured`（配置齐不齐）与 `speaker.ready`（音箱通道通不通）分别决定，
 * 二者必须分开呈现——配置齐全但通道没起来，和配置不全，是两种完全不同的故障。
 */

import { ApiError, type Health, UnauthorizedError, fetchConfig, fetchHealth } from '../api.js';
import { type Child, h, render } from '../dom.js';
import { authDisabled } from '../flags.js';
import { formatBytes, formatTime, formatUptime } from '../format.js';
import { badge, card, code, empty, kv, loading, notice, stateDot } from '../ui.js';

/** 配置来源到人话的映射 */
function describeSource(source: string | undefined): string {
  switch (source) {
    case 'runtime':
      return '持久卷上的运行期文件（可热更新）';
    case 'env':
      return 'CONFIG_FILE 指定的文件（可热更新）';
    case 'seed':
      return 'ConfigMap 种子（只读，不可改写）';
    default:
      return source ?? '未知';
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

export function healthCard(health: Health): HTMLElement {
  const configured = health.configured;
  const speakerReady = health.speaker?.ready === true;

  const configState = configured ? stateDot('ok', '配置完整') : stateDot('bad', '配置不完整');

  // 通道状态要区分「配置不全所以没起」「起了但失败」「正常」三种情况：
  // 它们的下一步动作完全不同（补配置 / 看错误 / 什么都不用做）
  const speakerState = speakerReady
    ? stateDot('ok', '通道已就绪')
    : configured
      ? stateDot('bad', '通道未就绪')
      : stateDot('idle', '通道未启动（配置不完整）');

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

  // 缺失项：只列变量名，绝不展示取值（spec 明确要求）
  if (health.missingEnv.length > 0) {
    children.push(
      notice(
        'bad',
        h(
          'div',
          null,
          h('div', null, '缺少以下环境变量，服务虽在线但还不能真正工作：'),
          h(
            'ul',
            { class: 'list-reset' },
            ...health.missingEnv.map((name) => h('li', null, code(name))),
          ),
          h(
            'div',
            { class: 'small', style: 'margin-top:6px' },
            '补齐后需要重启服务才会生效（环境变量不参与热加载）。',
          ),
        ),
      ),
    );
  }

  // 通道错误：原样显示服务端给的原因，它通常已说明是登录失败还是播放失败
  if (!speakerReady && health.speaker?.error) {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '通道状态说明：'),
          h('div', { class: 'small' }, health.speaker.error),
        ),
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
      ['生效文件', runtime.path ? code(runtime.path) : '—'],
      ['来源', describeSource(runtime.source)],
      ['可热更新', runtime.hotReload ? stateDot('ok', '是') : stateDot('idle', '否')],
      ['成功热加载', `${runtime.reloads ?? 0} 次`],
      ['最近热加载', formatTime(runtime.lastReloadAt)],
      ['触发来源', runtime.lastReason ?? '—'],
      ['文件修改时间', formatTime(runtime.mtime)],
    ]),
    /**
     * 挂载前缀单独一组：它不属于「配置文件改了什么」，而是「服务认为自己在哪」。
     * 反向代理与 `BASE_PATH` 没配对时，现象是页面打开 404 或静态资源 404，
     * 把这两个值直接显示出来，比让人去猜前缀快得多。
     */
    kv([
      // 不能写成 `${code('/')}（站点根）`：模板字符串会把元素对象变成 "[object HTMLElement]"
      ['页面前缀', basePath === '/' ? h('span', null, code('/'), '（站点根）') : code(basePath)],
      ['接口前缀', health.apiPrefix ? code(health.apiPrefix) : '—'],
    ]),
  ];

  if (runtime.source === 'seed') {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '当前配置来自 ConfigMap 种子，不支持通过接口改写。'),
          h(
            'div',
            { class: 'small' },
            '要启用热更新，请把 CONFIG_FILE 指向持久卷上的文件（例如 /data/app.yaml）；服务启动时会自动把种子复制过去。',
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
    { title: '运行期配置', desc: '改配置不必进容器，也不必重建 Pod' },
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

function wordlistCard(health: Health): HTMLElement {
  const info = health.wordlists ?? {};
  const source = typeof info.source === 'string' ? info.source : '未知';
  const total = typeof info.total === 'number' ? info.total : undefined;

  const children: Child[] = [
    kv([
      ['词表来源', source === 'builtin' ? '内置（随镜像发布）' : source],
      ['条目数', total === undefined ? '—' : `${total} 条`],
    ]),
  ];

  if (source === 'builtin') {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '当前用的是内置词表。'),
          h(
            'div',
            { class: 'small' },
            '若你挂载了外部词表却仍显示内置，通常是挂载点与环境变量只改了其中一个。',
          ),
        ),
      ),
    );
  }

  return card(
    { title: '意图判定词表', desc: '决定一句话要不要触发某个工具' },
    h('div', { class: 'stack' }, ...children),
  );
}

/** `/config` 分区：独立加载，失败只降级它自己 */
async function loadConfigSection(slot: HTMLElement) {
  render(slot, loading('正在读取运行期配置…'));

  try {
    const config = await fetchConfig();
    render(
      slot,
      card(
        { title: '配置文件', desc: 'GET /config 返回的运行期配置状态' },
        h(
          'div',
          { class: 'stack' },
          kv([
            ['路径', config.path ? code(config.path) : '—'],
            ['来源', describeSource(config.source)],
            ['能否热更新', config.hotReload ? stateDot('ok', '可以') : stateDot('idle', '不可以')],
            ['已加载', config.loaded ? badge('ok', '是') : badge('warn', '否')],
            ['体积', formatBytes(config.bytes)],
            ['修改时间', formatTime(config.mtime)],
            ['成功热加载', `${config.reloads ?? 0} 次`],
            ['最近触发', config.lastReason ?? '—'],
          ]),
          config.error ? notice('bad', h('div', { class: 'small' }, config.error)) : null,
        ),
      ),
    );
  } catch (error) {
    // 401 交给外层：它要清凭据并回登录页，而不是在这里显示一条错误
    if (error instanceof UnauthorizedError) throw error;

    render(
      slot,
      card(
        { title: '配置文件' },
        empty(
          '读取运行期配置失败。',
          h(
            'div',
            null,
            describeFailure(error),
            h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              '其它区块不受影响；可点右上角「刷新」重试。',
            ),
          ),
        ),
      ),
    );
  }
}

/** `/health` 分区：免鉴权，失败也只影响它自己 */
async function loadHealthSection(slot: HTMLElement, runtimeSlot: HTMLElement) {
  render(slot, loading('正在读取服务状态…'));
  render(runtimeSlot, loading('正在读取运行期配置…'));

  try {
    const health = await fetchHealth();
    render(
      slot,
      h(
        'div',
        { class: 'stack' },
        healthCard(health),
        h('div', { class: 'grid-2' }, invalidCard(health), wordlistCard(health)),
      ),
    );
    render(runtimeSlot, runtimeConfigCard(health));
  } catch (error) {
    render(
      slot,
      card(
        { title: '服务健康' },
        empty(
          '读取 /health 失败。',
          h(
            'div',
            null,
            describeFailure(error),
            h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              '���面其余部分仍可用；可点右上角「刷新」重试。',
            ),
          ),
        ),
      ),
    );
    // 健康数据拿不到时，运行期配置卡也没有数据来源，但 /config 分区仍会独立尝试
    render(
      runtimeSlot,
      card({ title: '运行期配置' }, empty('暂无数据。', '需要 /health 成功返回后才能展示这一块。')),
    );
  }
}

export async function renderOverview(
  container: HTMLElement,
  options: { onUnauthorized: () => void },
) {
  const healthSlot = h('div');
  const runtimeSlot = h('div');
  const configSlot = h('div');

  const refresh = () => void renderOverview(container, options);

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
          h('h1', { class: 'page-head__title' }, '概览'),
          h('p', { class: 'page-head__desc' }, '服务当前的配置与通道状态'),
        ),
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn btn--outline', type: 'button', onclick: refresh }, '刷新'),
        ),
      ),
      authDisabled()
        ? notice(
            'warn',
            h(
              'div',
              null,
              h('div', null, '当前服务未设置 API_TOKEN，任何人都能访问这些接口。'),
              h(
                'div',
                { class: 'small' },
                '登录门在这种情况下不构成保护。若要限制访问，请给服务设置 API_TOKEN 并重启。',
              ),
            ),
          )
        : null,
      healthSlot,
      h('div', { class: 'grid-2' }, runtimeSlot, configSlot),
    ),
  );

  // 两个分区并行、互不等待：任一失败都不拖住另一个
  const healthTask = loadHealthSection(healthSlot, runtimeSlot);
  const configTask = loadConfigSection(configSlot).catch((error) => {
    if (error instanceof UnauthorizedError) {
      options.onUnauthorized();
      return;
    }
    throw error;
  });

  await Promise.all([healthTask, configTask]);
}
