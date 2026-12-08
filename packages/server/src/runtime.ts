import { existsSync } from 'node:fs';

import { type AppSettings, loadAppSettings } from './config.js';
import {
  type ConfigWriteEntry,
  type SettingsDb,
  type SettingsLogger,
  configRevision,
  openSettingsDb,
  readConfigRows,
  writeConfigValues,
} from './settings/db.js';
import { settingsDbFileFromEnv } from './settings/secrets.js';

/**
 * 旧版本遗留文件：只用于提示，绝不读取。
 *
 * 升级前的运行期配置在这里，本版本改为设置库之后它成为孤儿。删它是危险动作
 * （那是用户的数据），读它是错的（会重新变成两份真相），所以只探测并告警——
 * 否则用户只会看到页面上一片默认值，不知道旧文件已经不起作用了。
 */
export const kLegacyConfigFile = '/data/app.yaml';

/** 配置存在哪；不再有文件来源，只保留「设置库」一个值 */
export type ConfigSource = 'settings.db';

export interface ConfigStoreOptions {
  /** 显式注入的库（测试用）；不传时按默认路径打开 */
  db?: SettingsDb;
  log?: SettingsLogger;
  /** 旧版本遗留文件的探测路径；传空数组关闭探测 */
  legacyFiles?: string[];
}

export interface ConfigDescription {
  /** 当前生效配置存在哪 */
  storage: ConfigSource;
  /** 库是否可用；不可用时页面写入会被拒绝 */
  available: boolean;
  /** 配置版本（`config` 表最大 `updated_at`），作为并发判据 */
  revision: number;
  loaded: boolean;
  error?: string;
  invalid: string[];
  /** 成功应用过几次改动 */
  reloads: number;
  lastReloadAt?: string;
  /** 最近一次触发重载的来源：save / secrets / boot */
  lastReason?: string;
  /** 检测到的旧版本遗留文件（本版本不读） */
  legacyFiles: string[];
}

export interface ReloadResult {
  /** 库里的配置版本是否变了 */
  changed: boolean;
  /** 新内容是否被采纳（装载失败时为 false，继续用上一份） */
  applied: boolean;
  settings: AppSettings;
  error?: string;
  invalid: string[];
}

export type ReloadListener = (settings: AppSettings) => void | Promise<void>;

/**
 * 配置的所有权：读、写、通知。
 *
 * 存储从文件换成了设置库，但三条已被测试钉住的性质保留下来，它们与介质无关：
 *
 * 1. **坏配置永远不生效**——装载失败时保留上一份好的配置并在 `/health` 报出来，
 *    否则一次手滑就会让线上整体退回默认值，而那是最难查的「服务在跑但行为全变了」；
 * 2. **内容没变不重复应用**——避免白建日志器与模型客户端；
 * 3. **变更后通知订阅者**——热加载的那条链路原样接在 `onReload` 上。
 */
export class ConfigStore {
  #db: SettingsDb | undefined;
  #log?: SettingsLogger;
  #legacyFiles: string[];
  #settings: AppSettings;
  #overrides: Map<string, unknown>;
  #revision: number;
  #lastError?: string;
  #reloads = 0;
  #lastReloadAt?: number;
  #lastReason?: string;
  #listeners: ReloadListener[] = [];

  constructor(options: ConfigStoreOptions = {}) {
    // 不传库就按默认路径打开：生产路径（`index.ts`）正是这样用的。
    // 以前这里只认 `options.db`，于是「库可用」这个判断在线上永远为假，
    // 设置页整页只读——测试都显式注入 db，恰好绕过了这条。
    // 显式传 `db: undefined` 仍表示「本进程没有库」（测试要验降级时用）。
    this.#db =
      'db' in options
        ? options.db
        : openSettingsDb({
            // 与密钥解析器认同一个文件：`SETTINGS_DB_FILE` 是本地开发的逃生口，
            // 两边各认各的会让「页面能存密钥、却读不到行为配置」。
            file: settingsDbFileFromEnv(),
            log: options.log as SettingsLogger,
          });
    this.#log = options.log;
    this.#legacyFiles = (options.legacyFiles ?? [kLegacyConfigFile]).filter((file) =>
      existsSync(file),
    );

    const loaded = this.#read();
    this.#settings = loaded.settings;
    this.#overrides = loaded.overrides;
    this.#revision = loaded.revision;
  }

  get current(): AppSettings {
    return this.#settings;
  }

  get storage(): ConfigSource {
    return 'settings.db';
  }

  /** 库不可用时页面只能读到默认值、写不进去；页面据此给出说明 */
  get available(): boolean {
    return !!this.#db;
  }

  /** 读取当前库内容并装配设置 */
  #read(): { settings: AppSettings; overrides: Map<string, unknown>; revision: number } {
    const overrides = readConfigRows(this.#db, this.#log);
    return {
      settings: loadAppSettings(overrides),
      overrides,
      revision: configRevision(this.#db),
    };
  }

  describe(): ConfigDescription {
    return {
      storage: this.storage,
      available: this.available,
      revision: this.#revision,
      loaded: this.#settings.configFile.loaded,
      error: this.#settings.configFile.error ?? this.#lastError,
      invalid: this.#settings.invalid,
      reloads: this.#reloads,
      lastReloadAt: this.#lastReloadAt ? new Date(this.#lastReloadAt).toISOString() : undefined,
      lastReason: this.#lastReason,
      legacyFiles: this.#legacyFiles,
    };
  }

  onReload(listener: ReloadListener) {
    this.#listeners.push(listener);
  }

  /**
   * 重新从库里读并通知订阅者。
   *
   * `force` 为真时跳过「版本没变」的早退：密钥写进 `secrets` 表不会改变 `config`
   * 表的版本，但 `apiToken`、`openai.amap.apiKey` 这些字段是加载期从解析器取值的，
   * 不强制重算就会一直停在旧值——表现是「在页面设了登录凭据，刷新后门还是关的」。
   */
  async reload(reason = 'manual', options: { force?: boolean } = {}): Promise<ReloadResult> {
    const next = this.#read();
    const changed = next.revision !== this.#revision;
    if (!changed && !options.force) {
      return {
        changed: false,
        applied: false,
        settings: this.#settings,
        invalid: this.#settings.invalid,
      };
    }

    this.#lastReason = reason;

    /**
     * 判据用 `error` 而不是 `loaded`：库打不开时 `readConfigRows` 返回空 Map，
     * 装载出来的仍是一份可用的默认配置，这时应当照常采纳；只有装载本身失败才保留
     * 上一份。
     */
    if (next.settings.configFile.error) {
      this.#lastError = next.settings.configFile.error;
      return {
        changed,
        applied: false,
        settings: this.#settings,
        error: this.#lastError,
        invalid: this.#settings.invalid,
      };
    }

    this.#settings = next.settings;
    this.#overrides = next.overrides;
    this.#revision = next.revision;
    this.#lastError = undefined;
    this.#reloads += 1;
    this.#lastReloadAt = Date.now();

    for (const listener of this.#listeners) {
      try {
        await listener(next.settings);
      } catch {
        // 单个订阅者失败不能影响其他订阅者，也不能让写接口报错
      }
    }

    return { changed, applied: true, settings: next.settings, invalid: next.settings.invalid };
  }

  /**
   * 写入若干配置项，随后立即重载。
   *
   * `value === undefined` 表示删除该键、回到代码默认值。写入是事务，失败时抛错
   * 并保留上一份可用配置。
   */
  async writeEntries(entries: ConfigWriteEntry[], reason = 'save'): Promise<ReloadResult> {
    if (!this.#db) {
      throw Object.assign(new Error('设置库不可用，本次没有保存任何配置；请改用环境变量'), {
        status: 409,
      });
    }
    if (entries.length > 0 && !writeConfigValues(this.#db, entries, this.#log)) {
      throw Object.assign(new Error('写入设置库失败，配置未改变'), { status: 500 });
    }
    return this.reload(reason, { force: true });
  }

  /** 当前覆盖值（调试与 `/health` 用；不含默认值） */
  get overrides(): ReadonlyMap<string, unknown> {
    return this.#overrides;
  }
}
