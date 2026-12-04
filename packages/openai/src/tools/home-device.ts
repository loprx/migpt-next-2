import { createLogger } from '@mi-gpt/utils/log';

import type { OpenAIConfig } from '../config.js';
import { latestUserText } from '../search.js';
import { type DeviceSpec, resolveDeviceSpec } from './device-spec.js';
import type { AgentTool, MiDeviceSession, ToolContext, ToolOutcome } from './types.js';

const log = createLogger('openai');

/**
 * 米家设备问答：有哪些设备、开着吗、现在耗多少电。
 *
 * 分工是本文件的核心，也是返工过一次的地方：
 *
 * - **要做什么由模型决定**（`action`：清单 / 单台读数 / 合计），
 *   规则层不替它挑参数；
 * - **设备是哪一个，拿运行时真实清单比对**（`findDevicesInText`），
 *   绝不从问句里「抠」出设备名。
 *
 * 早期版本反过来做：规则层用一套停用词表把问句切掉疑问词，剩下的当设备名。
 * 线上实测「现在功耗多少，全部功耗」切出的是「，全部」，于是去查一台叫这个名字的
 * 设备；「我有哪些设备」切出的是「我」。这不是词表不够长的问题——规则层拿不到设备
 * 清单（取清单要发网络请求），只能靠猜，穷举组合永远有漏。
 *
 * 数值本身仍然逐字播报、不经模型改写：功率是判断电器是否异常的依据，编一个数比
 * 不答更糟。
 */

/** 设备语境词：粗判「这句话可能在说家里的设备」 */
const kDeviceWords =
  /(设备|电器|插座|开关|插排|排插|插线板|台灯|灯泡|灯|空调|音箱|电扇|风扇|扫地机|净化器|加湿器|热水器|电饭煲|路由器|摄像头|门锁|窗帘)/;

/** 计量语境词：问用电、读数这类 */
const kPowerWords =
  /(功耗|功率|用电|耗电|费电|几瓦|多少瓦|多少电|几度电|多少度电|电压|电流|电量|度数|电费|温度)/;

/** 询问结构：没有它多半是陈述或控制指令，不是提问 */
const kQuestionWords =
  /(哪些|哪个|什么|多少|几台|几个|几条|有没有|是否有|开着吗|关着吗|开着没|关着没|在吗|状态|列表|列一下|列列|查一下|看看|看一下)/;

/** 控制意图：整句是「打开/关闭某设备」时不该由问答接管 */
const kControlWords = /(打开|关闭|开一下|关一下|打开一下|关掉|开到|调到|设成|设定)/;

/**
 * 时间段统计：问的是**一段时间内的累计用量**，而不是此刻的读数。
 *
 * 米家 MIoT 只给两样东西：实时功率，和设备的累计电量计数器。按月按天的用量是
 * 米家后台算的，没有对应属性可读。这类问法必须如实说明，否则就会拿「此刻 3 瓦」
 * 去回答「这个月用了多少电」。
 */
const kPeriodWords =
  /(本月|这个月|这月|上月|上个月|当月|本周|这周|上周|今天|今日|昨天|本月度|年度|全年|今年|去年|日均|平均)/;

/** 合计口径：问所有设备加起来多少 */
const kTotalWords = /(全部|所有|总共|一共|合计|加起来|每台|各个|整体)/;

/** 计数口径：问有几台 */
const kCountWords = /(几台|几个|多少台|多少个|数量|几件)/;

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
 * 粗判意图。
 *
 * **只用来决定「要不要跳过小爱的原生回答」**，不参与挑参数：小爱对设备类问法常回
 * 一句它自己编的兜底话术，保留它这条能力就永远轮不到。真正的动作由模型决定。
 */
export function detectDeviceQuery(text: string) {
  const raw = String(text ?? '').trim();
  if (!raw) return undefined;
  if (kControlWords.test(raw) && !kQuestionWords.test(raw)) return undefined;

  const hasDevice = kDeviceWords.test(raw);
  const hasPower = kPowerWords.test(raw);
  if (!hasDevice && !hasPower) return undefined;
  if (!kQuestionWords.test(raw)) return undefined;

  if (hasPower && kPeriodWords.test(raw)) return { scope: 'period' as const };
  const wantsPower = hasPower && /(多少|几瓦|多大|几度|读数)/.test(raw);
  return { scope: wantsPower ? ('power' as const) : ('status' as const) };
}

/**
 * 给模型看的工具定义。
 *
 * 能力面（清单 / 单台 / 合计）**显式枚举**在 `action` 里，就是让模型按 schema 选，
 * 而不是让规则层去猜它的意图。设备名故意不做成 `enum`：那要求每次问答前先拉一次
 * 设备清单（多一次网络往返），而清单本来就在 `run` 里要拉，届时比对更准。
 */
export function createHomeDeviceTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'home_device',
      description: [
        "Read the user's own smart-home devices from their Mi Home account.",
        'action=list → "what devices do I have", "how many devices".',
        "action=power → one device's live readings: wattage, voltage, current, on/off.",
        'action=total → the wattage of ALL devices summed ("全部功耗", "总共多少瓦").',
        'Put the device name the user said into `device`; it is matched against the real device list.',
        'Always copy the user sentence into `query`.',
        'Read-only: turning devices on or off is NOT supported.',
        'It cannot answer consumption over a period (本月/今天用了多少电) — those are refused on purpose.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'power', 'total'],
            description: 'list = enumerate devices; power = one device; total = sum of all devices',
          },
          device: {
            type: 'string',
            description:
              'Device name as the user said it, e.g. 「插座」「台灯」. Leave empty for list/total.',
          },
          query: {
            type: 'string',
            description: 'The user sentence verbatim.',
          },
        },
        required: ['action', 'query'],
      },
    },
  };
}

/** 设备清单里我们关心的字段 */
export interface DeviceEntry {
  did?: string;
  name?: string;
  model?: string;
  isOnline?: boolean;
}

/** 归一化：只留可用于比对的中文、字母和数字 */
function normalize(text: string) {
  return String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, '');
}

/** 两串之间最长的公共连续片段长度（设备名都不长，直接双层扫） */
function longestCommonRun(a: string, b: string) {
  if (!a || !b) return 0;
  let best = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      let len = 0;
      while (a[i + len] && b[j + len] && a[i + len] === b[j + len]) len++;
      if (len > best) best = len;
    }
  }
  return best;
}

/**
 * 找出这句话里提到的设备：**拿运行时取回的真实设备清单反向比对**。
 *
 * 用户说「插座」，设备名是「米家智能插座2 蓝牙网关版」——整名包含对不上，所以比
 * 最长公共片段，长度 2 就能对上。下限 2 是必要的：1 个字（「米」「家」）到处误命中。
 *
 * 一个都没提到时返回 `none`，由调用方老实追问，不猜。
 */
function findDevicesInText(devices: DeviceEntry[], text: string) {
  const query = normalize(text);
  if (!query) return { kind: 'none' as const, candidates: [] as DeviceEntry[] };

  let best = 0;
  const scored = devices.map((device) => {
    const hit = longestCommonRun(normalize(String(device?.name ?? '')), query);
    if (hit > best) best = hit;
    return { device, hit };
  });
  if (best < 2) return { kind: 'none' as const, candidates: [] as DeviceEntry[] };

  // 够得上阈值的都留下：「有几个插座」要数的是它们
  const candidates = scored.filter((item) => item.hit >= 2).map((item) => item.device);
  const top = scored.filter((item) => item.hit === best).map((item) => item.device);
  if (top.length === 1) return { kind: 'one' as const, device: top[0]!, candidates };
  return { kind: 'many' as const, devices: top, candidates };
}

/** 给一次读取加超时：MIoT 侧的超时是按会话配的，这里按请求收紧 */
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

/**
 * 超时 + 兜错：会话实现来自上层注入（米家 HTTP 层），网络栈抛错是可能的。
 *
 * 工具层的契约是「读不到就说读不到」，不是把异常抛给问答主流程——那会让整轮
 * 回答变成报错，用户听到的是「小爱遇到问题了」而不是「这次没取到设备列表」。
 */
async function readOrUndefined<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  try {
    return await withTimeout(promise, ms);
  } catch (error) {
    log.warn('米家接口调用失败', { error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** 网关「属性不存在」的错误码：跨型号套用编号时就是这个 */
const kPropNotExist = -704040003;

/**
 * 单位敏感、换算系数不明的槽位：这些读数不许加单位、不许进合计。
 *
 * 温度不在其中——规格里它是整数摄氏度，读到 33 就是 33 度，没有档位问题。
 */
const kUnitCritical = new Set(['power', 'voltage', 'current']);

/**
 * 把一次批量读取的结果按槽位取出来。
 *
 * 必须看 `code`：只读 `value` 会把「读不到」和「读到 0」混为一谈，而这两件事对
 * 用户的意义完全相反（待机 0W vs 没读到）。
 */
export function pickValues(
  slots: Array<{ slot: string; prop: { siid: number; piid: number; scale?: number } }>,
  rows: any[],
) {
  const values: Record<string, number | boolean> = {};
  const missing: string[] = [];
  /**
   * 拿到了数字、但**不知道该乘多少**的槽位。
   *
   * 只对**单位敏感的槽位**（功率、电压、电流）生效。这类值绝不能加单位播报，也不能
   * 进合计：`chuangmi.plug.212a01` 的功率按 0.01 瓦一档上报，按 1 读就是「1087 瓦」
   * ——线上真实错报，用户当场发现和米家 App 的 10 瓦差两个数量级。宁可说「读到 1087，
   * 换算方式未确认」，也不能报一个错的瓦数。
   *
   * 温度不在此列：规格里它是整数摄氏度，`33` 就是 33 度，没有档位问题。
   */
  const unscaled: string[] = [];

  for (const { slot, prop } of slots) {
    const row = rows.find(
      (item) => Number(item?.siid) === prop.siid && Number(item?.piid) === prop.piid,
    );
    if (!row || row.code !== 0) {
      missing.push(slot);
      continue;
    }
    const raw = row.value;
    if (typeof raw !== 'number') {
      values[slot] = raw;
      continue;
    }
    const scale =
      typeof prop.scale === 'number' ? prop.scale : kUnitCritical.has(slot) ? undefined : 1;
    if (scale === undefined) {
      // 原值照留（便于日志与「未确认」播报），但打上标记
      values[slot] = raw;
      unscaled.push(slot);
      continue;
    }
    // 0.01 档乘出来是 10.870000000000001 这种数，按两位收一下
    values[slot] = Math.round(raw * scale * 100) / 100;
  }
  return { values, missing, unscaled };
}

/**
 * 本次要读的属性：**请求与解析共用这一份**。
 *
 * 分成两份时（请求 5 项、解析 6 项）后果不只是多读一项：「所有属性都读不到」这个
 * 判断永远不成立，网关照实返回 `-704040003`（属性不存在）时也只播一句含糊的
 * 「没有返回可用的读数」，用户得不到「这台设备不支持测电」这个真正的结论。
 */
export function collectSpecProps(spec: DeviceSpec) {
  const slots: Array<[string, { siid: number; piid: number; scale?: number } | undefined]> = [
    ['switch', spec.switch],
    ['power', spec.power],
    ['voltage', spec.voltage],
    ['current', spec.current],
    ['energy', spec.energy],
    ['temperature', spec.temperature],
  ];
  return slots
    .filter(
      (entry): entry is [string, { siid: number; piid: number; scale?: number }] => !!entry[1],
    )
    .map(([slot, prop]) => ({ slot, prop }));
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

/** 读一台设备的结果：数值、缺项，以及「为什么没读到」 */
export interface Reading {
  name: string;
  values: Record<string, number | boolean>;
  missing: string[];
  /** 读到数字但换算方式未确认的槽位：这些值不许带单位、也不许进合计 */
  unscaled: string[];
  spec?: DeviceSpec;
  model?: string;
  /** 有值就直接播报这句，不再往下走 */
  failure?: string;
  stage?: string;
  notExist?: boolean;
}

/**
 * 读一台设备的计量属性。
 *
 * 单台问答与合计都用它，所以失败原因在这里一次说清：离线、没有设备标识、型号查
 * 不到读数方式、读不到响应、属性全不存在。每条都能直接播报，调用方不用再猜。
 */
export async function readDevice(
  session: MiDeviceSession,
  device: DeviceEntry,
  config: { queryTimeout: number; specTimeout: number },
): Promise<Reading> {
  const name = String(device?.name ?? '这台设备');
  const empty = {
    values: {} as Record<string, number | boolean>,
    missing: [] as string[],
    unscaled: [] as string[],
  };

  if (device?.isOnline === false) {
    return { name, ...empty, failure: `${name} 现在离线，读不到实时数据。`, stage: 'offline' };
  }

  const model = String(device?.model ?? '').trim();
  const did = String(device?.did ?? '').trim();
  if (!did) {
    return { name, ...empty, failure: `${name} 没有可用的设备标识，读不到数据。`, stage: 'did' };
  }

  const spec = await resolveDeviceSpec(model, { timeout: config.specTimeout });
  if (!spec) {
    log.info('设备型号无法解析读数方式', { name, model });
    return {
      name,
      ...empty,
      model,
      failure: `还查不到「${name}」这个型号的读数方式，所以这次没有读数。`,
      stage: 'spec',
    };
  }

  const slots = collectSpecProps(spec);
  if (!slots.length) {
    return {
      name,
      ...empty,
      spec,
      model,
      failure: `${name} 没有可以读取的计量属性。`,
      stage: 'props',
    };
  }

  const props = slots.map((entry) => entry.prop);
  const rows = await readOrUndefined(session.readProperties(did, props, 2), config.queryTimeout);
  if (!rows) {
    return {
      name,
      ...empty,
      spec,
      model,
      failure: `这次读 ${name} 没有响应，稍后再问一次吧。`,
      stage: 'read',
    };
  }

  const { values, missing, unscaled } = pickValues(slots, rows);

  if (missing.length === props.length) {
    const notExist = rows.some((row) => Number(row?.code) === kPropNotExist);
    return {
      name,
      values,
      missing,
      unscaled,
      spec,
      model,
      notExist,
      failure: notExist ? `${name} 不支持测电，没有可用的读数。` : `这次没有读到 ${name} 的读数。`,
      stage: 'read',
    };
  }

  return { name, values, missing, unscaled, spec, model };
}

/** 把一次读数拼成播报文本：只播本次真的读到的项 */
function describeReading(reading: Reading) {
  const { values, spec } = reading;
  const unscaled = new Set(reading.unscaled);
  const parts: string[] = [];

  if (typeof values.switch === 'boolean') parts.push(values.switch ? '正在通电' : '已关闭');
  /**
   * 换算方式没确认时，**只报原始读数、不带单位**。
   *
   * 「1087 瓦」这个线上错报就是这里来的：同一份原始值，按 0.01 折是 10.87 瓦（与米家
   * App 一致），按 1 折是 1087 瓦（错的）。分不清就别说成瓦数——报一个错的数字，比说
   * 「我还拿不准怎么换算」更糟，用户会据此判断家里的电器是否异常。
   */
  if (typeof values.power === 'number') {
    parts.push(
      unscaled.has('power')
        ? `功率读数 ${values.power}（这台型号的换算方式还没确认，不能当成瓦数）`
        : `当前功率 ${values.power} 瓦`,
    );
  }
  /** 带单位的一小段；换算未确认时只给原始读数，不加单位 */
  const amount = (slot: string, value: number, unit: string) =>
    unscaled.has(slot) ? `读数 ${value}（未确认）` : `${value} ${unit}`;

  if (typeof values.voltage === 'number' && typeof values.current === 'number') {
    parts.push(
      `电压 ${amount('voltage', values.voltage, '伏')}、电流 ${amount('current', values.current, '安')}`,
    );
  } else if (typeof values.voltage === 'number') {
    parts.push(`电压 ${amount('voltage', values.voltage, '伏')}`);
  } else if (typeof values.current === 'number') {
    parts.push(`电流 ${amount('current', values.current, '安')}`);
  }
  if (typeof values.temperature === 'number') parts.push(`设备温度 ${values.temperature} 度`);
  if (typeof values.energy === 'number') {
    // 单位未确认时如实说明，绝不换算成度数：这个型号的累计电量在规格里是
    // unit=none，读出 100 到底是 1 度还是 0.01 度无从判断。
    parts.push(
      spec?.energyUnit === 'kWh'
        ? `设备累计用电 ${values.energy} 千瓦时`
        : `累计电量读数 ${values.energy}（单位未确认）`,
    );
  }
  return parts;
}

/**
 * 「全部功耗」：逐台读实时功率再求和。
 *
 * 只把**真的读到**的功率加起来，并说清哪几台没算进去——把读不到当 0 会让合计偏低，
 * 而这个数字正是用户用来判断家里是否有电器异常的。
 *
 * 串行读而不是并发：几台就是几百毫秒，并发打米家网关没有收益，还容易被限流。但要有
 * 总预算，否则多台休眠设备会一台台挂到单台超时，用户干等十几秒。
 */
async function sumPower(
  session: MiDeviceSession,
  devices: DeviceEntry[],
  config: { queryTimeout: number; specTimeout: number },
): Promise<ToolOutcome> {
  const targets = devices.filter(
    (device) => device?.isOnline !== false && String(device?.did ?? '').trim(),
  );
  if (!targets.length) {
    return refuse('unavailable', '现在没有在线设备，读不到功耗。', { stage: 'total' });
  }

  const deadline = Date.now() + Math.max(8000, config.queryTimeout * 2);
  let sum = 0;
  const read: string[] = [];
  const skipped: string[] = [];

  for (const device of targets) {
    const name = String(device?.name ?? '未命名设备');
    if (Date.now() > deadline) {
      skipped.push(`${name}（没来得及读）`);
      continue;
    }
    const reading = await readDevice(session, device, config);
    const power = reading.values.power;
    if (typeof power === 'number' && !reading.unscaled.includes('power')) {
      sum += power;
      read.push(`${name} ${power} 瓦`);
    } else {
      // 优先用本次读取自己给的结论：网关报「属性不存在」时，说「不支持测电」比
      // 含糊的「没读到功率」有用得多——后者会让人以为是网络或休眠。
      const why =
        reading.notExist || (reading.spec && !reading.spec.power)
          ? '不支持测电'
          : reading.unscaled.includes('power')
            ? '换算方式未确认'
            : '没读到功率';
      skipped.push(`${name}（${why}）`);
    }
  }

  if (!read.length) {
    return refuse('unavailable', '这次没有读到任何一台设备的功率。', { stage: 'total' });
  }

  const total = Math.round(sum * 10) / 10;
  const tail = skipped.length ? `没算进去的是：${skipped.join('、')}。` : '';
  return reply(
    `${targets.length} 台在线设备里读到 ${read.length} 台，合计 ${total} 瓦：${read.join('、')}。${tail}`,
    { action: 'total', counted: read.length, skipped: skipped.length, total },
  );
}

export const homeDeviceTool: AgentTool = {
  name: 'home_device',

  enabled: (ctx) => resolveHomeDeviceConfig(ctx).enabled,

  // 设备问答复用已有的米家登录态，不需要额外凭据——所以不可用只有「被关掉」
  unavailableReason: (ctx) =>
    resolveHomeDeviceConfig(ctx).enabled ? undefined : '已关闭（openai.homeDevice.enabled=false）',

  /**
   * 规则层只做一件事：**标识「这句是设备类问法」**，供跳过小爱的原生回答。
   *
   * 它不挑参数、也不强制模型执行：设备是哪个、要清单还是要合计，由模型看着真实
   * 清单决定。规则层越权去猜，正是「，全部」这种 bug 的来源。
   */
  matchRule: (messages) => !!detectDeviceQuery(latestUserText(messages)),

  ruleArgs: (messages) => ({ query: latestUserText(messages) }),

  describe: () => createHomeDeviceTool(),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const action =
        parsed?.action === 'total' ? 'total' : parsed?.action === 'power' ? 'power' : 'list';
      const device = typeof parsed?.device === 'string' ? parsed.device.trim() : '';
      const query = typeof parsed?.query === 'string' ? parsed.query.trim() : '';
      return { action, ...(device ? { device } : {}), ...(query ? { query } : {}) };
    } catch {
      return undefined;
    }
  },

  async run(args, ctx): Promise<ToolOutcome | undefined> {
    const config = resolveHomeDeviceConfig(ctx);
    if (!config.enabled) return undefined;

    const query = String(args?.query ?? '').trim();

    // 时间段统计：接口里没有这个数据，如实说明而不是拿当前读数冒充
    if (detectDeviceQuery(query)?.scope === 'period') {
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

    // 清单是所有分支的共同起点：读数要按名字定位 did，合计要遍历 did
    const devices = (await readOrUndefined(session.getDevices(), config.queryTimeout)) as
      | DeviceEntry[]
      | undefined;
    if (!devices) {
      return refuse('unavailable', '这次没能取到设备列表，稍后再问一次吧。', { stage: 'list' });
    }
    if (devices.length === 0) {
      return refuse('no_matches', '这个米家账号下没有找到任何设备。', { count: 0 });
    }

    const action = args?.action === 'total' ? 'total' : args?.action === 'power' ? 'power' : 'list';

    // --- 清单 ---
    if (action === 'list') {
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

    // --- 合计 ---
    if (action === 'total') return sumPower(session, devices, config);

    // --- 单台读数 / 计数：设备名一律对着真实清单比对 ---
    const hint = typeof args?.device === 'string' ? args.device.trim() : '';
    const matched = findDevicesInText(devices, hint || query);

    // 问数量：数个数，不是读数值
    if (kCountWords.test(query) && matched.kind !== 'none') {
      const names = matched.candidates.map((d) => String(d?.name ?? '')).filter(Boolean);
      return reply(
        names.length === 1
          ? `有 1 台：${names[0]}。`
          : `有 ${names.length} 台：${names.join('、')}。`,
        { action: 'count', count: names.length },
      );
    }

    // 模型可能把「全部功耗」标成 power：带合计口径又没点名设备时，按合计处理
    if (matched.kind === 'none' && kTotalWords.test(query)) {
      return sumPower(session, devices, config);
    }

    const names = devices.slice(0, config.maxDevices).map((d) => String(d?.name ?? ''));
    const visible = names.filter(Boolean).join('、');

    if (matched.kind === 'none') {
      return refuse(
        'clarify',
        hint
          ? `没有找到叫「${hint}」的设备。我现在能看到的是：${visible}。`
          : `你想查哪一台？我现在能看到的是：${visible}。`,
        { stage: 'match' },
      );
    }
    if (matched.kind === 'many') {
      const many = matched.devices.map((d) => String(d?.name ?? '')).filter(Boolean);
      return refuse(
        'clarify',
        `有 ${many.length} 台都能对上：${many.join('、')}。说全名我才知道是哪一台。`,
        {
          stage: 'match',
          candidates: many.length,
        },
      );
    }

    const reading = await readDevice(session, matched.device as DeviceEntry, config);
    if (reading.failure) {
      return refuse('unavailable', reading.failure, {
        stage: reading.stage,
        model: reading.model,
        notExist: reading.notExist,
      });
    }

    const parts = describeReading(reading);
    if (!parts.length) {
      return refuse('unavailable', `${reading.name} 这次没有返回可用的读数。`, {
        stage: 'empty',
        model: reading.model,
      });
    }

    // 线上排查设备问答时唯一能对上「到底读了什么」的记录：型号决定读哪几个属性，
    // missing 说明哪几项这次没读到（休眠、属性不存在、超时）。
    log.info('设备读数', {
      name: reading.name,
      model: reading.model,
      missing: reading.missing,
      energyUnit: reading.spec?.energyUnit,
    });

    return reply(`${reading.name} ${parts.join('，')}。`, {
      action: 'power',
      model: reading.model,
      missing: reading.missing,
      hasEnergyUnit: reading.spec?.energyUnit === 'kWh',
    });
  },
};

export type HomeDeviceConfig = NonNullable<OpenAIConfig['homeDevice']>;
