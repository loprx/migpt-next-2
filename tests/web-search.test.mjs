import assert from 'node:assert/strict';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';

const { OpenAI } = OpenAIModule;

function useFakeClient({ response, chatAnswer = '普通模型回答', responseError } = {}) {
  const calls = { chat: [], responses: [] };

  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'responses',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
    },
    extra: {
      requestOptions: {},
    },
  };

  OpenAI._client = {
    responses: {
      async create(params) {
        calls.responses.push(params);
        if (responseError) throw responseError;
        return response;
      },
    },
    chat: {
      completions: {
        async create(params) {
          calls.chat.push(params);
          return { choices: [{ message: { content: chatAnswer } }] };
        },
      },
    },
  };

  return calls;
}

test('detects only questions that need fresh information', () => {
  const shouldUseWebSearch = OpenAIModule.shouldUseWebSearch;
  assert.equal(typeof shouldUseWebSearch, 'function');

  assert.equal(
    shouldUseWebSearch?.([{ role: 'user', content: '介绍一下 OpenAI 这家公司' }]),
    false,
  );
  assert.equal(
    shouldUseWebSearch?.([{ role: 'user', content: 'OpenAI 最近发布了什么模型' }]),
    true,
  );
  assert.equal(
    shouldUseWebSearch?.([{ role: 'user', content: '联网查一下 OpenAI' }]),
    true,
  );
  assert.equal(
    shouldUseWebSearch?.([{ role: 'user', content: 'OpenAI 的 CEO 是谁' }]),
    true,
  );
});

test('does not search for local actions that merely contain time words', () => {
  const shouldUseWebSearch = OpenAIModule.shouldUseWebSearch;

  // 「明天 / 现在」等时效词容易把本地操作误判成需要联网：
  // 定闹钟、问几点这类问题的答案来自本机，联网只会搜到「如何设置闹钟」的教程。
  const localOnly = [
    '定一个明天早上六点钟的闹钟',
    '明天早上六点叫我起床',
    '帮我定个今晚十点的提醒',
    '取消明天早上的闹钟',
    '设个三分钟计时器',
    '现在几点了',
    '今天几号',
    '把音量调到50',
    '暂停播放',
  ];
  for (const content of localOnly) {
    assert.equal(shouldUseWebSearch?.([{ role: 'user', content }]), false, content);
  }

  // 真正需要外部信息的仍要联网，排除规则不能误伤
  const needsSearch = [
    '今天有什么新闻',
    '明天天气怎么样',
    '现在茅台股价多少',
    '明天限行吗',
    '联网查一下茅台股价',
  ];
  for (const content of needsSearch) {
    assert.equal(shouldUseWebSearch?.([{ role: 'user', content }]), true, content);
  }
});

test('parses sources and removes URLs from text spoken by the speaker', () => {
  const parse = OpenAIModule.parseWebSearchResponse;
  assert.equal(typeof parse, 'function');

  const parsed = parse?.({
    output_text:
      '今天 AI 圈有重要更新，可查看[新闻来源](https://news.example/a)，详情 https://news.example/b',
    output: [
      { type: 'web_search_call', id: 'search-1' },
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text: '今天 AI 圈有重要更新。',
            annotations: [
              {
                type: 'url_citation',
                title: '新闻来源',
                url: 'https://news.example/a',
              },
            ],
          },
        ],
      },
    ],
  });

  assert.deepEqual(parsed, {
    text: '今天 AI 圈有重要更新，可查看新闻来源，详情',
    searched: true,
    sources: [{ title: '新闻来源', url: 'https://news.example/a' }],
  });
});

test('lets Responses API decide whether web search is needed', async () => {
  const messages = [{ role: 'user', content: 'AI 圈有什么新闻' }];
  const calls = useFakeClient({
    response: {
      output_text: '这是联网后的回答',
      output: [{ type: 'web_search_call', id: 'search-1' }],
    },
  });

  const answer = await OpenAI.chat({
    requestId: 'request-1',
    createParams: { messages, stream: false },
  });

  assert.equal(answer, '这是联网后的回答');
  assert.equal(calls.chat.length, 0);
  assert.deepEqual(calls.responses[0]?.input, messages);
  assert.deepEqual(calls.responses[0]?.tools, [{ type: 'web_search' }]);
  assert.equal(calls.responses[0]?.tool_choice, 'auto');
});

test('routes stable knowledge directly to Chat Completions', async () => {
  const messages = [{ role: 'user', content: '介绍一下 OpenAI 这家公司' }];
  const calls = useFakeClient({
    response: {
      output_text: '不应该使用的联网回答',
      output: [{ type: 'web_search_call', id: 'search-1' }],
    },
    chatAnswer: '普通模型公司介绍',
  });

  const answer = await OpenAI.chat({
    requestId: 'request-stable',
    createParams: { messages, stream: false },
  });

  assert.equal(answer, '普通模型公司介绍');
  assert.equal(calls.responses.length, 0);
  assert.equal(calls.chat.length, 1);
});

test('falls back to Chat Completions with a stale-information warning', async () => {
  const calls = useFakeClient({
    responseError: new Error('web search unavailable'),
    chatAnswer: '基于模型已有知识的回答',
  });

  const answer = await OpenAI.chat({
    requestId: 'request-2',
    createParams: {
      messages: [{ role: 'user', content: '最新的 AI 新闻' }],
      stream: false,
    },
  });

  assert.equal(calls.responses.length, 1);
  assert.equal(calls.chat.length, 1);
  assert.equal(
    answer,
    '联网搜索暂时不可用，以下内容可能不是最新。基于模型已有知识的回答',
  );
});
