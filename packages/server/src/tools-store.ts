/**
 * 工具清单的所有权：读、校验、写、重置。
 *
 * # 清单住在设置库，不再住在持久卷的文件里
 *
 * 工具成员、顺序与开关曾经以 `/data/tools.yaml` 为准：首次启动把构建期内置清单
 * 播种成这个文件，之后每改一次都重写文件、监听文件变化。这条链路有两个说不通的
 * 地方——**内置工具本来就已经编译进镜像并自动装载**，文件只是同一份内容的可写副本；
 * 而「清单」和「设置」因此分成两套存储、两套备份说明、两套「改错了会怎样」。
 *
 * 现在与四类词表一致：**键不存在 = 用内置清单；存在 = 用库里的那份**。库里只存
 * 一行 YAML 原文，页面上的保存、开关、排序、重置全都落到这一行，不需要重启。
 *
 * # 保留 `TOOLS_FILE`，但只当只读挂载
 *
 * 仍然有「把一份现成清单挂进来」的部署方式（ConfigMap 投影写不进去）。它进入的
 * 是**只读**来源：页面能看、能试调用，但不能改，并且会说明原因。写操作一律 409，
 * 而不是先写成功再默默丢掉。
 *
 * # 三道与文件时代相同的性质
 *
 * - **坏清单永远不生效**：解析失败时保留上一份可用清单，只记下原因。否则一次手滑
 *   写坏 YAML 就会让所有工具从服务里消失——那是「服务还在跑但行为全变了」这类最难
 *   查的故障。
 * - **先编译校验，再落盘，再生效**：不能出现「接口返回失败但库已经变了」。
 * - **升级不丢用户的改动**：库里还没有清单、而旧版本留下 `/data/tools.yaml` 时，
 *   启动时把它导入库一次（文件原样保留，只是不再被读取）。
 */
import { existsSync, readFileSync } from 'node:fs';

import {
  ToolRegistryError,
  applyToolRegistry,
  kRegistryYaml,
  parseToolRegistry,
} from '@mi-gpt/openai';

import {
  type SettingsDb,
  type SettingsLogger,
  deleteToolRegistry,
  readToolRegistry,
  writeToolRegistry,
} from './settings/db.js';

/**
 * 清单现在从哪来。
 *
 * - `settings`：设置库（默认；可改、可热加载）；
 * - `env`：`TOOLS_FILE` 挂进来的文件（只读）；
 * - `legacy`：刚把旧版本的 `/data/tools.yaml` 导进设置库，本次按库里的内容启动。
 */
export type ToolsSource = 'settings' | 'env' | 'legacy';

/** 旧版本运行期清单的位置：只用于一次性导入，之后不再读 */
export const kLegacyToolsFile = '/data/tools.yaml';

export interface ToolsStoreOptions {
  /** 设置库；不传时按默认路径打开（生产路径正是这样） */
  db?: SettingsDb;
  /** 显式指定「只读挂载」的文件；缺省时读 `TOOLS_FILE` 环境变量 */
  file?: string;
  /**
   * 旧版本清单文件的路径（只在库里还没有清单时导入一次）。
   *
   * 默认就是 `/data/tools.yaml`；测试用它把导入逻辑指到临时目录，
   * 不必在本机真的造一个 `/data`。
   */
  legacyFile?: string;
  /** 种子内容（构建期内置清单的原文）；默认取 `kRegistryYaml` */
  seedContent?: string;
  env?: NodeJS.ProcessEnv;
  log?: SettingsLogger;
}

export interface ToolsDescription {
  /** 只读来源时的文件路径；清单来自设置库时为 `undefined` */
  path?: string;
  source: ToolsSource;
  /** 这份清单能不能在页面上改写；只读来源下界面必须说明原因 */
  hotReload: boolean;
  /** 当前清单原文：编辑抽屉要它；库为空时是内置清单原文 */
  content: string;
  /** 当前生效的清单是否就是内置那份（库里没有覆盖） */
  builtin: boolean;
  loaded: boolean;
  error?: string;
  /**
   * 启动时库里那份没能用上，退回内置清单。
   *
   * 与 `error` 分开：退回内置这件事本身是成功的（工具都还在），但「库里那份有错」
   * 必须继续可见——否则页面显示一切正常，而用户改的那份从未生效过。
   */
  fallback: boolean;
  reloads: number;
  lastReloadAt?: string;
  lastReason?: string;
  /** 启动时从旧版本文件导入了一次清单（页面据此说明「已迁移」） */
  migratedFrom?: string;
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
 * 决定这一次读哪份只读挂载。
 *
 * `TOOLS_FILE` 是唯一的文件来源，且按只读处理；没有它时返回 `undefined`，
 * 清单完全由设置库（或内置清单）决定。
 */
export function resolveToolsPath(options: ToolsStoreOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const explicit = (options.file ?? env.TOOLS_FILE)?.trim();
  return explicit || undefined;
}

export class ToolsStore {
  #db: SettingsDb | undefined;
  #log?: SettingsLogger;
  #source: ToolsSource = 'settings';
  /** 只读挂载的路径；`undefined` 表示没有文件来源 */
  #path?: string;
  /** 旧版本清单文件路径；只在库里还没有清单时读它 */
  #legacyFile: string;
  #seed: string;
  #raw: string;
  #builtin = true;
  #lastError?: string;
  /** 启动时库里那份的问题；见 `ToolsDescription.fallback` 的说明 */
  #bootError?: string;
  #reloads = 0;
  #lastReloadAt?: number;
  #lastReason?: string;
  #migratedFrom?: string;

  constructor(options: ToolsStoreOptions = {}) {
    this.#log = options.log;
    this.#seed = options.seedContent ?? kRegistryYaml;
    this.#db = options.db;
    this.#legacyFile = options.legacyFile ?? kLegacyToolsFile;

    this.#path = resolveToolsPath(options);
    if (this.#path) {
      this.#source = 'env';
      this.#raw = this.#readFile();
      if (!this.#apply(this.#raw, 'boot')) {
        this.#bootError = this.#lastError;
        this.#log?.warn('TOOLS_FILE 指向的清单不可用，本次按内置清单启动', {
          path: this.#path,
          error: this.#lastError,
        });
        this.#raw = this.#seed;
        this.#apply(this.#raw, 'boot-fallback');
      }
      return;
    }

    /**
     * 库里还没有清单：先看旧版本的 `/data/tools.yaml`，有就导入一次。
     *
     * 导入而不是「从此忽略」：用户可能已经在那份文件里调过顺序、加过声明式工具，
     * 升级后让这些静默失效，是最不该发生的一类回归。文件不删、不改，只是不再读。
     */
    const stored = readToolRegistry(this.#db, this.#log);
    if (stored === undefined) {
      const legacy = this.#importLegacyFile();
      if (legacy !== undefined) {
        this.#raw = legacy;
        this.#builtin = false;
        this.#migratedFrom = this.#legacyFile;
        this.#source = 'legacy';
        if (!this.#apply(this.#raw, 'boot')) {
          this.#bootError = this.#lastError;
          this.#log?.warn('旧版工具清单不可用，本次按内置清单启动', {
            path: this.#legacyFile,
            error: this.#lastError,
          });
          this.#raw = this.#seed;
          this.#builtin = true;
          this.#apply(this.#raw, 'boot-fallback');
        }
        return;
      }
    } else {
      this.#raw = stored;
      this.#builtin = false;
      if (!this.#apply(this.#raw, 'boot')) {
        this.#bootError = this.#lastError;
        this.#log?.warn('设置库里的工具清单不可用，本次按内置清单启动', {
          error: this.#lastError,
        });
        this.#raw = this.#seed;
        this.#builtin = true;
        this.#apply(this.#raw, 'boot-fallback');
      }
      return;
    }

    // 全新安装：库里没有清单，也没有旧文件。沿用内置清单，**不写库**——
    // 「没有这一行」就是「用内置」。写一份副本只会让以后内置清单升级时看不到。
    this.#raw = this.#seed;
    this.#builtin = true;
    if (!this.#apply(this.#raw, 'boot')) {
      this.#bootError = this.#lastError;
      this.#log?.warn('内置工具清单不可用，本次没有可用工具', { error: this.#lastError });
    }
  }

  get path(): string | undefined {
    return this.#path;
  }

  get source(): ToolsSource {
    return this.#source;
  }

  get hotReload(): boolean {
    return this.#source !== 'env';
  }

  #readFile(): string {
    if (!this.#path) return '';
    try {
      return readFileSync(this.#path, 'utf8');
    } catch {
      return '';
    }
  }

  /**
   * 把旧版本 `/data/tools.yaml` 的内容导入设置库。
   *
   * 返回导入的原文；没有旧文件、文件读不出来或内容无效时返回 `undefined`——
   * 无效内容不进库（否则下次启动就会带着一份坏清单），此时按全新安装处理。
   */
  #importLegacyFile(): string | undefined {
    if (!existsSync(this.#legacyFile)) return undefined;
    let content: string;
    try {
      content = readFileSync(this.#legacyFile, 'utf8');
    } catch (error) {
      this.#log?.warn('旧版工具清单读不出来，本次按内置清单启动', {
        error: (error as Error).message,
      });
      return undefined;
    }
    if (!content.trim()) return undefined;
    try {
      parseToolRegistry(content);
    } catch (error) {
      this.#log?.warn('旧版工具清单无效，未导入；本次按内置清单启动', {
        error: (error as Error).message,
      });
      return undefined;
    }
    if (writeToolRegistry(this.#db, content, this.#log)) {
      this.#log?.info('已把旧版工具清单导入设置库', { from: this.#legacyFile });
    }
    return content;
  }

  /** 解析并生效；返回是否采纳。失败只记原因，不动当前清单。 */
  #apply(raw: string, reason: string): boolean {
    try {
      parseToolRegistry(raw);
      applyToolRegistry(raw);
      this.#lastError = undefined;
      this.#lastReason = reason;
      // 一次真正成功的新改动就是「清单已经修好了」，启动时那条原因到此为止
      if (reason !== 'boot' && reason !== 'boot-fallback') {
        this.#bootError = undefined;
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
    const error = this.#lastError ?? this.#bootError;
    return {
      path: this.#path,
      source: this.#source,
      hotReload: this.hotReload,
      content: this.#raw,
      builtin: this.#builtin,
      loaded: !error,
      error,
      fallback: this.#bootError !== undefined,
      reloads: this.#reloads,
      lastReloadAt: this.#lastReloadAt ? new Date(this.#lastReloadAt).toISOString() : undefined,
      lastReason: this.#lastReason,
      ...(this.#migratedFrom ? { migratedFrom: this.#migratedFrom } : {}),
    };
  }

  /**
   * 校验并写入新内容，随后立即生效。
   *
   * 顺序有意为之：**先编译校验 → 再写库 → 再 `applyToolRegistry`**。
   * 先写库再校验，会让「接口返回失败但库已经变了」，下一次启动又把坏清单捡起来。
   */
  write(raw: string, reason = 'api'): ToolsWriteResult {
    if (!this.hotReload) {
      throw httpError(
        `当前清单来自 TOOLS_FILE（${this.#path}），是只读来源，不支持通过接口改写`,
        409,
      );
    }

    // 库里那份坏着的时候不能走「内容没变」的捷径：`#raw` 这时是退回后的内置清单，
    // 内容相同就意味着要真正写一份进库，直接返回会让用户点了保存却什么都没变
    if (raw === this.#raw && !this.#bootError) {
      return { changed: false, applied: true };
    }

    // 1) 校验：失败即 400，不碰库
    try {
      parseToolRegistry(raw);
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      throw httpError(message, 400);
    }

    // 2) 落库
    if (!writeToolRegistry(this.#db, raw, this.#log)) {
      throw httpError(this.#db ? '设置库写入失败，清单未改动' : '设置库不可用，清单无法保存', 503);
    }
    this.#raw = raw;
    this.#builtin = false;
    this.#source = 'settings';

    // 3) 生效
    const applied = this.#apply(raw, reason);
    return { changed: true, applied, ...(applied ? {} : { error: this.#lastError }) };
  }

  /** 丢弃库里的改动，回到内置清单 */
  reset(): ToolsWriteResult {
    if (this.#source === 'env') {
      throw httpError('当前清单来自 TOOLS_FILE，不归这里管；请自行替换该文件', 409);
    }
    if (!deleteToolRegistry(this.#db, this.#log)) {
      throw httpError(this.#db ? '设置库写入失败，清单未改动' : '设置库不可用', 503);
    }

    this.#raw = this.#seed;
    this.#builtin = true;
    this.#source = 'settings';
    this.#migratedFrom = undefined;

    const applied = this.#apply(this.#seed, 'reset');
    return { changed: true, applied, ...(applied ? {} : { error: this.#lastError }) };
  }
}
