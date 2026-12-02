import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

import type { IMessage } from '@mi-gpt/chat';
import { MiGPT } from '@mi-gpt/next';
import { describeWordlists } from '@mi-gpt/openai';
import { applyLogSettings, createLogger, logConfig } from '@mi-gpt/utils/log';

import { type AppSettings, createConfig, loadAppSettings, missingEnv } from './config.js';

const log = createLogger('server');

/** 轮询与音箱通道的实时状态，供 /health 报告 */
const state = {
  speaker: { ready: false, error: undefined as string | undefined },
  /** 配置不全时的缺失变量名；有值说明服务在线但还不能真正工作 */
  missing: [] as string[],
  /** 配置文件里写错的项（环境变量名或 JSON 路径 + 期望类型） */
  invalid: [] as string[],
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

async function handler(req: IncomingMessage, res: ServerResponse, settings: AppSettings) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // 探活不需要鉴权，其余接口都要
  if (path === '/health' || path === '/livez') {
    const configured = state.missing.length === 0;
    // start() 是常驻轮询循环，永远不会 resolve，所以这里直接看通道是否已初始化
    const speakerReady = !!(MiGPT.MiOT && MiGPT.MiNA);
    return json(res, 200, {
      ok: configured && speakerReady,
      configured,
      // 只返回变量名，不含任何值
      missingEnv: state.missing,
      // 配置文件的状态：没挂是正常的，写错了要能看见
      configFile: settings.configFile,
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
  const settings = loadAppSettings();
  applyLogSettings(settings.log);

  state.invalid = settings.invalid;

  if (settings.configFile.error) {
    log.error('配置文件有问题，本次按默认值启动', {
      path: settings.configFile.path,
      error: settings.configFile.error,
    });
  } else if (settings.configFile.loaded) {
    log.info('已加载配置文件', { path: settings.configFile.path });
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
    // 逐条列出写错的项，用户改 ConfigMap 时不用猜
    for (const item of settings.invalid) log.warn('配置文件项无效，已使用默认值', { item });
  }

  const server = createServer((req, res) => {
    handler(req, res, settings).catch((error) => {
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
    })
    .catch((error) => {
      const message = (error as Error)?.message ?? String(error);
      state.speaker = { ready: false, error: message };
      log.error('MiGPT 轮询启动失败', { err: error });
    });

  log.info('MiGPT 轮询线程已启动，正在连接小米服务…');

  const shutdown = (signal: string) => {
    log.info('收到退出信号，正在关闭…', { signal });
    server.close(() => process.exit(0));
    MiGPT.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
