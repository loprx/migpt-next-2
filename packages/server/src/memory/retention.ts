/**
 * 「历史对话保留期」的取值表与换算。
 *
 * # 为什么只有一处
 *
 * 同一个数字原来散在三处：`turns` 的 TTL 按秒（600）、情节检索按天（7）、会话页
 * 又继承前者的时间戳。结果是「页面上只看得见最近十条」，而情节能召回 7 天——
 * 用户看到的是两个互相矛盾的保留期。现在只有一个保留期，三处都读它：
 *
 * - 会话页可见范围（`sessions.ts`）；
 * - `turns` 表清理（`turns.ts`）；
 * - 情节召回与清理（`retrieval.ts`）。
 *
 * `memory.ttlSeconds` 仍然存在，但语义收窄成「重启后接上文的窗口」：它只决定
 * 恢复时把多少历史喂给模型，不再删库里的行。两者分开正是本设置的目的——保留
 * 得久，不等于每次都把一整天的话塞进提示词。
 *
 * # 取值用字符串 token
 *
 * 设置页的下拉框提交的是字符串，`AppSettings` 里也就存字符串：若这里存数字、
 * 页面提交字符串，设置库的回环测试（写进去再读出来必须相等）就会失败，而失败
 * 的方式是「页面显示保存成功、实际没生效」——正是本仓库最想消灭的那类故障。
 */
export type HistoryRetention = '7d' | '30d' | '60d' | '90d' | '180d' | '365d' | '730d' | 'forever';

/** 下拉框的取值顺序；页面标签见 `settings/schema.ts` 的 `optionLabels` */
export const kHistoryRetentionOptions: readonly HistoryRetention[] = [
  '7d',
  '30d',
  '60d',
  '90d',
  '180d',
  '365d',
  '730d',
  'forever',
];

/** 默认 7 天：与引入本设置之前的情节保留期一致，不悄悄延长数据留存 */
export const kDefaultHistoryRetention: HistoryRetention = '7d';

/**
 * token → 天数；`forever` 为 0（无期限）。
 *
 * 0 表示「不设上限」而不是「立即过期」：两者必须分清，否则选「永久」会把记忆
 * 全删掉。
 */
export function historyRetentionDays(token: HistoryRetention): number {
  if (token === 'forever') return 0;
  return Number.parseInt(token, 10);
}

/** token → 毫秒；`forever` 同样是 0，调用方以「0 = 不做时间裁剪」处理 */
export function historyRetentionMs(token: HistoryRetention): number {
  return historyRetentionDays(token) * 24 * 60 * 60 * 1000;
}

/**
 * 把环境变量 / 设置库里的原始字符串归一成 token。
 *
 * 认两种写法：`7d` 这种 token，以及纯数字天数的 `7`（环境变量里写数字最自然）。
 * `0` 与 `forever` 都表示永久。认不出来返回 undefined，由调用方回落默认并记入
 * `invalid`——静默当成 7 天会让人以为「永久」没生效。
 */
export function normalizeHistoryRetention(raw: string): HistoryRetention | undefined {
  const value = raw.trim().toLowerCase();
  if (!value) return undefined;
  if (value === 'forever' || value === 'never' || value === '0') return 'forever';
  const token = value.endsWith('d') ? value : `${value}d`;
  return (kHistoryRetentionOptions as readonly string[]).includes(token)
    ? (token as HistoryRetention)
    : undefined;
}
