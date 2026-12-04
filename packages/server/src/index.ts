import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

import type { IMessage } from '@mi-gpt/chat';
import { MiGPT, MiService } from '@mi-gpt/next';
import {
  describeToolStates,
  describeWordlists,
  findRegisteredTool,
  isToolDisabled,
  setToolEnvView,
} from '@mi-gpt/openai';
import { applyLogSettings, createLogger, logConfig } from '@mi-gpt/utils/log';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { authorized } from './auth.js';
import { apiBase, apiRelativePath, joinBase } from './base-path.js';
import {
  type AppSettings,
  clientCredentialFingerprint,
  createConfig,
  describeSecretSources,
  missingEnv,
} from './config.js';
import { handleConsole } from './console.js';
import { handleDevices } from './devices-route.js';
import { type Devices, createDevices } from './devices.js';
import { handleMemory } from './memory/routes.js';
import { createToolCallStore } from './memory/toolcalls.js';
import { handleRequests } from './requests-route.js';
import {
  type RequestStore,
  type RequestTrace,
  createRequestStore,
  createRequestTrace,
} from './requests.js';
import { ConfigStore, ensureSeeded } from './runtime.js';
import { handleSettings } from './settings-route.js';
import { getSecretResolver } from './settings/secrets.js';
import { getToolEnvStore } from './settings/tool-env.js';
import { createToolsEditor, envRefsByTool, listEntries } from './settings/tools.js';
import { handleSessions } from './sessions-route.js';
import { type Sessions, createSessions } from './sessions.js';
import { ToolsStore } from './tools-store.js';
import { handleToolActions } from './tools-route.js';
import { currentTraceId, runWithTrace } from './trace.js';

const log = createLogger('server');

/** 轮询与音箱通道的实时状态，供 /health 报告 */
const state = {
  speaker: { ready: false, error: undefined as string | undefined },
  /** 配置不全时的缺失变量名；有值说明服务在线但还不能真正工作 */
  missing: [] as string[],
  /** 配置文件里写错的项（环境变量名或 JSON 路径 + 期望类型） */
  invalid: [] as string[],
  /** 音箱通道是否已按当前配置启动；决定热加载要不要重建引擎配置 */
  engineReady: false,
  /**
   * 当前生效的凭据指纹。
   *
   * 热加载时拿新指纹与它比：一样就不重建模型客户端（重建会丢掉连接池与
   * keep-alive），不一样才重建。存指纹而不是明文，理由见
   * `clientCredentialFingerprint`。
   */
  credentialsFingerprint: '',
  startedAt: Date.now(),
  messagesHandled: 0,
};

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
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
 * 为一次对话请求开一条链路记录。
 *
 * 返回 `undefined` 有三种原因，调用方都不必区分：采集被关掉、存储不可用、当前不在
 * 任何链路里（`currentTraceId()` 取不到）。三种情况下的正确行为都是「照常问答、
 * 只是不留痕」，所以统一收成 `undefined`，下面每个 `trace?.step()` 都自然退化成空操作。
 *
 * **只挂在对话入口**（`/ask`、`/say`、音箱消息），不挂在每个 HTTP 请求上：控制台每次
 * 打开页面都会打 `/health`、`/config`，把那些也记进来会让记录页被轮询刷满，
 * 「刚才那一声」反而找不到了。
 */
function openTrace(store: RequestStore, enabled: boolean): RequestTrace | undefined {
  if (!enabled) return undefined;
  const traceId = currentTraceId();
  if (!traceId) return undefined;
  return createRequestTrace(store, { traceId });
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
  requests: RequestStore,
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
    const configured = state.missing.length === 0;
    // start() 是常驻轮询循环，永远不会 resolve，所以这里直接看通道是否已初始化
    const speakerReady = !!(MiGPT.MiOT && MiGPT.MiNA);
    const described = store.describe();
    return json(res, 200, {
      ok: configured && speakerReady,
      configured,
      // 只返回变量名，不含任何值
      missingEnv: state.missing,
      /**
       * 每项凭据的来源：`env` / `store` / 缺失。
       *
       * 为什么带这一段：页面上配好了 Key、`missingEnv` 却还在报缺，或反过来
       * 「明明部署时设了环境变量、生效的却是别处的旧值」——只有把来源摊开才查得动。
       *
       * **不含掩码**：`/health` 免鉴权（探活脚本在打），末四位也不该免费给出去。
       * 需要掩码的地方是设置接口，那里过一次鉴权。
       */
      credentialSources: describeSecretSources(),
      // 配置文件的状态：没挂是正常的，写错了要能看见
      configFile: settings.configFile,
      // 运行期配置：在哪份文件上、能不能热更新、改过几次
      runtimeConfig: {
        path: described.path,
        source: described.source,
        hotReload: described.hotReload,
        mtime: described.mtime,
        reloads: described.reloads,
        lastReloadAt: described.lastReloadAt,
        lastReason: described.lastReason,
        error: described.error,
      },
      invalidConfig: state.invalid,
      log: logConfig(),
      // 地区影响提示词和搜索词，配错了不容易发现，直接列出来
      location: settings.profile.location || '(未配置)',
      // 词表来源与实际条数：只改挂载点没改环境变量（或反过来）时，这里会
      // 立刻显示 source=builtin，不用去翻启动日志
      wordlists: describeWordlists(),
      // 工具清单：来源、能不能热更新、改过几次、有几条可用。
      // 只加这一段，上面的键一个都不动（spec: 既有字段逐字不变）。
      tools: (() => {
        const described = tools.describe();
        const states = describeToolStates(toolStateContext(settings));
        return {
          source: described.source,
          path: described.path,
          hotReload: described.hotReload,
          reloads: described.reloads,
          // 没有错误时显式给 null，不要靠「键缺失」表达：控制台判 `lastError`
          // 是否存在来决定显不显示告警，键时有时无会让两个接口的行为对不上
          lastError: described.error ?? null,
          count: states.filter((item) => item.available).length,
          records: { enabled: settings.tools.records.enabled && calls.available },
        };
      })(),
      uptimeSeconds: Math.round((Date.now() - state.startedAt) / 1000),
      speaker: { ready: speakerReady, error: state.speaker.error },
      messagesHandled: state.messagesHandled,
      /**
       * 当前生效的挂载前缀与接口前缀。
       *
       * 放在 `/health` 而不是只放在 `/config`：核对反向代理是否配对时，最想看的
       * 是「服务自己认为自己在哪」，而 `/health` 是唯一免鉴权、探活脚本也在打的
       * 那个地址。两个值都由配置派生，不额外读盘。
       */
      basePath: settings.basePath,
      apiPrefix: apiBase(settings.basePath),
    });
  }

  if (!authorized(req, settings)) {
    return json(res, 401, { ok: false, error: '未授权：请提供 Authorization: Bearer <API_TOKEN>' });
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
   * 设置页（控制台第八页）：读字段清单 + 当前值 + 每项来源 + 无效项；写设置项。
   *
   * 排在鉴权之后：这里能看到密钥的**掩码**与「配没配」，与 `/config`、`/tools`
   * 同一档。字段清单由服务端下发，前端只渲染——理由见 `settings/schema.ts` 的
   * 文件头：生效时机是对实现的断言，两张表迟早会分叉。
   *
   * 密钥只回掩码：能登录控制台不等于能拿走所有 Key（design D3）。
   *
   * `read()` 是函数而不是快照：写入要拿「此刻」的文件原文做定向更新的基础，写完
   * 还要再读一次来回显——缓存一份会让页面显示的值与真正生效的值差一拍。
   */
  if (
    await handleSettings(req, res, url, rel, {
      read: () => {
        const d = store.describe();
        return {
          settings: store.current,
          fileContent: d.content ?? '',
          config: {
            path: d.path,
            source: d.source,
            hotReload: d.hotReload,
            mtime: d.mtime,
            invalid: d.invalid,
            loaded: d.loaded,
            error: d.error,
          },
        };
      },
      secrets: getSecretResolver(),
      writeConfig: (content, reason) => store.write(content, reason),
      /**
       * 密钥写进 `settings.db` 之后必须强制重算一次配置。
       *
       * 原因：`apiToken`、`openai.amap.apiKey` 是**加载期**从解析器取的，而密钥不在
       * `app.yaml` 里——文件一个字节都没变，`reload()` 会以「内容没变」提前返回，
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
      },
    })
  ) {
    return;
  }

  // 运行期配置：读、写、重置。有了它，改配置不必进容器、也不必重建 Pod。
  if (rel === '/config') {
    if (req.method === 'GET') {
      const described = store.describe();
      return json(res, 200, {
        ok: !described.error,
        ...described,
      });
    }

    if (req.method === 'POST') {
      if (!store.hotReload) {
        return json(res, 409, {
          ok: false,
          error: `当前配置来自 ${store.source}，不支持通过接口改写；请设 CONFIG_FILE 指向持久卷上的文件`,
        });
      }

      const raw = await readBody(req, 1024 * 256);
      const contentType = String(req.headers['content-type'] ?? '');
      let content = raw;
      let reason = 'api';

      if (contentType.includes('json')) {
        // 流只能读一次：这里直接用已读到的原文解析，不能再去 readBody
        let body: Record<string, unknown>;
        try {
          body = raw.trim() ? JSON.parse(raw) : {};
        } catch {
          return json(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return json(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
        }
        const value = (body as Record<string, unknown>).content;
        if (typeof value !== 'string') {
          return json(res, 400, { ok: false, error: '缺少 content 字段（完整 YAML 文本）' });
        }
        content = value;
        const reasonValue = (body as Record<string, unknown>).reason;
        if (typeof reasonValue === 'string' && reasonValue.trim()) reason = reasonValue.trim();
      }

      if (!content.trim()) {
        return json(res, 400, { ok: false, error: '配置内容为空' });
      }

      const result = await store.write(content, reason);
      log.info('通过接口写入配置', {
        applied: result.applied,
        changed: result.changed,
        error: result.error,
      });

      // 三种结局要分开：
      // - 内容没变（changed=false）：200，重复提交同一份不是错误；
      // - 写进去并被采纳（applied=true）：200；
      // - 写进去了但没被采纳（解析失败）：422，保留的是上一份好的配置。
      const ok = result.applied || (result.changed === false && !result.error);
      return json(res, ok ? 200 : 422, {
        ok,
        changed: result.changed,
        applied: result.applied,
        error: result.error,
        invalid: result.invalid,
        runtimeConfig: (() => {
          const d = store.describe();
          return {
            path: d.path,
            source: d.source,
            reloads: d.reloads,
            lastReloadAt: d.lastReloadAt,
            lastReason: d.lastReason,
          };
        })(),
      });
    }

    if (req.method === 'DELETE') {
      const result = await store.reset();
      log.warn('配置已重置为 ConfigMap 种子', { applied: result.applied });
      return json(res, 200, { ok: true, changed: result.changed, invalid: result.invalid });
    }

    return json(res, 405, { ok: false, error: '支持 GET / POST / DELETE' });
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
        mtime: described.mtime,
        reloads: described.reloads,
        lastReloadAt: described.lastReloadAt,
        // 同上：`null` 是「没有错误」，键缺失不是
        lastError: described.error ?? null,
        // 启动时就退回内置：页面要能说清「你改的那份从未生效过」，
        // 而不是只显示一句「最近一次改动未被采纳」
        fallback: described.fallback,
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
                body.position === undefined
                  ? {}
                  : { position: Number(body.position) },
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
        context: () => toolStateContext(settings) as Parameters<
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
    const trace = openTrace(requests, settings.requests.enabled);
    const startedAt = Date.now();
    trace?.step('receive', { durationMs: 0 });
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
      trace?.finish(error ? { outcome: 'failed', error } : { outcome: 'ok' });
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
    const trace = openTrace(requests, settings.requests.enabled);
    trace?.step('receive', { durationMs: 0 });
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
      return json(res, 200, { ok: true, question: text, answer, spoke: shouldSpeak });
    } catch (caught) {
      error = (caught as Error)?.message ?? String(caught);
      // 哪一段炸了就把哪一段标红，前序成功环节保持原样
      trace?.step('model', { ok: false, durationMs: Date.now() - stepStartedAt, detail: error });
      throw caught;
    } finally {
      trace?.finish(error ? { outcome: 'failed', error } : { outcome: 'ok' });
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
 * 日志级别写在配置文件里，必须赶在第一条日志之前生效；而 HTTP 先起来，
 * 是为了凭据没配好时也能通过 /health 看到缺什么，而不是崩溃重启。
 */
async function main() {
  // 首次启动把 ConfigMap 里的种子拷到持久卷：之后持久卷上那份才是真相，
  // 重新部署不会把用户改过的内容盖回去。
  const seed = ensureSeeded();
  const store = new ConfigStore();
  const settings = store.current;

  applyLogSettings(settings.log);
  state.invalid = settings.invalid;

  /**
   * 工具清单：按「`TOOLS_FILE` → `/data/tools.yaml` → 内置」取值，首启播种一次。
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

  const tools = new ToolsStore({
    file: settings.tools.file,
    log,
  });
  tools.startWatching();

  const toolDescription = tools.describe();
  const toolNames = describeToolStates(toolStateContext(settings)).map((item) => item.name);
  log.info('工具清单已就绪', {
    source: toolDescription.source,
    path: toolDescription.path,
    hotReload: toolDescription.hotReload,
    tools: toolNames,
  });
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
  const recordToolCall =
    settings.tools.records.enabled && calls.available
      ? (entry: Parameters<typeof calls.record>[0]) => calls.record(entry)
      : undefined;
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
      scope: process.env.MI_DID ?? '',
      silenceMs: store.current.memory.distill.silenceSeconds * 1000,
      ttlMs: store.current.memory.ttlSeconds * 1000,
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
  if (!settings.requests.enabled || !requests.available) {
    log.warn('请求记录已关闭，问答照常进行（控制台「请求记录」页将显示关闭原因）', {
      reason: !settings.requests.enabled ? 'REQUESTS_RECORDS_ENABLED=0' : '存储不可用',
    });
  }

  if (seed.seeded) {
    log.info('已把配置种子复制到持久卷，之后改这份即可热更新', {
      from: seed.from,
      to: seed.to,
    });
  } else if (seed.error) {
    log.warn('复制配置种子失败，本次直接用 ConfigMap 里的那份', { error: seed.error });
  }

  const described = store.describe();
  if (settings.configFile.error) {
    log.error('配置文件有问题，本次按默认值启动', {
      path: settings.configFile.path,
      error: settings.configFile.error,
    });
  } else if (settings.configFile.loaded) {
    log.info('已加载配置文件', { path: settings.configFile.path, source: described.source });
  }

  // 硬切换的典型故障：文件名没跟着改。独立于上面的报错分支，因为它和
  // 「CONFIG_FILE 指向的路径不存在」是同一件事的两面，两条都该看见。
  if (settings.configFile.legacyFile) {
    log.warn('检测到旧的 JSON 配置文件，但本版本只读 YAML，配置未生效', {
      expected: settings.configFile.path,
      found: settings.configFile.legacyFile,
      hint: '把 ConfigMap 的键名、挂载点和 CONFIG_FILE 一起改成 app.yaml',
    });
  }

  if (settings.invalid.length > 0) {
    // 逐条列出写错的项，用户改配置时不用猜
    for (const item of settings.invalid) log.warn('配置文件项无效，已使用默认值', { item });
  }

  // 热加载：文件一变就重新读，把日志级别与新配置应用到正在运行的引擎上。
  // 不重启 Pod、也不重启消息轮询——轮询是死循环，再调 start() 会多出一条线程。
  store.onReload((next) => {
    applyLogSettings(next.log);
    state.invalid = next.invalid;

    if (next.configFile.error) {
      log.error('配置文件有问题，继续沿用上一份好的配置', {
        path: next.configFile.path,
        error: next.configFile.error,
      });
      return;
    }

    log.info('配置已热更新', {
      path: next.configFile.path,
      location: next.profile.location || '(未配置)',
      invalid: next.invalid.length,
    });
    for (const item of next.invalid) log.warn('配置文件项无效，已使用默认值', { item });

    if (!state.engineReady) return;
    try {
      // 热加载时把「当前这份」回调也送进去：Windows 换成新库、或用开关关掉记录时
      // 只有这一处会重新组装配置，漏传的话记录会继续往旧库写。
      /**
       * 只有凭据真的变了才重建模型客户端。
       *
       * `OpenAI.init` 里是 `this._client ??= new OpenAIClient(...)`：客户端已存在时，
       * 新 `apiKey` 会被**完全忽略**。所以换了 Key 必须先把客户端扔掉，否则页面上
       * 显示新 Key、请求还带旧的——症状只有 401 或计费落在旧账号，几乎查不出来。
       *
       * 反过来也不能每次都重建：启动后大部分热加载改的是提示词、开关这类东西，
       * 每次都重建会白白切断连接池与 keep-alive。
       */
      const fingerprint = clientCredentialFingerprint(next.openai.model);
      const credentialsChanged = fingerprint !== state.credentialsFingerprint;
      MiGPT.applyConfig(createConfig(next, log, recordToolCall), { credentialsChanged });
      state.credentialsFingerprint = fingerprint;
      log.info('音箱通道已按新配置生效（轮询未中断）', {
        credentialsChanged: credentialsChanged || undefined,
      });
    } catch (error) {
      // 组装失败（比如模型名被清空）不能把在跑的引擎弄坏：留着旧配置继续跑
      log.error('新配置无法应用到音箱通道，继续用旧配置', { err: error });
    }
  });
  store.startWatching();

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
        handler(req, res, store, tools, calls, devices, sessions, requests).catch((error) => {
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
      configPath: described.path,
      hotReload: described.hotReload,
    });
  });

  state.missing = missingEnv();
  if (state.missing.length > 0) {
    log.warn('配置不完整，音箱通道暂不启动', { missing: state.missing });
    log.warn('补齐环境变量后重启即可工作；/health 可随时查看缺失项');
    return;
  }

  let config: ReturnType<typeof createConfig>;
  try {
    config = createConfig(settings, log, recordToolCall);
    // 记下启动时生效的凭据：热加载拿新指纹与它比，才知道要不要重建客户端。
    // 不记的话第一次热加载必然判成「凭据变了」，等于每改一次提示词就断一次连接池。
    state.credentialsFingerprint = clientCredentialFingerprint(settings.openai.model);
  } catch (error) {
    const message = (error as Error).message;
    state.missing = ['<config>'];
    state.speaker = { ready: false, error: message };
    log.error('配置组装失败', { error: message });
    return;
  }

  // 轮询是死循环，不能 await；失败只影响音箱通道，HTTP 仍可报告状态
  MiGPT.start(config)
    .then(() => {
      state.speaker = { ready: true, error: undefined };
      state.engineReady = true;
    })
    .catch((error) => {
      const message = (error as Error)?.message ?? String(error);
      state.speaker = { ready: false, error: message };
      log.error('MiGPT 轮询启动失败', { err: error });
    });

  log.info('MiGPT 轮询线程已启动，正在连接小米服务…');

  const shutdown = (signal: string) => {
    log.info('收到退出信号，正在关闭…', { signal });
    store.stopWatching();
    server.close(() => process.exit(0));
    MiGPT.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
