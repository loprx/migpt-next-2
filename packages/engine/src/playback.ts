import type { StreamResponse } from '@mi-gpt/stream';
import { sleep } from '@mi-gpt/utils';

/**
 * 把一个 `StreamResponse` 逐句播出去。
 *
 * 抽成一处的原因（design 决策 4）：这段循环原本只存在于引擎的默认播报里，
 * 而 server 的 `onMessage` 又自己写了一遍。两条播报路径各写一套「串行 + 打断 +
 * 超时」，行为迟早不一致——这是本次改动最容易出问题的地方。
 *
 * 这里只负责「怎么把一段流念完」，不管「先播正在思考中」「搜索提示」这些
 * 调用方自己的编排；那些留在各自的 `onMessage` 里。
 */
export interface StreamPlaybackOptions {
  stream: StreamResponse;
  /** 把一段文本念出来；念完才 resolve 由实现方保证（`blocking`） */
  play: (text: string) => Promise<unknown>;
  /**
   * 是否应当立即停止：用户说了新的话、或引擎已经停了。
   *
   * 每播一段之前都问一次，命中就取消流、丢弃剩余分片。
   */
  shouldStop?: () => boolean;
  /** 每段开始播报时回调，用于日志（便于事后核对分句是否符合预期） */
  onChunk?: (text: string, index: number) => void;
  /** 流还没出下一句时的轮询间隔 */
  pollIntervalMs?: number;
  /** 取消时的额外动作，例如停掉设备侧当前播放 */
  onCancel?: () => Promise<unknown> | unknown;
}

export interface StreamPlaybackResult {
  /** `played`：把流念完了；`canceled`：中途被打断；`empty`：一条都没念 */
  status: 'played' | 'canceled' | 'empty';
  /** 实际播出去的段落，按顺序 */
  chunks: string[];
}

export async function playStream(options: StreamPlaybackOptions): Promise<StreamPlaybackResult> {
  const { stream, play, shouldStop, onChunk, onCancel } = options;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 100);
  const chunks: string[] = [];

  const cancel = async () => {
    // 三件事一起做（design 决策 7）：标记流已取消、丢弃未播分片、
    // 停掉设备侧当前播放。少做任何一件都会出现「已经取消但还在念」
    // 或「队列里还剩两句，取消后又冒出来」。
    stream.cancel();
    await onCancel?.();
  };

  while (true) {
    if (shouldStop?.()) {
      await cancel();
      return { status: 'canceled', chunks };
    }

    const { next, noMore } = stream.read();

    if (next) {
      // 读到一段再问一次：从读出来到发出去之间用户可能已经开口了
      if (shouldStop?.()) {
        await cancel();
        return { status: 'canceled', chunks };
      }
      onChunk?.(next, chunks.length);
      chunks.push(next);
      await play(next);
      continue;
    }

    if (noMore) {
      break;
    }

    // 没拿到下一句但生成还没结束：等一小会儿再看，避免空转占满 CPU。
    await sleep(pollIntervalMs);
  }

  return { status: chunks.length > 0 ? 'played' : 'empty', chunks };
}
