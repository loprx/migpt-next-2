/**
 * 设备页。
 *
 * # 这一页要回答什么
 *
 * 「我家那个插座现在还开着吗」——以及「为什么这台读不出来」。所以页面不是一张设备
 * 表格，而是**三件容易混为一谈的事各自说清**：
 *
 * 1. **在线 ≠ 能读**：离线是设备侧的状态，型号不支持读数是规格侧的事实。合成一个
 *    「不可用」，用户会去给插座通电，而真正的原因是这台型号本来就不测电。
 * 2. **读数要手动读**：打开页面就轮询全部设备，等于每次刷新打 N 次米家 RPC。所以
 *    清单只列状态，读数由用户点一下才发。
 * 3. **读不到的原因决定下一步**：超时要稍后再试，型号解析不出要补规格，属性不存在
 *    是这台设备不支持——三种处置完全不同，不能都叫「读取失败」。
 *
 * # 为什么复用 `tools.ts` 的骨架
 *
 * 「分块独立加载 + `describeFailure` 把异常翻成下一步 + 401 交给 `main.ts`」那套
 * 已经在工具页跑通，照抄即可，不引入新的状态管理。
 */

import {
  ApiError,
  type DeviceListResponse,
  type DeviceReadResponse,
  type DeviceReading,
  type DeviceRow,
  UnauthorizedError,
  fetchDeviceReading,
  fetchDevices,
  fetchSettings,
  saveSettings,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatTime } from '../format.js';
import { settingLink } from '../setting-links.js';
import { card, code, dataTable, empty, loading, notice, stateDot } from '../ui.js';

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

/** 毫秒时间戳 → 本地时间 */
function formatStamp(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return formatTime(new Date(ms).toISOString());
}

/** 读数的中文名：仪表盘上写「功率」比写 `power` 有意义 */
const kSlotLabels: Record<string, string> = {
  switch: '开关',
  power: '功率',
  voltage: '电压',
  current: '电流',
  energy: '累计电量',
  temperature: '温度',
};

function slotLabel(slot: string): string {
  return kSlotLabels[slot] ?? slot;
}

/** 一项读数的呈现：开关说通断，数值带单位，单位未确认时明说 */
function readingText(reading: DeviceReading): string {
  if (reading.slot === 'switch' && typeof reading.value === 'boolean') {
    return reading.value ? '通电中' : '已关闭';
  }
  const value = typeof reading.value === 'number' ? reading.value : String(reading.value);
  // 单位未确认时**不编单位**：`1087 瓦` 那次线上错报就是这么来的
  return reading.unit ? `${value} ${reading.unit}` : `${value}（单位未确认）`;
}

/**
 * 型号能力那一列的说法。
 *
 * 三态各有各的下一步：`yes` 能给按钮，`no` 再点也没用，`unknown` 点一下会去解析。
 * 压成两态就会把「还没查过」显示成「不支持」，那是最容易让人放弃的一种错。
 */
function readableCell(row: DeviceRow, canRead: boolean): Child {
  if (row.readable === 'no') return stateDot('idle', '不支持读数');
  if (row.readable === 'unknown') {
    return canRead
      ? stateDot('idle', '未知（读取时解析）')
      : stateDot('idle', '未知（需先开启能力）');
  }
  return stateDot('ok', '支持读数');
}

/**
 * 清单失败 / 关闭 / 通道未就绪三种「没清单」各自说明。
 *
 * 入参就用响应类型本身、靠 `kind` 在里面收窄：`Extract<DeviceListResponse, {...}>` 对
 * interface 求不出联合成员，会得到 `never`，属性访问全部报错。
 *
 * `onEnable` 只在「能力关闭」时给：这一页就是用户来看设备的地方，让他为了一个开关
 * 再跳去设置页是绕路。点了直接写库，成功后重读清单——不需要重启进程。
 * `enabling` 用来禁用按钮并把文案换成进行中，避免重复提交。
 */
function listProblem(state: DeviceListResponse, onEnable?: () => void, enabling = false) {
  if (state.kind === 'disabled') {
    return empty(
      '设备查询能力已关闭。',
      h(
        'div',
        null,
        h(
          'div',
          null,
          h(
            'div',
            { class: 'row', style: 'gap:4px;flex-wrap:wrap' },
            '设置页「音箱与设备」组里的',
            settingLink('devices.enabled', '「控制台设备页」'),
            '当前是关闭的：不会向米家发起任何请求。',
          ),
          state.reason ? h('div', { class: 'small muted' }, state.reason) : null,
        ),
        h(
          'div',
          { class: 'small', style: 'margin-top:6px' },
          '对话与其他页面不受影响。开启后本页立即可用；读数仍是点一下才发起。',
        ),
        onEnable
          ? h(
              'div',
              { class: 'row', style: 'margin-top:10px' },
              h(
                'button',
                {
                  class: 'btn btn--primary btn--sm',
                  type: 'button',
                  'data-action': 'devices-enable',
                  disabled: enabling,
                  onclick: onEnable,
                },
                enabling ? '正在打开…' : '打开控制台设备页',
              ),
            )
          : null,
      ),
    );
  }

  if (state.kind === 'unavailable') {
    const missing = state.missingEnv ?? [];
    return empty(
      '米家设备通道尚未就绪。',
      h(
        'div',
        null,
        h('div', null, state.reason ?? '服务还没建立米家会话。'),
        missing.length > 0
          ? h(
              'div',
              { class: 'small', style: 'margin-top:6px' },
              `缺少：${missing.join('、')}。补齐后重启服务（或等配置热加载）即可。`,
            )
          : null,
      ),
    );
  }

  // 清单读取失败：绝不能显示成「账号下没有设备」——那会让人去米家 App 里找
  return empty('设备清单读取失败。', h('div', null, state.reason ?? describeFailure(undefined)));
}

/** 读数区的呈现：成功、复用、以及四种失败原因 */
function readingCell(
  reading: { kind: 'idle' } | { kind: 'loading' } | { kind: 'done'; data: DeviceReadResponse },
): Child {
  if (reading.kind === 'idle') return h('span', { class: 'small muted' }, '—');
  if (reading.kind === 'loading') return h('span', { class: 'small muted' }, '读取中…');

  const data = reading.data;
  if (data.kind === 'ok' && data.readings) {
    return h(
      'div',
      { class: 'stack', style: 'gap:2px' },
      ...data.readings.map((item) =>
        h('div', { class: 'small' }, `${slotLabel(item.slot)}：${readingText(item)}`),
      ),
      h(
        'div',
        { class: 'small muted' },
        // 复用间隔内的结果时必须说明：它不是刚读到的值
        data.cached
          ? `间隔内复用，数据时间 ${formatStamp(data.at)}`
          : `本次读于 ${formatStamp(data.at)}`,
      ),
    );
  }

  // 失败：按 stage 给不同的下一步，且**不显示任何数值**
  const reason = data.reason ?? '这次没有读到读数。';
  if (data.kind === 'not-found') {
    return h(
      'div',
      { class: 'stack', style: 'gap:2px' },
      h('div', { class: 'small' }, reason),
      h('div', { class: 'small muted' }, '点「刷新清单」重新对齐设备名。'),
    );
  }

  const nextStep =
    data.stage === 'spec'
      ? '这台型号暂时无法确定读取方式：需要先补齐型号规格，重试没有用。'
      : data.stage === 'offline'
        ? '设备离线时不会发起读取，等它上线再试。'
        : data.stage === 'did'
          ? '这台设备没有可用的设备标识，无法读取。'
          : '稍后再试一次；如果一直失败，看服务日志里的网关返回码。';

  return h(
    'div',
    { class: 'stack', style: 'gap:2px' },
    h('div', { class: 'small' }, reason),
    h('div', { class: 'small muted' }, nextStep),
  );
}

export async function renderDevices(
  container: HTMLElement,
  options: { onUnauthorized: () => void },
) {
  const listSlot = h('div');

  /** 清单状态 */
  let listState:
    | { kind: 'loading' }
    | { kind: 'error'; message: string }
    | { kind: 'loaded'; data: DeviceListResponse } = { kind: 'loading' };
  /** 每台设备的读数状态，按设备名索引 */
  const readings = new Map<
    string,
    { kind: 'idle' } | { kind: 'loading' } | { kind: 'done'; data: DeviceReadResponse }
  >();
  let busyName: string | undefined;
  /** 手动刷新的标记：只影响按钮文案，不参与加载判断 */
  let refreshing = false;

  const canRead = () => listState.kind === 'loaded' && listState.data.kind === 'ok';

  const paint = () => {
    if (listState.kind === 'loading') {
      render(listSlot, loading(refreshing ? '正在刷新设备清单…' : '正在读取设备清单…'));
      return;
    }

    if (listState.kind === 'error') {
      render(
        listSlot,
        card({ title: '设备' }, empty('读取设备清单失败。', h('div', null, listState.message))),
      );
      return;
    }

    const data = listState.data;

    // 关闭 / 通道未就绪 / 读取失败：三种都不是「没有设备」
    if (data.kind !== 'ok') {
      render(
        listSlot,
        card(
          { title: '设备', desc: '账号下可枚举的设备与读数' },
          listProblem(
            data,
            data.kind === 'disabled' ? () => void enableDevices() : undefined,
            enabling,
          ),
        ),
      );
      return;
    }

    const devices = data.devices ?? [];
    if (devices.length === 0) {
      // 真的没有设备：这与「读取失败」是两件事，文案也不一样
      render(
        listSlot,
        card(
          { title: '设备', desc: '账号下可枚举的设备与读数' },
          empty(
            '账号下没有可枚举的设备。',
            h('div', null, '米家账号里还没有设备，或者这些设备不在这个家庭里。'),
          ),
        ),
      );
      return;
    }

    render(
      listSlot,
      card(
        {
          title: '设备',
          desc: `${devices.length} 台设备。读数需要手动读取，打开页面不会自动轮询。`,
        },
        dataTable(
          [
            { key: 'name', label: '名称' },
            { key: 'model', label: '型号' },
            { key: 'status', label: '状态' },
            { key: 'readable', label: '读数能力' },
            { key: 'reading', label: '读数' },
            { key: 'action', label: '操作' },
          ],
          devices.map((row) => {
            const reading = readings.get(row.name) ?? { kind: 'idle' as const };
            // 离线设备不提供读数入口：点了也只会得到「离线」这一句
            const canReadNow = canRead() && row.online && row.readable !== 'no';

            return {
              key: row.name,
              cells: [
                row.name,
                { node: row.model ? code(row.model) : '—', class: 'small' },
                // 在线/离线只看设备侧状态，和「能不能读」是两件事
                row.online ? stateDot('ok', '在线') : stateDot('idle', '离线'),
                { node: readableCell(row, canReadNow), class: 'small' },
                readingCell(reading),
                canReadNow
                  ? h(
                      'button',
                      {
                        class: 'btn btn--outline btn--sm',
                        type: 'button',
                        disabled: busyName === row.name,
                        onclick: () => void doRead(row.name),
                      },
                      busyName === row.name ? '读取中…' : '读取',
                    )
                  : row.online
                    ? null
                    : h('span', { class: 'small muted' }, '离线不读取'),
              ],
            };
          }),
        ),
      ),
    );
  };

  const doRead = async (name: string) => {
    busyName = name;
    readings.set(name, { kind: 'loading' });
    paint();
    try {
      const data = await fetchDeviceReading(name);
      readings.set(name, { kind: 'done', data });
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      // 单台失败只影响这一行：清单与其他行照常可用（spec: 分区独立失败）
      readings.set(name, {
        kind: 'done',
        data: { ok: false, kind: 'failed', reason: describeFailure(error), stage: 'read' },
      });
    } finally {
      busyName = undefined;
      paint();
    }
  };

  const boot = async (mode: 'initial' | 'refresh' = 'initial') => {
    refreshing = mode === 'refresh';
    listState = { kind: 'loading' };
    // 刷新清单时清掉旧读数：设备可能已被改名或移除，留着会让人读到对不上的值
    if (mode === 'refresh') readings.clear();
    paint();

    try {
      const data = await fetchDevices();
      listState = { kind: 'loaded', data };
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      listState = { kind: 'error', message: describeFailure(error) };
    } finally {
      refreshing = false;
      paint();
    }
  };

  /** 正在写 `devices.enabled` 时的提示；失败要留在页面上，不能静默回到关闭态 */
  let enabling = false;
  let enableError: string | undefined;

  /**
   * 就地打开「控制台设备页」。
   *
   * 走设置页同一条 `POST /settings`：`devices.enabled` 标的是「立即生效」，设备接口
   * 每次现读配置，所以写完不必重启——重读一次清单即可。
   *
   * 必须带 `revision`：服务端把「没带版本」判成并发冲突。读版本与写入之间若被别人
   * 改过（409），提示去设置页刷新，不自动重试。
   */
  const enableDevices = async () => {
    enabling = true;
    enableError = undefined;
    paint();
    try {
      const settings = await fetchSettings();
      const response = await saveSettings({
        set: { 'devices.enabled': true },
        revision: settings.config.revision,
      });
      const failed = response.results.find((item) => item.path === 'devices.enabled' && !item.ok);
      if (failed) enableError = failed.error ?? '这一项没有保存成功';
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      enableError = describeFailure(error);
    } finally {
      enabling = false;
    }
    // 成功与失败都重读一次：失败时页面仍在「已关闭」，原因显示在提示里
    await boot('refresh');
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
          h('h1', { class: 'page-head__title' }, '设备'),
          h('p', { class: 'page-head__desc' }, '有哪些设备、在不在线、现在读到什么'),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            { class: 'btn btn--outline', type: 'button', onclick: () => void boot('refresh') },
            '刷新清单',
          ),
        ),
      ),
      listSlot,
      // 就地打开的失败要留痕：否则页面看起来仍是「已关闭」，用户会以为按钮没响应
      enableError ? notice('bad', h('div', { class: 'small' }, `没有打开：${enableError}`)) : null,
      notice(
        'info',
        h(
          'div',
          { class: 'small' },
          '读数只在点「读取」时发起：属性读取是向米家发的真实请求，有频率限制。同一设备在最短间隔内会复用上一次结果，并标明数据时间。',
        ),
      ),
    ),
  );

  await boot();
}
