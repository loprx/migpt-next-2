import type { OpenAIConfig } from '@mi-gpt/openai/config';
import type {
  MiDeviceSession,
  PromptRecord,
  ToolCache,
  ToolCallRecord,
} from '@mi-gpt/openai/tools/types';
import type { StreamResponseConfig } from '@mi-gpt/stream/config';
import type { DeepPartial } from '@mi-gpt/utils/typing';

import type { IMemoryPort } from './memory.js';

export type ChatConfig = DeepPartial<{
  stream: StreamResponseConfig;
  openai: OpenAIConfig;
  /**
   * 惰性取得工作记忆的读写端口。
   *
   * 也是**函数**而不是实例，理由与 `miDevice` 相同的多一层：记忆的落盘位置
   * 取决于运行期配置（`/data` 上的目录、开关），而 `ChatBot.init()` 在配置
   * 热加载时会被再调一次——存实例会在第一次初始化后就固化成旧配置。
   *
   * 放在 `ChatConfig` 顶层而不是 `context` 段里：它不是一个配置项，
   * 是注入的运行时依赖；因此 `@mi-gpt/chat` 不需要依赖 `node:fs`，
   * 也仍然可以被浏览器/边缘运行时引用。
   */
  memory: () => IMemoryPort | undefined;
  /**
   * 惰性取得工具结果的短期缓存。
   *
   * 与 `memory` 同一条路：存储细节留在实现里（内存 / 文件 / 远端），
   * `@mi-gpt/chat` 与 `@mi-gpt/openai` 都不依赖任何存储。
   * 不注入就等于「不缓存」，工具照常每次真实请求。
   */
  toolCache: ToolCache | undefined;
  /**
   * 惰性取得工具调用记录的写入回调。
   *
   * 与 `toolCache` 同一条路：存储细节留在实现里，未注入就等于「不记录」。
   * 记录是增强项——它写入失败不能影响任何一次工具调用，所以实现必须自己吞异常。
   */
  recordToolCall: ((record: ToolCallRecord) => void) | undefined;
  /**
   * 惰性取得模型输入输出的采集回调。
   *
   * 与 `recordToolCall` 完全同一条路，区别只在采什么：那个记「工具被调用」，
   * 这个记「模型收到了什么、答了什么」。未注入等于「不采集」。
   */
  recordPrompt: ((record: PromptRecord) => void) | undefined;
  /**
   * 惰性取得米家设备会话，供设备问答工具使用。
   *
   * 必须是函数而不是实例：`ChatBot.init()` 在 `BaseEngine.start()` 里执行，
   * 而米家登录（`MiService.init`）在它**之后**才跑。初始化时取实例只会永远
   * 拿到 undefined，所以每次调用都现取。
   *
   * 放在 `ChatConfig` 顶层而不是 `openai` 段里：它不是一个配置项，是注入的
   * 运行时依赖；`@mi-gpt/chat` 也因此不需要依赖 `@mi-gpt/miot`。
   */
  miDevice: () => MiDeviceSession | undefined;
  /**
   * 提示词
   *
   * 支持使用变量模板，比如：
   *
   * {time} 陆小千：{msg} 👉 2025年 1 月 1 日 20:00 陆小千：请问地球为什么是圆的？
   */
  prompt: {
    /**
     * 系统提示词
     *
     * 示例：
     * 你是魔幻手机里的女主傻妞，你的主人是陆小千。
     * 请你用傻妞的语气，回答小千哥哥的问题，记得多关心他，偶尔撒娇。
     */
    system: string;
    /**
     * 用户提示词
     *
     * 示例：{time} 陆小千：{msg}
     */
    user: string;
    /**
     * 助手提示词
     *
     * 示例：{time} 傻妞：{msg}
     */
    assistant: string;
  };
  /**
   * 上下文
   */
  context: {
    /**
     * 提示词变量
     *
     * 内置变量列表如下
     *
     * |变量|说明|示例|
     * |---|---|---|
     * |{time}|当前时间|2025年 1 月 1 日 20:00|
     * |{msg}|当前消息|请问地球为什么是圆的？|
     */
    vars: Record<string, string | (() => string)>;
    /**
     * 历史消息数量上限（包含用户消息和助手消息）
     *
     * 默认：10
     */
    historyMaxLength: number;
  };
}>;

export const kDefaultChatConfig: ChatConfig = {
  prompt: {
    system: '',
    user: '{msg}',
    assistant: '{msg}',
  },
  context: {
    vars: {},
    historyMaxLength: 10,
  },
};
