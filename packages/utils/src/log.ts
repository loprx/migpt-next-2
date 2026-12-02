import pino from 'pino';

/**
 * 统一日志入口。
 *
 * 基于 pino：级别过滤、密钥脱敏、长字段截断都由它负责，只有「一行文本长什么样」
 * 由这里决定，避免再引入 pino-pretty 这类额外运行时依赖。
 *
 * 运行时用环境变量控制（部署后改这些值重启即可，不需要重新构建镜像）：
 *
 * | 变量 | 默认 | 说明 |
 * |---|---|---|
 * | `LOG_LEVEL` | `info` | trace/debug/info/warn/error/fatal/silent |
 * | `LOG_FORMAT` | `text` | `text` 人读的一行；`json` 结构化，供日志平台检索 |
 * | `LOG_MAX_FIELD` | `2000` | 单个字段的最大字符数，超出截断并标注原长度；`0` 关闭 |
 * | `LOG_LLM_DUMP` | `false` | 为 `true` 时完整打印模型输入输出，不截断 |
 *
 * 兼容旧用法：只设 `DEBUG=1` 等价于 `LOG_LEVEL=debug`。
 *
 * 同一组设置也能写在配置文件里（`log.level` 等），优先级是
 * **环境变量 > 配置文件 > 内置默认值**：临时排障直接改环境变量就能盖掉文件。
 */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';

export type LogContext = Record<string, unknown>;

export interface Logger {
  debug(msg: string, ctx?: LogContext): void;
  info(msg: string, ctx?: LogContext): void;
  warn(msg: string, ctx?: LogContext): void;
  error(msg: string, ctx?: LogContext): void;
  fatal(msg: string, ctx?: LogContext): void;
  /** 带 scope 的子 logger，同一个模块用一个即可 */
  child(bindings: LogContext & { scope?: string }): Logger;
  /**
   * 模型输入输出这类大块内容。
   *
   * 默认按 `LOG_MAX_FIELD` 截断（长提示词会把日志面板刷爆，也没法检索）；
   * 需要完整内容时设 `LOG_LLM_DUMP=true`。
   */
  llm(msg: string, ctx?: LogContext): void;
}

const kLevels: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];

/** pino 的数值级别 → 文本里显示的标签 */
const kLevelLabels: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};

/**
 * 会被打码的字段名（小写比较）。
 *
 * 日志里永远不该出现凭据明文：`debug` 开着的时候 engine 会把整份配置打出来，
 * 里面就有 OPENAI_API_KEY 和 MI_PASSWORD。
 */
const kSecretKeys = new Set([
  'apikey',
  'api_key',
  'authorization',
  'cookie',
  'cookies',
  'mi_password',
  'openai_api_key',
  'exa_api_key',
  'password',
  'passtoken',
  'pass_token',
  'secret',
  'servicetoken',
  'service_token',
  'token',
  'accesskey',
  'secretkey',
]);

const kCensor = '***';

function env(name: string): string | undefined {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

function envBool(name: string): boolean {
  const v = env(name)?.toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

type LogFormat = 'text' | 'json';

/** 配置文件里给出的日志设置；环境变量始终优先于它 */
export interface LogSettings {
  level?: LogLevel;
  format?: LogFormat;
  maxField?: number;
  llmDump?: boolean;
}

let fileSettings: LogSettings = {};

function resolveLevel(): LogLevel {
  const explicit = env('LOG_LEVEL')?.toLowerCase();
  if (explicit && (kLevels as string[]).includes(explicit)) {
    return explicit as LogLevel;
  }
  if (fileSettings.level && kLevels.includes(fileSettings.level)) {
    return fileSettings.level;
  }
  // 老开关：以前只有 DEBUG 一个布尔值
  return envBool('DEBUG') ? 'debug' : 'info';
}

function resolveFormat(): LogFormat {
  const explicit = env('LOG_FORMAT')?.toLowerCase();
  if (explicit === 'json' || explicit === 'text') return explicit;
  return fileSettings.format ?? 'text';
}

function resolveMaxField(): number {
  const raw = env('LOG_MAX_FIELD');
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  const fromFile = fileSettings.maxField;
  if (typeof fromFile === 'number' && Number.isFinite(fromFile) && fromFile >= 0) {
    return Math.floor(fromFile);
  }
  return 2000;
}

function resolveLlmDump(): boolean {
  const explicit = env('LOG_LLM_DUMP');
  if (explicit !== undefined) return envBool('LOG_LLM_DUMP');
  return fileSettings.llmDump === true;
}

/** 截断标记：长字段被切掉时在末尾留痕，写明原始长度 */
function truncationNote(originalLength: number) {
  return `…（截断，原长 ${originalLength} 字）`;
}

/**
 * 把任意值压成一行可读文本。
 *
 * 这里不再截断：长字段在 `truncateDeep` 里已经处理过（两种格式共用那一步），
 * 重复截断只会让「原长」报成第一次截断后的长度。
 */
function renderValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;

  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'object') {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  } else {
    text = String(value);
  }

  // 多行内容（堆栈、提示词、搜索结果）压成单行，见 flatten
  return flatten(text);
}

function pad(n: number, width = 2) {
  return String(n).padStart(width, '0');
}

/**
 * 多行文本压成单行：一行日志一条记录。
 *
 * 消息正文（启动 banner、堆栈）和字段值都要过这一步，否则日志面板里一条记录被
 * 拆成几十行，按时间排序会错乱，grep 也抓不到完整内容。
 */
function flatten(text: string) {
  return text.replace(/\r?\n/g, ' ⏎ ');
}

function formatTime(time: unknown): string {
  const date = typeof time === 'number' ? new Date(time) : new Date(String(time ?? Date.now()));
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/**
 * 文本格式的输出目标。
 *
 * pino 负责过滤和脱敏，这里只把一行 JSON 记录重新排版成人读的样子：
 * `12-01 16:13:41.257 INFO  [openai] 发起联网搜索 provider=local text=…`
 */
function createTextStream(): pino.DestinationStream {
  return {
    write(line: string) {
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line);
      } catch {
        process.stdout.write(line);
        return;
      }

      // pid/hostname 理论上不会出现（base 已关掉），解构出来只是兜底丢弃
      const { level, time, msg, pid, hostname, scope: scopeField, ...rest } = record;
      void pid;
      void hostname;

      const label = kLevelLabels[Number(level)] ?? 'INFO';
      const scope = typeof scopeField === 'string' ? `[${scopeField}] ` : '';

      const fields = Object.entries(rest)
        .map(([key, value]) => `${key}=${renderValue(value)}`)
        .join(' ');

      process.stdout.write(
        `${formatTime(time)} ${label.padEnd(5)} ${scope}${flatten(String(msg ?? ''))}${
          fields ? ` ${fields}` : ''
        }\n`,
      );
    },
  };
}

/** 长字符串截断：在序列化前做，json 和 text 两种格式都受益 */
function truncateDeep(value: unknown, max: number, depth = 0): unknown {
  if (max <= 0 || depth > 4) return value;
  if (typeof value === 'string') {
    return value.length > max ? `${value.slice(0, max)}${truncationNote(value.length)}` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateDeep(item, max, depth + 1));
  }
  if (value && typeof value === 'object' && !(value instanceof Error)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = truncateDeep(item, max, depth + 1);
    }
    return out;
  }
  return value;
}

function maskSecrets(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== 'object' || value instanceof Error || depth > 4) return value;
  if (Array.isArray(value)) {
    return value.map((item) => maskSecrets(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = kSecretKeys.has(key.toLowerCase()) ? kCensor : maskSecrets(item, depth + 1);
  }
  return out;
}

interface LoggerOptions {
  level: LogLevel;
  format: LogFormat;
  maxField: number;
}

function buildPino({ level, format, maxField }: LoggerOptions) {
  const destination =
    format === 'json' ? pino.destination({ dest: 1, sync: true }) : createTextStream();

  return pino(
    {
      level,
      base: undefined, // 不要 pid/hostname：容器里每次重启都变，只会偷走宽度
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        log(obj) {
          const truncated = truncateDeep(obj, maxField) as Record<string, unknown>;
          return maskSecrets(truncated) as Record<string, unknown>;
        },
      },
      serializers: {
        err: pino.stdSerializers.err,
        error: pino.stdSerializers.err,
      },
    },
    destination,
  );
}

let options: LoggerOptions = {
  level: resolveLevel(),
  format: resolveFormat(),
  maxField: resolveMaxField(),
};

let root = buildPino(options);
/** `LOG_LLM_DUMP=true` 时才创建：完整打印模型输入输出，不截断 */
let full: ReturnType<typeof buildPino> | undefined;

/**
 * 造一个 logger。
 *
 * 注意这里是**延迟解析**当前实例的：各包在模块加载时就 `createLogger(scope)`，
 * 而配置文件要等 server 启动才读得到。如果在这里就把实例闭包进去，文件里的
 * `log.level` 对已被导入的模块永远不生效。
 */
function bind(scope?: string, extra?: LogContext): Logger {
  const emit = (level: LogLevel) => (msg: string, ctx?: LogContext) => {
    const payload = { ...extra, ...ctx };
    const target = scope ? root.child({ scope }) : root;
    // 正文里的换行在这里就压掉：json 格式同样是一行一条，方便日志平台按行切分
    const line = flatten(String(msg ?? ''));
    // pino 的调用形态是 (obj, msg)；没有上下文时只传 msg，避免输出一个空的 {}
    if (Object.keys(payload).length > 0) target[level](payload, line);
    else target[level](line);
  };

  return {
    debug: emit('debug'),
    info: emit('info'),
    warn: emit('warn'),
    error: emit('error'),
    fatal: emit('fatal'),
    child(bindings) {
      const { scope: childScope, ...rest } = bindings;
      return bind(childScope ?? scope, { ...extra, ...rest });
    },
    llm(msg, ctx) {
      if (!resolveLlmDump()) {
        emit('info')(msg, ctx);
        return;
      }
      full ??= buildPino({ ...options, maxField: 0 });
      const target = scope ? full.child({ scope }) : full;
      target.info({ ...extra, ...ctx }, flatten(String(msg ?? '')));
    },
  };
}

/**
 * 取一个带 scope 的 logger，模块内复用一个即可。
 *
 * 例：`const log = createLogger('openai')` → `… INFO  [openai] 发起联网搜索 provider=local`
 */
export function createLogger(scope: string): Logger {
  return bind(scope);
}

/** 通用 logger：给没有明确模块归属的地方用 */
export const log: Logger = bind();

/**
 * 运行时改级别。
 *
 * 配置加载完之后可以把文件/环境变量里的 `logLevel` 应用到这里，
 * 但 pino 的实例是按设置建好的，所以这里直接重建。
 */
export function setLogLevel(level: LogLevel) {
  if (options.level === level) return;
  options = { ...options, level };
  root = buildPino(options);
  full = undefined;
}

/**
 * 应用配置文件里的日志设置。
 *
 * 在应用启动时、读完配置文件之后调用一次。环境变量仍然优先：这里只是把文件里
 * 的值填进「文件层」，最终取值顺序还是 环境变量 > 文件 > 默认值。
 * 需要用 pino 重建，所以要在其他模块取 logger 之前调用（server 的入口就是这么做的）。
 */
export function applyLogSettings(settings?: LogSettings) {
  fileSettings = settings ?? {};
  options = {
    level: resolveLevel(),
    format: resolveFormat(),
    maxField: resolveMaxField(),
  };
  root = buildPino(options);
  full = undefined;
}

/** 当前生效的日志设置（供 /health 自检，不含任何凭据） */
export function logConfig() {
  return {
    level: options.level,
    format: options.format,
    maxField: options.maxField,
    llmDump: resolveLlmDump(),
  };
}
