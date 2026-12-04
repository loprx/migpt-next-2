import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

import type { IMessage } from '@mi-gpt/chat';
import { MiGPT } from '@mi-gpt/next';
import { describeToolStates, describeWordlists } from '@mi-gpt/openai';
import { applyLogSettings, createLogger, logConfig } from '@mi-gpt/utils/log';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

import { type AppSettings, createConfig, missingEnv } from './config.js';
import { handleConsole } from './console.js';
import { createToolCallStore } from './memory/toolcalls.js';
import { ConfigStore, ensureSeeded } from './runtime.js';
import { ToolsStore } from './tools-store.js';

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

function authorized(req: IncomingMessage, settings: AppSettings) {
  if (!settings.apiToken) return true;
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return token === settings.apiToken;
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
) {
  // 每个请求现取一次：热加载之后，新请求立刻按新配置执行
  const settings = store.current;
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // 控制台必须在鉴权判断**之前**：它要能先把登录页本身发出去，否则浏览器首次打开
  // 拿到的就是 401 JSON，用户永远没有输入凭据的机会（design D3）。页面与产物不含
  // 任何服务端数据，所有数据仍由页面带着凭据去请求下面这些受保护接口。
  if (handleConsole(req, res, path)) return;

  // 探活不需要鉴权，其余接口都要
  if (path === '/health' || path === '/livez') {
    const configured = state.missing.length === 0;
    // start() 是常驻轮询循环，永远不会 resolve，所以这里直接看通道是否已初始化
    const speakerReady = !!(MiGPT.MiOT && MiGPT.MiNA);
    const described = store.describe();
    return json(res, 200, {
      ok: configured && speakerReady,
      configured,
      // 只返回变量名，不含任何值
      missingEnv: state.missing,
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
    });
  }

  if (!authorized(req, settings)) {
    return json(res, 401, { ok: false, error: '未授权：请提供 Authorization: Bearer <API_TOKEN>' });
  }

  // 运行期配置：读、写、重置。有了它，改配置不必进容器、也不必重建 Pod。
  if (path === '/config') {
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
  if (path === '/tools') {
    if (req.method === 'GET') {
      const described = tools.describe();
      const states = describeToolStates(toolStateContext(settings));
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

  if (path === '/tools/calls') {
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

  if (path === '/say') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '请使用 POST' });
    assertConfigured();
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { ok: false, error: '缺少 text 字段' });
    log.info('POST /say 请求', { text });
    await speak(text);
    log.info('POST /say 完成', { text });
    return json(res, 200, { ok: true, spoke: text });
  }

  if (path === '/ask') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '请使用 POST' });
    assertConfigured();
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { ok: false, error: '缺少 text 字段' });
    const shouldSpeak = body.speak !== false;

    log.info('POST /ask 请求', { text, speak: shouldSpeak });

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
    const answer = reply.stream ? await reply.stream.result() : reply.text;
    if (!answer) {
      log.warn('POST /ask 失败：模型没有返回内容', { question: text });
      return json(res, 502, { ok: false, error: '模型没有返回内容', question: text });
    }
    log.info('POST /ask 回复', { question: text, answer });
    if (shouldSpeak) {
      await speak(answer);
    }
    state.messagesHandled += 1;
    return json(res, 200, { ok: true, question: text, answer, spoke: shouldSpeak });
  }

  return json(res, 404, {
    ok: false,
    error: '未知路径',
    endpoints: ['GET  /health', 'POST /say  {text}', 'POST /ask  {text, speak?}'],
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
  const recordToolCall =
    settings.tools.records.enabled && calls.available
      ? (entry: Parameters<typeof calls.record>[0]) => calls.record(entry)
      : undefined;
  if (!recordToolCall) {
    log.warn('工具调用记录已关闭，工具照常执行', {
      reason: !settings.tools.records.enabled ? 'TOOLS_RECORDS_ENABLED=0' : '存储不可用',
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
      MiGPT.applyConfig(createConfig(next, log, recordToolCall));
      log.info('音箱通道已按新配置生效（轮询未中断）');
    } catch (error) {
      // 组装失败（比如模型名被清空）不能把在跑的引擎弄坏：留着旧配置继续跑
      log.error('新配置无法应用到音箱通道，继续用旧配置', { err: error });
    }
  });
  store.startWatching();

  const server = createServer((req, res) => {
    handler(req, res, store, tools, calls).catch((error) => {
      const message = (error as Error)?.message ?? String(error);
      const status = (error as { status?: number })?.status ?? 500;
      log.error('请求处理失败', { method: req.method, url: req.url, status, err: error });
      if (!res.headersSent) json(res, status, { ok: false, error: message });
      else res.end();
    });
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
