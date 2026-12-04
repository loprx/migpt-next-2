import { deepMerge, sleep } from '@mi-gpt/utils';
import { removeEmojis } from '@mi-gpt/utils/string';
import { type StreamResponseConfig, kDefaultStreamResponseConfig } from './config.js';

type ResponseStatus = 'idle' | 'responding' | 'finished' | 'canceled';

export class StreamResponse {
  /**
   * 将已有的文字回复转换成分句回复
   */
  static chunk(text: string, config?: StreamResponseConfig) {
    const stream = new StreamResponse(config);
    if (text.length > stream.config.maxReplyLength!) {
      stream.write(text);
      stream.flush();
      return stream;
    }
  }

  status: ResponseStatus = 'idle';
  config: StreamResponseConfig = {};

  private static _globalConfig: StreamResponseConfig = {};

  static init(config?: StreamResponseConfig) {
    StreamResponse._globalConfig = deepMerge(kDefaultStreamResponseConfig, config);
  }

  constructor(config?: StreamResponseConfig) {
    this.config = deepMerge(StreamResponse._globalConfig, config);
  }

  /**
   * 写入流式响应
   */
  write(_text: string) {
    if (this.status === 'idle') {
      this.status = 'responding';
    }
    if (this.status !== 'responding') {
      return;
    }
    // 先累积整段结果（保留原文，不做 emoji 清理）：`result()` / `flush()` /
    // `cancel()` 都靠它返回。以前这里只喂分句队列、`_result` 恒为空串——
    // 按句播报的消费方（音箱）走 `read()` 拿分片，所以没暴露；
    // 要「整段文本」的消费方（/ask）会拿到空，接口因此报「模型没有返回内容」。
    this._result += _text;
    // 移除不发音字符（emoji）
    const text = removeEmojis(_text);
    if (!text) {
      return;
    }
    this._batchSubmit(text);
  }

  /**
   * 写入一段**不参与分句**的文本（整段作为一个播放单元）。
   *
   * 给「工具直接答复」用（design 决策 5）：缺位置追问、查无结果、地图故障都是
   * 一句话，分句没有收益，反而会把「需要你告诉我」「一个位置」这种断句念出来。
   * 走 `write()` 的话，`。` 与 `；` 仍会被切开，所以单独开一条入口。
   */
  writeWhole(text: string) {
    if (this.status === 'idle') {
      this.status = 'responding';
    }
    if (this.status !== 'responding' || !text) {
      return;
    }
    this._result += text;
    this._chunks.push(text);
  }

  /**
   * 读取下一个句子分片
   */
  read(): { next?: string; noMore: boolean } {
    if (this._submitCount > 0) {
      // 在读取下一条分片前，提交当前收到的所有分片
      this._batchSubmitImmediately();
    }

    const next = this._chunks[this._nextIdx];
    if (next) {
      this._nextIdx++;
    }

    const noMore =
      this._nextIdx > this._chunks.length - 1 && ['finished', 'canceled'].includes(this.status);
    return { next, noMore };
  }

  /**
   * 结束流式响应，返回最终结果
   */
  flush() {
    if (this.status === 'canceled') {
      return null;
    }
    if (['idle', 'responding'].includes(this.status)) {
      this._batchSubmitImmediately();
      this._forceChunkText();
      this.status = 'finished';
    }
    return this._result;
  }

  /**
   * 获取最终结果
   *
   * 如果流式响应未结束，会一直等待直到结束
   */
  async result() {
    while (true) {
      if (this.status === 'finished') {
        return this._result;
      }
      if (this.status === 'canceled') {
        return null;
      }
      await sleep(10);
    }
  }

  /**
   * 取消流式响应
   *
   * 如果流式响应未结束，会直接返回最终结果
   */
  cancel() {
    if (['idle', 'responding'].includes(this.status)) {
      this.status = 'canceled';
    }
    return this._result;
  }

  private _chunks: string[] = [];
  private _isFirstSubmit = true;
  private _result = '';
  private _tempText = '';
  private _remainingText = '';

  private _nextIdx = 0;
  private _forceChunkText() {
    if (this._remainingText) {
      this._write('', { force: true });
    }
  }

  private _submitCount = 0;
  private _batchSubmitImmediately(options?: { allowShort?: boolean }) {
    if (this._tempText) {
      this._write(this._tempText, options);
      this._tempText = '';
      this._submitCount++;
    }
  }

  private _batchSubmit(text: string) {
    this._tempText += text;
    if (this._isFirstSubmit) {
      this._isFirstSubmit = false;
      setTimeout(() => {
        // 达到首次消息收集时长后，批量提交消息
        if (this._submitCount === 0) {
          // 首句不看最短长度：到点就把已有的播出去。
          // 否则「好的。」这种短开场白要等到下一句凑够长度才出声，
          // 首句延迟反而变长，与本次改动目的相反。
          this._batchSubmitImmediately({ allowShort: true });
        }
      }, this.config.firstReplyTimeout);
    } else if (this._submitCount === 0) {
      // 当首次消息积攒到一定长度后，也批量提交消息
      if (this._tempText.length > this.config.maxReplyLength!) {
        this._batchSubmitImmediately();
      }
    }
  }

  private _write(text: string, options?: { force?: boolean; allowShort?: boolean }) {
    this._remainingText += text;
    while (this._remainingText.length > 0) {
      const lastCutIndex: number = options?.force
        ? this.config.maxReplyLength!
        : this._findLastCutIndex(this._remainingText, options?.allowShort);
      if (lastCutIndex > 0) {
        const currentChunk = this._remainingText.substring(0, lastCutIndex);
        this._chunks.push(currentChunk);
        this._remainingText = this._remainingText.substring(lastCutIndex);
      } else {
        break;
      }
    }
  }

  /**
   * 找一个可以切分的位置，返回切点下标（不含）；返回 -1 表示「再等等」。
   *
   * 切点本身沿用原有规则：**上限内最后一个句读符号**，不改成「第一个够长的」——
   * 那会把一整段话切成许多短句、TTS 调用次数成倍增加，属于本次任务之外的行为变更。
   *
   * 本次只新增一条：切出来的那一段**不足 `minReplyLength` 就先不切**，
   * 等下一批文字接上再一起播，避免「好的。」这种碎句被单独念出来。
   *
   * - 够长（≥ 最短长度）→ 就在最后一个句读处切；
   * - 不够长但已到上限（超长无标点）→ 按上限硬切，不能无限等；
   * - 不够长也没到上限 → 返回 -1，等下一批。
   *
   * `allowShort` 只给首句用：首句到点就把已有的播出去，不参与「不够长就不切」。
   */
  private _findLastCutIndex(text: string, allowShort?: boolean): number {
    const maxReplyLength = this.config.maxReplyLength!;
    const minReplyLength = Math.max(1, this.config.minReplyLength ?? 1);
    const limit = Math.min(text.length, maxReplyLength);

    let lastCutIndex = -1;
    for (let i = 0; i < limit; i++) {
      if (this.config.sentenceEndings!.includes(text[i]!)) {
        lastCutIndex = i + 1;
      }
    }

    if (lastCutIndex > 0 && (allowShort || lastCutIndex >= minReplyLength)) {
      return lastCutIndex;
    }

    // 到上限还没攒够最短长度（超长无标点，或句读过短）：按上限硬切，避免一直等
    if (text.length >= maxReplyLength) return maxReplyLength;

    return -1;
  }
}
