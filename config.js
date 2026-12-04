import { detectDeviceQuery } from '@mi-gpt/openai';

function isXiaoAIAnswerFailure(text) {
  return /(?:我(?:还|暂时|暂不|也)?(?:不知道|不知道咋说|不太清楚|不支持|不会|回答不上)|不太清楚|无法(?:回答|理解|获取|处理)|没法回答|回答不了|没听懂|不明白.{0,8}(?:说|意思)|换个问题|我还在学习|(?:你|我).{0,4}(?:问住|难住)了|被难住了(?:诶|呢|呀|哦)?|暂不支持(?:该|此)?功能|不知道咋说|还.{0,4}(?:支持.{0,6}功能|学习)|不如换.{0,6}(?:方式|问题|说)|超出.{0,6}(?:能力|范围)|(?:没有|无法)找到.{0,8}(?:答案|结果|内容)|(?:暂时|还)回答不)/i.test(
    text,
  );
}

/**
 * @type {import('@mi-gpt/next').MiGPTConfig}
 */
export default {
  debug: false, // 是否开启调试模式
  speaker: {
    /**
     * 小爱音箱在米家中设置的名称
     *
     * 如果提示找不到设备，请打开调试模式获取设备真实的 name、miotDID 或 mac 地址填入
     */
    did: '小爱音箱Play',
    /**
     * 小米 ID（一串数字）
     *
     * 注意：不是手机号或邮箱，请在小米账号「个人信息」-「小米 ID」查看
     */
    userId: 'xiaomizhanghaoidxxxx',
    /**
     * 小米账号登录密码
     *
     * 如果提示登录失败，请使用 passToken 登录
     */
    password: 'xiaomizhanghaomimaxxxx',
    /**
     * （可选）小米账号 passToken
     *
     * 获取教程：https://github.com/idootop/migpt-next/issues/4
     */
    passToken: 'xiaomizhanghaopasstokenxxxx',
  },
  openai: {
    enableProxy: true,
    /**
     * 你的大模型服务提供商的接口地址
     *
     * 支持兼容 OpenAI 接口的大模型服务，比如：DeepSeek V3 等
     *
     * 注意：一般以 /v1 结尾，不包含 /chat/completions 部分
     * - ✅ https://api.openai.com/v1
     * - ❌ https://api.openai.com/v1/（最后多了一个 /
     * - ❌ https://api.openai.com/v1/chat/completions（不需要加 /chat/completions）
     */
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3', //这里是火山引擎 baseURL示例
    /**
     * API 密钥
     */
    apiKey: 'apikeyxxxxxxxxxxxxxxxxxxx',
    /**
     * 模型名称，注意这里填的是火山引擎的模型接入点，ep 开头
     */
    model: 'ep-202608xxxxxxxxx',
    /**
     * 按需联网：由模型判断当前问题是否需要搜索最新信息。
     */
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
    },
    /**
     * 高德地点搜索：和联网搜索**完全独立**的开关。
     *
     * 开了它能回答「附近最近的药店在哪」「合肥有哪些科技馆」这类问题。
     * Key 不写在这里（这个文件会随镜像发布），走环境变量 AMAP_API_KEY。
     */
    amap: {
      enabled: false,
      /**
       * 音箱所在坐标，高德坐标系（GCJ-02），格式是 `经度,纬度`。
       *
       * 只用于「附近」类查询：不配的话，用户问「附近的药店」会被反问位置，
       * 而不会拿模型编的坐标去查。可从高德地图「坐标拾取器」取值。
       */
      // deviceLocation: '117.227239,31.820586',
      timeout: 8000,
      maxResults: 2,
      radius: 3000,
      /**
       * 查天气前的提示语，默认不播。
       *
       * 天气接口约 1 秒返回，和查地图同量级；早晨连着问几天天气会反复听到同一句，
       * 比静默等待更烦。想播就写一句，例如：'我查一下天气'。
       * 天气与地点、路线共用这里的开关和 AMAP_API_KEY，共用一个高德 Key。
       */
      // weatherNotice: '我查一下天气',
    },
    /**
     * 实时行情：又一个**完全独立**的开关，而且**不需要任何 Key**。
     *
     * 开了它能回答「现在金价多少」「茅台股价多少」「美元汇率多少」，覆盖 A 股与沪深指数、
     * 美股、港股、外盘期货与现货、内盘商品期货、贵金属延期（T+D）以及人民币汇率。
     * 回答会带计价单位与成交时间（「截至 23:07」），不会把延时行情说成此刻实时成交。
     *
     * 默认关闭：升级上来的部署行为完全不变，要用再打开。
     * 想整体关掉（比如接口不可用了），把 enabled 设成 false 即可，不影响其他工具。
     */
    market: {
      enabled: false,
      /**
       * 接口地址。默认值是新浪的公开行情接口，一般不用改。
       * quoteEndpoint 批量取价（一次最多 8 个代码），suggestEndpoint 把「茅台」这类
       * 口语名称解析成交易代码。
       */
      // quoteEndpoint: 'https://hq.sinajs.cn/list',
      // suggestEndpoint: 'https://suggest3.sinajs.cn/suggest/',
      /**
       * 请求必须携带的 Referer：接口有防盗链，不带这个头直接返回 403。
       * 做成配置项是为了对方改策略时改配置就能救，不用等新镜像。
       */
      // referer: 'https://finance.sina.com.cn',
      /** 单次请求超时（毫秒）。行情实测 0.11-0.39 秒，查不到比干等 8 秒好 */
      timeout: 5000,
    },
    /**
     * 米家设备问答：又一个**完全独立**的开关，并且**不需要任何 Key**——
     * 它复用已经登录的米家账号（`speaker.userId/password/passToken`）。
     *
     * 开了它能回答「我有哪些设备」「插座现在功耗多少」「空调开着吗」：
     * 清单、实时功率/电压/电流/开关状态都来自米家接口的本次读取，不经模型改写。
     * 读不到时说读不到（离线、超时、型号不支持测电），不会给一个编出来的数字。
     *
     * 默认开启。想关掉（比如换了米家账号、暂时不想让它查设备），把 enabled 设成
     * false，或者用环境变量 `HOME_DEVICE_ENABLED=false`——设备类问法就回到
     * 原来的问答与联网搜索策略，不再发任何米家请求。
     *
     * 注意：设成 false 之后，设备类问法会**照常保留小爱的原生回答**
     * （见下方 onMessage 的强制接管分支）。
     */
    homeDevice: {
      enabled: true,
      /**
       * 清单播报上限：设备更多时播报前几台，并说明还有几台没列出。
       * 不静默截断，否则你会以为家里就这几台。
       */
      maxDevices: 6,
      /**
       * 单次读取超时（毫秒）。功率这类读数直连设备取最新值，休眠设备会挂到超时，
       * 所以要短：4 秒没回就当这次没读到，建议稍后再问。
       */
      queryTimeout: 4000,
      /**
       * 未知型号查规格库的超时（毫秒）。规格库是第三方站点，不能拖住问答；
       * 常见插座型号内置映射，查表零网络请求。
       */
      specTimeout: 8000,
    },
    /**
     * 扩展配置
     */
    extra: {
      /**
       * 请求超时时间（毫秒），默认 30 秒
       */
      requestOptions: {
        timeout: 60000,
      },
    },
  },
  prompt: {
    /**
     * 系统提示词，如需关闭可设置为：''（空字符串）
     *
     * {time} 会替换成消息发生时刻的东八区时间（含年/月/日/星期/时/分），
     * 例如「2026年12月02日星期三 21:03」。模型训练数据里没有「今天」，
     * 不给时间就问不准「今天星期几」。自定义提示词时想保留时间，把 {time} 自己写进去。
     */
    system:
      '你是一个智能助手，请用简洁的语言回答用户的问题，每次回答控制在150字以内。当前的日期、星期与时间是：{time}。',
  },
  context: {
    /**
     * 每次对话携带的最大历史消息数（如需关闭可设置为：0）
     */
    historyMaxLength: 10,
  },
  /**
   * 工作记忆：把最近若干轮对话落盘，进程重启后仍能接住上一句。
   *
   * 和上面的 `speaker.did` 是配套的：作用的「作用域」就是音箱本身，换一台音箱
   * 不会接着上一台的上下文。
   *
   * 默认开启，且不改变任何对外行为——它只是让重启后的第一句不再失去指代对象
   * （窗口长度、静默失效语义都保持原样）。要回到引入记忆层之前的行为，
   * 环境变量 `MEMORY_ENABLED=0` 一行即可，无需回滚镜像。
   *
   * 也可以用环境变量覆盖（优先级高于这里）：`MEMORY_DIR`、`MEMORY_TTL_SECONDS`、
   * `MEMORY_MAX_TURNS`、`MEMORY_EPISODE_*`。
   */
  memory: {
    enabled: true,
    /**
     * 落盘根目录。默认 `/data/memory`：容器里只有 `/data` 是可写的持久卷，
     * 镜像层是只读的，写到别处重启就没了。
     */
    dir: '/data/memory',
    /**
     * 静默时长（秒）：超过它的历史在恢复时丢弃，默认 600。
     *
     * 这不是「记忆能存多久」的配置，而是「隔多久之后不再串场」——与既有语义一致，
     * 避免隔几天再用时模型把旧话题当成仍在进行中。
     */
    ttlSeconds: 600,
    /**
     * 恢复的历史条数上限，为 0 表示跟随 `context.historyMaxLength`（推荐）。
     *
     * 两个口径必须一致：喂给模型的历史比窗口上限更多，追加会静默失效。
     */
    maxTurns: 0,
    /**
     * 情节检索：隔天问「上次说的那家店」时，把更早的相关对话召回进提示词。
     *
     * 与上面的 `ttlSeconds` 是**两套保留期**，这一点必须分清：工作记忆只看最近
     * 600 秒（启动时还会把更早的行裁掉），情节则按天保留，是「隔天还能想起来」
     * 的唯一来源。所以别把 `ttlSeconds` 调大来代替这里。
     *
     * 检索全程在本地 SQLite 里完成，不发任何外部请求；运行时缺少 `node:sqlite`
     * 时这一层自动不启用，对话不受影响。
     */
    episode: {
      enabled: true,
      /** 保留天数：超过的条目不再参与召回，默认 7 */
      days: 7,
      /** 总条数上限，超出淘汰最旧的，默认 2000 */
      maxEntries: 2000,
      /** 注入提示词的字符预算，默认 400 */
      budgetChars: 400,
    },
  },
  /**
   * 工具结果的短期缓存。
   *
   * 同一句话问两遍时（「茅台多少钱」→ 再问一遍）第二次不再等接口，重启后也仍
   * 有效（落盘在 `memory.dir` 下）。只缓存成功结果：数据源不可用、查无结果一律
   * 不写，否则一次抖动会让错误答案留满整个有效期。
   *
   * 各工具自己的有效期按内容变化速度定：行情 60 秒、天气 600 秒、地点与路线
   * 1800 秒。缓存不可用时工具照常真实请求，回答不受影响。
   *
   * 环境变量：`TOOL_CACHE_ENABLED=0` 可关闭。
   */
  toolCache: {
    enabled: true,
  },
  /**
   * 流式响应配置
   */
  stream: {
    /**
     * 边生成边播报：模型吐出一个短句就播一句，不必等整段写完。
     *
     * 默认 true。关掉后完全回到「等整段生成完再一次性播报」，行为与旧版本一致，
     * 常用于排查「听起来像抢话」这类问题（`STREAM_PLAYBACK=false` 效果相同）。
     *
     * 流式请求报错、或一个分片都没收到时，会自动改用非流式补全并整段播报，
     * 不会出现沉默。
     */
    playback: true,
    /**
     * 单次响应的最大长度（控制分句大小）
     * 小爱音箱 L05B 对 TTS 文本长度有限制，建议不超过 100
     */
    maxReplyLength: 100,
    /**
     * 单个分片的最短长度：不足的「好的。」这类碎句并入下一段一起播。
     * 首句不受此限——首句等待时间到了就把已有的先播出去，否则首字延迟会变长。
     */
    minReplyLength: 8,
    /**
     * 每段等它真正播完的上限（毫秒），默认 30000。
     *
     * 设备播放状态查不到时按字数估算时长兜底；到点就播下一句，
     * 绝不永久停在某一句上。调太小会让长句没念完就开始下一句。
     */
    playbackTimeoutMs: 30000,
  },
  /**
   * 只回答以下关键词开头的消息：
   *
   * - 请问地球为什么是圆的？
   * - 你知道世界上跑的最快的动物是什么吗？
   */
  callAIKeywords: [''],
  /**
   * 自定义消息回复
   */
  async onMessage(engine, msg) {
    if (!engine.config.callAIKeywords?.some((keyword) => msg.text.startsWith(keyword))) {
      return;
    }

    const xiaoAIAnswer =
      typeof msg.metadata?.xiaoAIAnswer === 'string' ? msg.metadata.xiaoAIAnswer.trim() : '';
    /**
     * 设备读数类问法必须**绕过**「保留小爱原生回答」这条分支。
     *
     * 小爱对「现在功耗多少」这类问法常给一句它自己编的兜底话术（措辞不一定是
     * 失败话术），保留它就等于设备工具永远轮不到执行，用户听到的是随口一个数字。
     * 所以先判设备意图：命中就照常往下走模型。
     *
     * 关掉 `openai.homeDevice` 时（默认开启）不做接管，设备问法回到原来的策略——
     * 工具已经不可用，硬接管只会让小爱原本能答的话也被丢掉。
     */
    const homeDeviceOn = engine.config?.openai?.homeDevice?.enabled ?? true;
    const deviceQuery = homeDeviceOn && !!detectDeviceQuery(msg.text);
    if (deviceQuery) {
      console.log(`🔈 设备相关问法，跳过小爱原生回答${xiaoAIAnswer ? `：${xiaoAIAnswer}` : ''}`);
    } else if (xiaoAIAnswer && !isXiaoAIAnswerFailure(xiaoAIAnswer)) {
      console.log(`🔈 保留小爱原生回答：${xiaoAIAnswer}`);
      return { handled: true };
    }
    if (!deviceQuery && xiaoAIAnswer) {
      console.log(`🤖 小爱无法回答，切换外接 LLM：${xiaoAIAnswer}`);
    }

    // L05B 的 MiNA TTS 无法稳定抢占小爱原生回复，改用 MIoT 的“播放文本”动作。
    const stopped = await engine.speaker.abortXiaoAI();
    if (!stopped) {
      console.warn('⚠️ 未能确认已停止小爱原生播报，继续切换外接 LLM');
    }
    await engine.MiOT.doAction(5, 3, '正在思考中');

    const { text } = await engine.askAI(msg, { stream: false });
    if (text) {
      console.log(`🔊 ${text}`);
      await engine.MiOT.doAction(5, 3, text);
    }

    // 阻止引擎再走默认的 MiNA TTS 链路。
    return { handled: true };
  },
};
