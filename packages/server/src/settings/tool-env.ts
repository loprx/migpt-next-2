/**
 * 声明式工具的变量取值：落 `settings.db`，与工具清单分开存。
 *
 * # 为什么与 `tools.yaml` 分开
 *
 * `/data/tools.yaml` 是用户可以整份导出、贴给别人、提交进 git 的东西；变量值是密钥。
 * 合在一起就意味着「分享一个工具配置」等于「泄露 Key」（design D5）。
 *
 * # 为什么与密钥表（`secrets`）也分开
 *
 * 两张表都是「名字 → 明文」，看似可以共用，但语义不同、写入的授权边界也不同：
 *
 * 1. **授权范围**。密钥表里放的是模型 Key、Exa、高德——写它等于能把对话引到任意
 *    服务器。工具变量只是某个声明式工具请求头里的值。共用一张表，等于让「填一个
 *    工具变量」这条路径也能写到 `OPENAI_API_KEY` 这个名字上——一次名字打错就换了
 *    模型账号，而且看起来完全合法。
 * 2. **页面呈现**。密钥要标「来自环境变量 / 来自库」，靠的是 `SecretResolver` 的
 *    来源判断；工具变量必须是用户自己填的名字（`HTTPBIN_TOKEN` 之类），没有
 *    `config.ts` 里那份环境变量表可对照。混在一起会让「来源」这件事失去意义。
 *
 * # 为什么环境变量仍然优先
 *
 * 与密钥同一个理由：环境变量是逃生口。库文件坏了、页面进不去时，改一个环境变量
 * 重启就能把工具救回来，不必先去修库。
 */
import { type SettingsDb, type SettingsLogger, openSettingsDb } from './db.js';
import { settingsDbFileFromEnv } from './secrets.js';

/** 一条工具变量的状态，供页面展示 */
export interface ToolEnvEntry {
  name: string;
  /** 是否已配置（环境变量或库内） */
  configured: boolean;
  source: 'env' | 'store' | 'missing';
  /** 掩码；未配置时没有。**绝不是完整值** */
  masked?: string;
  /** 库内是否也有一份 */
  inStore: boolean;
}

export interface ToolEnvStore {
  /** 取一个变量的值；没有返回空串 */
  get(name: string): string;
  /** 当前库内的全部变量名 */
  names(): string[];
  /** 写入库内值；空串等同删除 */
  set(name: string, value: string): void;
  /** 删除库内值（回落到环境变量或未配置） */
  remove(name: string): void;
  /** 一项的状态（掩码 + 来源） */
  describe(name: string): ToolEnvEntry;
  /**
   * 合并后的环境视图：`process.env` 打底，库内变量补上去。
   *
   * 真撞名时环境变量优先——与 `SecretResolver` 同一条逃生口语义。
   */
  env(): NodeJS.ProcessEnv;
  /** 库是否可用 */
  readonly available: boolean;
  /** 库文件路径 */
  readonly file?: string;
}

export interface ToolEnvStoreOptions {
  file?: string;
  env?: NodeJS.ProcessEnv;
  log?: SettingsLogger;
}

/** 掩码规则与密钥一致：只留末四位，短值整份盖住 */
function maskValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length < 8) return '••••••';
  return `••••${trimmed.slice(-4)}`;
}

function readAll(db: SettingsDb | undefined, log?: SettingsLogger): Map<string, string> {
  const out = new Map<string, string>();
  if (!db) return out;
  try {
    const rows = db.db.prepare('SELECT key, value FROM tool_env').all() as Array<{
      key?: unknown;
      value?: unknown;
    }>;
    for (const row of rows) {
      const key = typeof row.key === 'string' ? row.key : '';
      const value = typeof row.value === 'string' ? row.value : '';
      if (key) out.set(key, value);
    }
  } catch (error) {
    // 表坏了不抛：工具变量读不出来时「只认环境变量」是可接受的结果
    log?.warn('读取工具变量失败，本次只认环境变量', {
      error: (error as Error)?.message ?? String(error),
    });
  }
  return out;
}

function writeOne(db: SettingsDb | undefined, name: string, value: string): boolean {
  if (!db) return false;
  try {
    db.db
      .prepare(
        'INSERT INTO tool_env (key, value, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run(name, value, Date.now());
    return true;
  } catch {
    return false;
  }
}

function deleteOne(db: SettingsDb | undefined, name: string): boolean {
  if (!db) return false;
  try {
    db.db.prepare('DELETE FROM tool_env WHERE key = ?').run(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * 建一个工具变量存储。
 *
 * 与 `createSecretResolver` 同款：内存快照 + 写时同步。`DatabaseSync` 是同步 API，
 * 每次读都查库会在事件循环上占时间；而工具可用性判断每次请求都要跑一次。
 */
export function createToolEnvStore(options: ToolEnvStoreOptions = {}): ToolEnvStore {
  const processEnv = options.env ?? process.env;
  // 与密钥解析器认同一个文件：`SETTINGS_DB_FILE` 是本地开发的逃生口，两边都读它，
  // 否则页面填的工具变量会写进 `/data/settings.db`，而服务读的是另一个库
  const db = openSettingsDb({
    file: options.file ?? settingsDbFileFromEnv(processEnv),
    log: options.log,
  });
  const store = readAll(db, options.log);

  const fromEnv = (name: string): string | undefined => {
    const raw = processEnv[name];
    return raw?.trim() ? raw.trim() : undefined;
  };

  const api: ToolEnvStore = {
    available: !!db,
    file: db?.file,

    get(name: string): string {
      return fromEnv(name) ?? store.get(name) ?? '';
    },

    names(): string[] {
      return [...store.keys()];
    },

    set(name: string, value: string): void {
      const trimmed = value.trim();
      // 空串等同删除：页面「清空保存」应当回落到环境变量或未配置，
      // 而不是存一个空串让「已配置」出现两种表示
      if (!trimmed) {
        api.remove(name);
        return;
      }
      if (writeOne(db, name, trimmed)) store.set(name, trimmed);
    },

    remove(name: string): void {
      if (deleteOne(db, name)) store.delete(name);
    },

    describe(name: string): ToolEnvEntry {
      const envValue = fromEnv(name);
      const storeValue = store.get(name);
      const inStore = storeValue !== undefined;
      if (envValue !== undefined) {
        return { name, configured: true, source: 'env', masked: maskValue(envValue), inStore };
      }
      if (storeValue?.trim()) {
        return {
          name,
          configured: true,
          source: 'store',
          masked: maskValue(storeValue),
          inStore: true,
        };
      }
      return { name, configured: false, source: 'missing', inStore };
    },

    /**
     * 合并视图。
     *
     * 每次调用都现拼，不缓存：注册表那边拿到的是**函数**（`setToolEnvView`），
     * 每次读变量都会走到这里，所以写完立刻可见——这正是「填完变量、下一次命中
     * 就带上新值」的实现。
     */
    env(): NodeJS.ProcessEnv {
      const merged: NodeJS.ProcessEnv = { ...processEnv };
      for (const [key, value] of store) {
        // 环境变量优先：与 `SecretResolver` 同一条逃生口
        if (fromEnv(key) === undefined) merged[key] = value;
      }
      return merged;
    },
  };

  return api;
}

/** 进程内共享的那一个：页面写它、注册表读它，必须是同一个快照 */
let kShared: ToolEnvStore | undefined;

export function getToolEnvStore(options: ToolEnvStoreOptions = {}): ToolEnvStore {
  if (!kShared) kShared = createToolEnvStore(options);
  return kShared;
}

/** 丢掉共享实例（测试收尾用） */
export function resetToolEnvStore(): void {
  kShared = undefined;
}
