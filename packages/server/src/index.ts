import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

import type { IMessage } from '@mi-gpt/chat';
import { MiGPT } from '@mi-gpt/next';
import { describeWordlists } from '@mi-gpt/openai';
import { applyLogSettings, createLogger, logConfig } from '@mi-gpt/utils/log';

import { type AppSettings, createConfig, missingEnv } from './config.js';
import { ConfigStore, ensureSeeded } from './runtime.js';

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

async function handler(req: IncomingMessage, res: ServerResponse, store: ConfigStore) {
  // 每个请求现取一次：热加载之后，新请求立刻按新配置执行
  const settings = store.current;
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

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
      MiGPT.applyConfig(createConfig(next, log));
      log.info('音箱通道已按新配置生效（轮询未中断）');
    } catch (error) {
      // 组装失败（比如模型名被清空）不能把在跑的引擎弄坏：留着旧配置继续跑
      log.error('新配置无法应用到音箱通道，继续用旧配置', { err: error });
    }
  });
  store.startWatching();

  const server = createServer((req, res) => {
    handler(req, res, store).catch((error) => {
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
    config = createConfig(settings, log);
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
