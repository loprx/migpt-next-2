import { ChatBot, type IMessage } from '@mi-gpt/chat';
import type { AskAIOptions, IReply } from '@mi-gpt/engine/base';
import { type EngineConfig, MiGPTEngine } from '@mi-gpt/engine/index';
import { OpenAI } from '@mi-gpt/openai';
import { deepMerge, sleep } from '@mi-gpt/utils';
import { createLogger } from '@mi-gpt/utils/log';
import type { DeepPartial, Prettify } from '@mi-gpt/utils/typing';
import { MiMessage } from './message.js';
import { MiService, type MiServiceConfig } from './service.js';
import { MiSpeaker } from './speaker.js';

const log = createLogger('next');

export { extractNativeAnswer } from './native-answer.js';
export type { NativeAnswer } from './native-answer.js';
/**
 * 米家服务单例（MiNA / MiOT）。
 *
 * 导出它是为了让上层能在**不重启轮询**的前提下取到已登录的 MiOT 会话：
 * 登录发生在 `start()` 里、晚于 `ChatBot.init()`，所以设备类工具只能按需
 * 现取，不能把实例存进配置。
 */
export { MiService } from './service.js';
export type { MiServiceConfig } from './service.js';

export type MiGPTConfig = Prettify<
  EngineConfig<MiJiaEngine> &
    DeepPartial<{
      debug: boolean;
      speaker: MiServiceConfig & {
        /**
         * 消息轮询间隔（毫秒）
         *
         * 默认 1000（最低 1 秒）
         */
        heartbeat?: number;
      };
    }>
>;

const kDefaultMiGPTConfig: MiGPTConfig = {
  debug: false,
  speaker: {
    heartbeat: 500,
  },
};

class MiJiaEngine extends MiGPTEngine {
  config: MiGPTConfig = kDefaultMiGPTConfig;

  speaker = MiSpeaker;

  get MiNA() {
    return MiService.MiNA!;
  }

  get MiOT() {
    return MiService.MiOT!;
  }

  // 轮询消息
  #processing = false;
  async #processMessage(msg: IMessage) {
    if (this.#processing) {
      // 绝不能静默丢弃：用户在音箱上说的这句话必须留下痕迹，否则日志里会
      // 出现「说了话却什么都查不到」的空档，只能靠猜。
      log.warn('上一条消息仍在处理，本条暂不处理', {
        text: msg.text,
        id: msg.id,
      });
      return;
    }
    this.#processing = true;
    try {
      await this.onMessage(msg);
      log.info('消息处理完成', { text: msg.text, id: msg.id });
    } catch (error) {
      // 单条消息处理失败绝不能让轮询停下来：停下来的表现正是「之后不管说什么
      // 都没有日志」，比报错本身难查得多。记下来，继续下一条。
      log.error('消息处理失败，继续轮询', { text: msg.text, id: msg.id, err: error });
    } finally {
      this.#processing = false;
    }
  }

  /**
   * 启动并进入消息轮询。
   *
   * `start()` **不会返回**（直到 `stop()` 把状态改掉），所以「已经能用了」这件事
   * 必须由 `onReady` 告诉调用方——登录成功、轮询即将开始的那一刻。没有它，调用方
   * 只能猜时间，或者误以为 `start().then(...)` 会在就绪时触发（它不会）。
   *
   * 重启时调用方应先 `stop()`、等上一次 `start()` 的 Promise 结束、清掉
   * `MiService` 的登录态，再调一次本方法——否则会同时有两条轮询在拉消息。
   */
  async start(config: MiGPTConfig, options: { onReady?: () => void } = {}) {
    await super.start(deepMerge(kDefaultMiGPTConfig, config));

    /**
     * 登录失败**抛出去**，不在这里退出进程。
     *
     * 调用方是 `channel.spawn()`，它把这个异常记成 `failed` 与失败原因；页面据此
     * 显示「启动失败 + 原因」并给出「重试启动」。以前这里会 `process.exit`，
     * 结果是「账号填错一次，整个服务连同控制台一起没了」，连改回凭据的入口都没有。
     *
     * 失败时把状态退回 `stopped`：`super.start()` 已经置成 `running`，但并没有
     * 轮询线程在跑，留着会给后续判断一个假信号。
     */
    try {
      await MiService.init(this.config as any);
    } catch (cause) {
      this.status = 'stopped';
      throw cause;
    }

    log.info('服务已启动');
    options.onReady?.();

    // 轮询间隔最小 1 秒
    const heartbeat = Math.max(500, this.config.speaker!.heartbeat!);

    // 轮询消息
    while (this.status === 'running') {
      let msg: IMessage | undefined;
      try {
        msg = await MiMessage.fetchNextMessage();
      } catch (error) {
        // 拉取失败（网络抖动、token 过期等）同样继续轮询：一旦让异常冲出这个
        // while，轮询线程就结束了，之后用户说什么都不会再有任何日志。
        log.error('拉取消息失败，继续轮询', { err: error });
      }
      if (msg) {
        // 先记「抓到了什么」，早于任何处理判断：这样无论后面走原生回答、
        // 外挂模型还是被跳过，日志里都能对上用户到底说了哪句话。
        log.info('轮询到新消息', {
          text: msg.text,
          id: msg.id,
          nativeAnswer: typeof msg.metadata?.xiaoAIAnswer === 'string' ? 'yes' : 'no',
        });
        await this.#processMessage(msg);
      }
      await sleep(heartbeat);
    }

    log.warn('消息轮询已停止', { status: this.status });
  }

  /**
   * 运行期替换配置，**不重启消息轮询**。
   *
   * `start()` 里是一个死循环，再调一次就会多出一条轮询线程——同一条消息被
   * 处理两次、音箱说两遍。所以热加载只能走这里：换成新的配置对象，重建
   * 模型客户端与流式参数，轮询线程继续跑。
   *
   * 能热更新的都是「装配参数」（提示词、地区、搜索/高德/行情开关、超时、
   * 单句长度、上下文条数）；小米账号与端口仍要重启才生效。
   *
   * 模型凭据（`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `EXA_API_KEY`）现在也能在
   * 运行期变——设置页写的。但**光把新配置送进 `ChatBot.init` 没用**：
   * `OpenAI.init` 里是 `this._client ??= new OpenAIClient({...})`，客户端一旦存在，
   * 新 `apiKey` 就被完全忽略。所以调用方必须在凭据真的变了时传
   * `credentialsChanged: true`，这里先把客户端扔掉，`init` 才会按新值重建。
   *
   * 为什么由调用方判断「真的变了」而不是每次都重建：重建会丢掉连接池与
   * keep-alive，而启动后大部分热加载改的是提示词、开关这类东西，没必要切断
   * 已建立的连接。
   */
  applyConfig(config: MiGPTConfig, options: { credentialsChanged?: boolean } = {}) {
    this.config = deepMerge(kDefaultMiGPTConfig, config);
    /**
     * 只重置客户端，**不碰 `ChatBot.history` 与记忆端口**。
     *
     * 不能改用 `ChatBot.dispose()`：它会执行 `this.history = []` 并清掉记忆端口，
     * 于是每次换 Key 都丢一次当前对话上下文——用户会发现自己刚说过的指代突然
     * 接不上了。`resetClient()` 只做 `_client = undefined` 这一件事。
     */
    if (options.credentialsChanged) OpenAI.resetClient();
    // ChatBot.init 会重新应用 prompt/context/stream 与 openai 各段配置；
    // 客户端若刚被重置，这里会按新的 baseURL / apiKey 重建
    ChatBot.init(this.config as any);
  }

  async askAI(msg: IMessage, options?: AskAIOptions): Promise<IReply> {
    // 默认走流式：音箱要的是「第一个短句尽快出声」。等整段生成完再播，
    // 等于把模型的全部生成时间都摊在前面，实测多等 1~2 秒。
    // 显式 `stream: false` 仍返回整段文本——`/ask` 这类要一段纯文本的
    // HTTP 接口靠它，那里没有「边生成边播」的消费方。
    if (options?.stream === false) {
      const text = await ChatBot.chat(msg, { onSearchStart: options?.onSearchStart });
      return { text };
    }

    const stream = await ChatBot.chatWithStream(
      msg,
      async (error) => {
        log.error('流式回答失败', { err: error });
      },
      { onSearchStart: options?.onSearchStart },
    );
    return { stream };
  }
}

export const MiGPT = new MiJiaEngine();
