import {
  type FSWatcher,
  copyFileSync,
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

import { parse as parseYaml } from 'yaml';

import { type AppSettings, kDefaultConfigFile, loadAppSettings } from './config.js';

/**
 * 运行期可写配置的位置：落在持久卷 `/data` 上。
 *
 * 为什么不是 `/etc/migpt/app.yaml`：那个文件是 ConfigMap 的投影，平台按
 * subPath 单文件挂载，ConfigMap 更新后容器里那份**不会变**，只有重建 Pod
 * 才会重新挂载。放在持久卷上，文件内容随时可改，配合下面的监听就能做到
 * 「改配置不重启」。
 *
 * 两者分工：
 *
 * - `/etc/migpt/app.yaml`（ConfigMap）= **首次启动的种子**，进 git、可公开审阅；
 * - `/data/app.yaml`（持久卷）= **运行期的唯一真相**，改它立即生效并跨重启保留。
 */
export const kRuntimeConfigFile = '/data/app.yaml';

export type ConfigSource = 'env' | 'runtime' | 'seed';

export interface ConfigPathOptions {
  runtimeFile?: string;
  seedFile?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolvedConfigPath {
  path: string;
  source: ConfigSource;
}

/**
 * 决定这一次读哪个文件。
 *
 * 优先级：显式 `CONFIG_FILE` > `/data/app.yaml` > `/etc/migpt/app.yaml`。
 * 显式环境变量排第一，是因为它本来就是为了「临时指到别处」存在的，
 * 不能被运行期文件盖掉。
 */
export function resolveConfigPath(options: ConfigPathOptions = {}): ResolvedConfigPath {
  const runtimeFile = options.runtimeFile ?? kRuntimeConfigFile;
  const seedFile = options.seedFile ?? kDefaultConfigFile;
  const env = options.env ?? process.env;

  const explicit = env.CONFIG_FILE?.trim();
  if (explicit) return { path: explicit, source: 'env' };
  if (existsSync(runtimeFile)) return { path: runtimeFile, source: 'runtime' };
  return { path: seedFile, source: 'seed' };
}

export interface SeedResult {
  seeded: boolean;
  from?: string;
  to?: string;
  error?: string;
}

/**
 * 首次启动时把 ConfigMap 里的种子拷到持久卷上。
 *
 * 只在运行期文件还不存在时拷一次：之后持久卷上的那份就是真相，
 * 重新部署/重启都不会把用户改过的内容覆盖回种子的老样子。
 */
export function ensureSeeded(options: ConfigPathOptions = {}): SeedResult {
  const runtimeFile = options.runtimeFile ?? kRuntimeConfigFile;
  const seedFile = options.seedFile ?? kDefaultConfigFile;
  const env = options.env ?? process.env;

  // 显式指定了 CONFIG_FILE 就说明用户自己管那份文件，不去动持久卷
  if (env.CONFIG_FILE?.trim()) return { seeded: false };
  if (existsSync(runtimeFile)) return { seeded: false };
  if (!existsSync(seedFile)) return { seeded: false };

  try {
    mkdirSync(dirname(runtimeFile), { recursive: true });
    copyFileSync(seedFile, runtimeFile);
    return { seeded: true, from: seedFile, to: runtimeFile };
  } catch (error) {
    return { seeded: false, error: (error as Error)?.message ?? String(error) };
  }
}

export interface ConfigDescription {
  /** 当前生效的文件路径 */
  path: string;
  /** 这份路径是怎么来的：环境变量 / 持久卷 / ConfigMap 种子 */
  source: ConfigSource;
  /** 文件内容是否可热更新：只有持久卷与环境变量指向的路径能 */
  hotReload: boolean;
  mtime?: string;
  bytes?: number;
  /** 文件原文；读不到时为空串 */
  content: string;
  loaded: boolean;
  error?: string;
  invalid: string[];
  /** 成功应用过几次热加载 */
  reloads: number;
  lastReloadAt?: string;
  /** 最近一次触发重载的来源：watch / api / reset */
  lastReason?: string;
}

export interface ReloadResult {
  /** 文件内容是否变了 */
  changed: boolean;
  /** 新内容是否被采纳（解析失败时为 false，继续用上一份） */
  applied: boolean;
  settings: AppSettings;
  error?: string;
  invalid: string[];
}

export type ReloadListener = (settings: AppSettings) => void | Promise<void>;

export interface ConfigStoreOptions extends ConfigPathOptions {
  debounceMs?: number;
}

/**
 * 配置文件的所有权：读、校验、写、监听、通知。
 *
 * 一条硬规则：**坏文件永远不生效**。新的内容解析失败（YAML 语法坏、根节点不是
 * 映射、文件被删）时保留上一份好的配置并在 `/health` 里报出来。否则一次手滑
 * 就会把线上配置整体退回代码默认值，而这恰恰是最难查的那种「服务还在跑但行为
 * 全变了」。
 */
export class ConfigStore {
  #path: string;
  #seedFile: string;
  #source: ConfigSource;
  #settings: AppSettings;
  #raw: string;
  #lastError?: string;
  #reloads = 0;
  #lastReloadAt?: number;
  #lastReason?: string;
  #listeners: ReloadListener[] = [];
  #watcher?: FSWatcher;
  #timer?: ReturnType<typeof setTimeout>;
  #debounceMs: number;

  constructor(options: ConfigStoreOptions = {}) {
    this.#debounceMs = options.debounceMs ?? 200;
    this.#seedFile = options.seedFile ?? kDefaultConfigFile;
    const resolved = resolveConfigPath(options);
    this.#path = resolved.path;
    this.#source = resolved.source;
    this.#settings = this.#load();
    this.#raw = this.#readRaw();
  }

  get current(): AppSettings {
    return this.#settings;
  }

  get path(): string {
    return this.#path;
  }

  get source(): ConfigSource {
    return this.#source;
  }

  get hotReload(): boolean {
    return this.#source !== 'seed';
  }

  #readRaw(): string {
    try {
      return readFileSync(this.#path, 'utf8');
    } catch {
      return '';
    }
  }

  /**
   * 读一次配置。
   *
   * `seed` 来源不传显式路径：那是代码默认路径，文件不存在属于正常情况
   * （本地开发就是这样），传了就会被当成「用户指定的路径读不到」而报错。
   */
  #load(): AppSettings {
    if (this.#source === 'seed') {
      // 用构造时给的种子路径：默认路径不存在算正常情况，显式传了就会报错
      return this.#seedFile === kDefaultConfigFile
        ? loadAppSettings()
        : loadAppSettings(this.#seedFile);
    }
    return loadAppSettings(this.#path);
  }

  describe(): ConfigDescription {
    let mtime: string | undefined;
    let bytes: number | undefined;
    try {
      const stat = statSync(this.#path);
      mtime = stat.mtime.toISOString();
      bytes = stat.size;
    } catch {
      // 文件不存在：mtime/bytes 留空，错误由 loaded/error 表达
    }

    return {
      path: this.#path,
      source: this.#source,
      hotReload: this.hotReload,
      mtime,
      bytes,
      content: this.#raw,
      loaded: this.#settings.configFile.loaded,
      error: this.#settings.configFile.error ?? this.#lastError,
      invalid: this.#settings.invalid,
      reloads: this.#reloads,
      lastReloadAt: this.#lastReloadAt ? new Date(this.#lastReloadAt).toISOString() : undefined,
      lastReason: this.#lastReason,
    };
  }

  onReload(listener: ReloadListener) {
    this.#listeners.push(listener);
  }

  /**
   * 重新读文件并在内容确实变化时通知订阅者。
   *
   * 内容没变就直接返回：kubelet、编辑器的保存、`fs.watch` 的重复事件都会
   * 触发多轮回调，没必要每次都重建日志与模型客户端。
   */
  /**
   * 重新读文件并在内容确实变化时通知订阅者。
   *
   * 内容没变就直接返回：kubelet、编辑器的保存、`fs.watch` 的重复事件都会
   * 触发多轮回调，没必要每次都重建日志与模型客户端。
   *
   * `force` 只为一件事存在：**密钥写进了 `settings.db`，而 `app.yaml` 一个字节都没变**。
   * `apiToken`、`openai.amap.apiKey` 这些字段是在加载期从解析器取值的，文件不变就
   * 不会重算，于是会一直停在旧值——表现是「在页面设了登录凭据，刷新后门还是关的」
   * 「换了 Key，下一次请求还带旧的」。那两句话正是本变更要消灭的故障，所以保存密钥
   * 之后必须强制重算一次。
   */
  async reload(reason = 'manual', options: { force?: boolean } = {}): Promise<ReloadResult> {
    const raw = this.#readRaw();
    const changed = raw !== this.#raw;
    if (!changed && !options.force) {
      return {
        changed: false,
        applied: false,
        settings: this.#settings,
        invalid: this.#settings.invalid,
      };
    }

    this.#raw = raw;
    this.#lastReason = reason;

    const next = this.#load();
    /**
     * 判据用 `error` 而不是 `loaded`。
     *
     * 「没挂配置文件」是正常情况（本地开发就是这样，`loaded` 为 false 但没有 `error`），
     * 与「文件写坏了」必须分开：前者应当照常采纳新算出来的配置，后者才要保留上一份
     * 好的配置。这一条在 `force` 路径上尤其要紧——密钥落库后要靠这次重算把
     * `apiToken` 之类的字段刷新出来，若在没有配置文件时被拦掉，表现就是
     * 「页面里设了登录凭据，刷新后门还是关的」。
     */
    if (next.configFile.error) {
      // 解析失败 / 显式指定的文件消失：保留上一份好的配置，只记下原因
      this.#lastError = next.configFile.error ?? '配置文件不可读';
      return {
        changed,
        applied: false,
        settings: this.#settings,
        error: this.#lastError,
        invalid: this.#settings.invalid,
      };
    }

    this.#settings = next;
    this.#lastError = undefined;
    this.#reloads += 1;
    this.#lastReloadAt = Date.now();

    for (const listener of this.#listeners) {
      try {
        await listener(next);
      } catch {
        // 单个订阅者失败不能影响其他订阅者，也不能让写接口报错
      }
    }

    return { changed, applied: true, settings: next, invalid: next.invalid };
  }

  /**
   * 校验并写入新内容，随后立即重载。
   *
   * 语法坏、根节点不是映射直接抛错——这两种情况写进去只会让服务退回默认值，
   * 不如当场拒绝。单项类型写错则允许写入：按既有约定回落默认值并出现在
   * `invalid` 里，用户能在 `/health` 看到自己写错了哪一项。
   */
  async write(content: string, reason = 'api'): Promise<ReloadResult> {
    // 种子文件是 ConfigMap 的投影，写入既不会生效（subPath 绑死了 inode）
    // 也可能直接失败，所以在这个来源下直接拒绝，而不是写进去再让人困惑
    if (!this.hotReload) {
      throw Object.assign(
        new Error(`当前配置来自 ${this.#source}，不支持写入；请改用持久卷上的文件`),
        { status: 409 },
      );
    }

    let parsed: unknown;
    try {
      parsed = parseYaml(content);
    } catch (error) {
      throw Object.assign(new Error(`YAML 解析失败：${(error as Error).message}`), { status: 400 });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw Object.assign(new Error('根节点必须是 YAML 映射'), { status: 400 });
    }

    mkdirSync(dirname(this.#path), { recursive: true });
    // 先写临时文件再改名：监听方看到的是「整份换掉」，不会读到写了一半的内容
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, this.#path);

    return this.reload(reason);
  }

  /** 丢弃运行期改动，回到 ConfigMap 里的种子 */
  async reset(): Promise<ReloadResult> {
    // 只看 hotReload 是不够的：`CONFIG_FILE` 指向的文件可写、也可热更新，
    // 但它和种子没有关系——「重置」去删它就是把用户自己的文件删掉。
    if (this.#source !== 'runtime') {
      throw Object.assign(
        new Error(
          this.#source === 'env'
            ? 'CONFIG_FILE 指定的文件不归这里管，不会删除；请自行替换或改用持久卷上的运行期文件'
            : '当前配置不来自持久卷，无法重置',
        ),
        { status: 409 },
      );
    }

    const runtimeFile = this.#path;
    rmSync(runtimeFile, { force: true });
    const seed = ensureSeeded({ runtimeFile, seedFile: this.#seedFile });
    if (seed.error) {
      throw Object.assign(new Error(`重置失败：${seed.error}`), { status: 500 });
    }
    return this.reload('reset');
  }

  /**
   * 开始监听文件所在**目录**。
   *
   * 监听目录而不是文件本身：编辑器与写接口都是「写临时文件再改名」，
   * 文件的 inode 会变，直接监听文件在改名后就失效了。
   */
  startWatching() {
    if (this.#watcher || !this.hotReload) return;

    const dir = dirname(this.#path);
    const base = basename(this.#path);
    try {
      this.#watcher = watch(dir, { persistent: false }, (_event, filename) => {
        // 同一目录下还有 `.mi.json`（小米 token 缓存，会不定期写入）。
        // 不过滤的话每次刷新 token 都会白白重载一次配置。
        if (filename && filename !== base) return;
        this.#schedule('watch');
      });
      this.#watcher.on('error', () => this.stopWatching());
    } catch {
      // 目录不存在等情况下监听不上：仍然可以用写接口触发重载
      this.#watcher = undefined;
    }
  }

  #schedule(reason: string) {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.reload(reason).catch(() => undefined);
    }, this.#debounceMs);
    // 不要让这个定时器拖住进程退出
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
}
