/**
 * 一条记忆记录要满足的最小形状。
 *
 * 刻意不从 `./index.js` 里 import `IMessage`：那会形成
 * `index.ts -> memory.ts -> index.ts` 的循环。这里只声明存储层真正要读的字段，
 * `IMessage` 天然满足它（结构类型，无需显式实现）。
 */
export interface MemoryRecord {
  id: string;
  text: string;
  timestamp: number;
  sender: 'user' | 'assistant';
}

/**
 * 一条记忆记录的标记。
 *
 * 为什么用标记而不是「不写」：一轮「用户问过、但模型没答上」本身是有用信号
 * （P1 蒸馏时要能看出这段对话没有结论）。但兜底话术绝不能被当成 assistant 的
 * 真实回答再喂回模型——那会污染下一轮上下文。
 */
export interface MemoryFlags {
  /** 模型调用失败，向用户播的是兜底话术 */
  failed?: boolean;
  /** 回答只播出一部分就被打断 */
  truncated?: boolean;
}

/**
 * 工作记忆的读写端口。
 *
 * **这个文件刻意不 import 任何 `node:` 模块**：`@mi-gpt/chat` 是要发布到 npm 的包，
 * 它必须能在浏览器/边缘运行时里被引用。所以这里只有接口，实现由运行时注入
 * （`ChatConfig.memory`），与既有的 `miDevice` 走同一条依赖倒置的路。
 *
 * 三条语义是硬约定，比实现重要：
 *
 * 1. `load()` 只在 `init()` 时调用一次，之后读路径不再有 IO——语音链路连首字
 *    168ms 都在抠，记忆的 IO 不能进那条路径。
 * 2. `append()` 同步返回，落盘由实现自己异步完成；**实现不得抛错**。
 * 3. 写失败不影响回答：磁盘满、只读、文件损坏都不能把一轮正常问答变成 502。
 */
export interface IMemoryPort {
  /**
   * 取回仍有效的工作记忆（按时间正序）。
   *
   * 返回值条数不应超过 `context.historyMaxLength`：`_addMessage` 的截断逻辑是
   * 「等于上限才 shift」，喂给它比上限更多的历史会让后续追加**静默失效**。
   */
  load(): MemoryRecord[];

  /**
   * 追加一条已写入 `history` 的消息。
   *
   * `flags` 只用于落盘标注（例如被中断的回复），不影响这条消息是否进入历史。
   */
  append(msg: MemoryRecord, flags?: MemoryFlags): void;

  /**
   * 记录一轮失败或被中断。
   *
   * 只落盘用于诊断与后续蒸馏，**不进入模型可见的历史**——所以它不会被 `load()` 读回。
   */
  appendPending(msg: MemoryRecord, flags: MemoryFlags): void;

  /**
   * P1/P2：按本轮提问取要注入提示词的记忆片段。
   *
   * 必须是纯内存操作（微秒级）。未实现时返回空串，调用方按「没有记忆」处理。
   */
  fragment?(query: string): string;

  /** 把排队的写入立刻刷到磁盘（优雅退出用；未实现则视为无排队） */
  flush?(): void;
}
