import { createLogger } from '@mi-gpt/utils/log';

import type { OpenAIConfig } from '../config.js';
import { latestUserText } from '../search.js';
import { type DeviceSpec, resolveDeviceSpec } from './device-spec.js';
import type { AgentTool, ToolContext, ToolOutcome } from './types.js';

const log = createLogger('openai');

/**
 * 米家设备问答：有哪些设备、开着吗、现在耗多少电。
 *
 * 为什么必须做成工具而不是交给模型或搜索：「现在功耗多少」是一个**数值事实**，
 * 数据在米家接口里，一次请求就拿到。让模型回答等于让它猜，让搜索回答会搜回
 * 一堆插座参数页。而猜错的数字会被用户当成真的——插座的功率是判断电器是否
 * 异常的依据。
 *
 * 所有成功读数都走「直接答复」而不是注入提示词：数值一旦经过模型转述就可能被
 * 改写或补全，而这里的每个数字都必须与本次读取逐字一致。
 */

/** 设备语境词：出现这些词才认为用户可能在问家里的设备 */
const kDeviceWords =
  /(设备|电器|插座|开关|插排|排插|插线板|台灯|灯泡|灯|空调|音箱|电扇|风扇|扫地机|净化器|加湿器|热水器|电饭煲|路由器|摄像头|门锁|窗帘)/;

/** 计量语境词：问「用了多少电」这类 */
const kPowerWords =
  /(功耗|功率|用电|耗电|费电|几瓦|多少瓦|多少电|几度电|多少度电|电压|电流|电量|度数|电费|温度)/;

/** 询问结构：没有这个结构就只是陈述或控制指令 */
const kQuestionWords =
  /(哪些|哪个|什么|多少|几台|几个|几条|有没有|是否有|开着吗|关着吗|开着没|关着没|在吗|状态|列表|列一下|列列|查一下|看看|看一下)/;

/** 控制意图：整句是「打开/关闭某设备」时不该被设备问答接管 */
const kControlWords = /(打开|关闭|开一下|关一下|打开一下|关掉|开到|调到|设成|设定)/;

/**
 * 时间段统计：问的是**一段时间内的累计用量**，而不是此刻的读数。
 *
 * 米家的 MIoT 属性只给两样东西：实时功率和设备的累计电量计数器。按月、按天
 * 的用量是米家后台算出来的统计值，没有对应的属性可读。所以这类问法必须单独
 * 认出来并如实说清楚，否则会拿「此刻 3 瓦 + 累计读数 100」去回答「这个月用了
 * 多少电」——用户会把它当成一个月的用电量。
 */
const kPeriodWords =
  /(本月|这个月|这月|上月|上个月|当月|本周|这周|上周|今天|今日|昨天|本月度|年度|全年|今年|去年|日均|平均)/;

/** 从上下文里取出本次生效的 `homeDevice` 配置 */
export function resolveHomeDeviceConfig(ctx: ToolContext) {
  const config = ctx.homeDevice ?? {};
  return {
    enabled: config.enabled ?? false,
    maxDevices: Math.max(1, Number(config.maxDevices ?? 6)),
    queryTimeout: Math.max(1, Number(config.queryTimeout ?? 4000)),
    specTimeout: Math.max(1, Number(config.specTimeout ?? 8000)),
  };
}

/**
 * 判断这句话是不是在问设备。
 *
 * 收窄到「设备语境词 或 计量语境词」+「询问结构」同时成立：
 * - 「我有哪些设备」命中（设备 + 哪些）
 * - 「现在功耗多少」命中（功耗 + 多少）
 * - 「你有哪些功能」不命中——没有设备词，不该被接管
 * - 「帮我打开插座」不命中——是控制指令，不是询问
 */
export function detectDeviceQuery(text: string) {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  // 纯控制指令先排除：它们既可能含设备词也含「开」「关」，但语义是控制
  if (kControlWords.test(raw) && !kQuestionWords.test(raw)) return undefined;

  const hasDevice = kDeviceWords.test(raw);
  const hasPower = kPowerWords.test(raw);
  if (!hasDevice && !hasPower) return undefined;
  if (!kQuestionWords.test(raw)) return undefined;

  // 问的是一段时间的累计用量：接口答不了，单独一条分支（见 `kPeriodWords`）
  if (hasPower && kPeriodWords.test(raw)) return { scope: 'period' as const };

  // 有计量语境且问数值 → 功耗；否则问清单/状态
  const wantsPower = hasPower && /(多少|几瓦|多大|几度|读数)/.test(raw);
  return { scope: wantsPower ? ('power' as const) : ('status' as const) };
}

/** 给模型看的工具定义 */
export function createHomeDeviceTool(maxDevices: number) {
  return {
    type: 'function' as const,
    function: {
      name: 'home_device',
      description: [
        "Look up the user's own smart-home devices through their Mi Home account.",
        'Use action="list" for "what devices do I have", "how many devices".',
        'Use action="power" for "how much power is it using now", "what is the wattage", "is it on".',
        'Pass device with the device name the user said, e.g. "插座", "空调开关".',
        'Do NOT call it for controlling devices (turning things on or off is not supported),',
        'for shopping advice, or for general questions about smart plugs.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'power'],
            description: 'list = enumerate devices; power = read current readings',
          },
          device: {
            type: 'string',
            description: `设备名，例如「插座」「空调开关」；问清单时留空。最多播报 ${maxDevices} 台。`,
          },
        },
        required: ['action'],
      },
    },
  };
}

/** 设备清单里我们关心的字段 */
interface DeviceEntry {
  did?: string;
  name?: string;
  model?: string;
  isOnline?: boolean;
}

/** 从用户原话里去掉礼貌前缀与问句尾巴，剩下当作设备名去匹配 */
function deviceNameOf(text: string) {
  return String(text ?? '')
    .replace(/^(?:麻烦|请|帮我|帮忙|我想|想问|问一下|查一下|看看|看一下)+/g, '')
    .replace(
      /(?:现在|当前|此刻|实时|一共|总共|都|有|的|了|呢|吗|啊|呀|吧|设备|哪些|哪个|什么|多少|几台|几个|开着吗|关着吗|开着没|关着没|功耗|功率|用电|耗电|电压|电流|电量|度数)/g,
      ' ',
    )
    .trim();
}

/**
 * 在设备清单里找用户说的那台。
 *
 * 唯一子串匹配才采用。多台匹配时**不挑一台**——「插座」在你家可能有两台，
 * 猜错等于报错数。
 */
function matchDevices(devices: DeviceEntry[], hint: string) {
  const needle = String(hint ?? '')
    .replace(/\s+/g, '')
    .trim();
  if (!needle) return { kind: 'none' as const };

  const normalized = devices.map((device) => ({
    device,
    name: String(device?.name ?? '').replace(/\s+/g, ''),
  }));

  const exact = normalized.filter((item) => item.name === needle);
  if (exact.length === 1) return { kind: 'one' as const, device: exact[0]!.device };
  if (exact.length > 1) return { kind: 'many' as const, devices: exact.map((i) => i.device) };

  const partial = normalized.filter(
    (item) => item.name.includes(needle) || needle.includes(item.name),
  );
  if (partial.length === 1) return { kind: 'one' as const, device: partial[0]!.device };
  if (partial.length > 1) return { kind: 'many' as const, devices: partial.map((i) => i.device) };
  return { kind: 'none' as const };
}

/** 给一次读取加超时：MIoT 侧的 Http 超时是按会话配的，这里按请求收紧 */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: any;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** 网关「属性不存在」的错误码：跨型号套用编号时就是这个 */
const kPropNotExist = -704040003;

/**
 * 把一次批量读取的结果按槽位取出来。
 *
 * 必须看 `code`：只读 `value` 会把「读不到」和「读到 0」混为一谈，
 * 而这两件事对用户的意义完全相反（待机 0W vs 没读到）。
 */
function pickValues(
  spec: DeviceSpec,
  rows: any[],
): {
  values: Record<string, number | boolean>;
  missing: string[];
} {
  const values: Record<string, number | boolean> = {};
  const missing: string[] = [];

  const slots: Array<[string, { siid: number; piid: number } | undefined]> = [
    ['switch', spec.switch],
    ['power', spec.power],
    ['voltage', spec.voltage],
    ['current', spec.current],
    ['energy', spec.energy],
    ['temperature', spec.temperature],
  ];

  for (const [slot, prop] of slots) {
    if (!prop) continue;
    const row = rows.find(
      (item) => Number(item?.siid) === prop.siid && Number(item?.piid) === prop.piid,
    );
    if (!row || row.code !== 0) {
      missing.push(slot);
      continue;
    }
    values[slot] = row.value;
  }
  return { values, missing };
}

/** 直接答复（不经模型），数值原样播报 */
function reply(text: string, summary?: Record<string, unknown>): ToolOutcome {
  return { kind: 'reply', reason: 'result', text, summary };
}

/** 无法满足时的直接答复 */
function refuse(
  reason: 'clarify' | 'no_matches' | 'unavailable',
  text: string,
  summary?: Record<string, unknown>,
): ToolOutcome {
  return { kind: 'reply', reason, text, summary };
}

export const homeDeviceTool: AgentTool = {
  name: 'home_device',

  enabled: (ctx) => resolveHomeDeviceConfig(ctx).enabled,

  matchRule: (messages) => !!detectDeviceQuery(latestUserText(messages)),

  // 读数是数值事实：规则命中就必须真去读，不能由模型决定「这次不用查」，
  // 否则它会照着常识编一个功率出来。
  forceOnRule: true,

  ruleArgs: (messages) => {
    const text = latestUserText(messages);
    const detected = detectDeviceQuery(text);
    if (!detected) return {};
    const device = deviceNameOf(text);
    return {
      action: detected.scope === 'status' ? 'list' : 'power',
      ...(detected.scope === 'period' ? { period: true } : {}),
      ...(device ? { device } : {}),
    };
  },

  describe: (ctx) => createHomeDeviceTool(resolveHomeDeviceConfig(ctx).maxDevices),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const action = parsed?.action === 'power' ? 'power' : 'list';
      const device = typeof parsed?.device === 'string' ? parsed.device.trim() : '';
      return { action, ...(device ? { device } : {}) };
    } catch {
      return undefined;
    }
  },

  async run(args, ctx): Promise<ToolOutcome | undefined> {
    const config = resolveHomeDeviceConfig(ctx);
    if (!config.enabled) return undefined;

    // 按时间段统计的用量：接口里没有这个数据，如实说明而不是拿当前读数冒充
    if (args?.period === true) {
      return refuse(
        'unavailable',
        '米家接口只能读实时功率和设备的累计电量，没有按月、按天的统计。要知道这个月用了多少电，得看米家 App 里的用电统计。',
        { stage: 'period' },
      );
    }

    const session = ctx.miDevice?.();
    if (!session) {
      return refuse('unavailable', '米家账号还没有连上，暂时查不了家里的设备。', {
        stage: 'session',
      });
    }

    // 清单是两种问法的共同起点：功耗也要先按名字定位到 did
    const devices = (await withTimeout(session.getDevices(), config.queryTimeout)) as
      | DeviceEntry[]
      | undefined;
    if (!devices) {
      return refuse('unavailable', '这次没能取到设备列表，稍后再问一次吧。', { stage: 'list' });
    }
    if (devices.length === 0) {
      return refuse('no_matches', '这个米家账号下没有找到任何设备。', { count: 0 });
    }

    const action = args?.action === 'power' ? 'power' : 'list';
    const hint = typeof args?.device === 'string' ? args.device.trim() : '';

    if (action === 'list' && !hint) {
      const shown = devices.slice(0, config.maxDevices);
      const names = shown.map((device) => {
        const name = String(device?.name ?? '未命名设备');
        return device?.isOnline === false ? `${name}（离线）` : name;
      });
      const rest = devices.length - shown.length;
      const text =
        rest > 0
          ? `一共 ${devices.length} 台设备：${names.join('、')}，还有 ${rest} 台没有列出来。`
          : `一共 ${devices.length} 台设备：${names.join('、')}。`;
      return reply(text, { action: 'list', count: devices.length, shown: shown.length });
    }

    // --- 读数分支：必须先定位到唯一一台设备 ---
    const matched = hint ? matchDevices(devices, hint) : { kind: 'none' as const };
    if (matched.kind === 'none') {
      const names = devices.slice(0, config.maxDevices).map((d) => String(d?.name ?? ''));
      return refuse(
        'clarify',
        hint
          ? `没有找到叫「${hint}」的设备。我现在能看到的是：${names.filter(Boolean).join('、')}。`
          : `你想查哪一台？我现在能看到的是：${names.filter(Boolean).join('、')}。`,
        { stage: 'match' },
      );
    }
    if (matched.kind === 'many') {
      const names = matched.devices.map((d) => String(d?.name ?? '')).filter(Boolean);
      return refuse(
        'clarify',
        `有 ${names.length} 台都能对上：${names.join('、')}。说全名我才知道是哪一台。`,
        {
          stage: 'match',
          candidates: names.length,
        },
      );
    }

    const device = matched.device as DeviceEntry;
    const name = String(device?.name ?? '这台设备');

    if (device?.isOnline === false) {
      return refuse('unavailable', `${name} 现在离线，读不到实时数据。`, { stage: 'offline' });
    }

    const model = String(device?.model ?? '').trim();
    const did = String(device?.did ?? '').trim();
    if (!did) {
      return refuse('unavailable', `${name} 没有可用的设备标识，读不到数据。`, { stage: 'did' });
    }

    const spec = await resolveDeviceSpec(model, { timeout: config.specTimeout });
    if (!spec) {
      log.info('设备型号无法解析读数方式', { name, model });
      return refuse('unavailable', `还查不到「${name}」这个型号的读数方式，所以这次没有读数。`, {
        stage: 'spec',
        model,
      });
    }

    const props: Array<{ siid: number; piid: number }> = [];
    for (const prop of [spec.switch, spec.power, spec.voltage, spec.current, spec.energy]) {
      if (prop) props.push(prop);
    }
    if (!props.length) {
      return refuse('unavailable', `${name} 没有可以读取的计量属性。`, { stage: 'props', model });
    }

    const rows = await withTimeout(session.readProperties(did, props, 2), config.queryTimeout);
    if (!rows) {
      return refuse('unavailable', `这次读 ${name} 没有响应，稍后再问一次吧。`, {
        stage: 'read',
        model,
      });
    }

    const { values, missing } = pickValues(spec, rows);

    // 网关明确说属性不存在：型号对不上，不是超时
    const allMissing = missing.length === props.length;
    if (allMissing) {
      const notExist = rows.some((row) => Number(row?.code) === kPropNotExist);
      return refuse(
        'unavailable',
        notExist ? `${name} 不支持测电，没有可用的读数。` : `这次没有读到 ${name} 的读数。`,
        { stage: 'read', model, notExist },
      );
    }

    // --- 组装播报：只播本次真的读到的项 ---
    const parts: string[] = [];
    if (typeof values.switch === 'boolean') {
      parts.push(values.switch ? '正在通电' : '已关闭');
    }
    if (typeof values.power === 'number') {
      parts.push(`当前功率 ${values.power} 瓦`);
    }
    if (typeof values.voltage === 'number' && typeof values.current === 'number') {
      parts.push(`电压 ${values.voltage} 伏、电流 ${values.current} 安`);
    } else if (typeof values.voltage === 'number') {
      parts.push(`电压 ${values.voltage} 伏`);
    }
    if (typeof values.temperature === 'number') {
      parts.push(`插座温度 ${values.temperature} 度`);
    }
    if (typeof values.energy === 'number') {
      // 单位未确认时如实说明，绝不换算成度数：这个型号的累计电量在规格里是
      // unit=none，读出 100 到底是 1 度还是 0.01 度无从判断。
      if (spec.energyUnit === 'kWh') {
        parts.push(`设备累计用电 ${values.energy} 千瓦时`);
      } else {
        parts.push(`累计电量读数 ${values.energy}（单位未确认）`);
      }
    }

    if (!parts.length) {
      return refuse('unavailable', `${name} 这次没有返回可用的读数。`, { stage: 'empty', model });
    }

    // 线上排查设备问答时唯一能对上「到底读了什么」的记录：型号决定读哪几个属性，
    // missing 说明哪几项这次没读到（休眠、属性不存在、超时）。
    log.info('设备读数', { name, model, missing, energyUnit: spec.energyUnit });

    return reply(`${name} ${parts.join('，')}。`, {
      action: 'power',
      model,
      missing,
      hasEnergyUnit: spec.energyUnit === 'kWh',
    });
  },
};

export type HomeDeviceConfig = NonNullable<OpenAIConfig['homeDevice']>;
