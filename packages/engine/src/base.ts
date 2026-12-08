import type { ChatStream, IMessage } from '@mi-gpt/chat';

export interface IReply {
  /**
   * 文字回复
   */
  text?: string;
  /**
   * 音频链接
   */
  url?: string;
  /**
   * 流式响应
   *
   * 带 `done`：生成结束时 resolve 成成功/失败（不 reject），调用方据此决定
   * 要不要回退成整段播报（design 决策 6）。
   */
  stream?: ChatStream;
  /**
   * 已经处理过用户的消息了，不再走默认的处理逻辑
   */
  handled?: boolean;
  /**
   * 使用默认的消息处理逻辑
   */
  default?: boolean;
}

export interface AskAIOptions {
  stream?: boolean;
  /**
   * 真正发起联网搜索前的回调，用于先播报一句「我去搜一下」之类的提示语。
   *
   * 只在确实要搜索时触发：规则判定要搜、或模型判定要搜，都会先走这里；
   * 不搜索的请求不会触发，因此不会出现「说要搜却没搜」的尴尬。
   */
  onSearchStart?: (query: string) => void | Promise<void>;
}

export interface ISpeaker {
  /**
   * 中断原来小爱的运行
   */
  abortXiaoAI: () => Promise<boolean>;
  /**
   * 播放文字、音频链接
   */
  play: ({
    text,
    url,
  }: {
    text?: string;
    url?: string;
    bytes?: Uint8Array;
    /**
     * 超时时长（毫秒）
     *
     * 默认 10 分钟
     */
    timeout?: number;
    /**
     * 是否阻塞运行(仅对播放文字、音频链接有效)
     *
     * 如果是则等到音频播放完毕才会返回
     */
    blocking?: boolean;
  }) => Promise<boolean>;
}

export abstract class BaseEngine {
  status: 'running' | 'stopped' = 'stopped';

  abstract config: Record<string, any>;
  abstract speaker: ISpeaker;

  abstract start(config: this['config']): Promise<void>;
  abstract stop(): Promise<void>;

  abstract onMessage(msg: IMessage): Promise<void>;
  abstract askAI(msg: IMessage, options?: AskAIOptions): Promise<IReply>;
}
