/**
 * 密钥解析：把「这一项到底从哪取」收敛成一处。
 *
 * # 取值顺序：环境变量 > 库内值 > 空串
 *
 * 环境变量优先不是随手定的，它是一条**逃生口**：库文件坏了、页面进不去、或者
 * 部署者想临时压过库里的值，改一个环境变量重启就恢复，不需要先修好控制台。
 *
 * 反过来也不能让库内值压过环境变量：那会让「我明明在部署时设了 Key」变成一个
 * 查不出的谜——用户改的是平台上的环境变量，生效的却是某次在页面里手滑存下的旧值。
 *
 * # 为什么密钥要单独一层而不是塞进 AppSettings
 *
 * `AppSettings` 是「可序列化、可写进日志、可整份回显给页面」的配置快照。多一个
 * 密钥字段就多一处泄漏点，而这类泄漏只在事后才发现。所以**新加的**凭据（模型
 * Key、模型地址、Exa）根本不进 `AppSettings`，一律在这里现取。
 *
 * 两个历史字段是例外，它们本来就在快照里：`apiToken`（鉴权每次请求要比对）与
 * `openai.amap.apiKey`（工具可用性判断要用）。它们**只被传给需要的组件**，
 * 不参与任何对外序列化——`/health` 只报来源，`/config` 报的是文件描述，
 * 两者都不含这份快照。
 *
 * # 掩码与回显
 *
 * 解析器只负责给出「有没有值、末四位是什么」；是否回明文由 `/settings` 按鉴权门
 * 决定（设了 `API_TOKEN` 才回，见 `settings-route.ts` 的 `echoSecrets`）。理由：
 * 门关着时任何能打开控制台的人都等同管理员，把完整 Key 交出去等于全泄露；门开着时
 * 登录者本就通过了校验，继续藏末四位只会让人核对不了自己刚填的 Key。
 */
import { type SettingsDb, type SettingsLogger, openSettingsDb } from './db.js';

/** 一项凭据的来源，供页面与 `/health` 如实标注 */
export type SecretSource = 'env' | 'store' | 'missing';

export interface SecretStatus {
  /** 变量名 */
  name: string;
  /** 是否已配置（不论来自哪里） */
  configured: boolean;
  source: SecretSource;
  /** 掩码；未配置时为 undefined。**绝不是完整值** */
  masked?: string;
  /** 库内是否有值（用于区分「页面里改过」与「只来自环境变量」） */
  inStore: boolean;
}

/**
 * 掩码规则：只留末四位。
 *
 * 短于 8 个字符的值整份盖住——「末四位」在一个 6 位的值上等于泄漏大半。
 * 这两个数都是防「以为掩码总是安全」的：`sk-abc` 这种值掩掉末四位之后
 * 剩下的部分仍然能猜。
 */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.length < 8) return '••••••';
  return `••••${trimmed.slice(-4)}`;
}

/** 解析器对外暴露的形状 */
export interface SecretResolver {
  /** 取值；未配置返回空串（不返回 undefined——调用方一律当字符串用） */
  get(name: string): string;
  /** 是否有值 */
  has(name: string): boolean;
  /** 掩码 + 来源，供页面展示 */
  describe(name: string): SecretStatus;
  /** 写入库内值；空串等同于删除 */
  set(name: string, value: string): void;
  /** 删除库内值（回落环境变量或空） */
  remove(name: string): void;
  /** 库是否可用：不可用时页面必须说明「改不了，只能改环境变量」 */
  readonly available: boolean;
  /** 库文件路径；不可用时为 undefined */
  readonly file?: string;
}

export interface SecretResolverOptions {
  /** 库文件路径；默认 `/data/settings.db` */
  file?: string;
  /** 环境变量来源；测试注入用，默认 `process.env` */
  env?: NodeJS.ProcessEnv;
  log?: SettingsLogger;
}

/**
 * 取值顺序反过来的那一项：控制台登录密码。
 *
 * 其余凭据都是「环境变量 > 库」，理由是环境变量是逃生口。登录密码不能这样：
 * 它是使用者在页面里亲自设定的口令，而从部署平台抄来的那串随机字符只是**初始值**。
 * 若环境变量继续压过页面，用户改了密码却仍旧用旧值登录——症状与「保存没生效」
 * 无法区分，而这正是设置页最该避免的坑。
 *
 * 因此这一项是「库 > 环境变量」：库里没有时用环境变量（老部署升级后无需任何操作
 * 就能照常登录），一旦在页面保存过，页面就是唯一说了算的地方。代价写在文档里：
 * 忘记密码不再能靠改环境变量救回，只能删掉库里那一行（见 `.sealos/migpt/README.md`）。
 */
const kStoreFirstNames = new Set(['API_TOKEN']);

/**
 * 从库里读出全部密钥，形成一份内存快照。
 *
 * 为什么要快照而不是每次 `get` 都查库：`get` 会被 `createConfig` 频繁调用，而
 * `node:sqlite` 的 `DatabaseSync` 是**同步** API——每次查库都在事件循环上占一段
 * 时间。保存设置的频率极低，于是「写时更新快照」足够。
 *
 * 库不可读时快照为空，一切都靠环境变量，行为等于引入本库之前。
 */
function readAll(db: SettingsDb | undefined, log?: SettingsLogger): Map<string, string> {
  const out = new Map<string, string>();
  if (!db) return out;
  try {
    const rows = db.db.prepare('SELECT key, value FROM secrets').all() as Array<{
      key?: unknown;
      value?: unknown;
    }>;
    for (const row of rows) {
      const key = typeof row.key === 'string' ? row.key : '';
      const value = typeof row.value === 'string' ? row.value : '';
      if (key) out.set(key, value);
    }
  } catch (error) {
    // 表结构坏了也不抛：密钥读不出来时「只认环境变量」是能接受的结果
    log?.warn('读取设置库失败，本次只认环境变量', {
      error: (error as Error)?.message ?? String(error),
    });
  }
  return out;
}

/** 写入一条；失败只告警。返回是否真的写进去了 */
function writeOne(db: SettingsDb | undefined, name: string, value: string): boolean {
  if (!db) return false;
  try {
    db.db
      .prepare(
        'INSERT INTO secrets (key, value, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run(name, value, Date.now());
    return true;
  } catch {
    return false;
  }
}

/** 删除一条；失败只告警。返回是否真的删掉了 */
function deleteOne(db: SettingsDb | undefined, name: string): boolean {
  if (!db) return false;
  try {
    db.db.prepare('DELETE FROM secrets WHERE key = ?').run(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * 建一个解析器。
 *
 * 每个解析器持有自己的一份快照；`set` / `remove` 同时更新库与快照，所以同一个
 * 解析器实例之后的 `get` 立刻看到新值，不需要重建它。
 */
export function createSecretResolver(options: SecretResolverOptions = {}): SecretResolver {
  const env = options.env ?? process.env;
  const db = openSettingsDb({ file: options.file, log: options.log });
  const store = readAll(db, options.log);

  const fromEnv = (name: string): string | undefined => {
    const raw = env[name];
    return raw?.trim() ? raw.trim() : undefined;
  };

  const resolver: SecretResolver = {
    available: !!db,
    file: db?.file,

    get(name: string): string {
      const envValue = fromEnv(name);
      const storeValue = store.get(name)?.trim() ? store.get(name) : undefined;
      return kStoreFirstNames.has(name)
        ? (storeValue ?? envValue ?? '')
        : (envValue ?? storeValue ?? '');
    },

    has(name: string): boolean {
      return resolver.get(name).length > 0;
    },

    describe(name: string): SecretStatus {
      const envValue = fromEnv(name);
      const storeValue = store.get(name);
      const inStore = storeValue !== undefined;

      /**
       * 登录密码反过来标：库里那份压过环境变量，来源就报 `store`。
       *
       * 若这里仍报 `env`，页面会依据来源把它锁成只读——用户明明能在页面改，
       * 却看着「来自环境变量」的标注，那是最典型的「页面在说谎」。
       */
      if (kStoreFirstNames.has(name)) {
        if (storeValue?.trim()) {
          return {
            name,
            configured: true,
            source: 'store',
            masked: maskSecret(storeValue),
            inStore: true,
          };
        }
        if (envValue !== undefined) {
          return { name, configured: true, source: 'env', masked: maskSecret(envValue), inStore };
        }
        return { name, configured: false, source: 'missing', inStore };
      }

      if (envValue !== undefined) {
        // 环境变量压过库内值：来源标 env，但同时告诉页面「库里也有一份」，
        // 否则用户会困惑「我在页面上改过，为什么显示的还是旧的」
        return {
          name,
          configured: true,
          source: 'env',
          masked: maskSecret(envValue),
          inStore,
        };
      }
      if (storeValue?.trim()) {
        return {
          name,
          configured: true,
          source: 'store',
          masked: maskSecret(storeValue),
          inStore: true,
        };
      }
      return { name, configured: false, source: 'missing', inStore };
    },

    set(name: string, value: string): void {
      const trimmed = value.trim();
      // 空串等同于删除：页面里「清空保存」应当回落到环境变量或未配置，
      // 而不是存一个空串进来让 `has()` 与「未配置」出现两种表示
      if (!trimmed) {
        resolver.remove(name);
        return;
      }
      if (writeOne(db, name, trimmed)) {
        store.set(name, trimmed);
      }
    },

    remove(name: string): void {
      if (deleteOne(db, name)) {
        store.delete(name);
      }
    },
  };

  return resolver;
}

/**
 * 进程内共享的那一个解析器。
 *
 * 为什么必须共享：设置页写入的是**这个**实例的快照，而 `config.ts` /
 * `createConfig` 读的是另一个实例时，就会出现「页面存了新 Key、下一次请求还用旧的」
 * ——因为各自的快照在打开时就固定了。共享一份之后，写入即刻对读方可见，
 * 不需要为了生效去重建解析器或重启进程。
 *
 * 降级状态也是粘的：一旦库不可用，本次进程就按「只认环境变量」跑到底。这不是
 * 缺陷——库文件在持久卷上，卷没挂好时重启才会变；而每次取值都去试一次开库，
 * 会在只读目录上把每个请求都拖成一次异常。
 */
let kShared: SecretResolver | undefined;

export function getSecretResolver(options: SecretResolverOptions = {}): SecretResolver {
  if (!kShared) {
    kShared = createSecretResolver({
      ...options,
      // 没显式给路径时认 `SETTINGS_DB_FILE`：本地开发与测试不该被 `/data` 绑死
      file: options.file ?? settingsDbFileFromEnv(options.env),
    });
  }
  return kShared;
}

/** `SETTINGS_DB_FILE` 可把密钥库指到别处（本地开发、测试） */
export function settingsDbFileFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.SETTINGS_DB_FILE?.trim();
  return raw || undefined;
}

/**
 * 丢掉共享的解析器（测试收尾、以及切库路径时用）。
 *
 * 生产路径只有「进程退出」需要它；测试里每个用例都要一份干净的快照。
 */
export function resetSecretResolver(): void {
  kShared = undefined;
}
