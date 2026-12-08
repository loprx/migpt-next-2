import { ChatBot, type IMessage } from '@mi-gpt/chat';
import type { ChatConfig } from '@mi-gpt/chat/config';
import { OpenAI } from '@mi-gpt/openai';
import { deepMerge, sleep } from '@mi-gpt/utils';
import { createLogger } from '@mi-gpt/utils/log';
import { jsonEncode } from '@mi-gpt/utils/parse';
import { type AskAIOptions, BaseEngine, type IReply } from './base.js';

// @ts-ignore
import { version } from '../package.json';

const log = createLogger('engine');

const kBannerASCII = `

/ $$      /$$ /$$   /$$$$$$  /$$$$$$$ /$$$$$$$$$
| $$$    /$$$|__/ /$$__  $$| $$__  $$|__  $$__/
| $$$$  /$$$$ /$$| $$  \\__/| $$  \\ $$   | $$   
| $$ $$/$$ $$| $$| $$ /$$$$| $$$$$$$/   | $$   
| $$  $$$| $$| $$| $$|_  $$| $$____/    | $$   
| $$\\  $ | $$| $$| $$  \\ $$| $$         | $$   
| $$ \\/  | $$| $$|  $$$$$$/| $$         | $$   
|__/     |__/|__/ \\______/ |__/         |__/                         
                                                                                                                 
    MiGPT-Next v0.0.0  by: https://del.wang

`.replace('0.0.0', version);

/** 容器日志里用的单行版 banner：一行一条，日志面板能检索 */
const kBannerLine = `MiGPT-Next v${version}  by: https://del.wang`;

export type EngineConfig<E extends BaseEngine> = ChatConfig & {
  debug?: boolean;
  /**
   * 唤醒词
   *
   * 当消息以唤醒词开头时，会调用 AI 来响应用户消息
   *
   * 比如：请，你
   */
  callAIKeywords?: string[];
  /**
   * 自定义消息处理钩子
   */
  onMessage?: (engine: E, msg: IMessage) => Promise<IReply | undefined>;
};

const kDefaultConfig: EngineConfig<BaseEngine> = {
  debug: false,
  callAIKeywords: ['请', '你'],
};

export abstract class MiGPTEngine extends BaseEngine {
  config: EngineConfig<this> = {};

  async start(config?: EngineConfig<this>) {
    // 本地终端（TTY）保留 ASCII 艺术字；容器里只打一行版本信息，
    // 否则一条日志被拆成十几行，按时间排序会错乱、也 grep 不到
    log.info(process.stdout.isTTY ? kBannerASCII : kBannerLine);

    this.status = 'running';
    this.config = deepMerge(kDefaultConfig, config as any);

    if (this.config.debug) {
      // 密钥由 logger 统一打码（apiKey/password/passToken 等），这里可以直接转储
      log.debug('配置参数', { config: jsonEncode(config) });
    }

    ChatBot.init(config);
  }

  async stop(): Promise<void> {
    this.status = 'stopped';
    ChatBot.dispose();
  }

  lastMsg?: IMessage;
  async onMessage(msg: IMessage) {
    log.info('收到消息', { text: msg.text });

    OpenAI.cancel(this.lastMsg?.id);

    this.lastMsg = msg;

    let reply = await this.config.onMessage?.(this, msg);

    if (reply?.handled) {
      return;
    }

    if (reply && !reply.default) {
      await this._response(msg, reply);
      return;
    }

    if (this.config.callAIKeywords?.some((k) => msg.text.startsWith(k))) {
      // 打断原来的小爱回复
      await this.speaker.abortXiaoAI();

      // 先播放思考提示，防止小爱超时说"不知道"
      await this.speaker.play({ text: '正在思考中' });
      // 等待 500ms 让 TTS 开始播放
      await sleep(500);

      // 真正要联网搜索时先播一句提示，避免长时间静默让人以为卡住了
      const notice = this.config.openai?.webSearch?.notice;

      // 调用 AI 回答问题
      reply = await this.askAI(
        msg,
        notice
          ? {
              onSearchStart: async () => {
                await this.speaker.play({ text: notice });
              },
            }
          : undefined,
      );

      // 播放回复
      await this._response(msg, reply);
    }
  }

  async askAI(msg: IMessage, options?: AskAIOptions): Promise<IReply> {
    if (options?.stream === false) {
      const text = await ChatBot.chat(msg, { onSearchStart: options?.onSearchStart });
      return { text };
    }
    const stream = await ChatBot.chatWithStream(
      msg,
      async () => {
        await this._response(msg, { text: '出错了，请稍后再试吧！' });
      },
      { onSearchStart: options?.onSearchStart },
    );
    return { stream };
  }

  private async _response(ctx: IMessage, reply?: IReply) {
    const { text, url, stream } = reply ?? {};

    if (!text && !stream && !url) {
      return;
    }

    if (this._hasNewMsg(ctx) || this.status !== 'running') {
      stream?.cancel();
      return;
    }

    if (url || text) {
      log.info('音箱播报', { content: url || text });
      return this.speaker.play({ url, text, blocking: true });
    }

    while (true) {
      const { next, noMore } = stream!.read();
      if (!next && noMore) {
        break;
      }
      if (next) {
        if (this._hasNewMsg(ctx) || this.status !== 'running') {
          stream!.cancel();
          return;
        }
        log.info('音箱播报', { content: next });
        await this.speaker.play({ text: next, blocking: true });
      }
      await sleep(100);
    }
  }

  private _hasNewMsg(ctx: IMessage) {
    return (this.lastMsg?.timestamp ?? 0) > ctx.timestamp;
  }
}
