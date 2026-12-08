/**
 * 长期事实：用户说过的、值得跨对话记住的属性与偏好（P1 / design D8、D9）。
 *
 * # 为什么单独一个 JSON 文件，而不进 memory.db
 *
 * 与工作记忆、情节索引合成一个库的理由是「省掉三套失败处理」。事实层这里
 * 反过来：条数极少（几十条量级）、结构简单、且**人会想看一眼甚至手改**
 * ——「它把我的猫名记错了」是必然会发生的事，一个 `facts.json` 用编辑器改一行
 * 就能修，而一张 SQL 表还得先进容器。design D9 已经写明事实继续用 JSON。
 *
 * 代价是这套失败处理要自己写：原子写（tmp + rename）、读坏了当空、写失败只告警。
 * 三条都照 `runtime.ts` 的既有做法，不另发明。
 *
 * # 一份文件装所有作用域
 *
 * 不按作用域拆文件：作用域（`MI_DID`）是外部输入，摊进文件名就要做路径安全化，
 * 而 design D6 已经把这个机制从库那边去掉了。这里改成 JSON 里的一层映射，
 * 文件名固定，路径问题一次性消失。
 *
 * # 否定要用负样本挡住，而不只是删掉
 *
 * 用户说「不对，我不叫这个名字」之后，删掉事实是不够的：下一次蒸馏会从同一段
 * 对话里把同一个值再抽回来，于是「删了又出现」——比不删更让人恼火。所以删除时
 * 同时写一条负样本，`upsert` 遇到负样本直接拒绝写入（tasks 2.4）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { type MemoryLogger, normalizeScope } from './db.js';

/** 一条长期事实。字段与 tasks 2.3 的约定逐项对应。 */
export interface Fact {
  /** 事实键，例如 `pet.cat.name`、`user.preference.drink` */
  key: string;
  /** 当前生效值 */
  value: string;
  /** 置信度 0..1：同一件事被说过几次、说得有多确定 */
  confidence: number;
  /** 首次出现时间（毫秒） */
  firstSeen: number;
  /** 最近一次确认时间（毫秒） */
  lastSeen: number;
  /** 被替换掉的旧值，按时间正序 */
  history: Array<{ value: string; at: number }>;
}

/** 一条负样本：用户明确否定过的（键, 值）。 */
export interface NegativeSample {
  key: string;
  value: string;
  at: number;
}

interface ScopeData {
  facts: Record<string, Fact>;
  negatives: NegativeSample[];
}

interface FileData {
  v: 1;
  scopes: Record<string, ScopeData>;
}

export interface UpsertEntry {
  key: string;
  value: string;
  /** 省略按 0.6；范围外的值会被夹到 0..1 */
  confidence?: number;
  /** 发生时间，毫秒；省略取当前时间（测试会显式给） */
  at?: number;
}

export type UpsertResult = 'created' | 'updated' | 'unchanged' | 'rejected';

export interface FactStore {
  /** 存储是否可用；false 时所有写操作被拒、读操作返回空 */
  readonly available: boolean;
  /** 按置信度与新旧排序后的全部事实（注入用） */
  list(): Fact[];
  /** 写一条事实：同键新值覆盖并把旧值推进历史 */
  upsert(entry: UpsertEntry): UpsertResult;
  /** 删除一条事实（值匹配才删），用于用户否定 */
  remove(key: string, value?: string): boolean;
  /** 记一条负样本，挡住下一次蒸馏把它写回 */
  addNegative(key: string, value: string): void;
  /** 该（键, 值）是否被用户否定过 */
  isNegated(key: string, value: string): boolean;
  /** 负样本全量（排障与控制台用） */
  negatives(): NegativeSample[];
  /** 清空本作用域的 facts 与 negatives */
  clear(): void;
  /** 本作用域的事实条数 */
  size(): number;
}

export interface FactStoreOptions {
  /** 记忆根目录，文件是其中的 `facts.json` */
  dir: string;
  /** 作用域，通常是 `MI_DID` */
  scope: string;
  /** 同一作用域保留的事实上限；超出按「置信度低、最久没确认」淘汰 */
  maxFacts: number;
  log?: MemoryLogger;
}

/** 事实键与值都要有长度上限：它们会被拼进提示词 */
const kMaxKeyLength = 64;
const kMaxValueLength = 120;
/** 负样本保留上限：它是「别再记回来」的护栏，多一点没坏处，但不能无限涨 */
const kMaxNegatives = 200;

function clampConfidence(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0.6;
  return Math.min(1, Math.max(0, value));
}

function clip(value: unknown, max: number): string {
  const text = String(value ?? '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function emptyScope(): ScopeData {
  return { facts: {}, negatives: [] };
}

/**
 * 否定语气的标志词。
 *
 * 只认「明确的纠正」，不认普通的否定句：`球球今天不吃饭` 里也有「不」，但它不是在
 * 否认「我家猫叫球球」。所以真正的判据是**标志词紧挨着那个值**（见
 * `detectNegations`），这个词表只负责认出「他在纠正我」。
 */
const kNegationMarker =
  /(不对|不是|错了|记错|搞错|弄错|不叫|不姓|不喝|不吃|不喜欢|不爱|不住|没有这个|别记)/;

/**
 * 从一句用户话里找出「正在被否定的已存事实」（tasks 2.4）。
 *
 * 判据是「标志词 + 值」出现在同一小段里，而不是「句子里有『不』」：
 *
 * - `我不叫张三` → 命中 `user.name=张三`（标志词在值前面几个字内）
 * - `球球今天不吃饭` → 不命中：值在前、标志词在后，他只是在说猫的胃口
 *
 * 中间允许几个字，是为了覆盖 `不对，我不叫张三这个名字` 这类自然说法；但窗口不能
 * 大——再大就会把同一句里无关的两个片段连起来，误删一条本来正确的事实。
 */
export function detectNegations(text: string, facts: Fact[]): Fact[] {
  const sentence = String(text ?? '').trim();
  if (!sentence || facts.length === 0) return [];
  if (!kNegationMarker.test(sentence)) return [];

  return facts.filter((fact) => {
    const value = fact.value.trim();
    if (!value) return false;
    // 值先出现、标志词后出现时不算纠正（「球球今天不吃饭」）
    const at = sentence.indexOf(value);
    if (at < 0) return false;
    const window = sentence.slice(Math.max(0, at - 8), at);
    return kNegationMarker.test(window);
  });
}

/** 把任意读到的内容收敛成合法结构：坏字段丢掉，不因为一处脏数据整份作废 */
function normalizeFile(raw: unknown): FileData {
  const out: FileData = { v: 1, scopes: {} };
  if (!raw || typeof raw !== 'object') return out;
  const scopes = (raw as { scopes?: unknown }).scopes;
  if (!scopes || typeof scopes !== 'object') return out;

  for (const [scope, value] of Object.entries(scopes as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const factsRaw = (value as { facts?: unknown }).facts;
    const negativesRaw = (value as { negatives?: unknown }).negatives;
    const data = emptyScope();

    if (factsRaw && typeof factsRaw === 'object') {
      for (const [key, item] of Object.entries(factsRaw as Record<string, unknown>)) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        const value2 = clip(record.value, kMaxValueLength);
        if (!value2) continue;
        const history = Array.isArray(record.history)
          ? record.history
              .map((entry) => entry as Record<string, unknown>)
              .map((entry) => ({
                value: clip(entry?.value, kMaxValueLength),
                at: Number(entry?.at),
              }))
              .filter((entry) => entry.value && Number.isFinite(entry.at))
          : [];
        data.facts[clip(key, kMaxKeyLength)] = {
          key: clip(key, kMaxKeyLength),
          value: value2,
          confidence: clampConfidence(record.confidence),
          firstSeen: Number(record.firstSeen) || Date.now(),
          lastSeen: Number(record.lastSeen) || Date.now(),
          history,
        };
      }
    }

    if (Array.isArray(negativesRaw)) {
      data.negatives = negativesRaw
        .map((entry) => entry as Record<string, unknown>)
        .map((entry) => ({
          key: clip(entry?.key, kMaxKeyLength),
          value: clip(entry?.value, kMaxValueLength),
          at: Number(entry?.at) || Date.now(),
        }))
        .filter((entry) => entry.key && entry.value)
        .slice(-kMaxNegatives);
    }

    out.scopes[scope] = data;
  }
  return out;
}

/**
 * 建一个事实存储。
 *
 * **总是返回对象**：文件读不出来时 `available` 为 false，读返回空、写被拒。
 * 这样调用方不必在每个点判空——记忆是增强项，它坏了不能让问答失败。
 */
export function createFactStore(options: FactStoreOptions): FactStore {
  const { dir, log } = options;
  const scope = normalizeScope(options.scope);
  const maxFacts = Math.max(1, Math.floor(options.maxFacts) || 1);
  const file = join(dir, 'facts.json');

  let data: FileData = { v: 1, scopes: {} };
  let available = false;
  let writeFailing = false;

  /** 原子落盘：先写 tmp 再 rename，崩在中间只会留下一份没人读的 tmp */
  const persist = () => {
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(data), 'utf8');
      renameSync(tmp, file);
      writeFailing = false;
    } catch (error) {
      if (!writeFailing) {
        writeFailing = true;
        log?.warn('长期事实写入失败，本次不落盘（对话不受影响）', {
          file,
          error: (error as Error).message,
        });
      }
    }
  };

  try {
    mkdirSync(dir, { recursive: true });
    if (existsSync(file)) {
      data = normalizeFile(JSON.parse(readFileSync(file, 'utf8')));
    }
    available = true;
  } catch (error) {
    // 读坏了当空库继续：与「宁可失忆，不可崩溃」同一条原则。
    // 不重命名隔离——这份文件人可以手改，留着比挪走更可能被修好。
    log?.warn('长期事实无法读取，本次按空记忆继续', {
      file,
      error: (error as Error).message,
    });
    data = { v: 1, scopes: {} };
    available = true;
  }

  /** 取（必要时初始化）本作用域的数据 */
  const scopeData = () => {
    data.scopes[scope] ??= emptyScope();
    return data.scopes[scope] as ScopeData;
  };

  /** 超上限时淘汰：先看置信度，再看多久没被确认 */
  const prune = () => {
    const current = scopeData();
    const keys = Object.keys(current.facts);
    if (keys.length <= maxFacts) return;
    const ordered = keys
      .map((key) => current.facts[key] as Fact)
      .sort((a, b) => a.confidence - b.confidence || a.lastSeen - b.lastSeen);
    for (const fact of ordered.slice(0, keys.length - maxFacts)) {
      delete current.facts[fact.key];
    }
  };

  return {
    available,

    list() {
      if (!available) return [];
      const current = scopeData();
      return Object.values(current.facts).sort(
        (a, b) => b.confidence - a.confidence || b.lastSeen - a.lastSeen,
      );
    },

    upsert(entry) {
      if (!available) return 'rejected';
      const key = clip(entry.key, kMaxKeyLength);
      const value = clip(entry.value, kMaxValueLength);
      if (!key || !value) return 'rejected';
      const at = Number(entry.at) || Date.now();
      const current = scopeData();

      // 负样本优先：用户否定过的值绝不写回（tasks 2.4）
      if (current.negatives.some((item) => item.key === key && item.value === value)) {
        return 'rejected';
      }

      const existing = current.facts[key];
      if (!existing) {
        current.facts[key] = {
          key,
          value,
          confidence: clampConfidence(entry.confidence),
          firstSeen: at,
          lastSeen: at,
          history: [],
        };
        prune();
        persist();
        return 'created';
      }

      if (existing.value === value) {
        // 同一件事又被确认一次：置信度涨一点，但别涨到 1（那等于永不需再核对）
        existing.confidence = Math.min(1, clampConfidence(existing.confidence + 0.1));
        existing.lastSeen = at;
        persist();
        return 'unchanged';
      }

      // 冲突：旧值进历史，新值生效（tasks 2.3）
      existing.history.push({ value: existing.value, at: existing.lastSeen });
      existing.value = value;
      existing.confidence = clampConfidence(entry.confidence);
      existing.lastSeen = at;
      persist();
      return 'updated';
    },

    remove(key, value) {
      if (!available) return false;
      const k = clip(key, kMaxKeyLength);
      const current = scopeData();
      const existing = current.facts[k];
      if (!existing) return false;
      // 给了值就必须对得上：键对上、值对不上时删掉是错的（用户否定的可能是别的值）
      if (value !== undefined && clip(value, kMaxValueLength) !== existing.value) return false;
      delete current.facts[k];
      persist();
      return true;
    },

    addNegative(key, value) {
      if (!available) return;
      const k = clip(key, kMaxKeyLength);
      const v = clip(value, kMaxValueLength);
      if (!k || !v) return;
      const current = scopeData();
      if (current.negatives.some((item) => item.key === k && item.value === v)) return;
      current.negatives.push({ key: k, value: v, at: Date.now() });
      if (current.negatives.length > kMaxNegatives) {
        current.negatives = current.negatives.slice(-kMaxNegatives);
      }
      persist();
    },

    isNegated(key, value) {
      if (!available) return false;
      const k = clip(key, kMaxKeyLength);
      const v = clip(value, kMaxValueLength);
      return scopeData().negatives.some((item) => item.key === k && item.value === v);
    },

    negatives() {
      if (!available) return [];
      return [...scopeData().negatives];
    },

    clear() {
      if (!available) return;
      data.scopes[scope] = emptyScope();
      persist();
    },

    size() {
      if (!available) return 0;
      return Object.keys(scopeData().facts).length;
    },
  };
}
