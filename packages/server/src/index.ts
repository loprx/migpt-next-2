import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

import type { IMessage } from '@mi-gpt/chat';
import type { PromptRecord } from '@mi-gpt/openai/tools/types';

/**
 * 上下文脱敏时要替换掉的取值来源。
 *
 * 只列**真正的凭据**：API Key、登录令牌、密码。不放端口、地区这类配置项——
 * 它们本来就该出现在提示词里，替换掉反而让记录看起来像被改过。
 */
const kNownSecretNames = [
  'OPENAI_API_KEY',
  'EXA_API_KEY',
  'AMAP_API_KEY',
  'MI_PASSWORD',
  'MI_PASS_TOKEN',
  'API_TOKEN',
] as const;
import { MiGPT, type MiGPTConfig, MiService } from '@mi-gpt/next';
import {
  type WordlistsDescription,
  applyWordlistOverrides,
  describeToolStates,
  findRegisteredTool,
  isToolDisabled,
  setToolEnvView,
} from '@mi-gpt/openai';
import { applyLogSettings, createLogger, logConfig } from '@mi-gpt/utils/log';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { handleAuth } from './auth-route.js';
import { type AuthSessionStore, createAuthSessions } from './auth-sessions.js';
import { authorized } from './auth.js';
import { apiBase, apiRelativePath, joinBase } from './base-path.js';
import { handleChannel } from './channel-route.js';
import { type Channel, createChannel } from './channel.js';
import {
  type AppSettings,
  clientCredentialFingerprint,
  createConfig,
  describeMissing,
  describeSecretSources,
} from './config.js';
import { handleConsole } from './console.js';
import { handleDevices } from './devices-route.js';
import { type Devices, createDevices } from './devices.js';
import { buildHealth } from './health.js';
import { applyLiveConfig } from './live-config.js';
import { historyRetentionMs } from './memory/retention.js';
import { handleMemory } from './memory/routes.js';
import { createToolCallStore } from './memory/toolcalls.js';
import { handleModels } from './models-route.js';
import { handleRequestsContext } from './requests-context-route.js';
import {
  type ContextStore,
  type RequestCapture,
  createContextStore,
  createRequestCapture,
} from './requests-context.js';
import { handleRequests } from './requests-route.js';
import {
  type RequestSource,
  type RequestStore,
  type RequestTrace,
  createRequestStore,
  createRequestTrace,
} from './requests.js';
import { ConfigStore } from './runtime.js';
import { handleSessions } from './sessions-route.js';
import { type Sessions, createSessions } from './sessions.js';
import { handleSettings } from './settings-route.js';
import { type ConfigWriteEntry, openSettingsDb } from './settings/db.js';
import { getSecretResolver, settingsDbFileFromEnv } from './settings/secrets.js';
import { getToolEnvStore } from './settings/tool-env.js';
import { createToolsEditor, envRefsByTool, listEntries } from './settings/tools.js';
import { handleToolActions } from './tools-route.js';
import { ToolsStore } from './tools-store.js';
import { sendJson } from './trace-response.js';
import { attachCapture, currentCapture, currentTraceId, runWithTrace } from './trace.js';

const log = createLogger('server');

/** 进程级状态，供 /health 报告；音箱通道自己的状态在 `channel.ts` 里 */
const state = {
  /** 配置不全时的缺失变量名；有值说明服务在线但还不能真正工作 */
  missing: [] as string[],
  /**
   * 同一批缺失项，带「补完怎么生效」。
   *
   * 与 `missing` 一起维护：`missing` 仍给老调用方（`assertConfigured`、devices），
   * 页面读的是带分类的这一份，好按「页面能填 / 要启动通道」分组给入口。
   */
  missingDetail: [] as Array<{ name: string; fix: string }>,
  /** 设置库里写错的项（环境变量名或点分路径 + 期望类型） */
  invalid: [] as string[],
  /**
   * 当前生效的凭据指纹。
   *
   * 热加载时拿新指纹与它比：一样就不重建模型客户端（重建会丢掉连接池与
   * keep-alive），不一样才重建。存指纹而不是明文，理由见
   * `clientCredentialFingerprint`。
   */
  credentialsFingerprint: '',
  /**
   * 当前生效的四类词表来源与条数。
   *
   * 由 `syncWordlists` 维护，`/health` 直接读它。不每次现调 `describeWordlists()`：
   * 那个函数只看得到模块状态，而「词表到底有没有被应用过」取决于回调是否跑过，
   * 用状态字段能把「还没装配」与「装配后是默认」区分开。
   */
  wordlists: undefined as WordlistsDescription | undefined,
  startedAt: Date.now(),
  messagesHandled: 0,
};

/**
 * 从设置库覆盖值里取一类词表。
 *
 * 只做类型收窄，**不做默认值**：缺键返回 `undefined`（= 沿用内置），空数组
 * 原样返回（= 关闭该类）。这两种状态在 `applyWordlistOverrides` 里分得很开，
 * 在这里合并掉就等于把「关闭」又变回「默认」。
 */
function readWordlist(overrides: ReadonlyMap<string, unknown>, path: string) {
  const value = overrides.get(path);
  if (value === undefined) return undefined;
  // 非数组原样透传：`applyWordlistOverrides` 会记一条「应为字符串数组」并按内置处理。
  // 在这里静默丢掉，库被别的东西写坏时就没有任何声音了。
  return value as readonly string[];
}

/**
 * 把设置库里的四类词表覆盖应用到运行中。
 *
 * 启动与每次热加载共用一个函数：两条路径的装配方式若不同，「页面保存后重启
 * 变回默认」这类故障迟早出现。词表不在 `AppSettings` 里（design 决策 5），
 * 唯一来源是库里的原始行，所以入参是 `overrides` 而不是 `settings`。
 *
 * 不抛错：配置坏了最坏是某类回到内置清单，不能让问答整体不可用。
 */
function syncWordlists(overrides: ReadonlyMap<string, unknown>) {
  try {
    const { description, errors } = applyWordlistOverrides({
      fresh: readWordlist(overrides, 'wordlists.fresh'),
      local: readWordlist(overrides, 'wordlists.local'),
      location: readWordlist(overrides, 'wordlists.location'),
      facilities: readWordlist(overrides, 'wordlists.facilities'),
    });
    log.info('意图判定词表已应用', {
      source: description.source === 'settings' ? 'settings.db（页面配置）' : 'intent.yaml（内置）',
      fresh: `${description.fresh.count}(${description.fresh.source})`,
      local: `${description.local.count}(${description.local.source})`,
      location: `${description.location.count}(${description.location.source})`,
      facilities: `${description.facilities.count}(${description.facilities.source})`,
    });
    for (const error of errors) log.warn('词表覆盖值无效，该类已按内置处理', { error });
    state.wordlists = description;
  } catch (error) {
    // 装配失败不能把在跑的问答弄坏：保留上一份生效词表，把原因打出来
    log.error('词表覆盖无法应用，继续用上一份生效值', { err: error });
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  // 链路标识跟着每个响应走：调试页据此把一条提问直接连到它的链路详情
  sendJson(res, status, body);
}

function readBody(req: IncomingMessage, limit = 1024 * 64): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function userMessage(text: string): IMessage {
  return { id: randomUUID(), text, timestamp: Date.now(), sender: 'user' };
}

/** 配置不全时拒绝执行需要小米/模型通道的操作，并说明缺什么 */
function assertConfigured() {
  if (state.missing.length === 0) return;
  throw Object.assign(
    new Error(`配置不完整，缺少：${state.missing.join(', ')}（请在应用设置里补齐）`),
    {
      status: 503,
    },
  );
}

/**
 * 为一次对话请求准备两组记录，并挂到当前链路上。
 *
 * 两组分开是因为它们的开关、上限、存储策略都不同（见 `AppSettings.requests`）：
 * - `summary`：结局、耗时、分段摘要 —— 「这次成没成」；
 * - `capture`：逐字提示词、工具入参与结果、模型输出 —— 「为什么这么答」。
 *
 * 任何一个关闭都只影响自己；**两个都关**时整条请求不需要记录，返回 `undefined`。
 * 挂到 `AsyncLocalStorage` 之后，下游（工具、模型）用注入回调把证据交上来，
 * 不必给任何函数加参数。
 */
function openCaptures(
  store: RequestStore,
  context: ContextStore,
  settings: AppSettings,
  traceId: string = currentTraceId() ?? '',
  options?: { source?: RequestSource },
): { capture?: RequestCapture; summary?: RequestTrace } | undefined {
  if (!traceId) return undefined;

  const summary =
    settings.requests.enabled && store.available
      ? createRequestTrace(store, { traceId, source: options?.source })
      : undefined;
  const capture =
    settings.requests.context.enabled && context.available
      ? createRequestCapture(context, traceId, summary)
      : undefined;

  /**
   * 挂上去的只有一个对象：有上下文采集时就是它（内部转发 `step`/`finish` 给摘要）；
   * 只有摘要时挂一个只转发分段的壳，让工具/模型回调里的 `currentCapture()` 仍能用
   * 同一套接口。
   *
   * 壳必须把 `modelCall` / `toolCall` / `question` / `answer` 都实现成空操作或转发：
   * 调用方是按 `RequestCapture` 的完整接口去调的，少一个方法就是一次
   * 「modelCall is not a function」——而那时**恰是上下文采集关着**的正常配置。
   *
   * `question` / `answer` 在只有摘要时**转发给摘要**：列表要显示「这条问了什么、
   * 答了什么」，而那正是摘要表的 `question` / `answer` 两列。以前这两个方法在壳里
   * 是空操作，于是关掉上下文采集后列表就只剩时间与结局。
   */
  if (capture) attachCapture(capture);

  /**
   * 只有摘要时也要返回一个 `capture`：语音入口（`openCapturesFor`）拿的就是它。
   * 返回 `undefined` 等于「语音这一轮连分段与原话都不记」，而摘要开关还开着。
   */
  let shell: RequestCapture | undefined;
  if (!capture && summary) {
    const noop = () => {};
    shell = {
      traceId,
      step: (name, options) => summary.step(name, options),
      finish: (options) => summary.finish(options),
      modelCall: noop,
      toolCall: noop,
      question: (text) => summary.ask(text),
      answer: (text) => summary.reply(text),
    };
    attachCapture(shell);
  }

  const effective = capture ?? shell;
  if (!summary && !effective) return undefined;
  return {
    ...(summary ? { summary } : {}),
    ...(effective ? { capture: effective } : {}),
  };
}

/**
 * 让音箱说话。
 *
 * 优先走 MiNA 的 text_to_speech（音箱原生 TTS）——不同型号的 MIoT 指令集差别很大：
 * xiaomi.wifispeaker.lx06 上 siid=5/aiid=3 返回 -704220025（指令不存在），
 * 而 MiNA 通道可用。MiNA 失败时才回落到 MIoT 播放指令。
 */
async function speak(text: string) {
  const viaMiNA = await MiGPT.speaker.play({ text }).catch(() => false);
  if (viaMiNA) return;

  const miot = MiGPT.MiOT;
  if (!miot)
    throw Object.assign(new Error('音箱通道尚未就绪（MiNA / MiOT 均未初始化）'), { status: 503 });
  const viaMIoT = await miot.doAction(5, 3, text).catch(() => false);
  if (!viaMIoT) {
    throw new Error('音箱播放失败：MiNA TTS 与 MIoT 播放指令都未成功');
  }
}

/**
 * 工具状态卡用的最小上下文。
 *
 * 只拼工具真正会读的那几个字段（开关 + 凭据名 + 地区），刻意不复用 `createConfig`：
 * 那个函数要求小米与模型凭据齐备，凭据没配时它直接抛错——而「看一眼工具有没有
 * 配好」恰恰是凭据没配好时最需要的能力。
 */
function toolStateContext(settings: AppSettings) {
  const { openai, profile } = settings;
  return {
    webSearch: {
      enabled: openai.webSearch.enabled,
      provider: openai.webSearch.provider,
      location: profile.location,
    },
    amap: openai.amap,
    market: openai.market,
    homeDevice: openai.homeDevice,
    location: profile.location,
  } as Parameters<typeof describeToolStates>[0];
}

/** 清单条目里的工具名（字符串条目或声明对象两种形状都要认） */
function entryName(entry: unknown): string {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const record = entry as Record<string, unknown>;
    if (typeof record.name === 'string' && record.name.trim()) return record.name.trim();
    const keys = Object.keys(record);
    if (keys.length === 1) return String(keys[0] ?? '').trim();
  }
  return '';
}

/**
 * 在现有清单结构上应用一组启停/排序操作，再序列化回去。
 *
 * 为什么不让前端自己拼 YAML：控制台没有 YAML 解析能力，也不该有——让浏览器
 * 去理解和重写一份带声明对象的清单，等于把校验逻辑复制一份到前端，两边迟早分叉。
 * 这里只做结构操作，校验仍然由 `parseToolRegistry` 在写入前统一把关。
 */
function applyToolOps(content: string, ops: Array<Record<string, unknown>>): string {
  let doc: unknown;
  try {
    doc = parseYaml(content);
  } catch (error) {
    throw Object.assign(new Error(`当前清单无法解析：${(error as Error).message}`), {
      status: 500,
    });
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw Object.assign(new Error('当前清单的根节点不是 YAML 映射'), { status: 500 });
  }

  const root = doc as Record<string, unknown>;
  const tools = Array.isArray(root.tools) ? [...root.tools] : [];
  const disabled = Array.isArray(root.disabled) ? [...root.disabled].map(String) : [];

  for (const [index, op] of ops.entries()) {
    const at = `ops 第 ${index + 1} 项`;
    const kind = String(op?.op ?? '').trim();
    const name = String(op?.name ?? '').trim();
    if (!name) throw Object.assign(new Error(`${at} 缺少 name`), { status: 400 });

    const known = tools.some((entry) => entryName(entry) === name);
    if (!known) {
      throw Object.assign(new Error(`${at}：清单里没有名为「${name}」的工具`), { status: 400 });
    }

    if (kind === 'enable') {
      const next = disabled.filter((item) => item !== name);
      disabled.length = 0;
      disabled.push(...next);
      continue;
    }
    if (kind === 'disable') {
      if (!disabled.includes(name)) disabled.push(name);
      continue;
    }
    if (kind === 'move') {
      const to = Math.floor(Number(op?.to));
      if (!Number.isFinite(to) || to < 1 || to > tools.length) {
        throw Object.assign(new Error(`${at}：to 必须是 1 到 ${tools.length} 之间的位置`), {
          status: 400,
        });
      }
      const from = tools.findIndex((entry) => entryName(entry) === name);
      const [moved] = tools.splice(from, 1);
      tools.splice(to - 1, 0, moved);
      continue;
    }

    throw Object.assign(new Error(`${at}：op 只支持 enable / disable / move`), { status: 400 });
  }

  const next: Record<string, unknown> = { ...root, tools };
  if (disabled.length > 0) next.disabled = disabled;
  // 用 undefined 而不是 delete：实测 `yaml.stringify` 对值为 undefined 的键
  // 与「键根本不存在」输出逐字相同（都是不打印这一行），所以语义等价，
  // 而 delete 会破坏对象的隐藏类、让后续序列化变慢。
  else next.disabled = undefined;

  return stringifyYaml(next);
}

async function handler(
  req: IncomingMessage,
  res: ServerResponse,
  store: ConfigStore,
  tools: ToolsStore,
  calls: ReturnType<typeof createToolCallStore>,
  devices: Devices,
  sessions: () => Sessions,
  /** 登录会话（与「记忆页的对话分段」无关，名字相近是因为两边都叫 sessions） */
  authSessions: AuthSessionStore,
  requests: RequestStore,
  contexts: ContextStore,
  channel: Channel,
) {
  // 每个请求现取一次：热加载之后，新请求立刻按新配置执行
  const settings = store.current;
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  /**
   * 页面与接口的分界只看挂载前缀：`<base>/api/…` 是接口，其余都当页面。
   *
   * `rel` 是「相对接口前缀」的路径，下面的判定全用它。这样无论前缀是 `/` 还是
   * `/migpt`，每个分支都只写一次——按完整路径写会把前缀硬编码进十几个 `if`。
   */
  const rel = apiRelativePath(path, settings.basePath);

  if (rel === undefined) {
    // 控制台必须在鉴权判断**之前**：它要能先把登录页本身发出去，否则浏览器首次打开
    // 拿到的就是 401 JSON，用户永远没有输入凭据的机会（design D3）。页面与产物不含
    // 任何服务端数据，所有数据仍由页面带着凭据去请求下面这些受保护接口。
    if (handleConsole(req, res, path, settings.basePath)) return;
    // 前缀不是 `/` 时，前缀之外（且不在接口下）的路径谁都不认：给 404 而不是
    // 页面本体，否则同一域名下的其它应用会拿到这份 HTML
    return json(res, 404, {
      ok: false,
      error: '未知路径',
      page: joinBase(settings.basePath, ''),
    });
  }

  // 探活不需要鉴权，其余接口都要
  if (rel === '/health' || rel === '/livez') {
    /**
     * 通道是否就绪以状态机为准，不再看 `MiGPT.MiOT` 是否已赋值。
     *
     * 后者在重启过程中会被 `resetLogin` 清空、在登录完成前也是空——那是「启动中」，
     * 与「没启动」不是一回事。状态机把这两种处境分开报。
     */
    const channelStatus = channel.status();
    const speakerReady = channelStatus.state === 'ready';
    const toolDescription = tools.describe();
    /**
     * 响应体的拼装放在 `health.ts`：那是一个纯函数，测试能构造任意状态直接断言，
     * 不必真的把服务跑起来（`index.ts` 一被 import 就会 `main()`）。
     * 这里只负责取「此刻」的实时值。
     *
     * `wordlists` 直接给 `state.wordlists`：`undefined` 会被拼装函数换成内置兜底，
     * 所以「还没装配」与「装配后是默认」在响应里都是后者——两者对运维没有区别，
     * 而「装配失败」已经由 `syncWordlists` 的 error 日志单独报出。
     */
    return json(
      res,
      200,
      buildHealth({
        settings,
        described: store.describe(),
        missing: state.missing,
        missingDetail: state.missingDetail,
        invalid: state.invalid,
        wordlists: state.wordlists,
        credentialSources: describeSecretSources(),
        log: logConfig(),
        tools: {
          source: toolDescription.source,
          path: toolDescription.path,
          hotReload: toolDescription.hotReload,
          reloads: toolDescription.reloads,
          error: toolDescription.error,
          available: describeToolStates(toolStateContext(settings)).filter((item) => item.available)
            .length,
        },
        recordsAvailable: calls.available,
        speakerReady,
        speakerError: channelStatus.error,
        startedAtMs: state.startedAt,
        messagesHandled: state.messagesHandled,
      }),
    );
  }

  /**
   * 设置路由的依赖。提成函数是因为它被两处用到：正常的设置页，以及「还没设密码时
   * 只放行写入密码」那条窄通道（见下面的鉴权段）。
   *
   * `read()` 是函数而不是快照：写入要拿「此刻」的文件原文做定向更新的基础，写完
   * 还要再读一次来回显——缓存一份会让页面显示的值与真正生效的值差一拍。
   */
  const settingsRouteOptions = () => ({
    read: () => {
      const d = store.describe();
      return {
        settings: store.current,
        overrides: store.overrides,
        config: {
          storage: d.storage,
          available: d.available,
          revision: d.revision,
          invalid: d.invalid,
          loaded: d.loaded,
          error: d.error,
        },
      };
    },
    secrets: getSecretResolver(),
    writeConfig: (entries: ConfigWriteEntry[], reason: string) =>
      store.writeEntries(entries, reason),
    /**
     * 密钥写进 `settings.db` 之后必须强制重算一次配置。
     *
     * 原因：`apiToken`、`openai.amap.apiKey` 是**加载期**从解析器取的，而密钥不在
     * `config` 表里——配置版本不变，`reload()` 会以「内容没变」提前返回，
     * 于是这些字段停在旧值。表现是「页面里设了登录凭据，刷新后门还是关的」
     * 「换了 Key，下一次请求还带旧的」，正是本变更要消灭的那类静默失效。
     *
     * `force: true` 让重算发生，`onReload` 那侧再按凭据指纹决定要不要重建客户端。
     */
    onSecretsChanged: async () => {
      await store.reload('settings-secrets', { force: true });
    },
    /**
     * 工具变量：页面填的取值落 `settings.db` 的工具变量表，与清单分开（design D5）。
     *
     * `refs` 传函数而不是快照：清单随时可能被改（页面新增工具、直编保存），
     * 拿一份快照会出现「刚加的工具、填它的变量却被拒」。
     */
    toolEnv: {
      store: getToolEnvStore({ log }),
      refs: () => envRefsByTool(tools.describe().content),
      /**
       * 变量取值是否回明文：与设置页密钥同一条规则（设了登录凭据才回）。
       *
       * 传函数而不是布尔：登录凭据可以在页面上被设上/清掉，快照会让「刚设完凭据、
       * 变量还是掩码」。
       */
      revealValues: () => !!store.current.apiToken,
    },
  });

  /**
   * 登录状态的三个接口（`/auth/session`、`/auth/login`、`/auth/logout`）。
   *
   * 必须排在鉴权判断**之前**：它们本身就是「问有没有登录」「拿凭据换 Cookie」
   * 「退出」这三个动作，被门挡住就永远开不了门（design D3 的同一条理由）。
   */
  if (
    await handleAuth(req, res, rel, {
      settings: () => store.current,
      sessions: authSessions,
    })
  )
    return;

  /**
   * 还没设登录密码的实例：只放行「设置密码」这一个动作，其余一律 401。
   *
   * `authorized()` 对空凭据返回 false（见 `auth.ts`）——没有密码的实例不再对所有请求
   * 放行。唯一的例外是写入密码本身，否则永远锁不进去（自锁）。放行范围收得很窄：
   * 只有 `POST /settings`，且路由层用 `tokenSetupOnly` 只接受 `apiToken` 一项；
   * GET 一律拒绝，未设置的实例不该把字段清单与库内容发出去。
   */
  if (!settings.apiToken && rel === '/settings' && req.method === 'POST') {
    const handledSetup = await handleSettings(req, res, url, rel, {
      ...settingsRouteOptions(),
      tokenSetupOnly: true,
    });
    if (handledSetup) return;
  }

  /**
   * Cookie 走会话校验（签发、到期、作废都在 `auth-sessions.ts`），Bearer 头仍逐字比对
   * `API_TOKEN`。两条载体的分工见 `auth.ts` 文件头。
   */
  if (!authorized(req, settings, (token) => authSessions.verify(token, settings.apiToken ?? ''))) {
    return json(res, 401, {
      ok: false,
      error: '未授权：请先登录控制台，或提供 Authorization: Bearer <API_TOKEN> / 登录 Cookie',
    });
  }

  /**
   * 记忆：查看统计与长期事实、删除单条、按作用域清除。
   *
   * 排在鉴权之后——这里能看到并删除用户的长期记忆（家住哪、家里谁叫什么），
   * 比工具清单更私密，与 `/config`、`/tools` 同一档。
   */
  if (handleMemory(req, res, url, rel, settings, log)) return;

  /**
   * 设备只读查询（控制台「设备」页）。
   *
   * 排在鉴权之后：这里能看到「用户家里有什么设备、现在耗多少电」，与 `/config`、
   * `/tools`、`/memory/*` 同一档。
   *
   * 只读：本接口只发设备清单与属性读取两类调用，绝不发设置属性或执行指令的请求
   * （spec: 设备接口只读）。写意图的请求在 `handleDevices` 里被拒成 405。
   */
  if (await handleDevices(req, res, url, rel, devices)) return;

  /**
   * 会话（控制台「会话」页）：按静默间隔把 `turns` 切成一段段对话。
   *
   * 排在鉴权之后：这里能看到「用户今天说了什么」，与 `/memory/*` 同一档。
   * 会话是**派生**的，不落表（design D2），所以这里没有任何写路径。
   */
  if (
    handleSessions(req, res, url, rel, {
      enabled: settings.memory.enabled,
      sessions,
      // 与查询器用的是同一个数，只是单位不同（查询器要毫秒）：页面按秒展示
      silenceSeconds: settings.memory.distill.silenceSeconds,
    })
  ) {
    return;
  }

  /**
   * 请求记录（控制台「请求记录」页）：按链路标识回查一次提问的完整过程。
   *
   * 排在鉴权之后：这里能看到「用户今天问了什么、什么时候问的」，与 `/memory/*`、
   * `/sessions` 同一档。只读——记录由问答过程自动产生，不接受外部写入或删除。
   */
  if (
    handleRequests(req, res, url, rel, {
      enabled: settings.requests.enabled,
      requests: () => requests,
    })
  ) {
    return;
  }

  /**
   * 请求上下文（逐字提示词、工具入参与结果、模型输出）。
   *
   * 排在 `/requests` 之后：两者路径前缀重叠（`/requests/<id>/context`），
   * 先让摘要那条判一次，未命中的才落到这里。鉴权档位与摘要相同——
   * 上下文比摘要更接近正文，绝不能比摘要更宽松。
   */
  if (
    handleRequestsContext(req, res, url, rel, {
      enabled: settings.requests.context.enabled,
      contexts: () => contexts,
    })
  ) {
    return;
  }

  /**
   * 设置页（控制台第八页）：读字段清单 + 当前值 + 每项来源 + 无效项；写设置项。
   *
   * 排在鉴权之后：这里能看到密钥的**掩码**与「配没配」，与 `/config`、`/tools`
   * 同一档。字段清单由服务端下发，前端只渲染——理由见 `settings/schema.ts` 的
   * 文件头：生效时机是对实现的断言，两张表迟早会分叉。
   */
  if (await handleSettings(req, res, url, rel, settingsRouteOptions())) {
    return;
  }

  /**
   * 音箱通道的生命周期：读状态、启动、重启。
   *
   * 排在这里（鉴权之后、与 `/settings` 同档）：启动会读账号凭据去登录米家，
   * 状态里也可能带失败原因（例如「找不到设备」会把 did 原样带出来）。
   *
   * 单独一组路由而不是塞进 `/settings`：它是**动作**不是配置，且「启动中」是个
   * 瞬态，要与保存设置的 200/409 语义分开（在途 202、缺配置 409）。
   */
  if (await handleChannel(req, res, rel, channel)) return;

  /**
   * `GET /models`：设置页「获取模型」按钮的只读代理。
   *
   * 排在鉴权之后（地址能透露在用哪家模型服务，与 `/settings` 同档），位置紧挨
   * `/settings` 那一块：这两件事回答的是同一个问题——「现在这套模型配置写得对不对」。
   * 地址与 Key 每次现取，页面刚保存就点也不落一拍。
   */
  if (
    await handleModels(req, res, rel, {
      resolve: () => {
        const secrets = getSecretResolver();
        return {
          baseURL: secrets.get('OPENAI_BASE_URL'),
          apiKey: secrets.get('OPENAI_API_KEY'),
          timeoutMs: store.current.openai.timeoutMs,
        };
      },
    })
  ) {
    return;
  }
  /**
   * 工具清单：读、整份替换、重置，以及调用记录。
   *
   * 与 `/config` 共用同一套鉴权（`Authorization: Bearer <API_TOKEN>`）：能改这份
   * 清单的人本来就等同管理员——声明式工具可以发起任意公网请求（design D3/D4）。
   */
  if (rel === '/tools') {
    if (req.method === 'GET') {
      const described = tools.describe();
      const states = describeToolStates(toolStateContext(settings));

      /**
       * 单条可编辑的条目（tasks 5.5）。
       *
       * 与 `tools`（`describeToolStates` 的合成状态）分开给，因为两者回答的问题不同：
       * `tools` 说「这个工具这次可用吗、为什么不可用」，`entries` 说「清单里写了什么、
       * 归谁所有、能不能编辑」。页面要画单工具表单，只能靠后者。
       *
       * 清单解析不了时给空数组而不是让整个 GET 失败：`lastError` 已经会说明原因，
       * 这时页面仍然需要看清单状态。
       */
      let entries: ReturnType<typeof listEntries> = [];
      try {
        entries = listEntries(described.content);
      } catch {
        // 原文坏到连 loadDoc 都过不去：由 lastError 表达，这里不重复报
      }

      return json(res, 200, {
        ok: !described.error,
        source: described.source,
        path: described.path,
        hotReload: described.hotReload,
        /** 库里没有覆盖、当前用的就是镜像内置清单 */
        builtin: described.builtin,
        reloads: described.reloads,
        lastReloadAt: described.lastReloadAt,
        // 同上：`null` 是「没有错误」，键缺失不是
        lastError: described.error ?? null,
        // 启动时就退回内置：页面要能说清「你改的那份从未生效过」，
        // 而不是只显示一句「最近一次改动未被采纳」
        fallback: described.fallback,
        /** 启动时从旧版 `/data/tools.yaml` 导入过一次 */
        migratedFrom: described.migratedFrom ?? null,
        // 当前清单原文：编辑抽屉要它，否则前端得自己再请求一次
        content: described.content,
        /** 单条清单项：来源、位置、是否关闭、声明原文 */
        entries,
        tools: states,
        records: {
          enabled: settings.tools.records.enabled && calls.available,
          maxRows: settings.tools.records.maxRows,
        },
      });
    }

    if (req.method === 'POST') {
      let body: Record<string, unknown>;
      try {
        body = await readJson(req);
      } catch (error) {
        return json(res, 400, { ok: false, error: (error as Error).message });
      }

      /**
       * 单条工具的增删改与开关（tasks 5.2–5.5）。
       *
       * 走 `settings/tools.ts` 的结构化编辑：只动清单里的那一项，其余条目连同注释
       * 原样留着。与 `ops`（启停/排序）共用同一个写入口 `store.write`，因此
       * 「先校验 → 再写文件 → 再生效」与只读来源的 409 都只有一套行为。
       */
      if (typeof body.action === 'string') {
        const editor = createToolsEditor(tools);
        const fail = (error: unknown) => {
          const status = (error as { status?: number }).status ?? 400;
          return json(res, status, { ok: false, error: (error as Error).message });
        };
        try {
          const declaration = body.declaration;
          const name = typeof body.name === 'string' ? body.name : '';
          let outcome: Awaited<ReturnType<typeof editor.add>>;

          switch (body.action) {
            case 'add':
              outcome = editor.add(
                declaration,
                body.position === undefined ? {} : { position: Number(body.position) },
              );
              break;
            case 'update':
              outcome = editor.update(name, declaration);
              break;
            case 'remove':
              outcome = editor.remove(name);
              break;
            case 'enable':
              outcome = editor.setEnabled(name, true);
              break;
            case 'disable':
              outcome = editor.setEnabled(name, false);
              break;
            default:
              return json(res, 400, {
                ok: false,
                error: 'action 只支持 add / update / remove / enable / disable',
              });
          }

          log.info('通过接口修改单条工具', {
            action: body.action,
            name: outcome.name,
            applied: outcome.applied,
          });

          /**
           * 写进去了但没生效（422）与「校验失败」（400）是两件事：前者文件已变、
           * 当前用的是上一份清单；后者什么都没动。分开报，用户才知道要不要修文件。
           */
          const status = outcome.applied || !outcome.changed ? 200 : 422;
          return json(res, status, {
            ...outcome,
            // 放在展开之后：`outcome` 自己带一个 `ok`（这次编辑是否成功），
            // 而这里要表达的是「最终是否生效」，两者在「写进去了但没采纳」时不同
            ok: status === 200,
            ...(outcome.error
              ? { error: `写入后未能生效，当前仍在用上一份可用清单：${outcome.error}` }
              : {}),
            tools: describeToolStates(toolStateContext(settings)),
          });
        } catch (error) {
          return fail(error);
        }
      }

      const reason =
        typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'api';

      /**
       * 两条提交路径共用同一套顺序（design D7）：先编译校验 → 再写文件 → 再生效。
       * `ops` 那条只是先在**服务端**把操作应用到现有结构上，再走同一条写路径——
       * 前端因此不需要具备 YAML 解析能力。
       */
      let content: string;
      if (typeof body.content === 'string') {
        content = body.content;
      } else if (Array.isArray(body.ops)) {
        try {
          content = applyToolOps(
            tools.describe().content,
            body.ops as Array<Record<string, unknown>>,
          );
        } catch (error) {
          const status = (error as { status?: number }).status ?? 400;
          return json(res, status, { ok: false, error: (error as Error).message });
        }
      } else {
        return json(res, 400, {
          ok: false,
          error: '缺少 content（清单原文）或 ops（启停/排序操作）',
        });
      }

      if (!content.trim()) {
        return json(res, 400, { ok: false, error: '清单内容为空' });
      }

      try {
        const result = tools.write(content, reason);
        log.info('通过接口写入工具清单', {
          applied: result.applied,
          changed: result.changed,
          reason,
        });
        const described = tools.describe();
        return json(res, 200, {
          ok: true,
          changed: result.changed,
          applied: result.applied,
          source: described.source,
          reloads: described.reloads,
          tools: describeToolStates(toolStateContext(settings)),
        });
      } catch (error) {
        const status = (error as { status?: number }).status ?? 400;
        return json(res, status, { ok: false, error: (error as Error).message });
      }
    }

    if (req.method === 'DELETE') {
      try {
        const result = tools.reset();
        log.warn('工具清单已重置为内置版本', { applied: result.applied });
        const described = tools.describe();
        return json(res, 200, {
          ok: true,
          changed: result.changed,
          applied: result.applied,
          source: described.source,
          tools: describeToolStates(toolStateContext(settings)),
        });
      } catch (error) {
        const status = (error as { status?: number }).status ?? 500;
        return json(res, status, { ok: false, error: (error as Error).message });
      }
    }

    return json(res, 405, { ok: false, error: '支持 GET / POST / DELETE' });
  }

  if (rel === '/tools/calls') {
    if (req.method !== 'GET') return json(res, 405, { ok: false, error: '请使用 GET' });

    // 关闭时明确报告「关了」而不是返回空列表：空列表看起来像「没人调用过」
    if (!settings.tools.records.enabled || !calls.available) {
      return json(res, 200, {
        ok: true,
        disabled: true,
        reason: !settings.tools.records.enabled
          ? 'TOOLS_RECORDS_ENABLED=0'
          : '调用记录存储不可用（记忆库打不开或目录不可写）',
      });
    }

    const page = calls.list({
      tool: url.searchParams.get('tool') ?? undefined,
      limit: url.searchParams.get('limit') ?? undefined,
      offset: url.searchParams.get('offset') ?? undefined,
    } as Parameters<typeof calls.list>[0]);

    return json(res, 200, {
      ok: true,
      limit: page.limit,
      offset: page.offset,
      total: page.total,
      calls: page.calls,
      ...(page.error ? { error: page.error } : {}),
    });
  }

  /**
   * 单工具的两件事：试调用（`POST /tools/<name>/try`）与它自己的调用记录
   * （`GET /tools/<name>/calls`，tasks 5.6 / 5.7）。
   *
   * 与 `/tools` 同一档鉴权（上面的闸门已经判过）：试调用会真的向声明里的地址发一次
   * 出站请求，能改清单的人本来就有这个能力。
   *
   * 试调用**不落任何记录**：它不是一次提问，也不写对话历史——记录表用来回答
   * 「这个工具平时有没有被模型用到」，混进手动试调用之后这个问题就没有答案了。
   * 这一点由结构保证：这个路由拿不到记录写入端口。
   */
  if (
    await handleToolActions(req, res, url, rel, {
      try: {
        // 在**清单全量**里找（含被关闭的）：据此才能分开「没有这条工具」与「它被关掉了」
        tool: (name) => findRegisteredTool(name),
        state: (name) => {
          const item = describeToolStates(toolStateContext(settings)).find(
            (entry) => entry.name === name,
          );
          if (!item) return undefined;
          if (isToolDisabled(name)) return { ...item, reason: '已在清单中关闭' };
          return item;
        },
        /**
         * 工具执行上下文每次现取：热加载之后试调用立刻按新配置执行，
         * 否则「页面里刚改完、试一下却还是旧行为」。
         */
        context: () =>
          toolStateContext(settings) as Parameters<
            typeof handleToolActions
          >[4]['try']['context'] extends () => infer T
            ? T
            : never,
      },
      calls: {
        enabled: settings.tools.records.enabled,
        available: calls.available,
        list: (filter) => calls.list(filter as Parameters<typeof calls.list>[0]),
      },
    })
  ) {
    return;
  }

  if (rel === '/say') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '请使用 POST' });
    assertConfigured();
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { ok: false, error: '缺少 text 字段' });
    log.info('POST /say 请求', { text });

    /**
     * 链路记录包住整个播报：`/say` 是一次「让音箱说话」的完整请求，失败也要留痕。
     *
     * `finally` 里收尾，不写在成功分支末尾——播报抛错时最需要这条记录，写在成功
     * 路径上就恰好把它漏掉（spec: 结局如实标注）。
     */
    const opened = openCaptures(requests, contexts, settings);
    const trace = opened?.summary;
    const capture = opened?.capture;
    const startedAt = Date.now();
    trace?.step('receive', { durationMs: 0 });
    // `/say` 没有「问题」，但有「要它念什么」——同样的原话记录让详情页保持一致的形状
    capture?.question(text);
    let error: string | undefined;
    try {
      await speak(text);
      log.info('POST /say 完成', { text });
      trace?.step('speak', { durationMs: Date.now() - startedAt });
    } catch (caught) {
      error = (caught as Error)?.message ?? String(caught);
      trace?.step('speak', { ok: false, durationMs: Date.now() - startedAt, detail: error });
      throw caught;
    } finally {
      /*
       * 只调 `capture.finish`：它内部会把 `finish` 转发给摘要侧（`summary`），
       * 连「上下文关着、只有摘要」的情况也是（那时挂的是转发壳）。再单独调一次
       * `trace.finish` 就是两条记录——列表里会看到一次提问重复出现两行。
       */
      capture?.finish(error ? { outcome: 'failed', error } : { outcome: 'ok' });
    }
    return json(res, 200, { ok: true, spoke: text });
  }

  if (rel === '/ask') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '请使用 POST' });
    assertConfigured();
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { ok: false, error: '缺少 text 字段' });
    const shouldSpeak = body.speak !== false;

    log.info('POST /ask 请求', { text, speak: shouldSpeak });

    /**
     * 一次 `/ask` 一条链路记录（spec: 每条请求携带可回查的链路标识）。
     *
     * 分段只用固定键（`receive` / `tool` / `model` / `speak`），中文名由页面负责——
     * 键要进库，改了会破坏已有记录。
     */
    const opened = openCaptures(requests, contexts, settings);
    const trace = opened?.summary;
    const capture = opened?.capture;
    trace?.step('receive', { durationMs: 0 });
    capture?.question(text);
    let stepStartedAt = Date.now();
    let error: string | undefined;

    try {
      const msg = userMessage(text);
      if (shouldSpeak) {
        // 抢占小爱原生播报，避免两路声音打架
        await MiGPT.speaker.abortXiaoAI().catch(() => false);
      }
      // 真正发起联网搜索前先播一句提示，避免 2-4 秒静默让人以为卡住了。
      // 日志总是记录（便于核对配置是否生效），只有真要出声时才播给音箱：
      // speak=false 的纯文字调用不占用音箱，但搜索本身照常进行。
      const notice = settings.openai.webSearch.notice;
      // 走流式请求：它和语音链路是同一条判定路径（工具交给模型、同轮出结果），
      // 只是这里不需要边生成边播，把流读完取整段文本返回即可。
      // 以前这里用非流式，走的是「规则命中就强制取数」的老路径——
      // 「帮我翻译，明天天气怎么样」正是在那条路上被天气关键词劫持的。
      const reply = await MiGPT.askAI(
        msg,
        notice
          ? {
              onSearchStart: async () => {
                log.info('搜索提示已触发', { notice, speak: shouldSpeak });
                if (shouldSpeak) await speak(notice);
              },
            }
          : undefined,
      );
      trace?.step('model', { durationMs: Date.now() - stepStartedAt });

      const answer = reply.stream ? await reply.stream.result() : reply.text;
      if (!answer) {
        log.warn('POST /ask 失败：模型没有返回内容', { question: text });
        error = '模型没有返回内容';
        trace?.step('model', { ok: false, durationMs: Date.now() - stepStartedAt, detail: error });
        return json(res, 502, { ok: false, error: '模型没有返回内容', question: text });
      }
      log.info('POST /ask 回复', { question: text, answer });

      if (shouldSpeak) {
        stepStartedAt = Date.now();
        await speak(answer);
        trace?.step('speak', { durationMs: Date.now() - stepStartedAt });
      }
      state.messagesHandled += 1;
      capture?.answer(answer, 'model');
      return json(res, 200, { ok: true, question: text, answer, spoke: shouldSpeak });
    } catch (caught) {
      error = (caught as Error)?.message ?? String(caught);
      // 哪一段炸了就把哪一段标红，前序成功环节保持原样
      trace?.step('model', { ok: false, durationMs: Date.now() - stepStartedAt, detail: error });
      throw caught;
    } finally {
      // 同上：`capture.finish` 自己会转发给摘要，不要两边都调
      capture?.finish(error ? { outcome: 'failed', error } : { outcome: 'ok' });
    }
  }

  // 清单里写**完整可用地址**（带接口前缀）：让调用方照着复制就能用，
  // 而不是先看到 `/health` 再自己补前缀——补错了只会在下一轮换来另一个 404。
  const api = apiBase(settings.basePath);
  return json(res, 404, {
    ok: false,
    error: '未知路径',
    endpoints: [
      `GET  ${api}/health`,
      `POST ${api}/say  {text}`,
      `POST ${api}/ask  {text, speak?}`,
      `GET  ${api}/memory/stats`,
      `GET  ${api}/memory/facts`,
      `DELETE ${api}/memory/facts?key=<键>[&value=<值>]`,
      `POST ${api}/memory/clear  {keepTurns?}`,
      `GET  ${api}/memory/fragment?q=<一句话>`,
    ],
  });
}

/**
 * 启动流程。
 *
 * 顺序有意为之：**先读配置、再应用日志设置、最后起 HTTP**——
 * 日志级别来自设置库，必须赶在第一条日志之前生效；而 HTTP 先起来，
 * 是为了凭据没配好时也能通过 /health 看到缺什么，而不是崩溃重启。
 */
async function main() {
  // 配置来自设置库（`settings.db` 的 `config` 表）；库里没有的键取代码默认值。
  const store = new ConfigStore({ log });
  const settings = store.current;

  applyLogSettings(settings.log);
  state.invalid = settings.invalid;

  /**
   * 词表要在引擎启动前装配好。
   *
   * `MiGPT.start` 之后规则判定已经可能被触发（第一条消息随时会到），那时再换词表
   * 会让第一批回答按旧清单判断。与工具清单同理：先就绪，再开闸。
   */
  syncWordlists(store.overrides);

  /**
   * 工具清单：住在设置库里（与四类词表一致）；`TOOLS_FILE` 只是只读挂载。
   *
   * 坏清单只告警、不让服务起不来——普通问答不依赖工具（spec: 写坏了不影响服务）。
   */
  /**
   * 声明式工具读变量的来源：进程环境叠加库内工具变量。
   *
   * 必须在 `ToolsStore` 构造**之前**装好：构造函数里就会解析并 `applyToolRegistry`，
   * 而声明式工具在那一步就把「从哪读变量」固定下来了（`createHttpTool(decl, { env })`）。
   * 装晚了，第一次启动的清单会一直读不到库里的变量，直到有人改动清单才恢复。
   *
   * 传的是**函数**而不是一份合并好的对象：注册表每次读变量都会调它，于是页面里
   * 填完变量、下一次命中就带上新值，不需要等清单重新解析。
   */
  const toolEnv = getToolEnvStore({ log });
  setToolEnvView(() => toolEnv.env());

  const settingsDb = openSettingsDb({ file: settingsDbFileFromEnv(), log });
  const tools = new ToolsStore({ db: settingsDb, log });

  const toolDescription = tools.describe();
  const toolNames = describeToolStates(toolStateContext(settings)).map((item) => item.name);
  log.info('工具清单已就绪', {
    source: toolDescription.source,
    path: toolDescription.path,
    hotReload: toolDescription.hotReload,
    tools: toolNames,
  });
  if (toolDescription.migratedFrom) {
    log.info('工具清单已从旧版文件迁移进设置库', { from: toolDescription.migratedFrom });
  }
  if (toolDescription.error) {
    log.error('工具清单有问题，本次按内置清单提供工具', {
      path: toolDescription.path,
      error: toolDescription.error,
    });
  }

  /**
   * 调用记录：与记忆共用 `memory.db`（design D5）。
   *
   * 三种情况会关掉记录，都不影响工具本身：配置显式关闭、库打不开、目录不可写。
   * `createToolCallStore` 总是返回对象，所以下面不必判空。
   */
  const calls = createToolCallStore({
    dir: settings.memory.dir,
    maxRows: settings.tools.records.maxRows,
    log,
  });

  /**
   * 设备只读查询。
   *
   * 配置每次调用现取（`resolve`）：这个实例活在进程里，而配置可热加载——构造时抓
   * 一份快照的话，用户在页面上把 `devices.enabled` 打开之后，页面仍会说「已关闭」，
   * 而那句话偏偏就是让人去改配置的。
   *
   * 会话也现取：米家登录发生在引擎 `start()` 里，晚于这里。
   */
  const devices = createDevices({
    resolve: () => ({
      enabled: store.current.devices.enabled,
      minIntervalSeconds: store.current.devices.minIntervalSeconds,
      // 超时沿用设备问答那两个值：同一批 RPC，口径不该分叉
      queryTimeout: store.current.openai.homeDevice.queryTimeout,
      specTimeout: store.current.openai.homeDevice.specTimeout,
    }),
    session: () => {
      const miot = MiService.MiOT;
      if (!miot) return undefined;
      return {
        getDevices: () => miot.getDevices(),
        readProperties: (did, props, datasource) => miot.readProperties(did, props, datasource),
      };
    },
    // 只报变量名，不含取值：页面上要能照着去补配置
    missingEnv: () => state.missing,
    log,
  });
  /**
   * 工具调用往两边各写一份，各自判各自的开关。
   *
   * - 摘要侧（`tool_calls` 表）：只看「调了几次、成没成」，开关是 `tools.records`；
   * - 上下文侧（`request_contexts` 表）：要完整入参与结果，开关是 `requests.context`。
   *
   * 两边都关时返回 `undefined`：引擎侧据此完全不做记录，与引入记录之前一致。
   * **任何时候都返回一个函数也可以**，但省掉一层调用更接近「没这个功能」。
   */
  const recordToolCall =
    settings.tools.records.enabled && calls.available
      ? (entry: Parameters<typeof calls.record>[0]) => {
          calls.record(entry);
          currentCapture<RequestCapture>()?.toolCall(entry);
        }
      : (entry: Parameters<typeof calls.record>[0]) => {
          // 摘要关掉时上下文仍可能要：完整入参与结果是「为什么这么答」的核心证据
          currentCapture<RequestCapture>()?.toolCall(entry);
        };

  /**
   * 模型输入输出：只喂上下文侧。
   *
   * 摘要侧不看这个——它只关心「模型作答是否完成」，由调用方的 `model` 分段表达。
   * 这里不判开关：开关关闭时 `currentCapture()` 就是 `undefined`，判断只在
   * `openCaptures` 一处，避免两个地方对「开没开」各有理解。
   */
  const recordPrompt = (entry: PromptRecord) => {
    currentCapture<RequestCapture>()?.modelCall(entry);
  };
  if (!recordToolCall) {
    log.warn('工具调用记录已关闭，工具照常执行', {
      reason: !settings.tools.records.enabled ? 'TOOLS_RECORDS_ENABLED=0' : '存储不可用',
    });
  }

  /**
   * 会话查询器。
   *
   * 每次请求现取一份：静默阈值（`memory.distill.silenceSeconds`）与保留窗口都可热
   * 加载，构造时抓快照会让「改了配置但会话边界没变」变成一个查不出的问题。它与蒸馏
   * 共用同一个静默阈值，两处分段规则才不会分叉。
   */
  const sessions = () =>
    createSessions({
      dir: store.current.memory.dir,
      // 作用域取 `MI_DID`：记忆是「某个音箱的对话」，换音箱不该接着上一台的上下文
      scope: store.current.mi.did,
      silenceMs: store.current.memory.distill.silenceSeconds * 1000,
      // 会话页的可见范围 = 历史保留期，不是恢复窗口（`ttlSeconds`）。
      // 两者的差别正是这个设置要修的那件事：保留 90 天，但重启只接回 10 分钟。
      ttlMs: historyRetentionMs(store.current.memory.historyRetention),
      log,
    });

  /**
   * 登录会话。
   *
   * 与设置同库（`settings.db`）：连接按路径缓存，这里再开一次拿到的就是 `ConfigStore`
   * 用的同一个句柄，不会多一个文件。库不可用时退化为进程内会话（重启即全失效），
   * 详见 `auth-sessions.ts` 文件头。
   */
  const authSessions = createAuthSessions({
    db: openSettingsDb({ file: settingsDbFileFromEnv(), log }),
    log,
  });

  /**
   * 请求记录存储：一次提问一行，与记忆、工具调用共用 `memory.db`。
   *
   * 与 `sessions` 不同，这里**构造一次就够**：保留上限只在进程启动时读一次，页面上
   * 改 `REQUESTS_MAX_ROWS` 之后旧实例的淘汰阈值不会跟着变——但改这项本来就伴随一次
   * 重启才自然（否则「上限变了、旧行什么时候清」没有确定答案）。每次现取一份反而会
   * 让 `prunedThrough` 水位反复归零，「已淘汰」与「不存在」的区分就失效了。
   */
  const requests = createRequestStore({
    dir: settings.memory.dir,
    maxRows: settings.requests.maxRows,
    log,
  });

  /**
   * 请求上下文：逐字提示词、工具入参与结果、模型输出。
   *
   * 上限走 `resolve` 现取（与 `devices`、`sessions` 同一条理由）：`maxTraces` 与
   * `maxChars` 都能在设置页改、保存即生效；构造时抓快照会让「调大了还是被截断」
   * 变成一个只能靠重启才能验证的谜。
   *
   * 脱敏也在这里完成：正文是一个大字符串，日志层按字段名打码的办法不适用，
   * 所以从凭据解析器取当前已知的取值做字面替换。
   */
  const contexts = createContextStore({
    dir: settings.memory.dir,
    resolve: () => ({
      maxTraces: store.current.requests.context.maxTraces,
      maxChars: store.current.requests.context.maxChars,
    }),
    redact: (text) => {
      let out = text;
      const secrets = getSecretResolver();
      for (const name of kNownSecretNames) {
        const value = secrets.get(name);
        // 太短的值不做替换：一是几乎必然误伤正常文本，二是它本来也不像凭据
        if (value && value.length >= 6) out = out.split(value).join('***');
      }
      return out;
    },
    log,
  });
  if (!settings.requests.context.enabled || !contexts.available) {
    log.warn('请求上下文采集已关闭，问答照常进行（控制台详情页会显示关闭原因）', {
      reason: !settings.requests.context.enabled ? 'REQUESTS_CONTEXT_ENABLED=0' : '存储不可用',
    });
  }

  /**
   * 语音入口用的采集器工厂（交给 `createConfig` 注入进引擎）。
   *
   * 与 HTTP 入口共用 `openCaptures`：两个入口的记录形状、开关判断、挂载方式
   * 只有这一份，否则「语音那条的记录少了一段」会变成一个查不出的偏差。
   */
  /**
   * 语音入口的采集器。
   *
   * `source: 'voice'` 让请求记录里能看出这一条是「对音箱说的」——以前它与接口
   * 提问在记录里长得一模一样。
   */
  const openCapturesFor = (current: AppSettings, traceId: string) => {
    if (!traceId) return undefined;
    return openCaptures(requests, contexts, current, traceId, { source: 'voice' })?.capture;
  };
  if (!settings.requests.enabled || !requests.available) {
    log.warn('请求记录已关闭，问答照常进行（控制台「请求记录」页将显示关闭原因）', {
      reason: !settings.requests.enabled ? 'REQUESTS_RECORDS_ENABLED=0' : '存储不可用',
    });
  }

  const described = store.describe();
  if (settings.configFile.error) {
    log.error('设置库里的配置有问题，本次按默认值启动', {
      storage: described.storage,
      error: settings.configFile.error,
    });
  } else {
    log.info('配置已就绪', {
      storage: described.storage,
      available: described.available,
      overrides: store.overrides.size,
    });
  }
  if (!described.available) {
    log.warn('设置库不可用，配置只能来自代码默认值与环境变量，页面保存会被拒绝');
  }

  /**
   * 音箱通道的生命周期。
   *
   * 构造在这里（HTTP 路由要用它），启动放在监听之后：`listen` 先起来，页面在登录
   * 期间也能看到「启动中」，而不是整个进程等米家登录完才响应。
   *
   * 依赖全部现取现算：`missing`/`createConfig` 都用 `store.current`，于是「页面保存后
   * 再点启动」读到的是保存后的配置，不需要重建这个实例。凭据指纹在组装成功时同步，
   * 热加载与重启共用同一个比对口径。
   */
  const channel = createChannel({
    missing: () => describeMissing(store.current).map((item) => item.name),
    createConfig: () =>
      createConfig(store.current, log, recordToolCall, recordPrompt, (traceId) =>
        openCapturesFor(store.current, traceId),
      ),
    start: (config, options) =>
      MiGPT.start(config as MiGPTConfig, {
        onReady: () => {
          // 启动 / 重启成功后同步指纹：否则下一次热加载必然判成「凭据变了」，白断连接池。
          // 登录成功这一刻的配置就是引擎实际在用的那份。
          state.credentialsFingerprint = clientCredentialFingerprint(store.current.openai.model);
          options.onReady();
        },
      }),
    stop: () => MiGPT.stop(),
    // `MiService` 是模块级单例：不清的话新账号可能沿用旧会话，换 did 时设备对象仍是上一台
    resetLogin: () => MiService.reset(),
    log,
  });

  /**
   * 旧版本把运行期配置写在 `/data/app.yaml`；本版本只从设置库读，那份从此成为孤儿。
   * 删用户的数据是危险动作、读它会让真相重新分裂，所以只探测并告警——否则升级后
   * 用户只会看到页面一片默认值，却不知道为什么原先的配置不生效了。
   */
  for (const file of described.legacyFiles) {
    log.warn('检测到旧版本的配置文件，本版本不再读取，页面显示的是设置库/defaults', {
      found: file,
      hint: '确认页面上的配置无误后可以删除这个文件；改配置请到控制台设置页',
    });
  }

  if (settings.invalid.length > 0) {
    // 逐条列出写错的项，用户改配置时不用猜
    for (const item of settings.invalid) log.warn('设置项无效，已使用默认值', { item });
  }

  // 热加载：库里的配置一变就重新读，把日志级别与新配置应用到正在运行的引擎上。
  // 不重启 Pod、也不重启消息轮询——轮询是死循环，再调 start() 会多出一条线程。
  store.onReload((next) => {
    applyLogSettings(next.log);
    state.invalid = next.invalid;

    /**
     * 缺失项随每次重载重算。
     *
     * 以前只在 `main()` 里算一次，于是「页面里填好模型 Key」→ 配置热加载成功 →
     * `/health` 照旧报缺 → `/api/ask` 继续 503，只有重启才能让服务承认已经配好了。
     * 这一行让「保存即生效」对健康信息也成立。
     */
    const missingDetail = describeMissing(next);
    state.missingDetail = missingDetail;
    state.missing = missingDetail.map((item) => item.name);

    if (next.configFile.error) {
      log.error('设置库里的配置有问题，继续沿用上一份好的配置', {
        error: next.configFile.error,
      });
      return;
    }

    log.info('配置已热更新', {
      storage: 'settings.db',
      location: next.profile.location || '(未配置)',
      invalid: next.invalid.length,
    });
    for (const item of next.invalid) log.warn('设置项无效，已使用默认值', { item });

    /**
     * 四类词表与 `AppSettings` 分开生效：它们在 `@mi-gpt/openai` 的模块状态里，
     * 不走读取器。放在同一个回调里是为了「保存一次 = 全部生效」——写库成功后
     * `reload` 才通知到这里，词表这一侧的问题会先于下面那一步暴露出来。
     */
    syncWordlists(store.overrides);

    /**
     * 通道没在跑就不必往引擎送配置：`applyConfig` 会重建 `ChatBot`，而在没启动时
     * 那份 `config` 还没人用。启动时会按 `store.current` 现组装，不会漏掉这次保存。
     *
     * 具体的「就绪才送 / 凭据变了才重建客户端 / 组装失败不弄坏在跑的引擎」在
     * `live-config.ts`——那里能被测试直接打到。
     */
    const result = applyLiveConfig({
      settings: next,
      channelState: channel.status().state,
      // 热加载时把「当前这份」回调也送进去：Windows 换成新库、或用开关关掉记录时
      // 只有这一处会重新组装配置，漏传的话记录会继续往旧库写。
      createConfig: () =>
        createConfig(next, log, recordToolCall, recordPrompt, (traceId) =>
          openCapturesFor(next, traceId),
        ),
      applyConfig: (config, options) => MiGPT.applyConfig(config, options),
      fingerprint: () => clientCredentialFingerprint(next.openai.model),
      currentFingerprint: state.credentialsFingerprint,
      log,
    });
    if (result.applied) state.credentialsFingerprint = result.fingerprint;
  });

  const server = createServer((req, res) => {
    /**
     * 每个 HTTP 请求一条链路（design D5）。
     *
     * 包里用 `AsyncLocalStorage`，所以这次 `run` 之内的任意深度——工具执行、模型
     * 作答、播报——用 `currentTraceId()` 都取到同一个标识，**不必给任何函数加参数**。
     *
     * 外部调用方可以用 `X-Trace-Id` 自带标识（跨进程接上它自己的链路）；形状不合法
     * 时忽略并重新生成，否则会写出一个永远查不到的标识。
     */
    runWithTrace(
      () =>
        handler(
          req,
          res,
          store,
          tools,
          calls,
          devices,
          sessions,
          authSessions,
          requests,
          contexts,
          channel,
        ).catch((error) => {
          const message = (error as Error)?.message ?? String(error);
          const status = (error as { status?: number })?.status ?? 500;
          log.error('请求处理失败', { method: req.method, url: req.url, status, err: error });
          if (!res.headersSent) json(res, status, { ok: false, error: message });
          else res.end();
        }),
      req.headers['x-trace-id'],
    );
  });

  server.listen(settings.port, '0.0.0.0', () => {
    log.info('HTTP API 已启动', {
      address: `0.0.0.0:${settings.port}`,
      auth: settings.apiToken ? 'token' : 'none',
      configStorage: described.storage,
      configAvailable: described.available,
    });
  });

  state.missingDetail = describeMissing(settings);
  state.missing = state.missingDetail.map((item) => item.name);

  /**
   * 配置齐了就自动启动一次，不齐则什么都不做——**但不 return**。
   *
   * 以前缺配置时在这里 `return`，把 HTTP 服务的退出、信号处理、通道启动全绑在
   * 「启动那一刻配置齐不齐」上，于是之后在页面里补完配置也再没有入口启动通道。
   * 现在缺配置只是「不自动启动」：服务照常在线，页面可以补配置、再点「启动通道」。
   */
  if (state.missing.length > 0) {
    log.warn('配置不完整，音箱通道暂不自动启动', { missing: state.missing });
    log.warn('补齐后在页面上点「启动通道」即可工作；/health 可随时查看缺失项');
  } else {
    // 启动是异步的，失败落进通道状态（/health、GET /channel 都能看到），不让进程崩掉
    channel.start().catch((error) => {
      log.error('音箱通道启动失败', { err: error });
    });
    log.info('正在启动音箱通道，连接小米服务…');
  }

  const shutdown = (signal: string) => {
    log.info('收到退出信号，正在关闭…', { signal });
    server.close(() => process.exit(0));
    channel.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
