/**
 * 鉴权判断。
 *
 * 单独一个模块只为一件事：它要被测试。鉴权是「所有受保护接口的前置条件」，
 * 写错一次的后果是**全部**接口一起失守或全部一起打不开，而在 `index.ts` 里它
 * 藏在 handler 内部，只能靠起一个真服务来验证——那会连带拉起音箱轮询。
 *
 * 语义刻意保持极简：`API_TOKEN` 没设就是不鉴权（本地开发与内网部署的常态），
 * 设了就必须逐字匹配 `Bearer <token>`。不做时间恒定比较：token 是用户自己在
 * 部署时填的长随机串，比较耗时的差异不足以从网络侧观测。
 */

import type { IncomingMessage } from 'node:http';

/** 请求携带的凭据是否匹配当前配置 */
export function authorized(
  req: Pick<IncomingMessage, 'headers'>,
  settings: { apiToken?: string },
): boolean {
  if (!settings.apiToken) return true;
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return token === settings.apiToken;
}
