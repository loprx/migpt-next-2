import { randomUUID } from 'node:crypto';
import { OpenAI } from '@mi-gpt/openai';
import { StreamResponse } from '@mi-gpt/stream';
import { deepMerge } from '@mi-gpt/utils';
import { replaceVars, toUTC8Time } from '@mi-gpt/utils/string';
import { type ChatConfig, kDefaultChatConfig } from './config.js';

export interface IMessage {
  id: string;
  text: string;
  timestamp: number;
  sender: 'user' | 'assistant';
  /** Transport-specific context that is not sent to the language model. */
  metadata?: Record<string, unknown>;
}

export class _ChatBot {
  history: IMessage[] = [];

  config: ChatConfig = {};

  init(config?: ChatConfig) {
    this.config = deepMerge(kDefaultChatConfig, config);
    OpenAI.init(config?.openai);
    // 设备会话的取法单独注入：它不在 `openai` 配置段里，也不是配置项，
    // 而是运行时依赖（登录态在 ChatBot.init 之后才建立）。
    OpenAI.setMiDevice(config?.miDevice);
    StreamResponse.init(config?.stream);
  }

  dispose() {
    this.history = [];
    OpenAI.dispose();
  }

  async chat(
    msg: IMessage,
    options?: {
      /** 真正发起联网搜索前的回调，用于先播报一句提示语 */
      onSearchStart?: (query: string) => void | Promise<void>;
    },
  ) {
    const answer = await OpenAI.chat({
      requestId: msg.id,
      onSearchStart: options?.onSearchStart,
      createParams: {
        messages: this._getMessages(msg),
        stream: false,
      },
    });

    if (answer) {
      this._addMessage({
        id: randomUUID(),
        text: answer,
        timestamp: Date.now(),
        sender: 'assistant',
      });
    }

    return answer;
  }

  /**
   * 处理用户消息，返回流式响应
   */
  async chatWithStream(
    msg: IMessage,
    onError?: (error: Error) => Promise<void>,
    options?: {
      /** 真正发起联网搜索前的回调，用于先播报一句提示语 */
      onSearchStart?: (query: string) => void | Promise<void>;
    },
  ) {
    const stream = new StreamResponse();

    OpenAI.chat({
      requestId: msg.id,
      onSearchStart: options?.onSearchStart,
      createParams: {
        messages: this._getMessages(msg),
        stream: true,
      },
      onStream: (text) => {
        if (stream.status === 'canceled') {
          return OpenAI.cancel(msg.id);
        }
        stream.write(text);
      },
      onError: async (error) => {
        stream.cancel();
        await onError?.(error);
      },
    }).then((answer) => {
      if (answer) {
        // 工具直接答复（追问位置、查无结果、数据源不可用）**不经过 onStream**：
        // `OpenAI.chat` 拿到工具结论后直接 return 整段文本，一句都没写进流。
        // 这时必须先补写一次，否则 `result()` 恒为空串——`/ask` 会误报 502，
        // 音箱链路 `read()` 也念不出这句追问，用户听到的是沉默。
        //
        // 判据用 `status === 'idle'`：只有一次 `write()` 都没发生时它才停在 idle，
        // 正常流式回答此时已是 responding。据此区分，才不会把同一句话念两遍。
        if (stream.status === 'idle') {
          stream.write(answer);
        }
        stream.flush();
        this._addMessage({
          id: randomUUID(),
          text: answer,
          timestamp: Date.now(),
          sender: 'assistant',
        });
      } else {
        stream.cancel();
      }
    });

    return stream;
  }

  private _getMessages(msg: IMessage) {
    const { context } = this._addMessage(msg);

    const messages: any[] = this.history.map((m) => ({
      role: m.sender,
      content: m.text,
    }));

    if (this.config.prompt!.system) {
      messages.unshift({
        role: 'system',
        content: replaceVars(this.config.prompt!.system, context),
      });
    }

    return messages;
  }

  private _addMessage(msg: IMessage) {
    const context = {
      msg: msg.text,
      time: toUTC8Time(new Date(msg.timestamp)),
      ...this.config.context!.vars,
    };

    const message: IMessage = {
      ...msg,
      text: replaceVars(this.config.prompt![msg.sender]!, context),
    };

    const maxHistoryLength = Math.max(1, this.config.context!.historyMaxLength!);

    if (this.history.length === maxHistoryLength) {
      this.history.shift();
    }

    if (this.history.length < maxHistoryLength) {
      this.history.push(message);
    }

    return { message, context };
  }
}

export const ChatBot = new _ChatBot();
