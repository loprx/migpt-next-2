import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import * as Root from '../packages/openai/dist/index.js';

const { OpenAI } = Root;

/**
 * 行情工具的分发集成：行情问法必须走行情接口，不能落到通用搜索。
 *
 * 断言的全是**请求记录**与**工具名**：说「没走通用搜索」「没做名称检索」，
 * 只有请求计数能证明；上下文里写得对不对只是第二层。
 *
 * 两处最容易出错的地方各有一条用例守着：
 * - 行情排在 `web_search` 之前（`intent.yaml` 的 fresh 词表里就有「金价」「汇率」，
 *   排在后面永远不会被规则命中，只能搜回陈旧网页摘要）；
 * - `market.enabled=false` 时它必须**完全消失**：不进规则、不进 schema、不发请求。
 */

const kQuoteBytes = readFileSync(new URL('./fixtures/market-quote-gb18030.txt', import.meta.url));
const kSuggestBytes = {
  moutai: readFileSync(new URL('./fixtures/market-suggest-moutai-gb18030.txt', import.meta.url)),
  gold: readFileSync(new URL('./fixtures/market-suggest-gold-gb18030.txt', import.meta.url)),
  none: readFileSync(new URL('./fixtures/market-suggest-none-gb18030.txt', import.meta.url)),
};

const kMarketConfig = {
  enabled: true,
  quoteEndpoint: 'https://hq.sinajs.cn/list',
  suggestEndpoint: 'https://suggest3.sinajs.cn/suggest/',
  referer: 'https://finance.sina.com.cn',
  timeout: 1000,
};

/** 一份最小的必应结果页：够解析出 1 条命中，用于证明「网页搜索确实被调用了」 */
const kFakeBingHtml = `
<div class="b_algo">
  <h2><a href="https://example.com/a">金价走势</a></h2>
  <p>某网页摘要，价格与发布日期绑定。</p>
</div>`;

const plainAnswer = (content) => ({ choices: [{ message: { content } }] });

/** 模型要求调用某个工具 */
const wantsTool = (name, args = {}) => ({
  choices: [
    {
      message: {
        content: '',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      },
    },
  ],
});

/**
 * 装假客户端与假数据源。
 *
 * 三个域名分开记账：`quote` 是行情接口、`suggest` 是名称检索、`bing` 是通用搜索。
 * 「别名命中时零检索」「行情命中时零网页搜索」这两条结论都靠它们各自的计数。
 *
 * 行情与检索都回 **GB18030 原始字节**：`new Response(string)` 按 UTF-8 编码，
 * 而模块按 GB18030 解码，用字符串做夹具会把「解码对不对」测成假通过。
 */
function useFakeClient({
  market = kMarketConfig,
  webSearch = {},
  suggest = 'none',
  quoteStatus = 200,
  replies = [plainAnswer('模型回答')],
} = {}) {
  const calls = { chat: [], responses: [], quote: [], suggest: [], bing: [] };
  let index = 0;

  OpenAI.config = {
    model: 'test-model',
    market,
    webSearch: {
      enabled: false,
      strategy: 'hybrid',
      provider: 'local',
      location: '合肥',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
      localSearch: { limit: 5, timeout: 5000, maxSnippetLength: 300 },
      exa: {},
      ...webSearch,
    },
    extra: { requestOptions: {} },
  };

  OpenAI._client = {
    responses: {
      async create(params) {
        calls.responses.push(params);
        throw new Error('不该走到 responses');
      },
    },
    chat: {
      completions: {
        async create(params) {
          calls.chat.push(params);
          const next = replies[Math.min(index, replies.length - 1)];
          index += 1;
          return next;
        },
      },
    },
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('hq.sinajs.cn')) {
      calls.quote.push(target);
      return new Response(kQuoteBytes, { status: quoteStatus });
    }
    if (target.includes('suggest3.sinajs.cn')) {
      calls.suggest.push(target);
      return new Response(kSuggestBytes[suggest], { status: 200 });
    }
    calls.bing.push(target);
    return new Response(kFakeBingHtml, { status: 200 });
  };

  return {
    calls,
    restore() {
      globalThis.fetch = originalFetch;
      Root.resetToolRegistry();
    },
  };
}

const userSays = (text) => [{ role: 'user', content: text }];

/** 真正发给模型的那条消息里有没有行情资料 */
function lastPrompt(calls) {
  const messages = calls.chat.at(-1)?.messages ?? [];
  return String(messages.at(-1)?.content ?? '');
}

/** 本次请求挂给模型的工具名 */
function offeredTools(calls) {
  return (calls.chat[0]?.tools ?? []).map((item) => item.function.name);
}

test('行情开启：问金价由规则直接选中行情工具，通用搜索零调用', async () => {
  const { calls, restore } = useFakeClient({ webSearch: { enabled: true, strategy: 'hybrid' } });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('现在金价多少'), stream: false },
    });

    assert.equal(calls.quote.length, 1, '应该调了一次行情接口');
    assert.equal(calls.bing.length, 0, '行情排在 web_search 前面，不该被它抢走');
    assert.equal(calls.responses.length, 0);
    assert.equal(calls.suggest.length, 0, '「金价」在别名表里，不该再做名称检索');

    const prompt = lastPrompt(calls);
    assert.match(prompt, /伦敦金（现货黄金）/, '国际现货口径进了提示词');
    assert.match(prompt, /黄金连续/, '国内期货口径进了提示词');
    assert.match(prompt, /黄金延期/, 'T+D 口径进了提示词');
    assert.match(prompt, /美元\/盎司/);
    assert.match(prompt, /元\/克/);
    assert.match(prompt, /截至 23:07/, '每个口径都要带截至时间，不能说成此刻实时');
  } finally {
    restore();
  }
});

test('行情开启：一次请求取回全部口径（批量地址带逗号）', async () => {
  const { calls, restore } = useFakeClient();
  try {
    await OpenAI.chat({ createParams: { messages: userSays('现在金价多少'), stream: false } });

    assert.equal(calls.quote.length, 1, '三个口径合并成一次请求');
    const codes = new URL(calls.quote[0]).searchParams.get('list');
    assert.equal(codes, 'hf_XAU,nf_AU0,gds_AUTD', '逗号不能被编码，否则整串当成一个代码');
    assert.equal(calls.chat.length, 1, '规则命中后取数注入提示词，只发一次模型请求');
  } finally {
    restore();
  }
});

test('行情关闭：同一句话不选行情工具，也不进 schema', async () => {
  const { calls, restore } = useFakeClient({
    market: { ...kMarketConfig, enabled: false },
    webSearch: { enabled: true, strategy: 'tools' },
  });
  try {
    await OpenAI.chat({ createParams: { messages: userSays('随便聊聊'), stream: false } });

    const offered = offeredTools(calls);
    assert.ok(!offered.includes('search_quote'), `不该挂出来，实际是 ${offered.join(',')}`);
    assert.deepEqual(offered, ['web_search'], '关掉的工具从可用集合里彻底消失');
  } finally {
    restore();
  }
});

test('行情关闭：问金价回落到通用搜索，行情接口零调用', async () => {
  const { calls, restore } = useFakeClient({
    market: { ...kMarketConfig, enabled: false },
    webSearch: { enabled: true, strategy: 'hybrid' },
  });
  try {
    await OpenAI.chat({ createParams: { messages: userSays('现在金价多少'), stream: false } });

    assert.equal(calls.quote.length, 0, '行情已关，不能偷偷发请求');
    assert.equal(calls.suggest.length, 0);
    assert.equal(calls.bing.length, 1, '改由通用搜索兜底，这是关掉行情后的既有行为');
  } finally {
    restore();
  }
});

test('行情接口失败：直接播报，答复里不出现任何数字', async () => {
  const { calls, restore } = useFakeClient({ quoteStatus: 403 });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('现在金价多少'), stream: false },
    });

    assert.equal(calls.quote.length, 1);
    assert.equal(calls.chat.length, 0, '失败态不请求模型：它会把训练数据里的旧金价说出来');
    assert.match(answer, /行情/);
    assert.ok(!/\d/.test(answer), `播报不能带数字，实际是「${answer}」`);
  } finally {
    restore();
  }
});

test('别名表不覆盖的说法：先做一次名称检索，再取价', async () => {
  const { calls, restore } = useFakeClient({ suggest: 'moutai' });
  try {
    await OpenAI.chat({
      createParams: { messages: userSays('茅台股价多少'), stream: false },
    });

    assert.equal(calls.suggest.length, 1, '不在别名表里，要做一次检索');
    assert.equal(calls.quote.length, 1);
    assert.equal(new URL(calls.quote[0]).searchParams.get('list'), 'sh600519');
    assert.match(lastPrompt(calls), /贵州茅台/);
  } finally {
    restore();
  }
});

test('模型主动选行情工具时也走同一条链路', async () => {
  const { calls, restore } = useFakeClient({
    webSearch: { enabled: false, strategy: 'tools' },
    suggest: 'gold',
    replies: [wantsTool('search_quote', { names: ['金价'] }), plainAnswer('金价是这样')],
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('帮我看看这个'), stream: false },
    });

    assert.deepEqual(offeredTools(calls), ['search_quote'], '只有行情可用时就挂它一个');
    assert.equal(calls.quote.length, 1);
    assert.equal(calls.bing.length, 0);
    assert.match(lastPrompt(calls), /美元\/盎司/);
    assert.equal(answer, '金价是这样');
  } finally {
    restore();
  }
});

test('模型报了被关掉的行情工具名，也不能把它执行起来', async () => {
  const { calls, restore } = useFakeClient({
    market: { ...kMarketConfig, enabled: false },
    // 联网搜索保持可用，模型才有机会「报出」一个不在可用集合里的工具名
    webSearch: { enabled: true, strategy: 'tools' },
    replies: [wantsTool('search_quote', { names: ['金价'] }), plainAnswer('我不知道')],
  });
  try {
    const answer = await OpenAI.chat({
      createParams: { messages: userSays('帮我看看这个'), stream: false },
    });

    assert.equal(calls.quote.length, 0, '被关掉的工具执行次数必须为零');
    assert.equal(answer, '我不知道', '回落到普通回答');
  } finally {
    restore();
  }
});
