/**
 * `/memory/*` 接口：记忆层的查看与清除（tasks 2.8）。
 *
 * # 为什么单独一个模块
 *
 * 与 `console.ts` 同样的理由：`index.ts` 的 handler 已经很长，而这些接口的边界
 * （关掉记忆时怎么答、清除要不要保留最近对话、事实怎么删）值得被单独测。返回
 * `true`／`false` 决定「接管了没有」，与既有路由的组合方式完全一致。
 *
 * # 为什么放在鉴权之后
 *
 * 这里能看到并删除用户的长期记忆（家住哪、家里谁叫什么），比工具清单更私密。
 * `index.ts` 把它排在 `authorized()` 之后，与 `/config`、`/tools` 同一档。
 *
 * # 端口从哪来
 *
 * 走 `createMemoryPortForSettings`，与引擎拿到的是**同一个实例**（端口按「目录 +
 * 作用域」缓存）。这一点必须在接口里做对：另拼一份参数就会得到另一个端口，症状是
 * 「清除了但对话里还在用旧记忆」——用户会以为清除没生效。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { apiBase } from '../base-path.js';
import { type AppSettings, type MessageLogger, createMemoryPortForSettings } from '../config.js';

/** 把对象写成 JSON 响应（与 `index.ts` 的同名辅助函数行为一致） */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** 读请求体并解析成 JSON 对象；空体当作 `{}`（清除接口的 `keepTurns` 可省略） */
function readJson(req: IncomingMessage, limit = 1024 * 16): Promise<Record<string, unknown>> {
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
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new Error('请求体必须是 JSON 对象'));
        }
        return resolve(parsed as Record<string, unknown>);
      } catch {
        return reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

/** 成功响应统一带 `ok: true`，与其它接口一致 */
function jsonOk(res: ServerResponse, body: Record<string, unknown>) {
  json(res, 200, { ok: true, ...body });
}

/**
 * 处理 `/memory` 前缀的请求。
 *
 * @param path 已归一化的路径（`index.ts` 会去掉尾部斜杠）
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export function handleMemory(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  path: string,
  settings: AppSettings,
  log: MessageLogger,
): boolean {
  if (path !== '/memory' && !path.startsWith('/memory/')) return false;

  /**
   * 关掉记忆时明确报告「关了」而不是返回空统计。
   *
   * 空统计看起来像「从没聊过」——排查「为什么它什么都不记得」时，这两种状态必须
   * 能分辨，否则会去翻库文件、查作用域，其实只是开关关了。
   */
  if (!settings.memory.enabled) {
    json(res, 200, { ok: true, disabled: true, reason: 'MEMORY_ENABLED=0' });
    return true;
  }

  const port = createMemoryPortForSettings(settings, log);
  if (!port) {
    json(res, 200, {
      ok: true,
      disabled: true,
      reason: '记忆存储不可用（目录不可写、运行时缺 node:sqlite，或检测到另一个副本）',
    });
    return true;
  }

  if (path === '/memory/stats') {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, error: '请使用 GET' });
      return true;
    }
    /**
     * `ttlSeconds` 一并回报：工作记忆区的说明要写「重启后只接回多久以内的内容」，
     * 这个数可热改，页面里写死一个「默认 10 分钟」会在改过设置后变成假话。
     */
    jsonOk(res, {
      ...port.stats(),
      dir: settings.memory.dir,
      ttlSeconds: settings.memory.ttlSeconds,
    });
    return true;
  }

  if (path === '/memory/facts') {
    if (req.method === 'GET') {
      jsonOk(res, {
        count: port.factStore.size(),
        facts: port.factStore.list(),
        // 否定过的值会挡住下一次蒸馏，排障时要能看到它们
        negatives: port.factStore.negatives(),
      });
      return true;
    }

    /**
     * 删除一条事实。
     *
     * 必须带 `key`，`value` 可选但强烈建议带：不带值时删的是「当前生效的那个值」，
     * 而用户否定的往往是某个**具体的**旧值。删完顺手写负样本——只删不挡，下一次
     * 蒸馏会从同一段对话里把它再抽回来，比不删更让人恼火（tasks 2.4）。
     */
    if (req.method === 'DELETE') {
      const key = url.searchParams.get('key')?.trim() ?? '';
      if (!key) {
        json(res, 400, { ok: false, error: '缺少 key 参数' });
        return true;
      }
      const wanted = url.searchParams.get('value')?.trim() ?? undefined;
      const current = port.factStore.list().find((fact) => fact.key === key);
      if (!current) {
        json(res, 404, { ok: false, error: `没有这条事实：${key}` });
        return true;
      }
      // 值对不上时不删：用户否定的可能是别的值，删错了会让它「忘了正确的事」
      const removed = port.factStore.remove(key, wanted);
      if (!removed) {
        json(res, 409, {
          ok: false,
          error: `键对上了但值不匹配，未删除（当前值：${current.value}）`,
        });
        return true;
      }
      port.factStore.addNegative(key, wanted ?? current.value);
      log.info('通过接口删除长期事实', { key });
      jsonOk(res, {
        removed: { key, value: wanted ?? current.value },
        facts: port.factStore.size(),
      });
      return true;
    }

    json(res, 405, { ok: false, error: '支持 GET / DELETE' });
    return true;
  }

  /**
   * 按作用域清除记忆。
   *
   * 默认连工作记忆一起清（`keepTurns: false`）：「清除记忆」在用户眼里就是「让它
   * 忘掉」，只清一半会让人以为没生效。要保留最近几轮对话时显式传 `keepTurns: true`。
   */
  if (path === '/memory/clear') {
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: '请使用 POST' });
      return true;
    }
    void readJson(req)
      .then((body) => {
        const keepTurns = body.keepTurns === true;
        port.clear({ keepTurns });
        log.warn('记忆已按作用域清除', { keepTurns });
        jsonOk(res, {
          keepTurns,
          // 清除后的实况：调用方据此确认「真的空了」，不必再查一次
          ...port.stats(),
          // 与 `/memory/stats` 同一形状：页面会直接拿这份替换统计，缺了它说明会退回写死的数
          ttlSeconds: settings.memory.ttlSeconds,
        });
      })
      .catch((error: Error) => json(res, 400, { ok: false, error: error.message }));
    return true;
  }

  /**
   * 预览当前会注入什么。
   *
   * 这是这一组接口里最实用的一个：`?q=` 传一句用户可能说的话，返回的就是那一轮
   * 会追加到系统提示词后的片段。线上「它怎么突然记得这个」或「它为什么没记住」
   * 都能在这里一眼看清，不用去猜预算与置信度门槛。
   */
  if (path === '/memory/fragment') {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, error: '请使用 GET' });
      return true;
    }
    const query = url.searchParams.get('q')?.trim() ?? '';
    if (!query) {
      json(res, 400, { ok: false, error: '缺少 q 参数（要模拟的用户这句话）' });
      return true;
    }
    // `fragment` 在 `IMemoryPort` 上是可选的（别的运行时可以不实现召回）。
    // 这里按「没有召回能力就是空片段」处理，而不是 500——接口的用处是看真相。
    const fragment = port.fragment?.(query) ?? '';
    jsonOk(res, { query, chars: fragment.length, fragment });
    return true;
  }

  // 清单写完整地址（带接口前缀）：调用方复制即可用，不必自己再补前缀
  const api = apiBase(settings.basePath);
  json(res, 404, {
    ok: false,
    error: '未知路径',
    endpoints: [
      `GET    ${api}/memory/stats`,
      `GET    ${api}/memory/facts`,
      `DELETE ${api}/memory/facts?key=<键>[&value=<值>]`,
      `POST   ${api}/memory/clear  {keepTurns?}`,
      `GET    ${api}/memory/fragment?q=<一句话>`,
    ],
  });
  return true;
}
