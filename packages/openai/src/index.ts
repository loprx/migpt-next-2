import { deepMerge } from '@mi-gpt/utils';
import type { Prettify } from '@mi-gpt/utils/typing';
import OpenAIClient from 'openai';
import type { RequestOptions } from 'openai/core';
import type { ChatCompletionCreateParamsBase } from 'openai/resources/chat/completions';
import { ProxyAgent } from 'proxy-agent';
import { type OpenAIConfig, kDefaultOpenAIConfig } from './config.js';
import {
  type SearchHit,
  injectSearchContext,
  latestUserText,
  searchExa,
  searchWeb,
} from './search.js';
import {
  kWebSearchTool,
  loadWebSearchRules,
  parseToolQuery,
  parseWebSearchResponse,
  setWebSearchRules,
  shouldUseWebSearch,
} from './web-search.js';

export {
  compileWebSearchRules,
  getWebSearchRules,
  kWebSearchTool,
  loadWebSearchRules,
  parseToolQuery,
  parseWebSearchResponse,
  sanitizeWebSearchText,
  setWebSearchRules,
  shouldUseWebSearch,
} from './web-search.js';
export type { WebSearchResult, WebSearchRules, WebSearchSource } from './web-search.js';
export {
  decodeHtmlEntities,
  formatSearchContext,
  injectSearchContext,
  latestUserText,
  parseBingHtml,
  parseExaResponse,
  searchExa,
  searchWeb,
  stripHtml,
} from './search.js';
export type { ExaSearchConfig, LocalSearchConfig, SearchHit } from './search.js';

class _OpenAI {
  private _client?: OpenAIClient;
  private _abortCallbacks: Record<string, VoidFunction> = {};

  config: OpenAIConfig = {};

  init(config?: OpenAIConfig) {
    this.config = deepMerge(kDefaultOpenAIConfig, config);
    this._initWebSearchRules();
    this._client ??= new OpenAIClient({
      baseURL: this.config.baseURL,
      apiKey: this.config.apiKey,
      httpAgent: this.config.enableProxy ? new ProxyAgent() : undefined,
      ...(this.config.extra?.clientOptions as any),
    });
  }

  /**
   * 应用联网搜索规则。
   *
   * 配了 `webSearch.rulesFile` 就从该 JSON 文件读，读不到（文件不在、不是合法
   * JSON）只告警并保留内置规则；没配就显式恢复内置规则，避免上一次的外部规则
   * 残留在内存里。这样部署后只改挂载的 JSON 再重启即可调整关键词。
   */
  private _initWebSearchRules() {
    const rulesFile = this.config.webSearch?.rulesFile;
    if (!rulesFile) {
      setWebSearchRules(undefined);
      return;
    }
    if (loadWebSearchRules(rulesFile)) {
      console.log(`🌐 已加载外部联网搜索规则：${rulesFile}`);
    } else {
      console.warn(`⚠️ 外部规则文件无法读取，继续使用内置规则：${rulesFile}`);
      setWebSearchRules(undefined);
    }
  }

  dispose() {
    this._client = null as any;
    this._abortCallbacks = {};
  }

  cancel(requestId?: string) {
    if (requestId && this._abortCallbacks[requestId]) {
      this._abortCallbacks[requestId]();
      delete this._abortCallbacks[requestId];
    }
  }

  async chat(options: {
    requestId?: string;
    onStream?: (text: string) => void;
    onError?: (error: Error) => Promise<void>;
    requestOptions?: Prettify<RequestOptions>;
    createParams: Prettify<Partial<ChatCompletionCreateParamsBase>>;
  }) {
    const { requestId, onStream, requestOptions, createParams, onError } = options;

    let signal: AbortSignal | undefined;
    if (requestId) {
      const controller = new AbortController();
      this._abortCallbacks[requestId] = () => controller.abort();
      signal = controller.signal;
    }

    const params = deepMerge(
      {
        model: this.config.model,
        ...(this.config.extra?.createParams as any),
      },
      createParams,
    );

    const mergedRequestOptions = deepMerge(
      {
        ...(this.config.extra?.requestOptions as any),
      },
      { ...requestOptions, signal },
    );

    let fallbackNotice = '';
    const webSearch = this.config.webSearch;
    const webSearchActive = !params.stream && !!webSearch?.enabled;
    const strategy = webSearch?.strategy ?? 'hybrid';
    const provider = webSearch?.provider ?? 'local';

    // 规则是确定性的：命中就一定搜。实测模型会把「今天天气怎么样」判成不用搜，
    // 所以凡是关键词白名单能覆盖的，不给模型否决的机会。
    // 例外是 `tools` 模式——那是「全交给模型」的语义，规则不参与。
    const ruleHit =
      webSearchActive &&
      (strategy === 'auto' ||
        (strategy !== 'tools' && shouldUseWebSearch(params.messages as any[])));
    // 规则没命中时才把决定权交给模型；`rule` 模式下不给模型这个机会。
    // `responses` 由服务商自己判断，不再叠一层工具探测（见 useResponses）。
    const modelDecides =
      webSearchActive &&
      !ruleHit &&
      provider !== 'responses' &&
      (strategy === 'tools' || strategy === 'hybrid');

    let requestParams: any = params;

    /** 按 provider 查一次；`responses` 由服务商自己搜，不走这里。 */
    const searchOnce = async (query: string): Promise<SearchHit[]> => {
      const text = query.trim();
      if (!text) return [];
      return provider === 'exa'
        ? await searchExa(text, webSearch?.exa)
        : await searchWeb(text, webSearch?.localSearch);
    };

    // `responses` 由服务商自己做判断和搜索，一次调用就够。
    // 只在规则命中、或显式要求模型主导（`tools`）时使用：`hybrid` 未命中时
    // 保持「稳定知识直接回答」的语义，不为了联网多付一次调用。
    const useResponses =
      webSearchActive && provider === 'responses' && (ruleHit || strategy === 'tools');

    if (useResponses) {
      try {
        const response = await this._client!.responses.create(
          {
            model: params.model!,
            input: params.messages as any,
            tools: [{ type: 'web_search' }],
            tool_choice: 'auto',
          } as any,
          mergedRequestOptions,
        );
        const result = parseWebSearchResponse(response);
        if (!result.text) {
          throw new Error('Responses API 未返回可播放的文字');
        }
        if (result.searched) {
          if (result.sources.length > 0) {
            console.log(
              '🌐 联网来源：',
              result.sources.map((source) => `${source.title}: ${source.url}`).join('\n'),
            );
          } else {
            console.log('🌐 已使用联网搜索');
          }
        }
        if (requestId) {
          delete this._abortCallbacks[requestId];
        }
        return result.text;
      } catch (error) {
        if (signal?.aborted) {
          if (requestId) {
            delete this._abortCallbacks[requestId];
          }
          return '';
        }
        const message = error instanceof Error ? error.message : String(error);
        console.error(`❌ 联网搜索异常，将使用普通模型回答：${message}`);
        fallbackNotice = webSearch?.fallbackNotice ?? '';
      }
    } else if (webSearchActive && provider !== 'responses' && ruleHit) {
      // 规则强制：先拿到资料，注入提示词再回答，任何 chat-only 模型都能联网。
      try {
        const hits = await searchOnce(latestUserText(params.messages as any[]));
        if (hits.length > 0) {
          console.log(
            `🌐 已注入 ${hits.length} 条联网搜索结果（${provider}，规则命中）：`,
            hits.map((hit) => hit.title).join(' | '),
          );
          requestParams = {
            ...params,
            messages: injectSearchContext(params.messages as any[], hits) as any,
          };
        } else {
          console.log('🌐 联网搜索没有返回结果，改用普通回答');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`❌ 联网搜索异常，将使用普通模型回答：${message}`);
        fallbackNotice = webSearch?.fallbackNotice ?? '';
      }
    } else if (modelDecides) {
      // 模型兜底：同轮挂工具由模型自己决定。实测不搜索的请求几乎不增加延迟
      // （平均 1011ms vs 997ms），只有确实要搜的才多跑一轮。
      try {
        const probe = await this._client!.chat.completions.create(
          { ...params, tools: [kWebSearchTool], tool_choice: 'auto' } as any,
          mergedRequestOptions,
        );
        const probeMessage = (probe as any)?.choices?.[0]?.message;
        const toolCalls: any[] = probeMessage?.tool_calls ?? [];

        if (toolCalls.length === 0) {
          // 模型判断不需要搜索，这一轮的回答就是最终结果，不再发起第二次调用。
          if (requestId) delete this._abortCallbacks[requestId];
          return probeMessage?.content ?? '';
        }

        const query = parseToolQuery(toolCalls[0]) || latestUserText(params.messages as any[]);
        const hits = await searchOnce(query);
        if (hits.length > 0) {
          console.log(
            `🌐 已注入 ${hits.length} 条联网搜索结果（${provider}，模型判定需要）：`,
            hits.map((hit) => hit.title).join(' | '),
          );
          requestParams = {
            ...params,
            messages: injectSearchContext(params.messages as any[], hits) as any,
          };
        } else {
          // 没搜到东西时，第一轮模型已经给过回答就直接用它，别再跑一次一模一样的调用。
          const fallbackText = String(probeMessage?.content ?? '').trim();
          if (fallbackText) {
            console.log('🌐 搜索没有返回结果，沿用模型第一轮回答');
            if (requestId) delete this._abortCallbacks[requestId];
            return fallbackText;
          }
          console.log('🌐 模型判定需要联网，但搜索没有返回结果，改用普通回答');
        }
      } catch (error) {
        if (signal?.aborted) {
          if (requestId) delete this._abortCallbacks[requestId];
          return '';
        }
        // 这一层只是「问模型要不要搜」。它失败说明不了联网不可用，
        // 所以不加「内容可能不是最新」的提示，安静回落到普通回答。
        const message = error instanceof Error ? error.message : String(error);
        console.error(`❌ 联网判定失败，直接使用普通回答：${message}`);
      }
    }

    const res = await this._client!.chat.completions.create(
      requestParams,
      mergedRequestOptions,
    ).catch(async (e) => {
      const message = e instanceof Error ? e.message : String(e);
      console.error(`❌ LLM 响应异常：${message}`);
      await onError?.(e);
      return null;
    });

    let result = '';

    if (params.stream) {
      for await (const chunk of (res ?? []) as any) {
        const text = chunk.choices[0]?.delta?.content || '';
        const aborted = requestId && !Object.keys(this._abortCallbacks).includes(requestId);
        if (aborted) {
          result = '';
          break;
        }
        if (text) {
          result += text;
          onStream?.(text);
        }
      }
    } else {
      result = res?.choices?.[0]?.message?.content ?? '';
      if (fallbackNotice && result) {
        result = `${fallbackNotice}${result}`;
      }
    }

    if (requestId) {
      delete this._abortCallbacks[requestId];
    }

    return result;
  }
}

export const OpenAI = new _OpenAI();
