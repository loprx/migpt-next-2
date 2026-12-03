import { sleep } from '@mi-gpt/utils';

/**
 * 等到设备把一句话念完。
 *
 * 动机：`MiNA.play` 发的是 `mibrain` 的 `text_to_speech`，它只等**指令回执**
 * （`res.code === 0`），不等播放结束。所以「一段发完再发下一段」不能靠返回值，
 * 必须自己判断。直接连发会互相打断——听起来像抢话，比整段播报更差。
 *
 * 判断靠两条腿走路（见 design 决策 2）：
 *
 * 1. **按文本长度估一个保底时长**（中文约每秒 4~5 字）。这是状态不可观测时的兜底，
 *    保证最坏情况也只是「等得略久」，不会连发；
 * 2. **期间轮询 `player_get_play_status`**：一旦观察到 `playing`，就等它离开
 *    `playing` 再返回。这是状态可观测时的精确路径。
 *
 * 两条腿都受同一个上限约束：到点就返回，绝不永久停在某一句上。设备端 TTS 是否
 * 反映在 `mediaplayer` 状态里目前不确定（L05B 待实测），所以第 2 步允许自然失效。
 */

export interface PlaybackStatusLike {
  status?: string;
}

export type PlaybackWaitReason =
  /** 观察到 playing 且已离开 playing：最理想，说明真的播完了 */
  | 'left-playing'
  /** 始终没观察到 playing，按估算时长等够了就返回 */
  | 'estimate-elapsed'
  /** 撞到总上限：状态一直说仍在播，或查询一直失败 */
  | 'timeout';

export interface WaitForPlaybackEndOptions {
  /** 刚发出去的那段文本，用来估算朗读时长 */
  text?: string;
  /** 查询当前播放状态；抛错按「不可观测」处理 */
  getStatus: () => Promise<PlaybackStatusLike | undefined>;
  /** 每字估算毫秒数，默认 220（约每秒 4.5 字） */
  msPerChar?: number;
  /** 估算时长的下限，避免「好。」这种极短句等不到状态 */
  minEstimateMs?: number;
  /** 轮询间隔 */
  pollIntervalMs?: number;
  /** 总等待上限；小于估算时长时以估算时长为准 */
  maxWaitMs?: number;
}

export interface PlaybackWaitResult {
  reason: PlaybackWaitReason;
  waitedMs: number;
  estimatedMs: number;
  /** 是否真的观察到过 playing——排查「设备状态能不能反映 TTS」就看这个 */
  observedPlaying: boolean;
  /** 状态查询失败次数，非零说明设备侧状态不可用 */
  statusErrors: number;
}

export const kDefaultMsPerChar = 220;
export const kDefaultMinEstimateMs = 300;
export const kDefaultPollIntervalMs = 200;
export const kDefaultMaxWaitMs = 30_000;

/** 按文本长度估算朗读时长（毫秒） */
export function estimatePlaybackMs(
  text = '',
  msPerChar = kDefaultMsPerChar,
  minEstimateMs = kDefaultMinEstimateMs,
) {
  // 空白不发音，不参与估算
  const length = text.replace(/\s+/g, '').length;
  return Math.max(minEstimateMs, Math.round(length * msPerChar));
}

export async function waitForPlaybackEnd(
  options: WaitForPlaybackEndOptions,
): Promise<PlaybackWaitResult> {
  const {
    text = '',
    getStatus,
    msPerChar = kDefaultMsPerChar,
    minEstimateMs = kDefaultMinEstimateMs,
    pollIntervalMs = kDefaultPollIntervalMs,
  } = options;

  const estimatedMs = estimatePlaybackMs(text, msPerChar, minEstimateMs);
  // 上限不能小于估算：长句本来就该等更久，砍到估算以下等于硬切
  const maxWaitMs = Math.max(estimatedMs, options.maxWaitMs ?? kDefaultMaxWaitMs);
  const interval = Math.max(1, pollIntervalMs);

  const startedAt = Date.now();
  let observedPlaying = false;
  let statusErrors = 0;

  const build = (reason: PlaybackWaitReason): PlaybackWaitResult => ({
    reason,
    waitedMs: Date.now() - startedAt,
    estimatedMs,
    observedPlaying,
    statusErrors,
  });

  while (true) {
    const elapsed = Date.now() - startedAt;

    if (elapsed >= maxWaitMs) {
      return build('timeout');
    }

    let playing = false;
    try {
      const status = await getStatus();
      statusErrors = 0;
      playing = status?.status === 'playing';
    } catch {
      // 查询失败就是「不可观测」，交给估算时长兜底，不当成错误往上抛：
      // 播报链路绝不能因为查不到状态就中断。
      statusErrors += 1;
    }

    if (playing) {
      observedPlaying = true;
    }

    // 见过 playing 又离开了：真的播完了
    if (observedPlaying && !playing) {
      return build('left-playing');
    }

    // 从没见过 playing：按估算等够就走，别为了一句短话把状态查询打到上限
    if (!observedPlaying && Date.now() - startedAt >= estimatedMs) {
      return build('estimate-elapsed');
    }

    const remaining = maxWaitMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      return build('timeout');
    }
    await sleep(Math.min(interval, remaining));
  }
}
