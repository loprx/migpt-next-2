/**
 * 工具清单的所有权：读、校验、写、监听、重置。
 *
 * 形状照抄 `runtime.ts` 的 `ConfigStore`，因为两件事的难点完全相同，而两套写法
 * 一旦分叉，运维就得记两套语义（「配置改文件立即生效，工具要重启」这种事最难查）：
 *
 * - **坏文件永远不生效**。解析失败时保留上一份可用清单，只记下原因。否则一次
 *   手滑写坏 YAML 就会让所有工具从服务里消失——而这正是「服务还在跑但行为全变了」
 *   这类最难查的故障。
 * - **写临时文件再改名**。监听方看到的是「整份换掉」，不会读到写了一半的内容。
 * - **首次启动播种一次**。持久卷上那份是真相；重新部署不会把用户改过的版本盖回去。
 *
 * 与 `ConfigStore` 的两处刻意差异：
 *
 * 1. 校验用的是 `parseToolRegistry`（清单解析器），不是「YAML 能解析就算过」。
 *    保存成功等于真的能用——这是 design D2 的核心承诺。
 * 2. `TOOLS_FILE` 指向的文件按**只读来源**处理。它存在的意义是「挂一份现成的清单
 *    进来」（ConfigMap 的投影写不进去），不是「换个地方给我改」。
 */
import {
  type FSWatcher,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';

import {
  ToolRegistryError,
  applyToolRegistry,
  kRegistryYaml,
  parseToolRegistry,
} from '@mi-gpt/openai';

export type ToolsSource = 'env' | 'runtime' | 'seed';

/** 运行期清单在持久卷上的位置：与 `/data/app.yaml` 同一层，理由见 `runtime.ts` */
export const kRuntimeToolsFile = '/data/tools.yaml';

export interface ToolsStoreOptions {
  /** 运行期文件路径；默认 `/data/tools.yaml` */
  file?: string;
  /** 种子内容（构建期内置清单的原文）；默认取 `kRegistryYaml` */
  seedContent?: string;
  env?: NodeJS.ProcessEnv;
  log?: {
    info(msg: string, ctx?: object): void;
    warn(msg: string, ctx?: object): void;
    error(msg: string, ctx?: object): void;
  };
  debounceMs?: number;
}

export interface ToolsDescription {
  path: string;
  source: ToolsSource;
  /** 这份文件能不能改写与热更新；只读来源下控制台必须说明原因 */
  hotReload: boolean;
  mtime?: string;
  bytes?: number;
  /** 当前清单原文：编辑抽屉要它 */
  content: string;
  loaded: boolean;
  error?: string;
  /**
   * 当前生效的是内置清单，而文件里的内容没能用上。
   *
   * 只用来区分「文件有错」这件事发生的时间点：启动时就错（页面该说「当前按内置
   * 清单提供工具」）与运行中被改错（页面该说「最近一次改动未被采纳」）。两者都不
   * 影响工具能否用——退回内置本来就是为了让服务继续工作。
   */
  fallback: boolean;
  reloads: number;
  lastReloadAt?: string;
  lastReason?: string;
}

export interface ToolsWriteResult {
  changed: boolean;
  applied: boolean;
  error?: string;
}

/** 带状态码的错误：`index.ts` 直接拿它当 HTTP 状态 */
function httpError(message: string, status: number): Error {
  return Object.assign(new Error(message), { status });
}

/**
 * 决定这一次读哪个文件。
 *
 * 优先级：显式 `TOOLS_FILE` > `/data/tools.yaml` > 内置清单。
 * `TOOLS_FILE` 排第一，是因为它本来就是「临时指到别处」的逃生口，不能被运行期
 * 文件盖掉；它同时也是**只读**来源——指向一个写不进去的挂载点时，界面要说清楚，
 * 而不是让人点了保存才发现 409。
 */
export function resolveToolsPath(options: ToolsStoreOptions = {}): {
  path: string;
  source: ToolsSource;
} {
  const runtimeFile = options.file ?? kRuntimeToolsFile;
  const env = options.env ?? process.env;

  const explicit = env.TOOLS_FILE?.trim();
  if (explicit) return { path: explicit, source: 'env' };
  if (existsSync(runtimeFile)) return { path: runtimeFile, source: 'runtime' };
  return { path: runtimeFile, source: 'seed' };
}

export class ToolsStore {
  #path: string;
  #source: ToolsSource;
  #seed: string;
  #raw: string;
  #lastError?: string;
  /**
   * 启动时那份文件的问题。
   *
   * 与 `#lastError` 分开存：坏文件退回内置清单这件事本身是成功的（`#apply` 会把
   * `#lastError` 清空），但「文件有错」必须继续对 `/health` 与 `/tools` 可见——
   * 否则界面显示一切正常，而实际生效的是内置清单，用户改的那份从未生效过。
   */
  #bootError?: string;
  #reloads = 0;
  #lastReloadAt?: number;
  #lastReason?: string;
  #watcher?: FSWatcher;
  #timer?: ReturnType<typeof setTimeout>;
  #debounceMs: number;
  #log: ToolsStoreOptions['log'];

  constructor(options: ToolsStoreOptions = {}) {
    this.#debounceMs = options.debounceMs ?? 200;
    this.#log = options.log;
    this.#seed = options.seedContent ?? kRegistryYaml;

    const resolved = resolveToolsPath(options);
    this.#path = resolved.path;
    this.#source = resolved.source;

    this.#ensureSeeded();

    // 文件是否真的存在，决定「读不出内容」该不该算文件有错：
    // 播种失败（目录不可写）时文件根本不存在，那是降级而不是坏文件。
    const existed = existsSync(this.#path);
    this.#raw = this.#readRaw();
    // 构造时就让它生效：`TOOLS_FILE` / 运行期文件优先于构建期内置。
    // 坏文件只告警，不影响服务启动——普通问答不依赖工具。
    if (!this.#apply(this.#raw, 'boot')) {
      // 先留住原因：下面的退回是**成功**的，会把 `#lastError` 清空。
      // 文件本来就不存在时不留：那不是「文件有错」，是「还没有文件」。
      if (existed) this.#bootError = this.#lastError;
      this.#log?.warn('工具清单不可用，本次按内置清单启动', {
        path: this.#path,
        source: this.#source,
        error: this.#lastError,
      });
      // 退回内置：`applyToolRegistry` 失败时注册表还停在模块初始化那份上，
      // 这里显式再落一次，保证「坏清单 = 内置清单」是确定的而不是碰巧的。
      this.#raw = this.#seed;
      this.#apply(this.#raw, 'boot-fallback');
    }
  }

  get path(): string {
    return this.#path;
  }

  get source(): ToolsSource {
    return this.#source;
  }

  get hotReload(): boolean {
    return this.#source === 'runtime';
  }

  #readRaw(): string {
    try {
      return readFileSync(this.#path, 'utf8');
    } catch {
      return '';
    }
  }

  /**
   * 首次启动把种子写到持久卷上。
   *
   * 只在运行期文件不存在时写一次：之后持久卷上的那份就是真相。与 `ensureSeeded`
   * 同款语义，但种子来自构建产物（`kRegistryYaml`）而不是另一个挂载文件——清单
   * 本来就没有「ConfigMap 里那份」这一个来源。
   */
  #ensureSeeded() {
    if (this.#source !== 'seed') return;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      writeFileSync(this.#path, this.#seed, 'utf8');
      this.#source = 'runtime';
      this.#log?.info('已播种工具清单，之后改这份即可热更新', { to: this.#path });
    } catch (error) {
      // 写不进去（只读根文件系统、权限不足）就退回内置清单：功能降级，服务照常起
      this.#log?.warn('播种工具清单失败，本次使用内置清单', {
        path: this.#path,
        error: (error as Error).message,
      });
    }
  }

  /** 解析并生效；返回是否采纳。失败只记原因，不动当前清单。 */
  #apply(raw: string, reason: string): boolean {
    try {
      parseToolRegistry(raw);
      applyToolRegistry(raw);
      this.#lastError = undefined;
      this.#lastReason = reason;
      // 一次真正成功的新改动就是「文件已经修好了」，启动时那条原因到此为止
      if (reason !== 'boot' && reason !== 'boot-fallback') this.#bootError = undefined;
      if (reason !== 'boot' && reason !== 'boot-fallback') {
        this.#reloads += 1;
        this.#lastReloadAt = Date.now();
      }
      return true;
    } catch (error) {
      this.#lastError =
        error instanceof ToolRegistryError
          ? error.message
          : ((error as Error)?.message ?? String(error));
      this.#lastReason = reason;
      return false;
    }
  }

  describe(): ToolsDescription {
    // 启动时那份文件的错要一直报出来，直到有一次成功的新改动把它修好
    const error = this.#lastError ?? this.#bootError;

    let mtime: string | undefined;
    let bytes: number | undefined;
    try {
      const stat = statSync(this.#path);
      mtime = stat.mtime.toISOString();
      bytes = stat.size;
    } catch {
      // 文件不存在：由 loaded/error 表达，mtime/bytes 留空
    }

    return {
      path: this.#path,
      source: this.#source,
      hotReload: this.hotReload,
      mtime,
      bytes,
      content: this.#raw,
      loaded: !error,
      error,
      fallback: this.#bootError !== undefined,
      reloads: this.#reloads,
      lastReloadAt: this.#lastReloadAt ? new Date(this.#lastReloadAt).toISOString() : undefined,
      lastReason: this.#lastReason,
    };
  }

  /**
   * 校验并写入新内容，随后立即生效。
   *
   * 顺序有意为之（design D7）：**先编译校验 → 再写文件 → 再 `applyToolRegistry`**。
   * 先写文件再校验，会让「接口返回失败但文件已经变了」，下一次重载又把坏清单捡起来。
   */
  write(raw: string, reason = 'api'): ToolsWriteResult {
    if (!this.hotReload) {
      throw httpError(
        this.#source === 'env'
          ? `当前清单来自 TOOLS_FILE（${this.#path}），是只读来源，不支持通过接口改写`
          : '当前清单来自内置版本，无法写入',
        409,
      );
    }

    // 文件坏着的时候不能走「内容没变」的捷径：`#raw` 这时候是退回后的内置清单，
    // 内容相同就意味着文件本身要修，直接返回会让用户点了保存却什么都没变
    if (raw === this.#raw && !this.#bootError) {
      return { changed: false, applied: true };
    }

    // 1) 校验：失败即 400，不碰文件
    try {
      parseToolRegistry(raw);
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      throw httpError(message, 400);
    }

    // 2) 原子替换
    mkdirSync(dirname(this.#path), { recursive: true });
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, raw, 'utf8');
    renameSync(tmp, this.#path);
    this.#raw = raw;

    // 3) 生效
    const applied = this.#apply(raw, reason);
    return { changed: true, applied, ...(applied ? {} : { error: this.#lastError }) };
  }

  /** 丢弃运行期改动，回到内置版本 */
  reset(): ToolsWriteResult {
    if (this.#source !== 'runtime') {
      throw httpError(
        this.#source === 'env'
          ? '当前清单来自 TOOLS_FILE，不归这里管；请自行替换该文件'
          : '当前清单已经是内置版本，无需重置',
        409,
      );
    }

    mkdirSync(dirname(this.#path), { recursive: true });
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, this.#seed, 'utf8');
    renameSync(tmp, this.#path);
    this.#raw = this.#seed;

    const applied = this.#apply(this.#seed, 'reset');
    return { changed: true, applied, ...(applied ? {} : { error: this.#lastError }) };
  }

  /**
   * 重新读文件并在内容确实变化时生效。
   *
   * 内容没变就直接返回：编辑器保存、`fs.watch` 的重复事件都会触发多轮回调。
   * 解析失败时保留上一份可用清单并记下原因——这是「改坏了不会让服务失效」那条
   * spec 场景的实现。
   */
  reload(reason = 'manual', raw?: string): ToolsWriteResult {
    const next = raw ?? this.#readRaw();
    if (next === this.#raw) return { changed: false, applied: false };

    this.#raw = next;
    const applied = this.#apply(next, reason);
    if (!applied) {
      this.#log?.warn('工具清单重载失败，继续使用上一份可用清单', {
        path: this.#path,
        error: this.#lastError,
      });
    } else {
      this.#log?.info('工具清单已重载', { reason, path: this.#path, reloads: this.#reloads });
    }
    return { changed: true, applied, ...(applied ? {} : { error: this.#lastError }) };
  }

  /**
   * 监听文件所在**目录**。
   *
   * 监听目录而不是文件本身：写入路径是「写临时文件再改名」，文件的 inode 会变，
   * 直接监听文件在改名后就失效了。只读来源不监听——它本来就不该变。
   */
  startWatching() {
    if (this.#watcher || !this.hotReload) return;

    const dir = dirname(this.#path);
    const base = basename(this.#path);
    try {
      this.#watcher = watch(dir, { persistent: false }, (_event, filename) => {
        // 同一目录下还有写临时文件（`.yaml.tmp`）与记忆库文件，不过滤会白重载
        if (filename && filename !== base) return;
        this.#schedule('watch');
      });
      this.#watcher.on('error', () => this.stopWatching());
    } catch {
      // 目录不存在等情况下监听不上：仍然可以走接口触发重载
      this.#watcher = undefined;
    }
  }

  #schedule(reason: string) {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      try {
        this.reload(reason);
      } catch {
        // 重载失败已经记在 `lastError` 里，不需要再抛
      }
    }, this.#debounceMs);
    this.#timer.unref?.();
  }

  stopWatching() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#watcher?.close();
    this.#watcher = undefined;
  }

  /** 删掉运行期文件（测试与「彻底回到出厂状态」用） */
  removeFile() {
    if (this.#source !== 'runtime') return;
    rmSync(this.#path, { force: true });
  }
}
