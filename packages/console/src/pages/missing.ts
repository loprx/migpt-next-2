/**
 * 未实现入口的缺失说明页。
 *
 * 这五个入口（请求记录 / 工具 / 设备 / 会话 / 记忆）正是这一版最想要的东西，
 * 但服务端目前只有 `/health`、`/config`、`/say`、`/ask` 四个接口——没有任何一个
 * 能提供它们需要的数据。design D6 的决定是**保留入口、写明缺口**，而不是隐藏：
 * 藏起来会让人以为「说好的监控端」不存在；在场并写清缺哪一层，本身就是后续变更
 * 的可见进度。
 *
 * 每张卡片必须给出三件事，缺一条就会退化成通用占位文案：
 * 1. 这页要展示什么（用户能对上自己的诉求）；
 * 2. 现在缺哪个接口或哪个数据源（可核对，不是「暂未实现」四个字）；
 * 3. 属于哪个后续变更（指向仓库里真实存在的 OpenSpec 变更目录）。
 *
 * 数据来源都是我在仓库里核实过的真实模块，不写想象中的接口名：
 * - 工具：`packages/openai/src/tools/registry.yaml`（构建时内联，运行时不读盘）
 * - 设备：`packages/miot`、`home_device` 工具
 * - 会话：`packages/chat` 的历史与 `messagesHandled`
 * - 记忆：`packages/server/src/memory/`（`memory.db` 的 `turns` / `episodes` / `tool_cache`）
 */

import { type Child, h, render } from '../dom.js';
import { card, code, notice } from '../ui.js';

interface Gap {
  /** 这页最终要展示什么 */
  why: string;
  /** 缺的具体接口 / 数据源 */
  missing: string[];
  /** 属于哪个后续变更 */
  changes: string[];
  /** 可在当前版本查到的近似信息，帮用户先拿到一部分答案 */
  forNow?: Child;
}

const gaps: Record<string, { title: string; desc: string; gap: Gap }> = {
  requests: {
    title: '请求记录',
    desc: '每一次 HTTP 调用与对话轮次的完整链路',
    gap: {
      why: '按时间倒序列出每一次请求：谁触发的、命中哪个工具、模型回了什么、耗时多少。打开一条能看到从「小爱听到一句话」到「音箱说出回答」的完整调用链——这一页是排障的主界面。',
      missing: [
        'GET /requests —— 服务端目前没有任何请求落库，也没有 traceId 透传。',
        '每条记录需要的字段（traceId、所属会话、命中工具、模型耗时、播报结果）现在都没有采集点。',
        '关联的调用链查询接口（GET /requests/:traceId）同样不存在。',
      ],
      changes: [
        'add-console-ui（本变更只做入口与说明）',
        '需要新增一个「请求记录与调用链」变更来落库并暴露接口',
      ],
      forNow: h(
        'div',
        { class: 'small' },
        '当前可以先用的近似手段：',
        h(
          'ul',
          { class: 'list-reset' },
          h('li', null, '概览页的「已处理消息」是进程内的累计条数，只能看总量。'),
          h('li', null, '调试页提交一次提问，能立刻看到这一次的耗时与结果——但它只活在页面内存里。'),
          h('li', null, '完整的历史日志需要查 Pod 日志（服务端每条请求都会打日志）。'),
        ),
      ),
    },
  },

  devices: {
    title: '设备',
    desc: '小爱音箱与米家设备的状态（电量、功耗、开关等）',
    gap: {
      why: '列出账号下的设备与其实时状态：音箱在线与否、音量与播放状态，以及米家设备开放的属性读数（插座功率、电量、开关）。要回答「我家那个插座现在还开着吗」时，不该去翻米家 App。',
      missing: [
        'GET /devices —— 设备列表与属性读数没有对外接口。`home_device` 工具能按问题取数，但它服务于模型分发，不提供「列全部设备」的视图。',
        '设备「开放的 API」因型号而异：MIoT 各型号的 siid/aiid 集合不同（仓库里已记录 xiaomi.wifispeaker.lx06 上 siid=5/aiid=3 返回 -704220025 的真实差异），需��一张按型号的能力表才能安全地读属性。',
        '属性读数的刷新频率与缓存策略未定：直接轮询米家接口有频率限制。',
      ],
      changes: [
        'add-home-device-tool（设备问答工具，已完成）',
        'add-console-ui（本变更只做入口与说明）',
        '设备面板需要单独的变更，含型号能力表',
      ],
      forNow: h(
        'div',
        { class: 'small' },
        '当前可以先用的近似手段：',
        h(
          'ul',
          { class: 'list-reset' },
          h(
            'li',
            null,
            '直接问一句就行：在调试页问「插座现在开着吗」，走的就是 home_device 工具，返回的是真实读数。',
          ),
          h(
            'li',
            null,
            '概览页的「音箱通道」反映 MiNA / MiOT 是否已初始化，也就是设备通道通不通。',
          ),
        ),
      ),
    },
  },

  sessions: {
    title: '会话',
    desc: '对话会话列表、每个会话用过哪些工具',
    gap: {
      why: '按会话（按天或按静默间隔分段）列出对话：每个会话说了什么、模型回了什么、用过哪些工具、占了多少上下文预算。这是「它为什么突然不记得刚才那句」的答案所在。',
      missing: [
        'GET /sessions —— 服务端没有会话这一层的对外接口。工作记忆按 scope 存在 memory.db 的 turns 表里，但没有「会话」标识，也没有列会话的查询。',
        '会话分段规则（静默 60 秒切一段，见 add-memory-layer 的 P1）只在蒸馏时内部使用，没有落成可查询的实体。',
        '「会话使用工具记录」依赖工具调用采集，与「工具」页缺的是同一份数据。',
      ],
      changes: [
        'add-memory-layer（工作记忆落盘已完成 P0，会话分段在 P1）',
        'add-console-ui（本变更只做入口与说明）',
        '会话列表与工具使用记录需要单独的变更',
      ],
      forNow: h(
        'div',
        { class: 'small' },
        '当前可以先用的近似手段：',
        h(
          'ul',
          { class: 'list-reset' },
          h(
            'li',
            null,
            '设置 MEMORY_DIR 后，工作记忆落在 /data/memory/memory.db 的 turns 表，可用 SQLite 直接查（设计上只允许单写者，读取请复制一份再查）。',
          ),
          h('li', null, '概览页能确认记忆是否启用（MEMORY_ENABLED）与目录位置。'),
        ),
      ),
    },
  },

  memory: {
    title: '记忆',
    desc: '工作记忆、事实与情节的可视化',
    gap: {
      why: '展示「它现在记得什么」：最近几轮工作记忆、抽取到的事实（我家猫叫什么、我住哪）、跨天的情节摘要，以及每类各占多少注入预算。记忆出了偏差时，这里能直接看到是哪一层错了。',
      missing: [
        'GET /memory —— 记忆的读取接口不存在。数据虽然已落盘（memory.db 的 turns / episodes / tool_cache 三张表），但没有对外的查询接口。',
        '事实抽取（L2）与情节摘要（L1）属于 add-memory-layer 的 P1/P2，尚未全部落地，因此现在也没有完整可展示的内容。',
        '注入预算的实时占用（L0 工作记忆 > L1/L2 分层配额）没有对外报告。',
      ],
      changes: [
        'add-memory-layer（P0 已完成，P1 摘要与事实、P2 情节检索在推进中）',
        'add-console-ui（本变更只做入口与说明）',
        '记忆展示页需要等 P1/P2 落地后单独提出',
      ],
      forNow: h(
        'div',
        { class: 'small' },
        '当前可以先用的近似手段：',
        h(
          'ul',
          { class: 'list-reset' },
          h(
            'li',
            null,
            '概览页能看到记忆相关配置是否生效（通过 /health 的运行期配置来源判断配置文件是否被读到）。',
          ),
          h(
            'li',
            null,
            'memory.db 里的 turns 表可直接查最近若干轮，字段与 TTL 语义见 packages/server/src/memory/turns.ts 的头注释。',
          ),
        ),
      ),
    },
  },
};

/** 单个入口的说明页 */
export function renderMissing(container: HTMLElement, id: string) {
  const entry = gaps[id];
  if (!entry) {
    render(
      container,
      card(
        { title: '未知入口' },
        notice('warn', h('div', null, `导航里没有「${id}」这一项。请从左侧重新选择。`)),
      ),
    );
    return;
  }

  const { title, desc, gap } = entry;

  render(
    container,
    h(
      'div',
      { class: 'stack' },
      h(
        'div',
        { class: 'page-head' },
        h(
          'div',
          null,
          h('h1', { class: 'page-head__title' }, title),
          h('p', { class: 'page-head__desc' }, desc),
        ),
      ),

      // 第一张卡先说清「现在还看不了」，避免用户以为下面是空数据
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '这一页尚未接入数据：服务端还没有它能调的接口。'),
          h(
            'div',
            { class: 'small', style: 'margin-top:4px' },
            '下面写明了这页要展示什么、缺的是哪个接口、属于哪个后续变更。当前版本不提供这张表，也不会显示成空表。',
          ),
        ),
      ),

      card(
        { title: '这一页要展示什么', desc: gap.why },
        h('div', { class: 'small muted' }, '本变更只搭好入口与交互框架，数据层留给后续变更。'),
      ),

      card(
        { title: '缺什么', desc: '逐条列出当前版本不具备的接口与数据' },
        h('ul', { class: 'list-reset' }, ...gap.missing.map((item) => h('li', null, item))),
      ),

      card(
        { title: '属于哪些变更', desc: '仓库 openspec/changes/ 下的对应目录' },
        h(
          'ul',
          { class: 'list-reset' },
          ...gap.changes.map((item) => h('li', null, item.includes('（') ? item : code(item))),
        ),
      ),

      gap.forNow ? card({ title: '现在可以先做什么' }, gap.forNow) : null,
    ),
  );
}

/** 供 main.ts 装配导航时判断某个 id 是否有说明页 */
export function hasMissingPage(id: string): boolean {
  return id in gaps;
}
