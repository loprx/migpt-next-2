import { createLogger } from '@mi-gpt/utils/log';

const log = createLogger('next');

export function assert(condition: boolean, message: string) {
  if (!condition) {
    // 这是致命的前置条件失败：打 error 再退出，不再用 console.log
    log.error(message);
    process.exit(-1);
  }
}
