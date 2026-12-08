import { createLogger } from '@mi-gpt/utils/log';

const log = createLogger('openai');

/**
 * 设备型号 → 计量属性编号（MIoT `siid` / `piid`）。
 *
 * 为什么必须按型号查表：同一句「插座」，在不同型号里计量属性放的位置完全不同。
 * 实测两台真实设备——
 * - `chuangmi.plug.212a01`：电量统计是独立服务 `siid=5`，功率在 `5/6`；
 * - `iot.plug.jdls1`：电量统计在 `siid=3`，功率在 `3/2`。
 *
 * 拿一台的编号去读另一台，网关返回 `code=-704040003`（属性不存在），四项读数全灭。
 * 所以「沿用上一次的编号」不是慢一拍的问题，是直接读不出来。
 */

/** 一项属性的位置，以及把原始值换算成物理量要乘的系数 */
export interface MiotProp {
  siid: number;
  piid: number;
  /**
   * 原始值 → 物理量的系数。**缺省表示换算方式未确认**：这时只能播报原始读数，
   * 不许加「瓦」「安」这类单位。
   *
   * 这个字段是线上错报换来的。`chuangmi.plug.212a01` 的 `5/6` 规格写着
   * `unit=watt, format=uint32`、也没有 `value-range`，但固件实际按 0.01 瓦一档
   * 上报：插座带 10 瓦负载时读到 1087，同一时刻电压 220、电流 5。按 0.01 折回去
   * 是 10.87 瓦 / 0.05 安，220 × 0.05 ≈ 11 瓦，与米家 App 显示的 10 瓦吻合；
   * 按 1 折算则是「1087 瓦 / 5 安」，和用户看到的 10 瓦差两个数量级。
   */
  scale?: number;
}

/** 一台设备上我们关心的计量属性 */
export interface DeviceSpec {
  /** 开关状态（开/关），用于回答「插座开着吗」 */
  switch?: MiotProp;
  power?: MiotProp;
  voltage?: MiotProp;
  current?: MiotProp;
  energy?: MiotProp;
  temperature?: MiotProp;
  /**
   * 累计电量的单位是否明确。
   *
   * `unknown` 时播报必须说明单位未确认，**不得**换算成度数：实测
   * `chuangmi.plug.212a01` 的累计电量读出 100 而规格里 `unit=none`，无从判断
   * 是 0.01kWh 还是 Wh。把这种数字说成「100 度」比不回答更糟。
   */
  energyUnit: 'kWh' | 'unknown';
}

/**
 * 内置型号映射。
 *
 * 命中就零网络开销直接读；没命中才去规格库解析。表只影响**速度**，不影响正确性
 * ——所以不必追着新硬件补全，补的是常见型号的响应时间。
 *
 * 每项编号都取自 `miot-spec.org` 该型号的真实规格并经过实际读数验证。
 */
export const kBuiltinDeviceSpecs: Record<string, DeviceSpec> = {
  'chuangmi.plug.212a01': {
    switch: { siid: 2, piid: 1 },
    // 0.01：这台固件按百分之一瓦/安上报。规格里 `5/6` 写着 `unit=watt, format=uint32`
    // 且没有 `value-range`，从规格看不出这一步，只能靠实测：带 10 瓦负载时读到 1087、
    // 电压 220、电流 5；按 0.01 折回是 10.87 瓦 / 0.05 安，220 × 0.05 ≈ 11 瓦，与米家
    // App 显示的 10 瓦吻合。按 1 折就会播报「1087 瓦」，正是线上错报的那一版。
    power: { siid: 5, piid: 6, scale: 0.01 },
    voltage: { siid: 5, piid: 3, scale: 1 },
    current: { siid: 5, piid: 2, scale: 0.01 },
    energy: { siid: 5, piid: 1 },
    temperature: { siid: 2, piid: 6, scale: 1 },
    energyUnit: 'unknown',
  },
  'iot.plug.jdls1': {
    // 这个型号的规格给了 `value-range`，步长就是 1（功率、电压）和 0.01（电流是 float，
    // 直接给物理量）。所以功率读 2 就是 2 瓦，不需要再折。
    switch: { siid: 2, piid: 1 },
    power: { siid: 3, piid: 2, scale: 1 },
    voltage: { siid: 3, piid: 5, scale: 1 },
    current: { siid: 3, piid: 4, scale: 1 },
    energy: { siid: 3, piid: 1, scale: 1 },
    energyUnit: 'kWh',
  },
  // cuco.plug.cp2 刻意不放进来了：它的换算系数没有实测过，写死一个「大概对」的值
  // 就是又一次「1087 瓦」。不在表里的型号会去规格库按 `value-range` 推导真实步长。
};

export interface SpecCatalogOptions {
  /** 单次请求超时（毫秒） */
  timeout?: number;
  /** 实例索引地址（型号 → urn） */
  endpoint?: string;
  /** 单个 urn 的服务树地址 */
  instanceEndpoint?: string;
}

export const kSpecInstancesEndpoint = 'https://miot-spec.org/miot-spec-v2/instances?status=all';
export const kSpecInstanceEndpoint = 'https://miot-spec.org/miot-spec-v2/instance?type=';

/**
 * 单位 → 属性槽位。
 *
 * 用 `unit` 而非中文描述：描述文案在各型号里写法不统一（`Electric Power` / `功率` / 空），
 * `unit=watt` 才是结构化字段。
 */
const kUnitToSlot: Record<string, keyof DeviceSpec> = {
  watt: 'power',
  w: 'power',
  kwh: 'energy',
  wh: 'energy',
  v: 'voltage',
  a: 'current',
  celsius: 'temperature',
};

/** 规格库解析结果缓存：同一型号只解析一次 */
const specCache = new Map<string, DeviceSpec | null>();

/** 已缓存的型号数，供 `/health` 与测试观察缓存是否生效 */
export function deviceSpecCacheSize() {
  return specCache.size;
}

/** 清空缓存（测试用） */
export function clearDeviceSpecCache() {
  specCache.clear();
}

function timeoutSignal(ms: number): AbortSignal {
  const timeout = (AbortSignal as any)?.timeout;
  if (typeof timeout === 'function') return timeout.call(AbortSignal, ms);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
  return controller.signal;
}

/** 规格树里的一个服务 */
interface SpecService {
  iid?: number;
  description?: string;
  type?: string;
  properties?: Array<{
    iid?: number;
    unit?: string;
    description?: string;
    access?: string[];
    format?: string;
    'value-range'?: number[];
  }>;
  services?: SpecService[];
}

/**
 * 从规格属性推出「原始值 → 物理量」的系数。
 *
 * MIoT 的约定是 `value-range = [min, max, step]`，**步长就是分辨率**：整数格式
 * 且 `step=0.01` 时，读到 1087 表示 10.87 瓦。`format=float` 时值本身就是物理量，
 * 系数为 1。
 *
 * 整数格式却又没有 `value-range` 时返回 `undefined`——这类型号的换算方式从规格
 * 里读不出来，只能如实说「换算未知」，绝不默认成 1。默认 1 正是「1087 瓦」的来源。
 */
function scaleOf(property: { format?: string; 'value-range'?: number[] }) {
  const format = String(property?.format ?? '')
    .trim()
    .toLowerCase();
  if (format === 'float') return 1;

  const range = property?.['value-range'];
  const step = Array.isArray(range) && range.length >= 3 ? Number(range[2]) : Number.NaN;
  return Number.isFinite(step) && step > 0 ? step : undefined;
}

/**
 * 递归展开服务树，按 `unit` 收集计量属性。
 *
 * 只取 `read` 可读的属性：写属性拿去读会直接失败。
 * 同一单位出现多次时保留第一个——后面那些多半是派生量或浪涌峰值。
 */
function collectFromServices(services: SpecService[], out: DeviceSpec) {
  for (const service of services ?? []) {
    const siid = Number(service?.iid);
    if (Number.isFinite(siid)) {
      for (const property of service?.properties ?? []) {
        const piid = Number(property?.iid);
        if (!Number.isFinite(piid)) continue;
        const access = property?.access ?? [];
        if (!access.includes('read')) continue;

        // 开关状态没有单位，只能按描述认。它可写（能开关），计量属性则都是只读，
        // 这一点让「Switch Status」不会和别的只读 bool 混淆。
        const description = String(property?.description ?? '')
          .trim()
          .toLowerCase();
        if (
          !out.switch &&
          description === 'switch status' &&
          access.includes('write') &&
          String(property?.unit ?? '').trim() === ''
        ) {
          out.switch = { siid, piid };
          continue;
        }

        const unit = String(property?.unit ?? '')
          .trim()
          .toLowerCase();
        const slot = kUnitToSlot[unit];
        if (!slot) continue;
        if (out[slot]) continue;
        // 换算系数一并带上：拿不到系数时留空，播报端据此**不加单位**。
        const scale = scaleOf(property);
        (out as any)[slot] = { siid, piid, ...(scale === undefined ? {} : { scale }) };
        if (slot === 'energy' && unit === 'kwh') out.energyUnit = 'kWh';
      }
    }
    if (Array.isArray(service?.services)) collectFromServices(service.services, out);
  }
}

/**
 * 从规格库解析一个型号的计量属性。
 *
 * 两步：先取实例索引找到该型号的 `urn`，再按 `urn` 取服务树。只在型号不在内置表
 * 里时发生。任何一步失败都返回 `undefined` 交给调用方降级，**不抛错**——
 * 「查不到规格」不是异常，是设备问答必须能说清楚的一种正常结果。
 */
export async function resolveDeviceSpecFromCatalog(
  model: string,
  options: SpecCatalogOptions = {},
): Promise<DeviceSpec | undefined> {
  if (typeof fetch !== 'function') return undefined;

  const timeout = options.timeout ?? 8000;
  const instancesEndpoint = options.endpoint ?? kSpecInstancesEndpoint;
  const instanceEndpoint = options.instanceEndpoint ?? kSpecInstanceEndpoint;

  try {
    const indexResponse = await fetch(instancesEndpoint, { signal: timeoutSignal(timeout) });
    if (!indexResponse.ok) {
      log.warn('设备规格索引请求失败', { status: indexResponse.status, model });
      return undefined;
    }
    const index = (await indexResponse.json()) as {
      instances?: Array<{ model?: string; type?: string }>;
    };
    // 同一型号可能有多个版本，取第一条：计量属性的位置在各版本间一致
    const hit = (index?.instances ?? []).find((item) => item?.model === model && item?.type);
    if (!hit?.type) {
      log.info('设备规格库里没有该型号', { model });
      return undefined;
    }

    const instanceResponse = await fetch(`${instanceEndpoint}${encodeURIComponent(hit.type)}`, {
      signal: timeoutSignal(timeout),
    });
    if (!instanceResponse.ok) {
      log.warn('设备规格请求失败', { status: instanceResponse.status, model, type: hit.type });
      return undefined;
    }
    const instance = (await instanceResponse.json()) as { services?: SpecService[] };
    const spec: DeviceSpec = { energyUnit: 'unknown' };
    collectFromServices(instance?.services ?? [], spec);

    // 一项计量属性都没有：这台设备本来就不测电（灯、红外遥控）。
    // 与「解析失败」含义不同，但调用方都按「无法确定读取方式」播报。
    if (!spec.power && !spec.energy && !spec.switch) {
      log.info('该型号规格里没有计量属性', { model, type: hit.type });
      return undefined;
    }
    return spec;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('设备规格解析失败', { model, error: message });
    return undefined;
  }
}

/**
 * 取一个型号的计量属性：内置表 → 规格库 → 缓存。
 *
 * 返回 `undefined` 表示这个型号没有可用的计量属性（规格库查不到，或设备本身不测电）。
 */
export async function resolveDeviceSpec(
  model: string,
  options: SpecCatalogOptions = {},
): Promise<DeviceSpec | undefined> {
  const key = String(model ?? '').trim();
  if (!key) return undefined;

  const builtin = kBuiltinDeviceSpecs[key];
  if (builtin) return builtin;

  if (specCache.has(key)) return specCache.get(key) ?? undefined;

  const resolved = await resolveDeviceSpecFromCatalog(key, options);
  specCache.set(key, resolved ?? null);
  return resolved;
}

/**
 * 「这个型号能不能读」的三态结论。
 *
 * 必须是三态而不是「有/无」：`unsupported`（查过，这型号本来就不测电）与 `unknown`
 * （还没查过）对用户的含义完全不同——前者再点也没用，后者点一下就会去解析。
 * 把它们压成同一种「不支持」，会让一台插座被误判成不测电。
 */
export type DeviceSpecPeek =
  | { state: 'resolved'; spec: DeviceSpec }
  | { state: 'unsupported' }
  | { state: 'unknown' };

/**
 * 只看内置表与解析缓存，**不发起任何网络请求**。
 *
 * 设备清单要判断「这个型号支持读数吗」，但清单里可能有十几台设备：为每一台都去查
 * 规格库就是十几次第三方请求，页面打开要等到天荒地老。所以列表查询只用零成本的
 * 来源——内置表命中，或本进程之前解析过的缓存。查不到就如实标「未知，读取时再解析」，
 * 而不是为了显得确定而去联网。
 */
export function peekDeviceSpec(model: string): DeviceSpecPeek {
  const key = String(model ?? '').trim();
  if (!key) return { state: 'unknown' };
  const builtin = kBuiltinDeviceSpecs[key];
  if (builtin) return { state: 'resolved', spec: builtin };
  // 缓存里存 null 表示「解析过，但这型号没有可用计量属性」
  if (specCache.has(key)) {
    const cached = specCache.get(key);
    return cached ? { state: 'resolved', spec: cached } : { state: 'unsupported' };
  }
  return { state: 'unknown' };
}
