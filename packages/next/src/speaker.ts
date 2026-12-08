import type { ISpeaker } from '@mi-gpt/engine/base';
import { waitForPlaybackEnd } from '@mi-gpt/miot/playback';
import { createLogger } from '@mi-gpt/utils/log';
import { MiService } from './service.js';

const log = createLogger('next');

class SpeakerManager implements ISpeaker {
  /**
   * 播放文字、音频链接
   *
   * `blocking: true` 时会等到**设备真的念完**再返回，而不只是等指令回执。
   * 这是串行播报的前提：`MiNA.play` 发完 `text_to_speech` 就返回，
   * 直接连发下一句会互相打断，听起来像抢话（比整段播报更差）。
   *
   * 只有文字走这个等待：`url` 播放有自己的一整套状态，本次不改它的行为。
   */
  async play({
    text,
    url,
    blocking,
    timeout,
  }: { text?: string; url?: string; blocking?: boolean; timeout?: number } = {}) {
    if (!MiService.MiNA) {
      return false;
    }
    if (url) {
      return MiService.MiNA.play({ url });
    }
    if (text) {
      const ok = await MiService.MiNA.play({ text });
      if (ok && blocking) {
        await this.waitForEnd(text, timeout);
      }
      return ok;
    }
    return false;
  }

  /**
   * 等当前这段念完。
   *
   * 设备状态查不到、或 TTS 不反映在 `mediaplayer` 状态里时，会自动退回
   * 「按字数估算时长」，所以这里不会中断播报；日志记下走的是哪条路，
   * 真机校准估算系数时以它为准。
   *
   * `maxWaitMs` 来自 `stream.playbackTimeoutMs`：部署者可以把「一句最多等多久」
   * 调小，代价是长句可能没念完就开始下一句（听起来会抢话），默认值 30 秒。
   */
  async waitForEnd(text: string, maxWaitMs?: number) {
    const mina = MiService.MiNA;
    if (!mina) {
      return;
    }
    const result = await waitForPlaybackEnd({
      text,
      // 上限小于按字数估出的时长时，`waitForPlaybackEnd` 会以估算为准——
      // 那是刻意的：砍到估算以下等于硬切长句。
      ...(maxWaitMs ? { maxWaitMs } : {}),
      getStatus: async () => (await mina.getStatus()) ?? undefined,
    });
    log.debug('串行播报等待结束', {
      reason: result.reason,
      waitedMs: result.waitedMs,
      estimatedMs: result.estimatedMs,
      observedPlaying: result.observedPlaying,
      statusErrors: result.statusErrors,
    });
  }

  /**
   * 中断原来小爱的运行
   */
  async abortXiaoAI() {
    if (!MiService.MiNA) {
      return false;
    }
    return MiService.MiNA.stop();
  }
}

export const MiSpeaker = new SpeakerManager();
