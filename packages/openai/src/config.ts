import type { DeepPartial, Prettify } from '@mi-gpt/utils/typing';
import type { ClientOptions } from 'openai';
import type { RequestOptions } from 'openai/core';
import type { ChatCompletionCreateParamsBase } from 'openai/resources/chat/completions';

export type OpenAIConfig = DeepPartial<{
  /**
   * 是否启用代理
   *
   * 默认：false
   */
  enableProxy: boolean;
  /**
   * 你的大模型服务提供商的接口地址
   *
   * 支持兼容 OpenAI 接口的大模型服务，比如：DeepSeek V3 等
   *
   * 注意：一般以 /v1 结尾，不包含 /chat/completions 部分
   * - ✅ https://api.openai.com/v1
   * - ❌ https://api.openai.com/v1/（最后多了一个 /）
   * - ❌ https://api.openai.com/v1/chat/completions（不需要加 /chat/completions）
   */
  baseURL: string;
  /**
   * 密钥
   *
   * 示例：sk-1234567890
   */
  apiKey: string;
  /**
   * 模型
   *
   * 默认：gpt-4o-mini
   */
  model: string;
  /**
   * 火山方舟 Responses API 内置联网搜索。
   *
   * 开启后由模型自动判断当前问题是否需要搜索。
   */
  webSearch: {
    enabled: boolean;
    /**
     * 谁来决定「要不要搜」：
     * - `rule`：只认关键词规则，命中就搜（最确定，0ms 决策，但换个说法就漏）。
     * - `tools`：只交给模型，同轮挂 `web_search` 工具由它自己决定（能懂换说法，但可能误判）。
     * - `hybrid`：规则命中就强制搜；没命中再交给模型兜底（推荐）。
     * - `auto`：每次都搜，不做判断。
     */
    strategy: 'auto' | 'hybrid' | 'rule' | 'tools';
    /**
     * 联网方式：
     * - `exa`：调 Exa 搜索 API（需 EXA_API_KEY），自带正文抽取，最稳。
     * - `local`：本地抓取搜索结果页，把摘要注入提示词。任何兼容 chat 的模型都能用。
     * - `responses`：交给服务商的 Responses API + `web_search` 工具（需服务商支持）。
     */
    provider: 'exa' | 'local' | 'responses';
    /**
     * 运行时读取的外部规则文件（JSON）路径。
     *
     * 留空则用内置的 `web-search-rules.json`。指向一个挂载进容器的 JSON 即可
     * 在部署后调整关键词，不用重新构建镜像。
     */
    rulesFile: string;
    /** `provider: exa` 时的搜索参数。 */
    exa: {
      apiKey: string;
      endpoint: string;
      limit: number;
      timeout: number;
      maxSnippetLength: number;
    };
    /** `provider: local` 时的搜索参数。 */
    localSearch: {
      endpoint: string;
      limit: number;
      timeout: number;
      maxSnippetLength: number;
      userAgent: string;
    };
    /** Responses 或搜索失败时，普通模型回答前的提示。 */
    fallbackNotice: string;
  };
  /**
   * 扩展配置
   */
  extra: {
    clientOptions: Prettify<ClientOptions>;
    createParams: Prettify<ChatCompletionCreateParamsBase>;
    requestOptions: Prettify<RequestOptions>;
  };
}>;

export const kDefaultOpenAIConfig: OpenAIConfig = {
  enableProxy: false,
  baseURL: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: 'sk-1234567890',
  webSearch: {
    enabled: false,
    strategy: 'hybrid',
    provider: 'local',
    rulesFile: '',
    exa: {
      apiKey: '',
      endpoint: 'https://api.exa.ai/search',
      limit: 4,
      timeout: 10000,
      maxSnippetLength: 600,
    },
    localSearch: {
      endpoint: 'https://cn.bing.com/search',
      limit: 5,
      timeout: 8000,
      maxSnippetLength: 300,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    },
    fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
  },
  extra: {
    clientOptions: {},
    createParams: {},
    requestOptions: {},
  },
};
