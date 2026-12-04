/**
 * 设备只读查询：给控制台「设备」页用的两个能力——列清单、读一台的读数。
 *
 * # 为什么复用 `readDevice` 而不是另写一套读数
 *
 * 对话侧的 `home-device` 已经为几件事付过学费：必须看网关返回的 `code`（只读
 * `value` 会把「读不到」和「读到 0」混为一谈）、必须按型号查 `siid/piid`（跨型号
 * 套用编号直接返回 `-704040003`）、换算系数未确认时不许加单位（`1087 瓦` 那次线上
 * 错报）。另写一套必然在这些点上分叉，而分叉的症状是「页面上显示的功率和音箱说的
 * 不一样」——比两边都没有更糟。
 *
 * # 为什么清单不逐台查规格
 *
 * 清单里可能有十几台设备，为每台都查 miot-spec.org 就是十几次第三方请求，页面打开
 * 要等到天荒地老。所以清单只用零成本的来源（内置型号表 + 本进程解析缓存），查不到
 * 就如实标 `unknown`（「点读取时会去解析」），不为了显得确定而去联网。
 *
 * # 为什么读数有最短间隔
 *
 * 读属性是向米家发真实 RPC，有频率限制。间隔内复用上一次结果并在响应里标
 * `cached: true` + 数据时间，比让页面刷新变成高频轮询诚实——它不是刚读到的值，
 * 就不该看起来像刚读到的。
 */
import {
  type DeviceEntry,
  type MiDeviceSession,
  type Reading,
  peekDeviceSpec,
  readDevice,
} from '@mi-gpt/openai';

/** 只声明真正用到的方法：设备页不需要账号、签名和 token */
export type DeviceSession = MiDeviceSession;

export interface DevicesOptions {
  /**
   * 每次调用现取一次配置。
   *
   * 用函数而不是四个固定字段：控制台的配置可热加载，用户在页面上把
   * `devices.enabled` 打开之后，下一次请求就该按新值执行。构造时抓一份快照，
   * 症状会是「改了配置但页面还是说没开」——而那句话偏偏就是让人去改配置的。
   */
  resolve: () => {
    enabled: boolean;
    /** 同一设备两次读数的最短间隔（秒）；0 表示每次都读 */
    minIntervalSeconds: number;
    /** 单次读数超时（毫秒） */
    queryTimeout: number;
    /** 未知型号查规格库的超时（毫秒） */
    specTimeout: number;
  };
  /**
   * 取设备会话。返回 `undefined` 表示米家通道还没就绪。
   *
   * 用函数而不是实例：登录发生在引擎 `start()` 里，晚于这里的构造，存一个实例会
   * 永远是 `undefined`。
   */
  session: () => DeviceSession | undefined;
  /** 通道未就绪时缺哪些环境变量名（只报名字，不含取值） */
  missingEnv: () => string[];
  log: {
    info(msg: string, ctx?: Record<string, unknown>): void;
    warn(msg: string, ctx?: Record<string, unknown>): void;
  };
  /** 当前时间；测试注入 */
  now?: () => number;
}

/** 一台设备在清单里的样子 */
export interface DeviceRow {
  name: string;
  model: string;
  online: boolean;
  /**
   * 该型号是否支持读数。
   *
   * 三态而不是布尔：`no`（查过，这型号本来就不测电，再点也没用）与 `unknown`
   * （还没查过，点一下就会去解析）对用户的含义完全不同。
   */
  readable: 'yes' | 'no' | 'unknown';
}

/** 一项读数的呈现：数值 + 单位 + 这次读取的时间 */
export interface DeviceReading {
  slot: string;
  /** 数值或开关状态；开关用 true/false 表示通断 */
  value: number | boolean;
  /** 单位；未确认时缺省（页面据此不显示单位，也不换算） */
  unit?: string;
  /** 单位是否已由型号规格确认 */
  unitConfirmed: boolean;
}

/** 清单查询的结论：要么有清单，要么说明为什么没有 */
export type DeviceListResult =
  | { kind: 'disabled'; reason: string }
  | { kind: 'unavailable'; reason: string; missingEnv?: string[] }
  | { kind: 'failed'; reason: string }
  | { kind: 'ok'; devices: DeviceRow[] };

/** 读数查询的结论：失败时**不含任何数值** */
export type DeviceReadResult =
  | { kind: 'disabled'; reason: string }
  | { kind: 'unavailable'; reason: string; missingEnv?: string[] }
  | { kind: 'not-found'; reason: string }
  | { kind: 'failed'; reason: string; stage: string }
  | {
      kind: 'ok';
      name: string;
      model: string;
      readings: DeviceReading[];
      /** 数据时间（毫秒） */
      at: number;
      /** 是否是间隔内复用的上一次结果 */
      cached: boolean;
    };

/** 单位表：只在规格确认时才附上（`energy` 另算，见 `toReadings`） */
const kUnits: Record<string, string> = {
  power: '瓦',
  voltage: '伏',
  current: '安',
  temperature: '度',
};

/** 把 `readDevice` 的结果翻成带单位的读数；换算未确认的项**不带单位** */
function toReadings(reading: Reading): DeviceReading[] {
  const unscaled = new Set(reading.unscaled);
  const out: DeviceReading[] = [];

  for (const [slot, value] of Object.entries(reading.values)) {
    if (slot === 'switch') {
      if (typeof value === 'boolean') out.push({ slot, value, unitConfirmed: true });
      continue;
    }
    if (typeof value !== 'number') continue;

    // 累计电量的单位只有规格明确标了 kWh 才敢说；否则只报读数（`unit` 缺省）
    if (slot === 'energy') {
      const confirmed = reading.spec?.energyUnit === 'kWh';
      out.push({ slot, value, unit: confirmed ? '千瓦时' : undefined, unitConfirmed: confirmed });
      continue;
    }

    const confirmed = !unscaled.has(slot) && kUnits[slot] !== undefined;
    out.push({ slot, value, unit: confirmed ? kUnits[slot] : undefined, unitConfirmed: confirmed });
  }

  return out;
}

/** 带超时的调用；超时返回 `undefined`（与「网关返回空」区分在调用方） */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createDevices(options: DevicesOptions) {
  const now = options.now ?? (() => Date.now());
  /** 上次读数：`did` → 结果与时间。只存成功结果，失败的下次必须真读 */
  const cache = new Map<string, { at: number; result: DeviceReadResult }>();

  /** 能力关闭时的统一答复：页面上要能照着这句去改配置 */
  const disabledReason = 'DEVICES_ENABLED=0';

  /** 拿会话；没有就说明通道未就绪并列出缺哪几项 */
  function acquire():
    | { session: DeviceSession }
    | { failure: DeviceListResult | DeviceReadResult } {
    const session = options.session();
    if (session) return { session };
    return {
      failure: {
        kind: 'unavailable',
        reason: '米家设备通道尚未就绪：服务还没建立米家会话。',
        missingEnv: options.missingEnv(),
      },
    };
  }

  return {
    /** 列清单。**不**发起任何属性读取，也不为未知型号联网查规格 */
    async list(): Promise<DeviceListResult> {
      const config = options.resolve();
      if (!config.enabled) return { kind: 'disabled', reason: disabledReason };

      const acquired = acquire();
      if ('failure' in acquired) return acquired.failure as DeviceListResult;

      let devices: unknown;
      try {
        devices = await withTimeout(acquired.session.getDevices(), config.queryTimeout);
      } catch (error) {
        options.log.warn('设备清单读取失败', { error: (error as Error)?.message });
        return {
          kind: 'failed',
          reason: `设备清单读取失败：${(error as Error)?.message ?? '未知错误'}`,
        };
      }

      // 关键：拿不到就说拿不到，绝不返回一个「零台设备」的成功响应——
      // 那会让人以为账号下真的没有设备，而实际是这次读取失败了。
      if (devices === undefined) {
        return { kind: 'failed', reason: '设备清单没有返回：米家接口可能超时或拒绝了这次请求。' };
      }
      if (!Array.isArray(devices)) {
        return { kind: 'failed', reason: '设备清单返回了预期之外的内容，无法解析。' };
      }

      const rows = (devices as DeviceEntry[]).map((device) => {
        const model = String(device?.model ?? '').trim();
        const peek = peekDeviceSpec(model);
        const readable: DeviceRow['readable'] =
          peek.state === 'resolved'
            ? peek.spec.power || peek.spec.energy || peek.spec.switch
              ? 'yes'
              : 'no'
            : peek.state === 'unsupported'
              ? 'no'
              : 'unknown';
        return {
          name: String(device?.name ?? '未命名设备'),
          model,
          // `isOnline === false` 才是离线；缺这个字段时按在线处理，避免把未知当离线
          online: device?.isOnline !== false,
          readable,
        };
      });

      return { kind: 'ok', devices: rows };
    },

    /**
     * 读一台设备的读数。
     *
     * 目标按名称匹配清单里的**唯一**一台：重名时如实报告「有多台」，不猜。
     */
    async read(name: string): Promise<DeviceReadResult> {
      const config = options.resolve();
      if (!config.enabled) return { kind: 'disabled', reason: disabledReason };

      const acquired = acquire();
      if ('failure' in acquired) return acquired.failure as DeviceReadResult;

      let devices: unknown;
      try {
        devices = await withTimeout(acquired.session.getDevices(), config.queryTimeout);
      } catch (error) {
        return {
          kind: 'failed',
          reason: `设备清单读取失败：${(error as Error)?.message ?? '未知错误'}`,
          stage: 'list',
        };
      }
      if (!Array.isArray(devices)) {
        return { kind: 'failed', reason: '设备清单没有返回，无法定位要读的设备。', stage: 'list' };
      }

      const wanted = name.trim();
      if (!wanted) {
        return { kind: 'failed', reason: '缺少设备名：请指定要读哪一台。', stage: 'match' };
      }

      const matched = (devices as DeviceEntry[]).filter(
        (device) => String(device?.name ?? '').trim() === wanted,
      );
      if (matched.length === 0) {
        return { kind: 'not-found', reason: `清单里没有名为「${wanted}」的设备。` };
      }
      if (matched.length > 1) {
        return {
          kind: 'not-found',
          reason: `有 ${matched.length} 台设备都叫「${wanted}」，无法确定要读哪一台。请先在米家 App 里改成不同的名字。`,
        };
      }

      // 上面已经排除了 0 台与多台，这里必定是唯一一台；`noUncheckedIndexedAccess`
      // 看不到这层推断，所以显式断言而不是再加一次冗余判断。
      const device = matched[0] as DeviceEntry;
      const did = String(device?.did ?? '').trim();

      // 间隔内复用：只对成功结果生效，失败的下一次必须真读
      const hit = did ? cache.get(did) : undefined;
      const intervalMs = Math.max(0, config.minIntervalSeconds) * 1000;
      if (hit && intervalMs > 0 && now() - hit.at < intervalMs) {
        // 复用时把 cached 标出来：它不是刚读到的值，不该看起来像刚读到的
        return hit.result.kind === 'ok' ? { ...hit.result, cached: true } : hit.result;
      }

      const reading = await readDevice(acquired.session, device, {
        queryTimeout: config.queryTimeout,
        specTimeout: config.specTimeout,
      });

      if (reading.failure) {
        // 失败响应里**不含任何数值**：离线、超时、型号无法解析、属性不存在，
        // 每种都给出各自的 `stage`，页面据此显示不同的下一步。
        return { kind: 'failed', reason: reading.failure, stage: reading.stage ?? 'read' };
      }

      const readings = toReadings(reading);
      if (!readings.length) {
        return {
          kind: 'failed',
          reason: `${reading.name} 这次没有返回可用的读数。`,
          stage: 'empty',
        };
      }

      const at = now();
      const result: DeviceReadResult = {
        kind: 'ok',
        name: reading.name,
        model: reading.model ?? String(device?.model ?? ''),
        readings,
        at,
        cached: false,
      };
      if (did) cache.set(did, { at, result });
      options.log.info('设备读数完成', { name: reading.name, slots: readings.length });
      return result;
    },

    /** 供测试与排障：清掉间隔缓存 */
    clearCache() {
      cache.clear();
    },
  };
}

export type Devices = ReturnType<typeof createDevices>;
