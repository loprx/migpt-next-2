/**
 * 前置条件断言。
 *
 * **不退出进程**：这里以前是 `log.error(message); process.exit(-1)`，那是「启动只有
 * 一次」时代的写法——登录失败意味着整个程序没有继续存在的意义。现在通道可以由页面
 * 反复启动/重启（见 `packages/server/src/channel.ts`），一次登录失败必须表现为
 * 「启动失败 + 原因」，让服务与其它接口继续在线、让用户改完凭据再点一次。
 * 进程级退出还会把控制台一起带走，用户连改凭据的地方都没了。
 *
 * 所以改成抛错：调用方（`channel.spawn`）的 `.catch` 会把它记成失败原因。
 */
import { createLogger } from '@mi-gpt/utils/log';

const log = createLogger('next');

export function assert(condition: boolean, message: string) {
  if (!condition) {
    log.error(message);
    throw new Error(message);
  }
}
