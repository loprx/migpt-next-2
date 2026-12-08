/**
 * 音箱通道的生命周期。
 *
 * # 为什么单独一个模块
 *
 * 「启动/重启通道」原来写在 `main()` 的尾部：缺配置就 `return`，之后再没有任何入口。
 * 现在它有两个触发点（进程启动、页面点按钮），而且要在同一进程内完成「停旧循环 →
 * 换凭据登录 → 起新循环」。把这段状态机放进 `index.ts` 等于让它只能靠起真进程来测，
 * 所以这里做成纯依赖注入的模块：测试注入假的 `start/stop`，直接断言状态迁移。
 *
 * # 五种状态
 *
 * `unconfigured`（缺配置，不给启动）→ `idle`（配置齐但没启动）→ `starting`
 * → `ready`；任何一步失败落 `failed`，原因保留到下一次尝试。
 * 合并成「未就绪」一种会让用户无从判断该去补配置、还是该点启动、还是该看错误。
 *
 * # 为什么 start 不能 await 到底
 *
 * 引擎的 `start()` 是消息轮询循环：只有 `stop()` 之后它才返回。所以这里发出启动后
 * 立刻返回，由 `onReady` 在登录完成时把状态切到 `ready`。反过来，重启时必须**等**
 * 那一个 Promise 结束，否则新旧两条循环会同时拉消息，同一条话被答两遍。
 */

/** 通道状态；顺序即正常路径 */
export type ChannelState = 'unconfigured' | 'idle' | 'starting' | 'ready' | 'failed';

export interface ChannelStatus {
  state: ChannelState;
  /** 缺配置时列出缺哪几项（只有名字） */
  missing?: string[];
  /** 最近一次启动失败的原因；成功后清空 */
  error?: string;
  /** 就绪时刻（毫秒）；未就绪时没有 */
  startedAt?: number;
}

/** 启动条件不满足：`missing` 非空，调用方据此给 409 而不是 500 */
export class ChannelNotConfigured extends Error {
  readonly missing: string[];

  constructor(missing: string[]) {
    super(`配置不完整，缺少：${missing.join('、')}`);
    this.name = 'ChannelNotConfigured';
    this.missing = missing;
  }
}

export interface ChannelLogger {
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

export interface ChannelDeps {
  /** 此刻还缺哪些配置项（只有名字）；由配置快照现算，不能缓存 */
  missing(): string[];
  /**
   * 用当前配置组装引擎参数。
   *
   * 允许抛错：配置看起来齐了但组装失败（模型名为空等）是真实存在的一种失败，
   * 它应当落进 `failed` 并带着原因，而不是让整个进程崩掉。
   */
  createConfig(): unknown;
  /**
   * 启动引擎。返回的 Promise **在引擎停止前不会 resolve**；`onReady` 在登录
   * 完成、开始轮询之前被调用一次。
   */
  start(config: unknown, options: { onReady: () => void }): Promise<void>;
  /** 请求停止；返回后轮询可能还要一个心跳才真正退出 */
  stop(): Promise<void>;
  /** 清掉上一次的登录态（账号或设备变了，旧的 MiNA/MiOT 不能复用） */
  resetLogin?(): void;
  /** 等轮询循环真正退出；不传则只 await `stop()` */
  waitForStop?(): Promise<void>;
  now?(): number;
  log: ChannelLogger;
}

/**
 * 等待旧循环退出的上限。
 *
 * 轮询间隔最小 500 ms，正常情况一个心跳内就会退出；超过几秒还没停，说明循环卡在
 * 一次外部请求里。这时宁可继续重启（旧循环会在它那次请求结束后自行退出），也不能
 * 让页面一直转圈。
 */
const kStopTimeoutMs = 8000;

function withTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

export interface Channel {
  /** 此刻的状态（每次现算 `missing`，配置热加载后立刻反映） */
  status(): ChannelStatus;
  /**
   * 若条件满足且尚未启动，则启动。返回启动后（或当前）的状态。
   * 已在启动中或已就绪时不重复启动。
   */
  start(): Promise<ChannelStatus>;
  /** 停止旧循环后按当前配置重新启动；未就绪时等价于 `start()` */
  restart(): Promise<ChannelStatus>;
  /** 进程退出时用：停止但不重建 */
  shutdown(): Promise<void>;
}

export function createChannel(deps: ChannelDeps): Channel {
  const now = deps.now ?? Date.now;

  let ready = false;
  let starting = false;
  let error: string | undefined;
  let startedAt: number | undefined;

  /**
   * 当前这一轮 `start()` 的 Promise。
   *
   * 它只在引擎停止后 resolve，所以重启时 `await run` 就是「等旧循环真的退出」
   * 的信号。`undefined` 表示从未启动过。
   */
  let run: Promise<void> | undefined;

  const status = (): ChannelStatus => {
    if (starting) return { state: 'starting' };
    if (ready) return { state: 'ready', startedAt };
    const missing = deps.missing();
    if (missing.length > 0) return { state: 'unconfigured', missing };
    if (error) return { state: 'failed', error };
    return { state: 'idle' };
  };

  const spawn = (): ChannelStatus => {
    const missing = deps.missing();
    if (missing.length > 0) throw new ChannelNotConfigured(missing);

    starting = true;
    error = undefined;
    startedAt = undefined;

    try {
      deps.resetLogin?.();
      const config = deps.createConfig();
      run = deps
        .start(config, {
          onReady: () => {
            // 登录完成：这是「能用」的真实时刻。`start()` 本身不会返回，
            // 等它等于永远等不到。
            ready = true;
            starting = false;
            startedAt = now();
            deps.log.info('音箱通道已就绪');
          },
        })
        .catch((cause) => {
          const message = (cause as Error)?.message ?? String(cause);
          error = message;
          deps.log.error('音箱通道启动失败', { error: message });
        })
        .finally(() => {
          // 循环退出：无论是因为 stop() 还是自己结束，都不再是「就绪」
          ready = false;
          starting = false;
          run = undefined;
        });
    } catch (cause) {
      starting = false;
      error = (cause as Error)?.message ?? String(cause);
      deps.log.error('音箱通道组装失败', { error });
      return { state: 'failed', error };
    }

    return { state: 'starting' };
  };

  const start = async (): Promise<ChannelStatus> => {
    // 在途期间重复点击不再起第二条轮询：返回当前状态让页面显示「启动中」
    if (starting) return { state: 'starting' };
    if (ready) return { state: 'ready', startedAt };
    return spawn();
  };

  const restart = async (): Promise<ChannelStatus> => {
    if (starting) return { state: 'starting' };

    if (ready || run) {
      const previous = run;
      deps.log.info('正在停止旧的音箱通道');
      await deps.stop();
      // 等循环真的退出：只调 stop() 时它最多还要跑一个心跳，此时立刻起新循环
      // 会出现两条轮询同时拉消息。
      await withTimeout(deps.waitForStop?.() ?? previous ?? Promise.resolve(), kStopTimeoutMs);
      ready = false;
      startedAt = undefined;
    }

    return spawn();
  };

  const shutdown = async () => {
    if (!run && !ready) return;
    await deps.stop();
    await withTimeout(run ?? Promise.resolve(), kStopTimeoutMs);
    ready = false;
  };

  return { status, start, restart, shutdown };
}
