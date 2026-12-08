/**
 * `/models`：把「这个请求地址 + 这把 Key 能用哪些模型」问出来，供设置页的
 * 「获取模型」按钮填充下拉。
 *
 * # 为什么是一个服务端代理
 *
 * 浏览器直接去请求 `https://api.example.com/v1/models` 会撞两层问题：跨域（供应商
 * 大多不给控制台的地址发 CORS 头），以及 Key 得先出现在页面里——而本版本刻意让
 * 页面从不接触明文的 Key（密钥只在服务端解析链里）。所以页面只问本服务一句
 * 「有哪些模型」，地址与 Key 由服务端现取现用。
 *
 * # 只读、且仍然在鉴权门之后
 *
 * 它不写任何东西，也不回显 Key；但地址本身能透露「这家公司在用哪家模型服务」，
 * 与 `/settings` 同一档放在门后（`index.ts` 在调用本模块前已统一判过）。
 *
 * # 失败不是错误
 *
 * 供应商不支持 `/models`、Key 填错、网络不通、超时——这些都不该让页面卡住：模型名
 * 本来就可以手填。所以只要有配置、只要请求发出过，就用 200 返回 `{ ok: false,
 * reason }`，由页面在按钮旁写清原因并把手动输入留着。只有「连地址和 Key 都还没配置」
 * 这种明确的前置缺失才用 409，与 `/channel/start` 缺配置的口径一致。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { type ModelListReason, listModels } from '@mi-gpt/openai';

/** 与 `index.ts` 的 `json` 行为一致 */
function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export interface ModelsRouteOptions {
  /** 现取一次解析链的结果：地址与 Key 都可能刚从页面保存，热加载后立刻生效 */
  resolve: () => { baseURL: string; apiKey: string; timeoutMs?: number };
  /** 测试注入用（换掉全局 `fetch`） */
  fetchImpl?: typeof fetch;
}

/**
 * 每一条机器原因翻成一句能照着做的话。
 *
 * 不把供应商原文当唯一说明：`401` 的原文常常是 `{"error":{"message":"..."}}`
 * 一整段 JSON，贴在按钮旁边没有可操作性。原文仍然随 `detail` 给，供排障。
 */
export const kModelListReasonText: Record<ModelListReason, string> = {
  'missing-base-url': '还没有填「模型请求地址」。填好并保存后再点「获取模型」。',
  'missing-api-key': '还没有填「模型 API Key」。填好并保存后再点「获取模型」。',
  unauthorized: '对方拒绝了这把 Key（401/403）。请核对 Key 是否是这家服务签发的。',
  'not-found': '这个地址没有 /models 接口（404）。有些供应商不支持列模型，直接手填模型名即可。',
  timeout: '请求超时，对方没有在限定时间内回复。可以稍后重试，或直接手填模型名。',
  network: '连不上这个地址：检查地址拼写、服务是否在运行、网络是否可达。',
  'bad-response': '对方返回的内容不是模型清单（不是 OpenAI 兼容格式）。直接手填模型名即可。',
};

export async function handleModels(
  req: IncomingMessage,
  res: ServerResponse,
  rel: string,
  options: ModelsRouteOptions,
): Promise<boolean> {
  if (rel !== '/models') return false;

  if (req.method !== 'GET') {
    json(res, 405, { ok: false, error: '只支持 GET /models' });
    return true;
  }

  const target = options.resolve();
  const baseURL = target.baseURL.trim();
  const apiKey = target.apiKey.trim();

  /**
   * 前置缺失用 409：页面据此把原因写在按钮旁，「手动输入」照旧可用。
   * 其余失败一律 200 + `ok:false`——它们是「这台服务列不出来」，不是接口坏了。
   */
  if (!baseURL || !apiKey) {
    const reason: ModelListReason = !baseURL ? 'missing-base-url' : 'missing-api-key';
    json(res, 409, { ok: false, reason, error: kModelListReasonText[reason] });
    return true;
  }

  const result = await listModels(
    { baseURL, apiKey, timeoutMs: target.timeoutMs },
    {
      fetchImpl: options.fetchImpl,
    },
  );

  if (result.ok) {
    json(res, 200, { ok: true, models: result.models });
    return true;
  }

  json(res, 200, {
    ok: false,
    reason: result.reason,
    error: kModelListReasonText[result.reason],
    status: result.status,
    detail: result.error,
  });
  return true;
}
