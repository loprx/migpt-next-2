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
     * 运行时读取的外部意图规则文件路径。
     *
     * 留空则用内置的 `intent.yaml`（编译进产物，随镜像走）。指向一个挂载进
     * 容器的 **YAML 文件**（`.yaml` / `.yml`）即可在部署后调整关键词与设施词表，
     * 不用重新构建镜像。
     *
     * 只认 YAML：指向 `.json` 时会报告格式不受支持并回落到内置词表，不读其内容。
     * 这是硬切换，没有「JSON 也能用」的兼容分支——两份配置各写一种格式，
     * 运维得记两套写法，比不支持更麻烦。
     */
    rulesFile: string;
    /**
     * 用户所在地区，比如「重庆」。
     *
     * 只对本地型问题（天气、限行、油价…）生效：搜索词前会补上这个地名，
     * 否则搜「今天天气」回来的是随机的某个城市。查询里已经写了地名就不重复补。
     *
     * 留空表示不做任何补充。地区名写宽一点（「重庆」而不是「渝北区」）命中率更高。
     */
    location: string;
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
    /**
     * 真正发起联网搜索前先播报的一句提示语。
     *
     * 只在确实要搜索时出现（规则命中或模型判定需要），不搜索不会播。
     * 留空则不播报任何提示。
     */
    notice: string;
  };
  /**
   * 高德地点搜索。
   *
   * 和 `webSearch` 完全独立：自己的开关、自己的 Key。关掉联网搜索不影响它，
   * 反过来也一样。默认关闭，并且必须配了服务端 Key 才可用。
   */
  amap: {
    enabled: boolean;
    /** 高德 Web 服务 Key（服务端注入，不进镜像、不进 ConfigMap） */
    apiKey: string;
    /**
     * 音箱所在坐标，高德坐标系（GCJ-02），`经度,纬度`。
     *
     * 只用于「附近」类查询的中心点；没配就让工具追问，绝不拿模型生成的坐标兜底。
     */
    deviceLocation: string;
    /** 地点搜索接口地址（text / around 共用域名） */
    endpoint: string;
    /** 地理编码接口地址，用于把「合肥南站」解析成坐标 */
    geocodeEndpoint: string;
    /**
     * 驾车路径规划接口地址（v5 `direction/driving`）。
     *
     * 和 `endpoint` 分开：地点搜索在 `/v5/place` 下，路径规划在 `/v5/direction` 下，
     * 拼字符串省不了事，改一个还会顺手改坏另一个。
     */
    directionEndpoint: string;
    /**
     * 公共交通路径规划接口地址（v5 `direction/transit/integrated`）。
     *
     * 它和驾车不是同一份响应结构：公交返回的是 `transits[].segments[]`
     * （地铁/公交/火车/步行分段），所以单独一项，便于单独替换。
     */
    transitEndpoint: string;
    /**
     * 逆地理编码接口地址（v3 `geocode/regeo`）。
     *
     * 公共交通必须带 `city1`/`city2`（只认城市编码，不认城市名），而音箱坐标
     * 本身没有城市编码——「去机场怎么坐车」这种没说起点的问法就靠它补上。
     */
    regeoEndpoint: string;
    /**
     * 天气查询接口地址（v3 `weather/weatherInfo`）。
     *
     * 和地点搜索共用同一套 Key 与开关：同属高德，没必要再开一个开关。
     * 天气接口**只认 adcode**（`340100` 这种），城市名和 citycode 都返回 INVALID_PARAMS。
     */
    weatherEndpoint: string;
    /** 单次请求超时（毫秒） */
    timeout: number;
    /** 最多播报几条结果 */
    maxResults: number;
    /** 周边查询半径（米） */
    radius: number;
    /** 真正查地图前先播的一句提示语，留空则不播 */
    notice: string;
    /**
     * 真正查天气前先播的一句提示语。
     *
     * **默认空串，不播**：实测天气接口约 1 秒，与地点查询同量级，而早晨连着问几天
     * 天气会反复听到同一句提示，比静默等待更烦。想播就配一行，比如「我查一下天气」。
     */
    weatherNotice: string;
  };
  /**
   * 实时行情。
   *
   * 和 `webSearch`、`amap` 完全独立：自己的开关、**不需要任何 Key**。
   * 行情有公开结构化接口，让通用搜索去「搜」价格只能搜回陈旧的网页摘要。
   *
   * 全部字段都不敏感，所以都能落进配置文件，不像 `amap.apiKey` 那样只能走环境变量。
   */
  market: {
    enabled: boolean;
    /** 行情接口地址，批量取价时在其后拼 `?list=<code1,code2>` */
    quoteEndpoint: string;
    /** 名称检索接口地址，用于把「茅台」这类口语名称解析成交易代码 */
    suggestEndpoint: string;
    /**
     * 请求必须携带的 Referer。
     *
     * 接口有防盗链：不带这个头直接返回 403（实测响应体 9 字节），
     * 不是空串也不报错。做成配置项是为了它改策略时不用等新镜像。
     */
    referer: string;
    /** 单次请求超时（毫秒）。行情实测 0.11-0.39 秒，比地点查询更短 */
    timeout: number;
  };
  /**
   * 米家设备问答：有哪些设备、开着吗、现在耗多少电。
   *
   * 和 `webSearch` / `amap` / `market` 都独立，但**默认开启**——它不需要任何
   * 外部凭据，只复用已有的米家登录态，所以没有「配了 Key 才可用」这一层。
   *
   * 为什么值得单列一个配置段：读数是数值事实，必须能整体关掉。关掉后设备类问法
   * 回到原有问答与搜索策略，不会出现「规则还命中着但能力已关」的半开状态。
   */
  homeDevice: {
    enabled: boolean;
    /** 清单播报上限：超过就说明还有几台没列出，不静默截断 */
    maxDevices: number;
    /** 单次设备读取超时（毫秒）。休眠设备直连会挂到超时，所以要短 */
    queryTimeout: number;
    /** 未知型号查规格库的超时（毫秒）。规格库是第三方站点，不能拖住问答 */
    specTimeout: number;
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
    // 默认开启：线上种子文件一直是 true，配置搬进设置库后要保证新装实例行为不变
    enabled: true,
    strategy: 'hybrid',
    provider: 'local',
    rulesFile: '',
    location: '',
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
    // 与 server 侧默认值逐字一致：线上种子文件里写的就是这句
    notice: '我搜索一下',
  },
  amap: {
    // 默认开启：与线上种子文件一致
    enabled: true,
    apiKey: '',
    deviceLocation: '',
    endpoint: 'https://restapi.amap.com/v5/place',
    geocodeEndpoint: 'https://restapi.amap.com/v3/geocode/geo',
    directionEndpoint: 'https://restapi.amap.com/v5/direction/driving',
    transitEndpoint: 'https://restapi.amap.com/v5/direction/transit/integrated',
    regeoEndpoint: 'https://restapi.amap.com/v3/geocode/regeo',
    weatherEndpoint: 'https://restapi.amap.com/v3/weather/weatherInfo',
    timeout: 8000,
    maxResults: 2,
    radius: 3000,
    notice: '我查一下地图，请稍等。',
    weatherNotice: '',
  },
  market: {
    // 默认开启：与线上种子文件一致；行情接口不需要任何 Key
    enabled: true,
    quoteEndpoint: 'https://hq.sinajs.cn/list',
    suggestEndpoint: 'https://suggest3.sinajs.cn/suggest/',
    // 接口有防盗链：不带这个头直接 403
    referer: 'https://finance.sina.com.cn',
    // 实测 0.11-0.39 秒；查不到比干等 8 秒好
    timeout: 5000,
  },
  homeDevice: {
    // 默认开启：不需要任何 Key，复用已有米家登录态
    enabled: true,
    maxDevices: 6,
    // 实测单属性往返 70~290ms；休眠设备直连会挂住，4 秒兜底
    queryTimeout: 4000,
    specTimeout: 8000,
  },
  extra: {
    clientOptions: {},
    createParams: {},
    requestOptions: {},
  },
};
