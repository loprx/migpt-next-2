import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  aliasCodesOf,
  buildQuoteUrl,
  decodeGbk,
  detectQuoteWords,
  fetchQuotes,
  formatQuoteContext,
  kMaxQuoteCodes,
  marketQuoteTool,
  marketReply,
  parseQuoteFields,
  parseQuoteResponse,
  parseSuggestResponse,
  resolveMarketConfig,
  resolveQuoteTargets,
  unitOf,
} from '../packages/openai/dist/tools/market-quote.js';

/**
 * 实时行情：请求层、分家族解析、名称解析与降级。
 *
 * 夹具是**实测响应的原始 GB18030 字节**（`tests/fixtures/`），不是字符串：
 * `new Response('中文')` 会按 UTF-8 编码，而模块按 GB18030 解码，用字符串做夹具
 * 要么得到乱码、要么把「解码对不对」这个最关键的行为测成假通过。
 *
 * 这套接口的坑都在细节里：字段布局按代码前缀分家族、`nf_` 内部还有两套布局、
 * 空串是「无此标的」而不是零价、`Referer` 缺了直接 403、逗号被 URL 编码后整串
 * 会被当成一个代码。断言重点不是「能解析」，而是「不会播报错数字」。
 */

const kConfig = {
  enabled: true,
  quoteEndpoint: 'https://hq.sinajs.cn/list',
  suggestEndpoint: 'https://suggest3.sinajs.cn/suggest/',
  referer: 'https://finance.sina.com.cn',
  timeout: 1000,
};

const readFixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

/** 实测行情响应（13 个代码，含两个空串） */
const kQuoteBytes = readFixture('market-quote-gb18030.txt');
const kQuoteResponse = new TextDecoder('gbk').decode(kQuoteBytes);

/** 实测贵金属与外盘响应：补齐 hf_XAG / hf_BTC / gds_AGTD 三个家族样本 */
const kPreciousResponse = new TextDecoder('gbk').decode(
  readFixture('market-quote-precious-gb18030.txt'),
);

/** 实测名称检索响应，按说法各一份 */
const kSuggestBytes = {
  moutai: readFixture('market-suggest-moutai-gb18030.txt'),
  tencent: readFixture('market-suggest-tencent-gb18030.txt'),
  tsla: readFixture('market-suggest-tsla-gb18030.txt'),
  aluminum: readFixture('market-suggest-aluminum-gb18030.txt'),
  sse: readFixture('market-suggest-sse-gb18030.txt'),
  apple: readFixture('market-suggest-apple-gb18030.txt'),
  none: readFixture('market-suggest-none-gb18030.txt'),
};

const suggestText = (name) => new TextDecoder('gbk').decode(kSuggestBytes[name]);

/**
 * 装一个假的 fetch 并记录请求。
 *
 * 必须是 async：`try { return run() } finally { 恢复 }` 在 run 返回 Promise 时
 * 会在 await 真正完成前就恢复 fetch，用例之间互相串。
 */
async function withFetch(handler, run) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    return handler(String(url), calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/** 默认应答：行情回夹具，检索回指定那份 */
function fixtureHandler(suggestName = 'none') {
  return async (url) => {
    if (url.includes('suggest3')) {
      return new Response(kSuggestBytes[suggestName], { status: 200 });
    }
    return new Response(kQuoteBytes, { status: 200 });
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

// ── 2.1 请求层：Referer 与 GBK 解码 ───────────────────────────────────

test('请求带 Referer，且按 GB18030 解码中文名称', async () => {
  await withFetch(fixtureHandler(), async (calls) => {
    const { items } = await fetchQuotes(['hf_XAU'], kConfig);
    assert.equal(calls[0].headers.Referer, 'https://finance.sina.com.cn', '缺 Referer 会被 403');
    assert.equal(items.length, 1);
    assert.equal(items[0].name, '伦敦金（现货黄金）', 'GB18030 解出来必须是正确汉字');
  });
});

test('Referer 可配：换成自定义值时原样发出', async () => {
  await withFetch(fixtureHandler(), async (calls) => {
    await fetchQuotes(['sh600519'], { ...kConfig, referer: 'https://example.com/ref' });
    assert.equal(calls[0].headers.Referer, 'https://example.com/ref');
  });
});

test('解码不可用时不回落 UTF-8，而是当接口失败', () => {
  const original = globalThis.TextDecoder;
  globalThis.TextDecoder = class {
    constructor() {
      throw new Error('gbk unsupported');
    }
  };
  try {
    assert.throws(() => decodeGbk(new ArrayBuffer(4)), /无法解码/);
  } finally {
    globalThis.TextDecoder = original;
  }
});

// ── 2.2 响应行解析 ───────────────────────────────────────────────────

test('解析响应行：多代码、空行、末尾无分号', () => {
  const rows = parseQuoteResponse(
    ['', 'var hq_str_sh600519="a,b,c";', '   ', 'var hq_str_sh000001="d,e,f"'].join('\n'),
  );
  assert.equal(rows.get('sh600519'), 'a,b,c');
  assert.equal(rows.get('sh000001'), 'd,e,f', '末尾没有分号也要能切出来');
  assert.equal(rows.size, 2);
});

test('空串是「无此标的」，不是零价', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  assert.ok(rows.has('fx_sdiniw'), '空串也要出现在结果里');
  assert.equal(rows.get('fx_sdiniw'), '', '空串必须原样保留，不能当缺失');
  assert.ok(rows.has('gb_TSLA'), '大写代码同样是空串');
});

// ── 2.3 三档失败判定 ─────────────────────────────────────────────────

test('403 抛接口失败，而不是「查无此标的」', async () => {
  await withFetch(
    async () => new Response('forbidden', { status: 403 }),
    async () => {
      await assert.rejects(() => fetchQuotes(['sh600519'], kConfig), /返回 403/);
    },
  );
});

test('超时 / 网络错误归成接口失败', async () => {
  await withFetch(
    async () => {
      throw new Error('The operation was aborted');
    },
    async () => {
      await assert.rejects(() => fetchQuotes(['sh600519'], kConfig), /请求失败/);
    },
  );
});

test('代码返回空串时产出「无此标的」，items 为空而不报错', async () => {
  await withFetch(fixtureHandler(), async () => {
    const { items, empty } = await fetchQuotes(['fx_sdiniw'], kConfig);
    assert.equal(items.length, 0, '空串不能被当成零价放进 items');
    assert.deepEqual(empty, ['fx_sdiniw']);
  });
});

// ── 2.4 批量上限与地址形态 ───────────────────────────────────────────

test('超过 8 个代码只请求前 8 个，并记录截断数量', async () => {
  const codes = Array.from({ length: 12 }, (_, index) => `sh6000${String(index).padStart(2, '0')}`);
  await withFetch(fixtureHandler(), async (calls) => {
    const { truncated } = await fetchQuotes(codes, kConfig);
    const asked = new URL(calls[0].url).searchParams.get('list') ?? '';
    assert.equal(asked.split(',').length, kMaxQuoteCodes, '一次最多 8 个');
    assert.equal(truncated, 12 - kMaxQuoteCodes);
  });
});

test('批量地址里的逗号不能被编码：编码后整串会被当成一个代码', () => {
  const url = buildQuoteUrl(['sh600519', 'hf_XAU'], kConfig);
  assert.ok(!url.includes('%2C'), '逗号编码会让接口返回空数据');
  assert.equal(new URL(url).searchParams.get('list'), 'sh600519,hf_XAU');
});

// ── 3.1 A 股与指数 ───────────────────────────────────────────────────

test('A 股与指数：字段位置与涨跌幅', () => {
  const rows = parseQuoteResponse(kQuoteResponse);

  const moutai = parseQuoteFields('sh600519', rows.get('sh600519').split(','));
  assert.equal(moutai.name, '贵州茅台');
  assert.equal(moutai.price, '1481.780', '最新价在 3 位');
  assert.equal(moutai.time, '15:34:58');
  assert.equal(moutai.unit, '元');
  // 昨收 1481.060（2 位）→ 涨跌幅约 0.0486%
  assert.ok(Math.abs(moutai.changePct - ((1481.78 - 1481.06) / 1481.06) * 100) < 1e-9);

  const index = parseQuoteFields('sh000001', rows.get('sh000001').split(','));
  assert.equal(index.name, '上证指数');
  // 1 位是开盘价 3655.2457，3 位才是最新 3667.7551
  assert.equal(index.price, '3667.7551');
  assert.equal(index.unit, '点', '指数是点位，不是元');
});

// ── 3.2 美股与港股 ───────────────────────────────────────────────────

test('美股：名称 0、价格 1、涨跌幅 2，日期时间连写在 3', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const item = parseQuoteFields('gb_aapl', rows.get('gb_aapl').split(','));
  assert.equal(item.name, '苹果');
  assert.equal(item.price, '351.0600');
  assert.equal(item.changePct, -0.04);
  assert.equal(item.date, '2026-12-02');
  assert.equal(item.time, '23:07:34');
  assert.equal(item.unit, '美元');
});

test('港股：中文名在 1、价格在 6、涨跌幅在 8，不串用美股布局', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const item = parseQuoteFields('rt_hk00700', rows.get('rt_hk00700').split(','));
  assert.equal(item.name, '腾讯控股', '要取中文名，不是 TENCENT');
  assert.equal(item.price, '345.000');
  assert.equal(item.changePct, -1.429);
  assert.equal(item.time, '16:08:14');
  assert.equal(item.unit, '港元');
});

// ── 3.3 外盘 ─────────────────────────────────────────────────────────

test('外盘：现价 0、时间 6、昨收 7、名称 13', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const gold = parseQuoteFields('hf_XAU', rows.get('hf_XAU').split(','));
  assert.equal(gold.name, '伦敦金（现货黄金）');
  assert.equal(gold.price, '3656.58');
  assert.equal(gold.unit, '美元/盎司');
  assert.equal(gold.time, '23:07:00');

  const oil = parseQuoteFields('hf_CL', rows.get('hf_CL').split(','));
  assert.equal(oil.name, '纽约原油');
  assert.equal(oil.unit, '美元/桶');
});

test('外盘：白银与比特币也是同一套字段位置', () => {
  const rows = parseQuoteResponse(kPreciousResponse);

  const silver = parseQuoteFields('hf_XAG', rows.get('hf_XAG').split(','));
  assert.equal(silver.name, '伦敦银（现货白银）');
  assert.equal(silver.price, '44.22');
  assert.equal(silver.unit, '美元/盎司');
  assert.equal(silver.time, '23:25:00');

  const btc = parseQuoteFields('hf_BTC', rows.get('hf_BTC').split(','));
  assert.equal(btc.name, '比特币期货');
  assert.equal(btc.price, '59537.200');
  assert.equal(btc.unit, '美元');
  assert.equal(btc.time, '23:26:01');
});

// ── 3.4 nf_ 双布局 ───────────────────────────────────────────────────

test('nf_ 商品型：0 位是名称、6 位是最新价、时间补冒号', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const gold = parseQuoteFields('nf_AU0', rows.get('nf_AU0').split(','));
  assert.equal(gold.name, '黄金连续');
  assert.equal(gold.price, '785.320');
  assert.equal(gold.time, '23:07:36', 'hhmmss 要补成 hh:mm:ss');
  assert.equal(gold.unit, '元/克');

  const oil = parseQuoteFields('nf_SC0', rows.get('nf_SC0').split(','));
  assert.equal(oil.name, '上海原油连续');
  assert.equal(oil.price, '629.000');
  assert.equal(oil.unit, '元/桶');
});

test('nf_ 股指型：0 位是开盘价、名称在末位，不能按商品型解析', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const item = parseQuoteFields('nf_IH0', rows.get('nf_IH0').split(','));
  assert.equal(item.name, '上证50指数期货连续', '名称在末位，不是 0 位的 2821.400');
  assert.equal(item.price, '2822.000', '最新价在 3 位');
  assert.equal(item.time, '15:00:00');
  assert.equal(item.unit, '点');
});

test('两套 nf_ 布局靠内容判别：商品型响应永远不会被读成股指型', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const commodity = parseQuoteFields('nf_AU0', rows.get('nf_AU0').split(','));
  // 0 位是中文名 → 一定走商品型分支，名称不会取到末位的持仓量
  assert.equal(commodity.name, '黄金连续');

  // 股指型响应 0 位是纯数字 → 走股指分支，名称取末位
  const index = parseQuoteFields('nf_IH0', rows.get('nf_IH0').split(','));
  assert.ok(Number.isNaN(Number(index.name)), '股指型的名称必须是文字，不是数字');
});

// ── 3.5 T+D 与汇率 ───────────────────────────────────────────────────

test('T+D：最新价 0、名称 13', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const item = parseQuoteFields('gds_AUTD', rows.get('gds_AUTD').split(','));
  assert.equal(item.name, '黄金延期');
  assert.equal(item.price, '783.50');
  assert.equal(item.unit, '元/克');
  assert.equal(item.time, '23:07:14');
});

test('T+D：白银延期的单位是元/千克，不套用黄金的元/克', () => {
  const rows = parseQuoteResponse(kPreciousResponse);
  const item = parseQuoteFields('gds_AGTD', rows.get('gds_AGTD').split(','));
  assert.equal(item.name, '白银延期');
  assert.equal(item.price, '10477.00');
  assert.equal(item.unit, '元/千克', '白银按千克计价，写成元/克会差 1000 倍');
  assert.equal(item.time, '23:25:37');
});

test('汇率：价格 5、名称 9、涨跌幅 10', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const item = parseQuoteFields('fx_susdcny', rows.get('fx_susdcny').split(','));
  assert.equal(item.name, '在岸人民币');
  assert.equal(item.price, '6.6633000000');
  assert.equal(item.changePct, -0.036);
  assert.equal(item.unit, '人民币/美元');
});

// ── 3.6 单位 ─────────────────────────────────────────────────────────

test('单位表覆盖多口径且互不混用', () => {
  assert.equal(unitOf('hf_XAU'), '美元/盎司');
  assert.equal(unitOf('nf_AU0'), '元/克');
  assert.equal(unitOf('gds_AUTD'), '元/克');
  assert.equal(unitOf('gds_AGTD'), '元/千克');
  assert.equal(unitOf('sh600519'), '元');
  assert.equal(unitOf('sh000001'), '点');
  assert.equal(unitOf('sz399006'), '点');
  assert.equal(unitOf('rt_hk00700'), '港元');
  assert.equal(unitOf('gb_aapl'), '美元');
  // 未列入表的期货品种不猜单位
  assert.equal(unitOf('nf_RB0'), undefined);
});

test('缺单位的标的不编单位，只报数值', () => {
  const fields =
    '螺纹连续,225518,1,2,3,0,3900.000,1,1,0,3800.000,1,1,1,1,沪,螺纹,2026-12-02'.split(',');
  const item = parseQuoteFields('nf_RB0', fields);
  assert.equal(item.price, '3900.000');
  assert.equal(item.unit, undefined, '查不到单位就必须留空');
  const context = formatQuoteContext([item]);
  assert.ok(!/元\/|美元\//.test(context), '上下文里不出现臆断的单位');
});

// ── 3.7 价格保护 ─────────────────────────────────────────────────────

test('零价、负价、缺名称都不产出半条记录', () => {
  assert.equal(parseQuoteFields('sh600519', '贵州茅台,0,0,0.000,0,0'.split(',')), undefined);
  assert.equal(parseQuoteFields('sh600519', '贵州茅台,0,0,-1.000,0,0'.split(',')), undefined);
  assert.equal(parseQuoteFields('sh600519', ',0,0,10.000,0,0'.split(',')), undefined);
});

test('缺成交时间仍产出一条记录，但绝不补一个时间戳', () => {
  // 设计 D7：时间由数据源给，缺失时只说价格、不说「截至」——不编。
  // 这一条与「名称与价格齐全才产出」并不冲突：三者里只有时间可以空。
  const item = parseQuoteFields('sh600519', '贵州茅台,0,1481.060,1481.780,0,0'.split(','));
  assert.equal(item.name, '贵州茅台');
  assert.equal(item.price, '1481.780');
  assert.equal(item.time, undefined, '没有就是没有');

  const context = formatQuoteContext([item]);
  // 只看标的那一行：上下文尾部的提示语本身就在讲「用截至 <时间> 说明」
  const line = context.split('\n').find((row) => row.includes('贵州茅台'));
  assert.ok(line, '标的一定要出现在上下文里');
  assert.ok(!line.includes('截至'), '缺时间时不能出现「截至」');
});

// ── 4.1 别名表 ───────────────────────────────────────────────────────

test('别名表：三个已知歧义说法都走确定的代码', () => {
  assert.deepEqual(aliasCodesOf('金价'), ['hf_XAU', 'nf_AU0', 'gds_AUTD']);
  assert.deepEqual(aliasCodesOf('黄金多少'), ['hf_XAU', 'nf_AU0', 'gds_AUTD']);
  assert.deepEqual(aliasCodesOf('腾讯'), ['rt_hk00700'], '不能返回 ADR');
  assert.deepEqual(aliasCodesOf('美元汇率'), ['fx_susdcny'], '不能返回美元树');
  assert.deepEqual(aliasCodesOf('油价'), ['hf_CL', 'nf_SC0']);
  assert.deepEqual(aliasCodesOf('比特币'), ['hf_BTC', 'fx_sbtcusd']);
});

// ── 4.2 名称检索解析 ─────────────────────────────────────────────────

test('suggest 解析：A 股直接用带前缀代码', () => {
  assert.deepEqual(parseSuggestResponse(suggestText('moutai')), ['sh600519']);
});

test('suggest 解析：指数与美股各自的实测响应', () => {
  const sse = parseSuggestResponse(suggestText('sse'));
  assert.equal(sse[0], 'sh000001', '「上证指数」第一条就是上证指数本身');
  assert.ok(sse.includes('nf_IH0'), '上证 50 股指期货也在结果里，由相关度决定取舍');

  const apple = parseSuggestResponse(suggestText('apple'));
  assert.equal(apple[0], 'gb_aapl', '「苹果」第一条是苹果公司的美股代码');
  assert.ok(apple.includes('nf_AP0'), '郑商所苹果期货也在结果里');
});

test('suggest 解析：港股补 rt_hk，美股补 gb_ 并转小写', () => {
  const tsla = parseSuggestResponse(suggestText('tsla'));
  assert.ok(tsla.includes('gb_tsla'), '美股代码必须是小写前缀形式');
  assert.ok(!tsla.includes('gb_TSLA'), '大小写错会返回空串');

  // 「腾讯」的检索里第一条是美股存托凭证，港股那条要能补出 rt_hk
  const tencent = parseSuggestResponse(suggestText('tencent'));
  assert.ok(tencent.includes('rt_hk00700'), '港股代码要按类型码 31 补前缀');
  assert.ok(tencent.includes('gb_tcehy'), 'ADR 也在结果里，由别名表负责排除');
});

test('suggest 解析：商品与期货都补前缀', () => {
  const codes = parseSuggestResponse(suggestText('aluminum'));
  assert.ok(codes.includes('nf_AL0'), '内盘期货补 nf_ 并转大写');
  assert.ok(codes.includes('hf_AHD'), '外盘期货补 hf_ 并转大写');
  assert.ok(codes.includes('sh601600'), 'A 股个股保留原样');
});

test('suggest 解析：空结果就是空数组，不抛错', () => {
  assert.deepEqual(parseSuggestResponse(suggestText('none')), []);
});

// ── 4.3 歧义处理 ─────────────────────────────────────────────────────

test('商品与个股同时命中时选商品，不播个股价格', async () => {
  // 「铝」的检索结果里既有铝（期货）也有中国铝业、南山铝业等个股
  await withFetch(fixtureHandler('aluminum'), async () => {
    const { targets } = await resolveQuoteTargets(['铝'], kConfig);
    assert.ok(targets[0].codes.length > 0);
    assert.ok(
      targets[0].codes.every((code) => /^(hf_|nf_|gds_|fx_)/.test(code)),
      '只保留商品口径',
    );
    assert.ok(!targets[0].codes.includes('sh601600'), '个股必须被排除');
  });
});

test('美股与同名商品并存时选美股：检索顺序就是相关度顺序', async () => {
  // 实测「苹果」第一条是美股 aapl，第二条才是郑商所苹果期货 ap0。
  // 无条件「商品优先」会把苹果股价播成苹果期货的价格。
  await withFetch(fixtureHandler('apple'), async () => {
    const { targets } = await resolveQuoteTargets(['苹果'], kConfig);
    assert.equal(targets[0].codes.length, 1, '个股只取相关度最高的一条');
    assert.equal(targets[0].codes[0], 'gb_aapl', '要的是苹果公司的股价');
  });
});

test('指数与股指期货并存时选指数', async () => {
  // 实测「上证指数」第一条是 sh000001，第三条才是上证 50 股指期货 ih0。
  await withFetch(fixtureHandler('sse'), async () => {
    const { targets } = await resolveQuoteTargets(['上证指数'], kConfig);
    assert.equal(targets[0].codes[0], 'sh000001', '要的是指数点位，不是股指期货');
    assert.ok(!targets[0].codes.includes('nf_IH0'), '不能拿上证 50 期货顶替上证指数');
  });
});

test('别名命中时完全不发检索请求', async () => {
  await withFetch(fixtureHandler(), async (calls) => {
    await resolveQuoteTargets(['金价'], kConfig);
    assert.equal(calls.length, 0, '别名表命中后不该再有往返');
  });
});

test('检索不到就记为 unmatched，不猜代码', async () => {
  await withFetch(fixtureHandler('none'), async () => {
    const { targets, unmatched } = await resolveQuoteTargets(['天方夜谭'], kConfig);
    assert.equal(targets.length, 0);
    assert.deepEqual(unmatched, ['天方夜谭']);
  });
});

// ── 5.2 意图匹配 ─────────────────────────────────────────────────────

test('行情意图命中专属词，不吃裸的「多少钱」', () => {
  const hit = (text) => marketQuoteTool.matchRule(userSays(text), { location: '' });
  assert.ok(hit('现在金价多少'));
  assert.ok(hit('茅台股价'));
  assert.ok(hit('美元汇率多少'));
  assert.ok(hit('比特币现在多少'));

  assert.ok(!hit('电影票多少钱'), '「多少钱」太宽，不能强抢');
  assert.ok(!hit('房租多少'));
  assert.ok(!hit('这个包多少钱'));
});

// ── 5.3 标的抽取 ─────────────────────────────────────────────────────

test('一句话两个标的都抽出来，计价货币不算第二个标的', () => {
  assert.deepEqual(detectQuoteWords('金价和油价现在多少'), ['金价', '油价']);
  assert.deepEqual(detectQuoteWords('比特币兑美元多少'), ['比特币'], '「兑美元」是计价货币');
  assert.deepEqual(detectQuoteWords('sh600519 现在多少'), ['sh600519']);
});

test('两个标的多口径去重后共 5 个代码', async () => {
  await withFetch(fixtureHandler(), async () => {
    const words = detectQuoteWords('金价和油价现在多少');
    const { targets } = await resolveQuoteTargets(words, kConfig);
    const codes = [...new Set(targets.flatMap((target) => target.codes))];
    assert.deepEqual(codes, ['hf_XAU', 'nf_AU0', 'gds_AUTD', 'hf_CL', 'nf_SC0']);
  });
});

test('别名没覆盖的说法：剔掉疑问词后按名称再检索', () => {
  // 「茅台股价多少」整句丢给 suggest3 会得到空串（实测），必须先抠出名称
  assert.deepEqual(detectQuoteWords('茅台股价多少'), ['茅台']);
  assert.deepEqual(detectQuoteWords('苹果股价多少'), ['苹果']);
  // 反向：非行情问法即便被规则命中，抽出来的也只是一个普通名词，由检索判空后追问
  assert.deepEqual(detectQuoteWords('电影票多少钱'), ['电影票']);
});

// ── 5.4 上下文拼装 ───────────────────────────────────────────────────

test('多口径上下文：每个口径各自带单位与截至时间', () => {
  const rows = parseQuoteResponse(kQuoteResponse);
  const items = ['hf_XAU', 'nf_AU0', 'gds_AUTD']
    .map((code) => parseQuoteFields(code, rows.get(code).split(',')))
    .filter(Boolean);
  assert.equal(items.length, 3, '三个口径都必须解析出来');
  const context = formatQuoteContext(items);

  assert.ok(context.includes('美元/盎司'), '国际金价要标美元/盎司');
  assert.ok(context.includes('元/克'), '国内品种要标元/克');
  assert.ok(context.includes('伦敦金（现货黄金）'));
  assert.ok(context.includes('黄金延期'));
  assert.ok(context.includes('截至'), '必须带截至时间');
  assert.ok(context.includes('不要补充历史行情'), '提示词要限制模型不要编历史');
});

// ── 5.5 三种结局 ─────────────────────────────────────────────────────

test('接口失败时播报里不出现任何数字', async () => {
  await withFetch(
    async () => new Response('forbidden', { status: 403 }),
    async () => {
      const outcome = await marketQuoteTool.run({ names: ['金价'] }, { market: kConfig, location: '' });
      assert.equal(outcome.kind, 'reply');
      assert.equal(outcome.reason, 'unavailable');
      assert.ok(!/\d/.test(outcome.text), '失败播报里不能有任何数字');
    },
  );
});

test('代码为空串 → no_matches，而不是 unavailable', async () => {
  await withFetch(fixtureHandler(), async () => {
    const outcome = await marketQuoteTool.run(
      { codes: ['fx_sdiniw'] },
      { market: kConfig, location: '' },
    );
    assert.equal(outcome.kind, 'reply');
    assert.equal(outcome.reason, 'no_matches');
  });
});

test('识别不出标的 → clarify', async () => {
  await withFetch(fixtureHandler('none'), async () => {
    const outcome = await marketQuoteTool.run({ names: ['天方夜谭'] }, { market: kConfig, location: '' });
    assert.equal(outcome.kind, 'reply');
    assert.equal(outcome.reason, 'clarify');
  });
});

test('部分标的失败仍播报取到的，并说明其余没查到', async () => {
  // 实测响应的两个空串正好可以当「部分失败」的夹具
  await withFetch(fixtureHandler(), async () => {
    const outcome = await marketQuoteTool.run(
      { codes: ['sh600519', 'fx_sdiniw'] },
      { market: kConfig, location: '' },
    );
    assert.equal(outcome.kind, undefined, '这一轮注入资料，不是直接答复');
    assert.ok(outcome.context.includes('贵州茅台'));
    assert.ok(outcome.context.includes('没查到'), '要说明另外那个没查到');
  });
});

test('行情关闭时工具不可用，且 run 不抛错', async () => {
  assert.equal(marketQuoteTool.enabled({ market: kConfig, location: '' }), true);
  assert.equal(
    marketQuoteTool.enabled({ market: { ...kConfig, enabled: false }, location: '' }),
    false,
  );
  // 默认开启：线上种子文件一直是 true，配置搬进设置库后默认值必须一致
  assert.equal(marketQuoteTool.enabled({ location: '' }), true, '没配置时取默认值（开启）');

  const outcome = await marketQuoteTool.run(
    { names: ['金价'] },
    { market: { ...kConfig, enabled: false }, location: '' },
  );
  assert.equal(outcome, undefined);
});

test('端到端：金价三个口径一次请求取回，只发一次行情请求', async () => {
  await withFetch(fixtureHandler(), async (calls) => {
    const outcome = await marketQuoteTool.run({ names: ['金价'] }, { market: kConfig, location: '' });
    assert.equal(calls.length, 1, '多口径要合并成一次请求');
    assert.ok(outcome.context.includes('美元/盎司'));
    assert.ok(outcome.context.includes('元/克'));
    assert.deepEqual(outcome.summary.codes, ['hf_XAU', 'nf_AU0', 'gds_AUTD']);
    assert.equal(outcome.summary.fetched, 3);
  });
});

// ── 5.1 schema 精简 ──────────────────────────────────────────────────

test('工具 schema 精简，且函数名与登记名一致', () => {
  const described = marketQuoteTool.describe({ location: '' });
  assert.equal(described.function.name, 'search_quote');
  assert.ok(described.function.description.length < 400, '描述要精简，是常驻成本');
  assert.deepEqual(Object.keys(described.function.parameters.properties), ['names', 'codes']);
});

// ── 配置合并 ─────────────────────────────────────────────────────────

test('配置合并：工具上下文优先，缺项回落默认值', () => {
  const merged = resolveMarketConfig({ location: '' });
  assert.equal(merged.enabled, true, '默认开启，与线上种子一致');
  assert.equal(merged.quoteEndpoint, 'https://hq.sinajs.cn/list');
  assert.equal(merged.suggestEndpoint, 'https://suggest3.sinajs.cn/suggest/');
  assert.equal(merged.referer, 'https://finance.sina.com.cn');
  assert.equal(merged.timeout, 5000);

  const overridden = resolveMarketConfig({ market: { enabled: true, timeout: 900 }, location: '' });
  assert.equal(overridden.enabled, true);
  assert.equal(overridden.timeout, 900);
  assert.equal(overridden.referer, 'https://finance.sina.com.cn');
});

test('三种直接答复的文本都不含价格数字', () => {
  for (const reason of ['clarify', 'no_matches', 'unavailable']) {
    const outcome = marketReply(reason, { words: ['金价'] });
    assert.equal(outcome.kind, 'reply');
    assert.ok(!/\d/.test(outcome.text), `${reason} 的播报不能带数字`);
  }
});
