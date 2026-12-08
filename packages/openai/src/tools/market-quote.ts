import { createLogger } from '@mi-gpt/utils/log';

import { kDefaultOpenAIConfig } from '../config.js';
import { latestUserText } from '../search.js';
import type { AgentTool, ToolContext, ToolOutcome } from './types.js';

const log = createLogger('openai');

/**
 * 实时行情：一次调用取一组标的的当前报价。
 *
 * 为什么需要它：问「现在金价」走通用搜索时，返回的是网页摘要，价格与页面发布
 * 时刻绑定。实测线上一次得到「2025 年 12 月 31 日 Au99.99 收盘约 974.90 元/克」，
 * 同期伦敦金现价约 3645 美元/盎司——数据陈旧近一年，标的也对不上（Au99.99 现货
 * vs 期货连续）。这不是模型能力问题，是分级数据源问题：行情有公开、结构化、
 * 带成交时间的接口，实测延迟 0.11–0.39 秒（通用搜索 2–4 秒）。
 *
 * 两个硬约束都只能靠实测得到：
 * - **必须带 `Referer`**，否则返回 403（响应体 9 字节），不是空串也不报错；
 * - 响应是 **GB18030**，按 UTF-8 解会把名称变成乱码，而价格（ASCII）反而正确
 *   ——不报错，但播报出来就是问号，属于最难发现的一类错误。
 */

/** 解析后的行情配置（已按「工具上下文 > 代码默认值」合并） */
export interface MarketConfig {
  enabled: boolean;
  quoteEndpoint: string;
  suggestEndpoint: string;
  referer: string;
  timeout: number;
}

export function resolveMarketConfig(ctx: ToolContext): MarketConfig {
  const defaults = kDefaultOpenAIConfig.market as Partial<MarketConfig> | undefined;
  const own = (ctx.market ?? {}) as Partial<MarketConfig>;
  return {
    enabled: own.enabled ?? defaults?.enabled ?? false,
    quoteEndpoint: String(
      own.quoteEndpoint ?? defaults?.quoteEndpoint ?? 'https://hq.sinajs.cn/list',
    ),
    suggestEndpoint: String(
      own.suggestEndpoint ?? defaults?.suggestEndpoint ?? 'https://suggest3.sinajs.cn/suggest/',
    ),
    referer: String(own.referer ?? defaults?.referer ?? 'https://finance.sina.com.cn'),
    timeout: own.timeout ?? defaults?.timeout ?? 5000,
  };
}

/** 行情请求失败（网络、状态码、解码）。与「查无此标的」是两件事 */
export class MarketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MarketError';
  }
}

/** 一个标的的报价 */
export interface QuoteItem {
  code: string;
  name: string;
  /** 数据源原样的价格文本，不做四舍五入 */
  price: string;
  /** 价格数值，只用于校验与日志 */
  priceValue: number;
  /** 计价单位；确定不了就留空，绝不猜一个 */
  unit?: string;
  /** 涨跌幅（%） */
  changePct?: number;
  /** 成交时间，原样保留 */
  time?: string;
  date?: string;
}

function timeoutSignal(ms: number): AbortSignal {
  const timeout = (AbortSignal as any)?.timeout;
  if (typeof timeout === 'function') return timeout.call(AbortSignal, ms);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
  return controller.signal;
}

/**
 * 按 GB18030 解码响应体。
 *
 * **不能回落到 UTF-8**：那会产出乱码名称并照样播报。运行时不支持 gbk 就当作接口
 * 不可用——宁可说「查不到」，也不要播报一串问号。
 */
export function decodeGbk(buffer: ArrayBuffer, label = '行情'): string {
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder('gbk');
  } catch {
    throw new MarketError(`${label} 响应无法解码（运行时不支持 GB18030）`);
  }
  try {
    return decoder.decode(buffer);
  } catch {
    throw new MarketError(`${label} 响应无法解码`);
  }
}

/**
 * 发起一次请求并解码。
 *
 * `Referer` 是请求的一部分而不是可选项：缺了接口直接 403。
 */
async function requestMarket(url: string, config: MarketConfig, label: string): Promise<string> {
  if (typeof fetch !== 'function') {
    throw new MarketError('当前 Node 运行时不支持 fetch（需要 Node 18+）');
  }

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Referer: config.referer },
      signal: timeoutSignal(config.timeout),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn('行情请求失败', { api: label, error: message });
    throw new MarketError(`${label} 请求失败`);
  }

  if (!response.ok) {
    // 403 通常就是 Referer 被拦了，排障时这一行最有价值
    log.warn('行情接口返回异常状态', { api: label, status: response.status });
    throw new MarketError(`${label} 返回 ${response.status}`);
  }

  return decodeGbk(await response.arrayBuffer(), label);
}

/** 一次最多取多少个代码：多口径问法实测最多 5 个，8 留余量 */
export const kMaxQuoteCodes = 8;

/** 批量取价的地址：代码逗号拼接，一次请求取完 */
export function buildQuoteUrl(codes: string[], config: MarketConfig) {
  const endpoint = config.quoteEndpoint;
  const joined = codes.join(',');
  const separator = endpoint.includes('?') ? '&' : '?';
  /**
   * **逗号不能编码**：实测 `list=sh600519%2Chf_XAU` 会把整串当成一个代码，
   * 返回 `var hq_str_sh600519%2Chf_XAU="";`——既不报错也没有数据，
   * 表现为「所有标的都查不到」。代码本身只有字母数字和下划线，直接拼即可。
   */
  return `${endpoint}${separator}list=${joined}`;
}

/**
 * 解析响应行：`var hq_str_<code>="f0,f1,...";`
 *
 * 空串 `""` 是**合法响应**，表示「无此标的」——不是接口失败，也不能当成零价。
 */
export function parseQuoteResponse(text: string): Map<string, string> {
  const source = String(text ?? '');
  const result = new Map<string, string>();
  const pattern = /var\s+hq_str_([^=\s]+)\s*=\s*"([^"]*)"/g;
  for (;;) {
    const match = pattern.exec(source);
    if (!match) break;
    const code = String(match[1] ?? '').trim();
    if (code) result.set(code, String(match[2] ?? ''));
  }
  return result;
}

/** `nf_` 商品型把时间写成 `hhmmss`，其余家族已经是 `hh:mm:ss` */
function formatClock(raw: string) {
  const text = String(raw ?? '').trim();
  if (/^\d{6}$/.test(text)) return `${text.slice(0, 2)}:${text.slice(2, 4)}:${text.slice(4, 6)}`;
  return text;
}

function toNumber(raw: string | undefined) {
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * 计价单位。
 *
 * 数据源**不返回单位**，所以这张表是唯一的口径知识来源。写错一个就会把
 * 3645 美元/盎司说成「3645 元」，这是最典型的错播。表里查不到、代码形态也
 * 判断不出来时，宁可只报数值与品类，也不猜。
 */
const kCodeUnits: Record<string, string> = {
  hf_XAU: '美元/盎司',
  hf_XAG: '美元/盎司',
  hf_CL: '美元/桶',
  hf_BTC: '美元',
  nf_AU0: '元/克',
  nf_SC0: '元/桶',
  nf_IH0: '点',
  nf_IC0: '点',
  nf_IF0: '点',
  gds_AUTD: '元/克',
  gds_AGTD: '元/千克',
  fx_susdcny: '人民币/美元',
  fx_seurcny: '人民币/欧元',
  fx_sbtcusd: '美元',
};

/** 家族级兜底：只兜底形态明确的，`nf_`/`gds_` 品种单位差异太大不猜 */
export function unitOf(code: string): string | undefined {
  const exact = kCodeUnits[code];
  if (exact) return exact;

  // 汇率的三字母货币对各不相同，只认「…兑人民币」这一种形态
  if (code.startsWith('fx_')) return /cny$/i.test(code) ? '人民币' : undefined;
  if (code.startsWith('rt_hk')) return '港元';
  // `gb_` 是美股、`hf_` 是外盘，都以美元计价
  if (code.startsWith('gb_') || code.startsWith('hf_')) return '美元';
  // `nf_`/`gds_` 未列入表的品种：元/克、元/桶、元/吨差太多，不猜
  if (code.startsWith('nf_') || code.startsWith('gds_')) return undefined;

  // A 股：sh000xxx / sz399xxx 是指数形态，其余是个股
  if (code.startsWith('sh') || code.startsWith('sz')) {
    return /^(sh000|sz399)/.test(code) ? '点' : '元';
  }

  return undefined;
}

/** 用昨收/昨结算反推涨跌幅；没有基准就不给 */
function percentFrom(price: number, base: number | undefined) {
  if (!base || base <= 0) return undefined;
  return ((price - base) / base) * 100;
}

/**
 * 按代码前缀分家族解析。
 *
 * 各家族布局**完全不同**，不能写一张万能表（实测逐个确认）：
 * - `sh`/`sz`：`0`名称 `1`开 `2`昨收 `3`最新 `30`日期 `31`时间
 * - `gb_`（美股）：`0`名称 `1`最新 `2`涨跌幅 `3`日期时间
 * - `rt_hk`（港股）：`0`英文名 `1`中文名 `6`最新 `8`涨跌幅 `17`日期 `18`时间
 * - `hf_`（外盘）：`0`现价 `6`时间 `7`昨收 `12`日期 `13`名称
 * - `nf_` 商品型：`0`名称 `1`时间 `6`最新 `10`昨结 `17`日期
 * - `nf_` 股指型：`0`开 `3`最新 `16`昨结 `36`日期 `37`时间，**名称在末位**
 * - `gds_`（T+D）：`0`最新 `6`时间 `7`昨结 `12`日期 `13`名称
 * - `fx_`（汇率）：`0`时间 `5`价格 `9`名称 `10`涨跌幅 `17`日期
 */
export function parseQuoteFields(code: string, fields: string[]): QuoteItem | undefined {
  const at = (index: number) => String(fields[index] ?? '').trim();
  const unit = unitOf(code);

  const build = (
    name: string,
    priceRaw: string,
    extra: { time?: string; date?: string; changePct?: number },
  ): QuoteItem | undefined => {
    const priceValue = toNumber(priceRaw);
    // 名称与价格缺一就没有播报价值；价格必须为正，否则是字段漂移而非「零价」
    if (!name || priceValue === undefined || priceValue <= 0) return undefined;
    return {
      code,
      name,
      price: priceRaw,
      priceValue,
      ...(unit ? { unit } : {}),
      ...(extra.time ? { time: extra.time } : {}),
      ...(extra.date ? { date: extra.date } : {}),
      ...(extra.changePct !== undefined ? { changePct: extra.changePct } : {}),
    };
  };

  if (code.startsWith('hf_')) {
    const price = at(0);
    return build(at(13), price, {
      time: at(6),
      date: at(12),
      changePct: percentFrom(toNumber(price) ?? 0, toNumber(at(7))),
    });
  }

  if (code.startsWith('nf_')) {
    /**
     * 商品型与股指型必须分开判断：股指型 `0` 位是开盘价（纯数字）、名称在末位；
     * 商品型 `0` 位就是名称。靠字段个数分辨不了——两者字段数都不短。
     */
    const first = at(0);
    const commodityLayout = first !== '' && Number.isNaN(Number(first));

    if (commodityLayout) {
      const price = at(6);
      return build(first, price, {
        time: formatClock(at(1)),
        date: at(17),
        changePct: percentFrom(toNumber(price) ?? 0, toNumber(at(10))),
      });
    }

    const price = at(3);
    return build(at(fields.length - 1), price, {
      time: formatClock(at(37)),
      date: at(36),
      changePct: percentFrom(toNumber(price) ?? 0, toNumber(at(16))),
    });
  }

  if (code.startsWith('gds_')) {
    const price = at(0);
    return build(at(13), price, {
      time: at(6),
      date: at(12),
      changePct: percentFrom(toNumber(price) ?? 0, toNumber(at(7))),
    });
  }

  if (code.startsWith('fx_')) {
    const price = at(5);
    const pct = toNumber(at(10));
    return build(at(9), price, {
      time: at(0),
      date: at(17),
      ...(pct !== undefined ? { changePct: pct } : {}),
    });
  }

  if (code.startsWith('gb_')) {
    const price = at(1);
    const pct = toNumber(at(2));
    // `2026-12-02 22:56:46`：日期与时间连写，拆开便于统一播报
    const stamped = at(3);
    const [date, time] = stamped.includes(' ') ? stamped.split(/\s+/) : ['', stamped];
    return build(at(0), price, {
      ...(time ? { time } : {}),
      ...(date ? { date } : {}),
      ...(pct !== undefined ? { changePct: pct } : {}),
    });
  }

  if (code.startsWith('rt_hk')) {
    const price = at(6);
    const pct = toNumber(at(8));
    return build(at(1) || at(0), price, {
      time: at(18),
      date: at(17),
      ...(pct !== undefined ? { changePct: pct } : {}),
    });
  }

  if (code.startsWith('sh') || code.startsWith('sz')) {
    const price = at(3);
    return build(at(0), price, {
      time: at(31),
      date: at(30),
      changePct: percentFrom(toNumber(price) ?? 0, toNumber(at(2))),
    });
  }

  return undefined;
}

/** 名称解析结果：一组代码（多口径时不止一个）+ 用户说的那个词 */
export interface QuoteTarget {
  word: string;
  codes: string[];
}

/**
 * 内置口语别名表。
 *
 * 存在的理由只有一条：名称检索对「商品 + 相关个股」「A 股 + 港股同一公司」天然
 * 有歧义，实测三个高频说法全错——
 * - 「黄金」返回 `au0`/`xau`/`gc` 外加**山东黄金 `sh600547`**；
 * - 「腾讯」只返回美股存托凭证 `tcehy`/`tctzf`，取不到港股 `rt_hk00700`；
 * - 「美元」返回**美元树 `dltr`**。
 *
 * 所以别名表必须**优先于**检索，且允许多个代码（金价要同时给国际、国内与延期口径）。
 * 顺序也是语义：「比特币」排在「美元」之前，否则「比特币兑美元」会被当成汇率问题。
 */
const kAliases: Array<{ words: RegExp; codes: string[] }> = [
  { words: /(现货黄金|伦敦金|黄金|金价)/, codes: ['hf_XAU', 'nf_AU0', 'gds_AUTD'] },
  { words: /(现货白银|伦敦银|白银|银价)/, codes: ['hf_XAG', 'gds_AGTD'] },
  { words: /(原油|油价|石油)/, codes: ['hf_CL', 'nf_SC0'] },
  { words: /(比特币|btc)/i, codes: ['hf_BTC', 'fx_sbtcusd'] },
  { words: /(腾讯)/, codes: ['rt_hk00700'] },
  // 「美元树」是超市，不是汇率：先排除掉再认美元
  {
    words: /(美元兑人民币|美元人民币|人民币汇率|汇率|美元|美金)/,
    codes: ['fx_susdcny'],
  },
];

/** 别名表认识的说法（导出给测试与日志用） */
export function aliasCodesOf(word: string): string[] | undefined {
  const text = String(word ?? '').trim();
  if (!text) return undefined;
  for (const alias of kAliases) {
    if (alias.words.test(text)) return [...alias.codes];
  }
  return undefined;
}

/** 商品/贵金属/汇率类前缀：与个股同时出现时优先 */
function isCommodityCode(code: string) {
  return /^(hf_|nf_|gds_|fx_)/.test(code);
}

/**
 * 说法本身像商品（而不是某家公司的股票）时才让商品口径优先。
 *
 * 「商品优先」不能无条件成立：实测名称检索的返回顺序就是相关度顺序，
 * 强行挑商品类会挑错两个高频说法——
 * - 「苹果」第一条是美股 `aapl`，第二条才是郑商所苹果期货 `ap0`；
 * - 「上证指数」第一条是 `sh000001`，后面才是上证 50 股指期货 `ih0`。
 * 按「有商品就选商品」处理，会把苹果股价播成苹果期货、把上证指数播成期货点位。
 *
 * 而真正的商品说法（「黄金」「油价」「期货」）本来就有别名表或第一条就是商品，
 * 所以这张词表只用来兜住「黄金」这类同时命中个股的长尾描述。
 */
const kCommodityWords = /(金价|银价|油价|铜价|铝价|价格|报价|期货|现货|黄金|白银|原油|商品)/;

/** 认得的数据源代码前缀 */
export function hasKnownPrefix(code: string) {
  return /^(sh|sz|gb_|rt_hk|hf_|nf_|gds_|fx_)/.test(code);
}

/**
 * 检索结果的「类型码」→ 请求时该用的代码前缀。
 *
 * 这张表**必须靠实测建立**：`suggest3` 的第 4 列只有 A 股自带前缀
 * （`sh600519`），港股、美股、期货、外汇给的都是**不带前缀**的裸代码
 * （`00700`、`aapl`、`au0`、`usdcnh`），拿它直接请求行情接口只会得到空串。
 *
 * 逐个核对过的对应关系：
 * - `11` A 股/沪深指数 → 第 4 列已带 `sh`/`sz`，直接用
 * - `31` 港股 → `rt_hk` + 5 位代码（`00700` → `rt_hk00700`）
 * - `41` 美股 → `gb_` + **小写**代码（`gb_TSLA` 返回空串，`gb_tsla` 才有数据）
 * - `86` 外盘期货 → `hf_` + 大写（`xau` → `hf_XAU`）
 * - `87`/`88` 内盘期货 → `nf_` + 大写（`au0` → `nf_AU0`、`ih0` → `nf_IH0`）
 * - `71` 外汇/贵金属交叉 → `fx_s` + 小写（`usdcnh` → `fx_susdcnh`）
 *
 * 不在表里的类型码一律丢弃：`33` 只返回新浪自己的 `ssecomp` 这类内部代号，
 * 请求行情接口拿不到任何东西。
 */
const kSuggestTypePrefix: Record<string, (code: string) => string> = {
  '31': (code) => `rt_hk${code.padStart(5, '0')}`,
  '41': (code) => `gb_${code.toLowerCase()}`,
  '86': (code) => `hf_${code.toUpperCase()}`,
  '87': (code) => `nf_${code.toUpperCase()}`,
  '88': (code) => `nf_${code.toUpperCase()}`,
  '71': (code) => `fx_s${code.toLowerCase()}`,
};

/**
 * 解析名称检索响应：`var suggestvalue="名称,类型码,代码,带前缀代码,...;..."`。
 *
 * 按类型码补前缀（见 `kSuggestTypePrefix`）——不能直接搬第 4 列，
 * 那一列对港股/美股/期货/外汇都不带我们请求时需要的 `rt_hk`/`gb_`/`hf_` 前缀。
 */
export function parseSuggestResponse(text: string): string[] {
  const match = String(text ?? '').match(/var\s+suggestvalue\s*=\s*"([^"]*)"/);
  if (!match) return [];

  const codes: string[] = [];
  for (const chunk of String(match[1] ?? '').split(';')) {
    const parts = chunk.split(',').map((item) => item.trim());
    const type = String(parts[1] ?? '');
    const bare = String(parts[2] ?? '');
    const prefixed = String(parts[3] ?? '');
    if (!bare) continue;

    // A 股那一条第 4 列已经带前缀，直接用
    const direct = hasKnownPrefix(prefixed) && /[0-9]/.test(prefixed) ? prefixed : undefined;
    const build = kSuggestTypePrefix[type];
    const code = direct ?? (build ? build(bare) : undefined);
    if (code && !codes.includes(code)) codes.push(code);
  }
  return codes;
}

/** 名称检索：把「茅台」这类说法解析成交易代码 */
export async function suggestCodes(word: string, config: MarketConfig): Promise<string[]> {
  const key = String(word ?? '').trim();
  if (!key) return [];

  const endpoint = config.suggestEndpoint;
  const separator = endpoint.includes('?') ? '&' : '?';
  const url = `${endpoint}${separator}type=&key=${encodeURIComponent(key)}`;
  return parseSuggestResponse(await requestMarket(url, config, '名称检索'));
}

/**
 * 把用户说法解析成交易代码。
 *
 * 顺序不能颠倒：别名表在前（确定、零往返、规避已知歧义），检索在后（覆盖长尾）。
 * 两者都拿不到就返回 unmatched，由调用方追问——认错标的比不认更糟。
 */
export async function resolveQuoteTargets(
  words: string[],
  config: MarketConfig,
): Promise<{ targets: QuoteTarget[]; unmatched: string[] }> {
  const targets: QuoteTarget[] = [];
  const unmatched: string[] = [];

  for (const raw of words) {
    const word = String(raw ?? '').trim();
    if (!word) continue;
    if (targets.some((item) => item.word === word)) continue;

    const alias = aliasCodesOf(word);
    if (alias) {
      targets.push({ word, codes: alias });
      continue;
    }

    // 已经是一个带前缀的代码，直接用
    if (hasKnownPrefix(word) && /[0-9]/.test(word)) {
      targets.push({ word, codes: [word] });
      continue;
    }

    let codes: string[] = [];
    try {
      codes = await suggestCodes(word, config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('行情名称检索失败', { word, error: message });
      unmatched.push(word);
      continue;
    }

    /**
     * 歧义处理。
     *
     * **检索返回顺序就是相关度顺序，默认以第一条为准**。无条件的「商品优先」会挑错
     * 两个高频说法（实测）：「苹果」第一条是美股 `aapl`、第二条才是郑商所苹果期货
     * `ap0`；「上证指数」第一条是 `sh000001`、第三条才是上证 50 股指期货 `ih0`。
     *
     * 只有说法本身像商品时才让商品口径优先并取多个口径（「铜价」要国际、外盘与内盘）：
     * 问「黄金」「油价」的人要的是商品行情，不是某家金矿或石油公司的股价。
     * 别名表已经覆盖了最高频的几个商品说法，这里是长尾兜底。
     */
    const commodityLike = kCommodityWords.test(word);
    const commodity = codes.filter(isCommodityCode).slice(0, 3);
    const picked = commodityLike && commodity.length > 0 ? commodity : codes.slice(0, 1);

    if (picked.length === 0) {
      unmatched.push(word);
      continue;
    }
    targets.push({ word, codes: picked });
  }

  return { targets, unmatched };
}

/** 播报时的一个百分数：保留符号，两位小数 */
function formatPercent(value: number) {
  const rounded = Math.round(value * 100) / 100;
  return `${rounded > 0 ? '+' : ''}${rounded}%`;
}

/** 一个标的的播报行：价格行 +（可选）涨跌行 */
function formatItem(item: QuoteItem) {
  const price = item.unit ? `${item.price} ${item.unit}` : item.price;
  const when = item.time ? `（截至 ${item.time}）` : '';
  const lines = [`${item.name}：${price}${when}`];
  if (item.changePct !== undefined) lines.push(`涨跌幅 ${formatPercent(item.changePct)}`);
  return lines.join('；');
}

/**
 * 拼成可注入提示词的资料。
 *
 * 时间戳写进每一行，让模型说「截至 22:39」而不是「此刻」——接口是延时行情，
 * 说成实时就是假话。
 */
export function formatQuoteContext(items: QuoteItem[], missing: string[] = []) {
  const lines = ['以下是刚从行情接口查到的报价（本次查询）：', ''];
  for (const item of items) lines.push(`- ${formatItem(item)}`);

  if (missing.length > 0) {
    lines.push('', `这些标的这次没查到：${missing.join('、')}。`);
  }

  lines.push(
    '',
    '请用简洁口语化的中文播报，直接给价格与单位。',
    '只用上面给出的数值，不要补充历史行情、走势预测，也不要换算单位。',
    '价格有时效：用「截至 <时间>」说明，不要说成此刻实时成交。',
    '同一品种的不同口径（国际现货、国内期货、延期交易）要分别说明，不要混在一起。',
  );
  return lines.join('\n');
}

/** 直接播报的三种说法：都必须是「这一轮查不了」，不能变成编造的报价 */
export function marketReply(
  reason: 'clarify' | 'no_matches' | 'unavailable',
  detail?: { words?: string[]; missing?: string[] },
): ToolOutcome {
  const list = detail?.words?.filter(Boolean).join('、');

  if (reason === 'clarify') {
    return {
      kind: 'reply',
      reason,
      text: list
        ? `没认出「${list}」是哪个标的，这次没查行情。可以说得更具体一点，比如「贵州茅台」「上证指数」。`
        : '想帮你查行情，但没听清是哪个标的。说个名字或代码就行，比如「比特币」「sh600519」。',
      summary: { reason, ...detail },
    };
  }

  if (reason === 'no_matches') {
    return {
      kind: 'reply',
      reason,
      text: list
        ? `${list}这次没查到行情，可能是代码已经失效了，换个说法或稍后再问我一次吧。`
        : '这次没查到行情数据，换个标的或稍后再问我一次吧。',
      summary: { reason, ...detail },
    };
  }

  return {
    kind: 'reply',
    reason,
    text: '这次行情查询没有成功，稍后再问我一次吧。',
    summary: { reason, ...detail },
  };
}

/**
 * 一句话里表达「想知道报价」的词。
 *
 * **刻意不含裸的「多少钱」「价格」**：那些词覆盖面太宽（「电影票多少钱」
 * 「这个包多少钱」），而本工具排在 `web_search` 之前、规则命中即强制执行，
 * 抢错一次就是把普通问题答成行情。宽词交给模型判断。
 */
const kMarketIntent =
  /(股价|股票|行情|大盘|指数|美股|港股|比特币|期货|金价|银价|油价|汇率|报价|现价|成交价|涨跌|涨了|跌了|每股|一股|点位)/;

/**
 * 从原话里抽出要查的标的。
 *
 * 带前缀的代码最确定，先抽；别名按出现位置收集，「金价和油价」要拿到两组。
 *
 * 两者都没命中时（「贵州茅台现在多少钱」「苹果股价多少」），把意图词与疑问词
 * 剔掉，剩下的连续片段当候选名称去做一次名称检索——`suggest3` 只认名称，
 * 拿整句去问它返回空串（实测「茅台股价多少」→ `var suggestvalue="";`），
 * 而规则层命中后拿不到标的就只能空转，最后退回普通回答，
 * 也就是回到「模型拿训练数据里的旧价格」这条老路。
 *
 * 两处必须排除，否则会多解析出一个标的白跑一次请求：
 * - 被更长命中片段完全包含的短片段（「人民币汇率」里的「汇率」）；
 * - 紧跟在「兑/对/换」后面的那个词——那是交叉汇率的写法，
 *   「比特币兑美元」问的是比特币，不是美元汇率。
 */

/**
 * 提问里的「非名称」成分。
 *
 * 只用来把候选名称抠出来，**不参与意图判断**（那是 `kMarketIntent` 的事）。
 * 全部替换成分隔符而不是删除：否则「茅台和五粮液」会被粘成一个不存在的名字。
 */
const kQuoteNoise =
  /(请问|麻烦|帮我|我想知道|想知道|查一下|查查|看一下|看看|现在|目前|今天|今日|此刻|实时|最新|多少钱|多少|价格|报价|股价|股票|行情|大盘|美股|港股|期货|指数|点位|涨了|跌了|涨跌|每股|一股|怎么样|如何|是什么|什么|一下|人民币|美元|港币|港元|元|点|呢|吗|啊|吧|和|与|跟|及|还有|以及|的|了|是|一克|盎司)/g;

/** 候选名称的最短长度：单字太容易撞上不存在的标的，宁可追问 */
const kMinNameLength = 2;

/** 抠出候选名称片段：剔掉意图词与疑问词后，按剩余分隔切开 */
function candidateNames(raw: string, accepted: Array<{ start: number; end: number }>): string[] {
  const stripped = raw.replace(kQuoteNoise, '\n');
  const names: string[] = [];
  for (const chunk of stripped.split(/[\s\n,，。！？!?、:：;；]+/)) {
    const name = chunk.trim();
    if (name.length < kMinNameLength) continue;
    // 已经被代码或别名覆盖的片段（含互相包含的情形）不再重复解析
    if (accepted.some((span) => name.includes(raw.slice(span.start, span.end)))) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

export function detectQuoteWords(text: string): string[] {
  const raw = String(text ?? '').trim();
  if (!raw) return [];

  const spans: Array<{ start: number; end: number; word: string }> = [];

  for (const match of raw.matchAll(/(?:sh|sz|gb_|rt_hk|hf_|nf_|gds_|fx_)[A-Za-z0-9_]+/g)) {
    const word = String(match[0] ?? '').trim();
    if (!word || !/[0-9]/.test(word)) continue;
    spans.push({ start: match.index ?? 0, end: (match.index ?? 0) + word.length, word });
  }

  for (const alias of kAliases) {
    for (const match of raw.matchAll(new RegExp(alias.words.source, 'g'))) {
      const word = String(match[0] ?? '').trim();
      if (!word) continue;
      const start = match.index ?? 0;
      // 「X兑Y」里 Y 是计价货币，不是第二个标的
      const before = start > 0 ? raw[start - 1] : '';
      if (before && /[兑对换]/.test(before)) continue;
      spans.push({ start, end: start + word.length, word });
    }
  }

  // 先按位置排序，再让「更长的、更靠前的」赢，被包含的短片段丢弃
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const accepted: Array<{ start: number; end: number; word: string }> = [];
  for (const span of spans) {
    if (accepted.some((item) => span.start >= item.start && span.end <= item.end)) continue;
    accepted.push(span);
  }

  return [...new Set([...accepted.map((span) => span.word), ...candidateNames(raw, accepted)])];
}

/** 给模型看的工具定义：只暴露查询需要的公开参数 */
export function createMarketQuoteTool() {
  return {
    type: 'function' as const,
    function: {
      name: 'search_quote',
      description: [
        'Look up current market quotes for stocks, indices, precious metals, oil, crypto and FX.',
        'Use it for "what is the gold price now", "how much is Moutai", "USD to CNY rate", "bitcoin price".',
        'Do NOT call it for history, charts, forecasts, financial reports or trading.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          names: {
            type: 'array',
            items: { type: 'string' },
            description: '标的名称，例如 ["茅台","金价"]；用户提到的每个标的都要列上',
          },
          codes: {
            type: 'array',
            items: { type: 'string' },
            description: '已确定的数据源代码，例如 ["sh600519"]；不确定就留空',
          },
        },
      },
    },
  };
}

/** 取价：批量请求 → 逐条解析；返回取到的、为空的、以及被截断的数量 */
export async function fetchQuotes(codes: string[], config: MarketConfig) {
  const asked = [...new Set(codes.map((code) => String(code ?? '').trim()).filter(Boolean))];
  const truncated = Math.max(0, asked.length - kMaxQuoteCodes);
  const selected = asked.slice(0, kMaxQuoteCodes);

  if (selected.length === 0) return { items: [] as QuoteItem[], empty: [] as string[], truncated };

  const text = await requestMarket(buildQuoteUrl(selected, config), config, '行情查询');
  const rows = parseQuoteResponse(text);

  const items: QuoteItem[] = [];
  const empty: string[] = [];
  for (const code of selected) {
    const body = rows.get(code);
    // 空串是「无此标的」的唯一信号：既不报错也不是零价
    if (!body) {
      empty.push(code);
      continue;
    }
    const item = parseQuoteFields(code, body.split(','));
    if (item) items.push(item);
    else empty.push(code);
  }

  return { items, empty, truncated };
}

/**
 * 行情工具。
 *
 * 开关与凭据都独立：接口公开、不需要 Key，所以 `enabled` 只看 `market.enabled`。
 * 失败语义也独立：行情查不成只说行情查不成，不影响地点、路线、天气与搜索。
 */
export const marketQuoteTool: AgentTool = {
  name: 'search_quote',

  // 行情只有 60 秒：价格时效最短，缓存久了就是在报旧价。
  // 60 秒足够挡住「再问一遍茅台多少钱」这种连问，又不会让两分钟后的报价失真。
  cacheSeconds: 60,

  enabled: (ctx) => !!resolveMarketConfig(ctx).enabled,

  // 行情不需要任何凭据，所以不可用只有一种原因：被关掉了
  unavailableReason: (ctx) =>
    resolveMarketConfig(ctx).enabled ? undefined : '已关闭（market.enabled=false）',

  matchRule: (messages) => kMarketIntent.test(latestUserText(messages)),

  ruleArgs: (messages) => {
    const words = detectQuoteWords(latestUserText(messages));
    return words.length > 0 ? { names: words } : {};
  },

  describe: () => createMarketQuoteTool(),

  parseArgs(raw) {
    try {
      const parsed = JSON.parse(raw || '{}');
      const read = (value: unknown) =>
        Array.isArray(value)
          ? value
              .filter((item): item is string => typeof item === 'string')
              .map((item) => item.trim())
              .filter(Boolean)
          : [];
      const names = read(parsed?.names);
      const codes = read(parsed?.codes);
      return names.length > 0 || codes.length > 0 ? { names, codes } : undefined;
    } catch {
      return undefined;
    }
  },

  async run(args, ctx): Promise<ToolOutcome | undefined> {
    const config = resolveMarketConfig(ctx);
    if (!config.enabled) {
      // 配置被关掉了：不该走到这里（可用集合已经排除），但别抛错
      return undefined;
    }

    const readList = (value: unknown) =>
      Array.isArray(value)
        ? value
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        : [];

    const rawCodes = readList(args?.codes);
    const rawNames = readList(args?.names);

    // 模型可能只给了空对象：那时没有可用的标的线索，交回上层（它会用 ruleArgs 兜底）
    if (rawCodes.length === 0 && rawNames.length === 0) {
      log.info('行情工具没有拿到标的信息，跳过');
      return undefined;
    }

    let targets: QuoteTarget[];
    let unmatched: string[] = [];

    if (rawCodes.length > 0) {
      targets = rawCodes.map((code) => ({ word: code, codes: [code] }));
    } else {
      const resolved = await resolveQuoteTargets(rawNames, config);
      targets = resolved.targets;
      unmatched = resolved.unmatched;
    }

    // 一个标的都没认出来：追问，不猜
    if (targets.length === 0) {
      log.info('行情标的无法识别，改为追问', { names: rawNames });
      return marketReply('clarify', { words: rawNames });
    }

    const codes = [...new Set(targets.flatMap((target) => target.codes))];

    try {
      const { items, empty, truncated } = await fetchQuotes(codes, config);

      if (items.length === 0) {
        // 全部为空：不是接口失败，是「查无此标的」
        log.info('行情接口对这些代码都没有数据', { codes, empty, truncated });
        return marketReply('no_matches', { words: targets.map((target) => target.word) });
      }

      return {
        context: formatQuoteContext(items, [...unmatched, ...empty]),
        summary: {
          requested: codes.length,
          fetched: items.length,
          codes,
          empty,
          unmatched,
          truncated,
        },
      };
    } catch (error) {
      /**
       * 超时、403、状态码异常、解码失败：统一说「这次没查成」，**不给任何数字**。
       * 绝不放行给模型自由回答——它会把训练数据里的旧价格说出来。
       */
      const message = error instanceof Error ? error.message : String(error);
      log.warn('行情查询失败，改为直接答复', { codes, error: message });
      return marketReply('unavailable', { words: targets.map((target) => target.word) });
    }
  },
};
