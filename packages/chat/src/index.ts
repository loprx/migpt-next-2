import { randomUUID } from 'node:crypto';
import { OpenAI } from '@mi-gpt/openai';
import { StreamResponse } from '@mi-gpt/stream';
import { deepMerge } from '@mi-gpt/utils';
import { replaceVars, toUTC8Time } from '@mi-gpt/utils/string';
import { type ChatConfig, kDefaultChatConfig } from './config.js';
import type { IMemoryPort, MemoryFlags } from './memory.js';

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

  /**
   * 注入的工作记忆端口；未注入时为 undefined，行为与引入记忆层之前完全一致。
   *
   * 每次 `init()` 都重新取一次（`config.memory` 是函数而不是实例），因为
   * 配置热加载会再调一次 `init()`，而记忆目录/开关可能跟着变了。
   */
  private _memory?: IMemoryPort;

  init(config?: ChatConfig) {
    this.config = deepMerge(kDefaultChatConfig, config);
    OpenAI.init(config?.openai);
    // 设备会话的取法单独注入：它不在 `openai` 配置段里，也不是配置项，
    // 而是运行时依赖（登录态在 ChatBot.init 之后才建立）。
    OpenAI.setMiDevice(config?.miDevice);
    // 工具结果缓存：未注入等于「不缓存」，工具照常每次真实请求。
    OpenAI.setToolCache(config?.toolCache ?? undefined);
    // 调用记录：未注入等于「不记录」，工具行为完全不受影响。
    OpenAI.setRecordToolCall(config?.recordToolCall ?? undefined);
    StreamResponse.init(config?.stream);
    this._memory = config?.memory?.();
    this._restoreHistory();
  }

  dispose() {
    // 只清内存、不清盘：重启后要能接住上一句，所以这里只把排队的写入刷掉。
    try {
      this._memory?.flush?.();
    } catch {
      // 落盘失败不能影响退出流程
    }
    this.history = [];
    this._memory = undefined;
    OpenAI.dispose();
  }

  /**
   * 从记忆端口恢复上一次进程的工作记忆。
   *
   * 条数必须裁到 `historyMaxLength` 以内：`_addMessage` 的截断是
   * 「长度等于上限才 shift」，喂进去比上限更多的历史会让后续追加**静默失效**
   * （`history.length > max` 时既不 shift 也不 push）。
   */
  private _restoreHistory() {
    if (!this._memory) return;
    try {
      const records = this._memory.load();
      if (!records?.length) return;
      const max = Math.max(1, this.config.context!.historyMaxLength!);
      this.history = records.slice(-max).map((record) => ({
        id: record.id,
        text: record.text,
        timestamp: record.timestamp,
        sender: record.sender,
      }));
    } catch {
      // 记忆恢复失败等价于「没有记忆」，绝不能把启动搞挂
      this.history = [];
    }
  }

  async chat(
    msg: IMessage,
    options?: {
      /** 真正发起联网搜索前的回调，用于先播报一句提示语 */
      onSearchStart?: (query: string) => void | Promise<void>;
    },
  ) {
    // 收窄回 `string`：`OpenAI.chat` 内部已把供应商错误转成空串返回，这里若声明
    // 成 `string | null | undefined`，会把 `IReply.text` 的类型一并放宽，
    // 让 `@mi-gpt/engine` 的 DTS 构建失败。
    let answer = '';
    try {
      answer = await OpenAI.chat({
        requestId: msg.id,
        onSearchStart: options?.onSearchStart,
        createParams: {
          messages: this._getMessages(msg),
          stream: false,
        },
      });
    } catch (error) {
      // 抛错也要留一条标记：否则「用户问了、模型挂了」在磁盘上完全看不见
      this._markFailed(msg);
      throw error;
    }

    if (answer) {
      this._addMessage({
        id: randomUUID(),
        text: answer,
        timestamp: Date.now(),
        sender: 'assistant',
      });
    } else {
      this._markFailed(msg);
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
    /**
     * 供应商是否报了错。
     *
     * 单独记一个标记，因为 `onError` 里也会 `cancel()`：事后只看 `stream.status`
     * 分不清「模型挂了」和「用户打断」，而这两件事在磁盘上该留不同的痕迹。
     */
    let streamError: unknown;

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
        streamError = error;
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
        // 被打断时仍然记这条回答（模型确实答出了这段话），但要标 `truncated`：
        // 用户只听到了一部分，后续蒸馏和人看日志时得能分清「答完了」和「念到一半」。
        // 判据取写入 history **之前**的状态——`cancel()` 之后才写，状态就已经变了。
        this._addMessage(
          {
            id: randomUUID(),
            text: answer,
            timestamp: Date.now(),
            sender: 'assistant',
          },
          stream.status === 'canceled' ? { truncated: true } : undefined,
        );
      } else {
        // 语音链路（永远走流式）是最需要留痕的一条：`onError` 时引擎会播一句兜底
        // 话术，而那句话既不是模型答的、也确实播给了用户。不记标记，磁盘上就只剩
        // 「用户问了一句」——看起来像模型选择了沉默。
        //
        // 三种「没有回答」分开标：报错与空答复算 failed，用户打断算 truncated。
        const interrupted = !streamError && stream.status === 'canceled';
        stream.cancel();
        this._markFailed(msg, interrupted ? { truncated: true } : { failed: true });
      }
    });

    return stream;
  }

  private _getMessages(msg: IMessage) {
    /**
     * 先召回往事、再把本轮写进历史。
     *
     * 顺序不能反：`_addMessage()` 会调 `port.append()`，而实现（`turns.ts` +
     * `retrieval.ts`）会顺手把这句话索引进情节库。先写后召回，就等于拿用户
     * 刚说的这句话去搜它自己——bm25 必然命中，于是每一轮都会把「用户刚才说
     * 的话」当成往事再注入一遍，白白占掉预算还干扰模型。
     */
    const memoryFragment = this._recallFragment(msg.text);
    const { context } = this._addMessage(msg);

    const messages: any[] = this.history.map((m) => ({
      role: m.sender,
      content: m.text,
    }));

    const systemPrompt = this.config.prompt!.system;
    if (systemPrompt || memoryFragment) {
      messages.unshift({
        role: 'system',
        // 没有往事时这里必须与引入记忆层之前**逐字相同**：提示词的任何变化都会
        // 改变模型的回答风格，那不是本变更想动的东西。
        content: [systemPrompt ? replaceVars(systemPrompt, context) : '', memoryFragment]
          .filter(Boolean)
          .join('\n\n'),
      });
    }

    return messages;
  }

  /**
   * 取本轮提问的往事片段。
   *
   * 端口是可选的（`fragment?`），实现也是可选的（情节检索可能因运行时缺
   * `node:sqlite` 而不启用）：三种「没有」都返回空串，调用方无需分支。
   * 抛错同样退化成空串——记忆是增强项，检索失败不该让这一轮问答失败。
   */
  private _recallFragment(query: string) {
    if (!this._memory?.fragment) return '';
    try {
      return this._memory.fragment(query) ?? '';
    } catch {
      return '';
    }
  }

  private _addMessage(msg: IMessage, flags?: MemoryFlags) {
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
      // 落盘的是**渲染后**的这条消息，与 `history` 里的一模一样：
      // 恢复时不再过一遍模板，这样重启前后的上下文逐字相同（含 `{time}` 前缀）。
      // 用户原话完整保留在 `text` 里，只是前面带了模板生成的时间/角色前缀。
      this._remember(message, flags);
    }

    return { message, context };
  }

  /**
   * 把一条消息交给记忆端口。
   *
   * 端口是注入的运行时依赖，实现自己保证「不抛错、不阻塞」；这里再兜一层
   * try/catch，因为记忆是增强项——它坏了也不该让一轮问答失败。
   */
  private _remember(message: IMessage, flags?: MemoryFlags) {
    if (!this._memory) return;
    try {
      this._memory.append(
        {
          id: message.id,
          text: message.text,
          timestamp: message.timestamp,
          sender: message.sender,
        },
        flags,
      );
    } catch {
      // 忽略：记忆写入失败不影响本轮
    }
  }

  /**
   * 记录一轮「用户问了但没答上」。
   *
   * 只落盘标记，不进 `history`：兜底话术一旦被当成 assistant 的真实回答喂回模型，
   * 下一轮就会沿着那句错话往下编。
   */
  private _markFailed(msg: IMessage, flags: MemoryFlags = { failed: true }) {
    if (!this._memory) return;
    try {
      this._memory.appendPending(
        {
          id: msg.id,
          text: msg.text,
          timestamp: msg.timestamp,
          sender: 'user',
        },
        flags,
      );
    } catch {
      // 忽略
    }
  }
}

export const ChatBot = new _ChatBot();
