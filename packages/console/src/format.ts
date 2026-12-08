/** 展示用的格式化助手。集中在一处，避免各页面各写一套而口径不一致。 */

/** 秒数 → 「3 天 4 小时」这类中文短描述 */
export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '未知';
  const s = Math.round(seconds);
  if (s < 60) return `${s} 秒`;

  const days = Math.floor(s / 86400);
  const hours = Math.floor((s % 86400) / 3600);
  const minutes = Math.floor((s % 3600) / 60);

  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  // 已有天或小时时，分钟只在与前者同量级时才有意义，否则略去避免噪音
  if (minutes > 0 && days === 0) parts.push(`${minutes} 分钟`);
  if (parts.length === 0) parts.push(`${s} 秒`);
  return parts.join(' ');
}

/** ISO 时间 → 本地「2026-12-03 15:02:13」；无效输入原样返回 */
export function formatTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 时间戳（毫秒）→ 本地时分秒，用于调试记录的「刚刚」 */
export function formatClock(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 字节数 → 「12.3 KB」 */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 毫秒耗时 → 「412 ms」或「1.7 s」 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}
