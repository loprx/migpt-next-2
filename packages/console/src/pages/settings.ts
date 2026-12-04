/**
 * 设置页。
 *
 * # 这一页要回答什么
 *
 * 用户来这里是为了「改一个值」，所以页面必须让他在动手前就知道四件事，缺一件就会
 * 变成「点了保存、不知道生效没有」：
 *
 * 1. **现在是什么值**——密钥类只显示掩码：能登录控制台不等于能拿走所有 Key。
 * 2. **这个值从哪来**——环境变量压过配置文件。用户改完发现行为没变，绝大多数情况
 *    是环境变量说了算；不标来源，他只会以为保存坏了。
 * 3. **改完什么时候生效**——三档：立即、立即但会中断（`basePath`、`apiToken`）、
 *    要重启。这是对实现的断言，由服务端下发（`settings/schema.ts`），前端不自己写
 *    一张表：两张表迟早对不上，症状是「页面说立即生效、实际要重启」。
 * 4. **为什么这一项不能改**——只把控件置灰是最坏的做法。`editable: false` 是设计
 *    判断（这一项不归页面），`editableNow: false` 是当下的处境（被环境变量固定、
 *    或还没设登录凭据），两者的解法不同，所以原因必须原样显示。
 *
 * # 编辑与保存
 *
 * 页面不逐项发请求：所有改动先进草稿，一次提交。服务端**先校验完所有项再动盘**，
 * 并逐项回报（`results`），所以「部分成功」是正常结局——落地的项照常生效，失败的
 * 项带着原因标在原地。因此：
 *
 * - 提交成功后按**响应**回显新值与来源，不自己拼：来源会从 `file` 变成 `store`、
 *   从 `default` 变成 `file`，猜一次就会差一拍；
 * - 只有失败的项保留草稿，成功的项清掉。否则用户修好一项重新保存时，会把已经生效
 *   的项再写一遍（对 `basePath`、`apiToken` 这类会中断的项，重复写一次就是又一次
 *   掉线）；
 * - 409 有两种：文件被别人改过（直编入口）与当前配置不支持改写。前者要提示刷新，
 *   盲目重试只会覆盖掉别人的改动。
 *
 * # 密钥的空输入
 *
 * 服务端从不回传密钥明文，所以输入框必然是空的。空输入因此只能表示「不改这一项」，
 * 「清掉库里存的值、回落到环境变量或未配置」由显式的「恢复默认值」承担——两者合成
 * 一个动作会出现「点保存就把 Key 清了」这种事故。
 *
 * # 直编入口
 *
 * 结构化字段与直编改的是同一份 `app.yaml`。结构化写入走「读原文 → 只改提交的路径 →
 * 写回」，所以两者不会互相抹掉未涉及的部分；但**同一个键**同时改，后写的赢。进入直编
 * 前必须说清这一点，否则用户会在两边各改一半，然后困惑于结果。
 */

import {
  ApiError,
  type SaveSettingsResponse,
  type SettingLevel,
  type SettingSource,
  type SettingsField,
  type SettingsGroup,
  type SettingsResponse,
  UnauthorizedError,
  fetchConfig,
  fetchSettings,
  saveConfig,
  saveSettings,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { formatTime } from '../format.js';
import { kThemeModes, readThemeMode, setThemeMode } from '../theme.js';
import { badge, card, code, empty, loading, notice, stateDot } from '../ui.js';

/** 一项待提交的改动：写入新值，或恢复默认值 */
type Pending = { kind: 'set'; value: unknown } | { kind: 'reset' };

/** 草稿：路径 → 待提交的改动。只放**改过**的项，没改过的不进请求 */
type Draft = Record<string, Pending>;

/**
 * 三档生效时机的人话。
 *
 * `instant-interrupts` 刻意不用「立即生效」四个字开头就完事：这一档改完确实立即生效，
 * 但**当前这次访问会当场失效**（换前缀要换地址、换凭据全体掉登录），只写「立即生效」
 * 等于把代价藏起来。后果由服务端在 `interrupt` 里逐项给出，这里只负责标题。
 */
const kLevelText: Record<SettingLevel, string> = {
  instant: '立即生效',
  'instant-interrupts': '立即生效，但会中断',
  restart: '需重启',
};

function levelBadge(level: SettingLevel): HTMLElement {
  const tone = level === 'instant' ? 'ok' : level === 'restart' ? 'neutral' : 'warn';
  return badge(tone, kLevelText[level]);
}

/**
 * 来源标注。
 *
 * `env` 用警示色：它意味着「在页面上怎么改都不算数」，这是最容易被误判成「保存失效」
 * 的一种处境。`missing` 也单列一档，而不是显示成空值——「没配」和「配成空」对密钥类
 * 是两件事。
 */
function sourceDot(field: SettingsField): HTMLElement {
  const map: Record<SettingSource, ['ok' | 'warn' | 'bad' | 'idle', string]> = {
    env: ['warn', field.env ? `环境变量 ${field.env}` : '环境变量'],
    store: ['ok', '库内保存的密钥'],
    file: ['ok', '配置文件'],
    default: ['idle', '代码默认值'],
    missing: ['idle', '未配置'],
  };
  const [tone, text] = map[field.source] ?? ['idle', field.source];
  return stateDot(tone, text);
}

/** 把异常翻译成下一步，而不是只丢一句 message */
function describeFailure(error: unknown): string {
  if (error instanceof ApiError && error.status === 0) {
    return '请求没有发出：网络或服务连接失败，请确认服务仍在运行。';
  }
  if (error instanceof ApiError) {
    return `服务返回 ${error.status}：${error.message}`;
  }
  return (error as Error)?.message ?? '未知错误';
}

/* ---------- 控件 ---------- */

/** 控件与「读回用户改了什么」两件事绑在一起，各类型各自解析，避免在提交处再猜一遍类型 */
interface Control {
  el: HTMLElement;
  /** 用户改动时回调；`undefined` 表示清空输入（数字/数组类按「未填」处理） */
  onChange?: (value: unknown) => void;
}

/**
 * 按字段类型造控件。
 *
 * 回填的值优先取草稿：保存失败后重建整页时，用户刚改的内容必须还在（spec 要求
 * 「失败时保留其余输入」）。
 */
function buildControl(
  field: SettingsField,
  pending: Pending | undefined,
  onChange: (value: unknown) => void,
): Control {
  const current = pending?.kind === 'set' ? pending.value : field.value;
  const disabled = !field.editableNow;

  // 密钥与账号凭据：一律空输入框，占位文字说明现在配没配
  if (field.type === 'secret' || field.type === 'credential') {
    const placeholder =
      field.type === 'credential'
        ? field.configured
          ? '已从环境变量提供（页面不显示取值）'
          : '未配置'
        : field.configured
          ? `已配置 ${field.masked ? `（${field.masked}）` : ''}，留空表示不改`
          : '未配置，填入新值后保存';

    const el = h('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'new-password',
      placeholder,
      // 账号凭据只从环境变量读：这里连输入框都不该让人以为能填
      disabled: disabled || field.type === 'credential',
    }) as HTMLInputElement;

    return {
      el,
      // 空输入不产生改动：「不改」与「清空」必须是两个动作，见文件头
      onChange: (value) => {
        if (typeof value === 'string' && value.length > 0) onChange(value);
      },
    };
  }

  if (field.type === 'boolean') {
    const checked = current === true;
    const el = h('input', {
      type: 'checkbox',
      checked,
      disabled,
    }) as HTMLInputElement;
    // 取的是控件自己的勾选状态而不是构造时的 `checked`：后者在用户点第二次时就过期了
    return { el, onChange: (value) => onChange(value === true) };
  }

  if (field.type === 'enum') {
    const options = field.options ?? [];
    const el = h(
      'select',
      {
        class: 'input',
        disabled,
      },
      ...options.map((option) =>
        h('option', { value: option, selected: option === current }, option),
      ),
    ) as HTMLSelectElement;
    return { el, onChange: (value) => onChange(value) };
  }

  if (field.type === 'text') {
    const el = h('textarea', {
      class: 'textarea',
      rows: '6',
      spellcheck: 'false',
      disabled,
    }) as HTMLTextAreaElement;
    el.value = typeof current === 'string' ? current : '';
    return {
      el,
      onChange: (value) => onChange(value),
    };
  }

  if (field.type === 'stringArray') {
    const el = h('input', {
      class: 'input',
      placeholder: field.desc ?? '用逗号分隔',
      disabled,
    }) as HTMLInputElement;
    el.value = Array.isArray(current) ? current.join(',') : '';
    return {
      el,
      // 提交前就拆好：服务端只接受字符串数组，把「a, b」整串发过去必然 422
      onChange: (value) => {
        if (typeof value !== 'string') return;
        onChange(
          value
            .split(/[,，]/)
            .map((item) => item.trim())
            .filter((item) => item.length > 0),
        );
      },
    };
  }

  if (field.type === 'number') {
    const el = h('input', {
      class: 'input',
      type: 'number',
      inputmode: 'numeric',
      disabled,
      min: field.min !== undefined ? String(field.min) : null,
      max: field.max !== undefined ? String(field.max) : null,
    }) as HTMLInputElement;
    el.value = current === null || current === undefined ? '' : String(current);
    return {
      el,
      // 空串不提交：发一个 NaN 只会换回一句「应为数字」，而用户的本意往往是「还没填」
      onChange: (value) => {
        if (typeof value !== 'string' || !value.trim()) return;
        const parsed = Number(value);
        if (Number.isFinite(parsed)) onChange(parsed);
      },
    };
  }

  const el = h('input', {
    class: 'input',
    disabled,
  }) as HTMLInputElement;
  el.value = typeof current === 'string' ? current : '';
  return { el, onChange: (value) => onChange(value) };
}

/**
 * 把控件包一层单位标签，并挂上**唯一一处**取值监听。
 *
 * 监听集中在这里而不是散在 `buildControl` 里：一处控件写两遍监听（构造时一次、
 * 包装时一次）会让同一个值回调两次，对「中断类」的项意味着提交时重复写一次。
 * `select` 只认 `change`（`input` 在部分浏览器上对它是重复的），其余认 `input`。
 */
function wrapControl(field: SettingsField, control: Control): HTMLElement {
  if (control.el.tagName === 'SELECT') {
    control.el.addEventListener('change', () => {
      control.onChange?.((control.el as HTMLSelectElement).value);
    });
  } else if (field.type === 'boolean') {
    // 按字段类型决定读哪个属性，而不是读 `el.type`：后者是「浏览器给的反射属性」，
    // 在这个仓库的 DOM 测试桩里不存在，靠它会写出「测试里开关永远读成 false」的假绿
    control.el.addEventListener('input', () => {
      control.onChange?.((control.el as HTMLInputElement).checked === true);
    });
  } else {
    control.el.addEventListener('input', () => {
      control.onChange?.((control.el as HTMLInputElement).value);
    });
  }

  return h(
    'div',
    { class: 'row', style: 'gap:8px;align-items:center' },
    control.el,
    field.unit ? h('span', { class: 'small muted' }, field.unit) : null,
  );
}

/* ---------- 字段行 ---------- */

interface RowContext {
  draft: Draft;
  /** 本次保存失败的原因：路径 → 服务端原话 */
  errors: Record<string, string>;
  onEdit: (path: string, pending: Pending) => void;
  onReset: (path: string) => void;
}

/**
 * 一项设置。
 *
 * 顺序固定为「标签 → 说明 → 控件 → 来源/时机 → 原因」。原因放在最后而不是做成
 * tooltip：这一页里「为什么不能改」本身就是答案，藏起来等于没写。
 */
function fieldRow(field: SettingsField, context: RowContext): HTMLElement {
  const pending = context.draft[field.path];
  const error = context.errors[field.path];

  const control = buildControl(field, pending, (value) =>
    context.onEdit(field.path, { kind: 'set', value }),
  );

  const children: Child[] = [
    h(
      'div',
      { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
      h('span', { class: 'field__label' }, field.label),
      levelBadge(field.level),
      sourceDot(field),
      pending ? badge('warn', pending.kind === 'reset' ? '待恢复默认值' : '未保存') : null,
    ),
    field.desc ? h('div', { class: 'field__hint' }, field.desc) : null,
    wrapControl(field, control),
  ];

  // 不可编辑：两种情况分开说，一个要改部署、一个要先去设登录凭据
  if (!field.editableNow) {
    children.push(
      h(
        'div',
        { class: 'small muted' },
        field.lockedReason ?? field.reason ?? '这一项当前不可修改。',
      ),
    );
  }

  // 生效时机是「立即但会中断」时，后果必须写在项下，而不是只给一个黄色标记
  if (field.interrupt) {
    children.push(h('div', { class: 'small' }, field.interrupt));
  }

  // 要重启的项另外说清：只标「需重启」而不说为什么，用户会去反复点保存
  if (field.level === 'restart' && field.reason) {
    children.push(h('div', { class: 'small muted' }, field.reason));
  }

  // 硬上限：不写出来，用户会以为「填 20000 保存成功」而实际被拒
  if (field.cappedBy !== undefined) {
    children.push(h('div', { class: 'small muted' }, `硬上限 ${field.cappedBy}。`));
  }

  // 值写坏了：就地高亮并把读侧的降级行为说清（文件里那份仍然在跑，只是失效了）
  if (field.invalid) {
    children.push(
      notice(
        'warn',
        h('div', { class: 'small' }, field.invalidReason ?? '这一项的值无效，当前生效的是默认值。'),
      ),
    );
  }

  if (error) {
    children.push(notice('bad', h('div', { class: 'small' }, `保存失败：${error}`)));
  }

  // 恢复默认值只对可写项提供；密钥类的「恢复」是清掉库里的值，会回落到环境变量
  if (field.editableNow && field.storage !== 'env') {
    children.push(
      h(
        'div',
        { class: 'row' },
        h(
          'button',
          {
            class: 'btn btn--ghost btn--sm',
            type: 'button',
            onclick: () => context.onReset(field.path),
          },
          field.source === 'store' ? '清除库内值（回落环境变量）' : '恢复默认值',
        ),
      ),
    );
  }

  return h('div', { class: 'field' }, ...children);
}

/**
 * 外观卡片。
 *
 * 外观没有服务端字段：偏好只存在浏览器里（`localStorage` 的 `migpt.theme`），
 * 与凭据（`sessionStorage` 的 `migpt.apiToken`）分开存。所以这张卡不参与保存，
 * 点一下就立即生效——这也意味着它不能复用下面的草稿/提交机制。
 *
 * 三档的落地规则本体在 `theme.ts`（`applyTheme` / `setThemeMode`），这里只画入口：
 * 同一份规则还要在内联首屏脚本里跑一遍，理由见 `theme.ts` 的文件头。
 */
function appearanceCard(): HTMLElement {
  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '外观' });
  const hint = h('div', { class: 'small muted' });

  const paint = () => {
    const current = readThemeMode();
    render(
      tabs,
      ...kThemeModes.map((mode) =>
        h(
          'button',
          {
            class: 'tabs__item',
            type: 'button',
            role: 'tab',
            'aria-selected': mode.id === current ? 'true' : 'false',
            onclick: () => {
              setThemeMode(mode.id);
              paint();
            },
          },
          mode.label,
        ),
      ),
    );
    // 跟随系统档要说清它此刻落在哪一档，否则用户会以为「没生效」
    hint.textContent =
      current === 'auto'
        ? `跟随系统：操作系统现在是${systemIsDark() ? '深色' : '浅色'}。系统切换时会自动跟着变。`
        : `已固定为${current === 'dark' ? '深色' : '浅色'}：系统切换不会覆盖它。`;
  };

  paint();

  return card(
    { title: '外观', desc: '浅色 / 深色 / 跟随系统；偏好只存这个浏览器，与凭据分开' },
    // 外层 `stack` 是纵向 flex，直接放 `.tabs` 会被拉成整行宽；包一层 row 让它按内容收窄
    h('div', { class: 'stack', style: 'gap:10px' }, h('div', { class: 'row' }, tabs), hint),
  );
}

/** 系统此刻是不是深色；读不到时按浅色（与 `theme.ts` 的降级一致） */
function systemIsDark(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    return !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

/** 一个分组的卡片；没有可改项时给占位而不是空白卡片 */
function groupCard(
  group: SettingsGroup,
  fields: SettingsField[],
  context: RowContext,
): HTMLElement {
  // 外观组由前端自己填：服务端只下发组的标题与说明（偏好不进服务端）
  if (group.id === 'appearance') return appearanceCard();

  const body: Child[] =
    fields.length > 0
      ? fields.map((field) => fieldRow(field, context))
      : [
          empty(
            '这一组暂时没有可改的项。',
            h('div', null, '分组顺序由服务端下发；该组的内容会在后续版本里接入。'),
          ),
        ];

  return card({ title: group.title, desc: group.desc }, h('div', { class: 'stack' }, ...body));
}

/* ---------- 页面 ---------- */

/**
 * 配置文件状态卡。
 *
 * 四个信息决定「能不能在页面上保存」：来源（不是持久卷上的文件就不能写）、
 * 能否热更新、`mtime`（并发判据）、以及解析错误（文件坏了时不该往上叠写入）。
 */
function configCard(data: SettingsResponse): HTMLElement {
  const config = data.config;
  const lines: Child[] = [
    h(
      'div',
      { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
      config.path ? code(config.path) : h('span', { class: 'muted' }, '没有配置文件'),
      stateDot(
        config.hotReload ? 'ok' : 'warn',
        config.hotReload ? '可热更新' : '只读来源，页面上改不了',
      ),
      stateDot(config.loaded ? 'ok' : 'idle', config.loaded ? '已加载' : '未加载'),
      h('span', { class: 'small muted' }, `修改时间 ${formatTime(config.mtime)}`),
    ),
  ];

  if (config.error) {
    lines.push(notice('bad', h('div', { class: 'small' }, config.error)));
  }
  if (!config.hotReload) {
    lines.push(
      notice(
        'warn',
        h(
          'div',
          { class: 'small' },
          `当前配置来自 ${config.source}，接口不能改写它。要在这里保存，请把 CONFIG_FILE 指到持久卷上的文件。`,
        ),
      ),
    );
  }

  return card(
    { title: '配置文件', desc: '设置写入的是这一份 app.yaml：定向更新，保留注释与未提交的键' },
    h('div', { class: 'stack' }, ...lines),
  );
}

/**
 * 全局提示。
 *
 * 三条都属于「整页的前提坏了」，必须放最上面而不是散在各项旁边：密钥库不可用意味着
 * 所有密钥项都改不了；门关着意味着密钥与模型地址都改不了；配置有错意味着保存会被拒。
 */
function globalNotices(data: SettingsResponse): Child {
  const children: Child[] = [];

  if (!data.secrets.available) {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h('div', null, '密钥存储不可用，本页无法保存任何密钥。'),
          h(
            'div',
            { class: 'small' },
            '密钥存在 /data/settings.db（目录不可写时就会这样）。此时只能改环境变量并重启。',
          ),
        ),
      ),
    );
  }

  if (!data.auth.gateOpen) {
    children.push(
      notice(
        'info',
        h(
          'div',
          null,
          h('div', null, '还没有设置控制台登录凭据：密钥与模型地址暂时不能在这里改。'),
          h(
            'div',
            { class: 'small' },
            '先给「控制台登录凭据」填一个值并保存，之后密钥与模型地址就能改。这条限制是为了不让任何知道地址的人把对话引到自己服务器上。',
          ),
        ),
      ),
    );
  }

  if (data.invalid.length > 0) {
    children.push(
      notice(
        'warn',
        h(
          'div',
          null,
          h(
            'div',
            null,
            `配置文件里有 ${data.invalid.length} 处写法有问题，这些项当前用的是默认值：`,
          ),
          h('div', { class: 'small' }, data.invalid.join('；')),
        ),
      ),
    );
  }

  return children.length > 0 ? h('div', { class: 'stack' }, ...children) : null;
}

/**
 * 直编入口（4.7）。
 *
 * 复用既有 `GET/POST /config`，不新增后端能力。进入前把「两边同时改会互相覆盖」写清：
 * 结构化写入只改提交的路径，所以不同键并行编辑是安全的，同一个键后写者赢——差别必须
 * 明说，否则用户会以为其中一边会自动合并。
 */
function directEditCard(options: {
  onSaved: () => void;
  onUnauthorized: () => void;
}): HTMLElement {
  const slot = h('div');
  const panel = h('div');

  let state: 'idle' | 'loading' | 'editing' | 'saving' | 'done' = 'idle';
  /** 服务端那一份的原文：只在读取成功时更新 */
  let content = '';
  /**
   * 输入框里用户正在写的那份。
   *
   * 与 `content` 分开存，是因为保存失败后 `content` 仍是旧值，而用户手里那份仍要留住：
   * 只从 `content` 回填，等于把刚敲进去的修改清掉——而 422 的典型原因正是「有个键写错了」，
   * 此时让人重打一遍整份配置是最坏的处置。
   */
  let draft = '';
  let message: string | undefined;
  let tone: 'ok' | 'bad' = 'ok';

  const paint = () => {
    if (state === 'idle') {
      render(
        slot,
        h(
          'div',
          { class: 'stack' },
          h(
            'div',
            { class: 'small muted' },
            '直编与上面的结构化字段改的是同一份 app.yaml。不同键可以两边各改一半，同一个键以后保存的那次为准——所以改同一个键之前，先在另一边确认一遍。',
          ),
          h(
            'div',
            { class: 'row' },
            h(
              'button',
              {
                class: 'btn btn--outline',
                type: 'button',
                onclick: () => void open(),
              },
              '直接编辑配置文件',
            ),
          ),
          h('div', { class: 'small muted' }, '点开后会先展示全部内容，改完再单独保存。'),
        ),
      );
      render(panel);
      return;
    }

    if (state === 'loading') {
      render(slot, loading('正在读取配置文件…'));
      return;
    }

    const textarea = h('textarea', {
      class: 'textarea',
      rows: '16',
      spellcheck: 'false',
      disabled: state === 'saving',
      // 页面里还有别的多行输入框（系统提示词）：给直编编辑器一个稳定标记，
      // 让「哪个是整份配置」这件事不靠「第几个 textarea」来猜
      dataset: { editor: 'config' },
    }) as HTMLTextAreaElement;
    // 回填的是草稿（用户改到一半的那份），不是服务端原文——见 `draft` 的注释
    textarea.value = draft;
    // 每次按键都同步回草稿：重绘（例如保存中、保存失败）时要用它回填
    textarea.addEventListener('input', () => {
      draft = textarea.value;
    });

    render(
      slot,
      h(
        'div',
        { class: 'stack' },
        message ? notice(tone, h('div', { class: 'small' }, message)) : null,
        textarea,
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn btn--primary',
              type: 'button',
              disabled: state === 'saving',
              onclick: () => void save(textarea.value),
            },
            state === 'saving' ? '保存中…' : '保存配置',
          ),
          h(
            'button',
            {
              class: 'btn btn--ghost',
              type: 'button',
              disabled: state === 'saving',
              onclick: () => {
                state = 'idle';
                message = undefined;
                paint();
              },
            },
            '收起',
          ),
        ),
      ),
    );
  };

  const open = async () => {
    state = 'loading';
    paint();
    try {
      const remote = await fetchConfig();
      content = remote.content ?? '';
      draft = content;
      state = 'editing';
      message = remote.path
        ? `正在编辑 ${remote.path}`
        : '服务端没有返回配置文件路径；保存可能被拒。';
      tone = 'ok';
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      state = 'idle';
      message = `读取失败：${describeFailure(error)}`;
      tone = 'bad';
    }
    paint();
  };

  const save = async (text: string) => {
    state = 'saving';
    draft = text;
    paint();
    try {
      await saveConfig(text);
      content = text;
      draft = text;
      state = 'done';
      tone = 'ok';
      message = '已保存并触发热加载。上面的字段已按最新文件重新读取。';
      options.onSaved();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      // 422 = 写进去了但解析失败：服务端保留上一份好配置，用户手里这份必须留住
      state = 'editing';
      tone = 'bad';
      message = `保存失败：${describeFailure(error)}`;
    }
    paint();
  };

  paint();

  return card(
    {
      title: '直接编辑配置文件',
      desc: '高级入口：整份 YAML 原文。字段式修改优先用它，这里用于覆盖页面未收录的键',
    },
    h('div', { class: 'stack' }, slot, panel),
  );
}

/**
 * 页面入口。
 *
 * 状态只有三块：`data`（服务端快照）、`draft`（未提交改动）、`errors`（上次保存的
 * 逐项失败原因）。`draft` 与 `errors` 分开存，是为了「保存部分失败」时只清掉成功的项。
 *
 * # 为什么是页签而不是一条长滚动
 *
 * 六个分组、七十多项字段铺成一列时，找「记忆的过期时长」要滚过整个大模型与外部服务
 * 两屏；而且滚动位置会丢，改完一项再去另一组，回来找不到刚才改的地方。页签把这页
 * 收成「一次只看一组」，组内的纵向长度仍然可观，但切换成本从「滚」变成「点一下」。
 *
 * 页签**只影响渲染**，不影响草稿：草稿按 `path` 存在这一层，切页签不丢改动，底栏的
 * 「保存 N 项改动」也不跟着变——这是页签与「每组一个独立表单」的关键差别。若哪天
 * 要让草稿也跟着分组隔离，那是产品决定的变更，不是这里的实现细节。
 *
 * 有失败项的组在页签上带一个标记：否则保存失败后用户切到别组，就再也看不到那边还有
 * 一个红着的原因留在原地。
 */
export async function renderSettings(
  container: HTMLElement,
  options: { onUnauthorized: () => void },
) {
  const fieldsSlot = h('div');
  const tabsSlot = h('div');
  const footerSlot = h('div');
  const noticeSlot = h('div');
  const configSlot = h('div');
  const directSlot = h('div');

  let data: SettingsResponse | undefined;
  let draft: Draft = {};
  let errors: Record<string, string> = {};
  let globalError: string | undefined;
  let conflict = false;
  let saving = false;
  let summary: { tone: 'ok' | 'warn' | 'bad'; text: string } | undefined;
  /**
   * 当前页签是哪个组。
   *
   * 存组 id 而不是下标：组顺序由服务端下发，将来插一个组就会让下标整体后移，而
   * 存 id 只需在「选中项已不在清单里」时回落第一个。
   */
  let activeGroup: string | undefined;

  const pendingCount = () => Object.keys(draft).length;
  const dirty = () => pendingCount() > 0;

  /** 只重绘底栏：保存按钮的状态与「有几项未保存」都在这里，输入框不受影响 */
  const paintFooter = () => {
    render(
      footerSlot,
      h(
        'div',
        { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
        h(
          'button',
          {
            class: 'btn btn--primary',
            type: 'button',
            disabled: saving || !dirty(),
            onclick: () => void submit(),
          },
          saving ? '保存中…' : dirty() ? `保存 ${pendingCount()} 项改动` : '没有待保存的改动',
        ),
        h(
          'button',
          {
            class: 'btn btn--ghost',
            type: 'button',
            disabled: saving || !dirty(),
            onclick: () => {
              draft = {};
              errors = {};
              summary = undefined;
              paint();
            },
          },
          '放弃改动',
        ),
        summary
          ? h(
              'span',
              { class: 'small' },
              summary.tone === 'ok'
                ? stateDot('ok', summary.text)
                : stateDot(summary.tone === 'warn' ? 'warn' : 'bad', summary.text),
            )
          : null,
      ),
    );
  };

  /**
   * 整次提交级别的提示。
   *
   * 与逐项错误分开：逐项的错标在各自输入框下，这里的错是「整页没法继续」——
   * 并发冲突要么刷新、要么覆盖别人的改动，没有第三种选择，所以必须挡住去路。
   */
  const submitNotice = (): Child => {
    if (!conflict && !globalError) return null;

    return notice(
      conflict ? 'warn' : 'bad',
      h(
        'div',
        null,
        h('div', null, globalError ?? '配置文件在此期间被改动过。'),
        conflict
          ? h('div', { class: 'small' }, '刷新后重新确认值再保存；直接重试会覆盖掉别人的改动。')
          : null,
        conflict
          ? h(
              'div',
              { class: 'row', style: 'margin-top:8px' },
              h(
                'button',
                {
                  class: 'btn btn--outline btn--sm',
                  type: 'button',
                  onclick: () => void boot(),
                },
                '刷新并放弃改动',
              ),
            )
          : null,
      ),
    );
  };

  const paint = () => {
    if (!data) return;

    paintFooter();

    // 冲突/全局失败必须跟着 `paint()` 一起重绘：它们只在 `submit()` 之后才有值，而
    // `submit()` 的 `finally` 正好会调 `paint()`——若只在 `boot()` 里插入一次，
    // 这条提示会被紧接着的那次重绘清掉，用户永远看不到「文件被别人改过」
    render(noticeSlot, globalNotices(data), submitNotice());
    render(configSlot, configCard(data));

    // 选中项可能已经不在清单里（服务端换了分组、或首次进入）：回落到第一个
    if (!activeGroup || !data.groups.some((group) => group.id === activeGroup)) {
      activeGroup = data.groups[0]?.id;
    }

    const context: RowContext = {
      draft,
      errors,
      onEdit: (path, pending) => {
        draft[path] = pending;
        // 改动一进来，上一次的同项错误就失效了：继续显示会让用户以为改了还没修好
        delete errors[path];
        paintFooter();
      },
      onReset: (path) => {
        draft[path] = { kind: 'reset' };
        delete errors[path];
        paint();
      },
    };

    paintTabs(context);
  };

  /**
   * 页签。
   *
   * 三个状态必须在页签上同时看得见，否则用户会以为「改动丢了」或「失败原因消失了」：
   * 1. 选中态（`aria-selected`）；
   * 2. 这一组里有没有未保存的改动；
   * 3. 这一组里有没有上一次保存失败的原因。
   *
   * 用 `role="tab"` + `aria-selected` 而不是靠 class 表达选中：`aria-current="page"`
   * 是导航用的语义，一串并列的页签里用它会让读屏把它们念成「多个当前页」。
   */
  const paintTabs = (context: RowContext) => {
    if (!data) return;

    render(
      tabsSlot,
      h(
        'div',
        { class: 'settings-tabs', role: 'tablist', 'aria-label': '设置分组' },
        ...data.groups.map((group) => {
          const groupFields = data ? data.fields.filter((field) => field.group === group.id) : [];
          const pendingInGroup = groupFields.some((field) => draft[field.path]);
          const failedInGroup = groupFields.some((field) => errors[field.path]);
          const selected = group.id === activeGroup;

          return h(
            'button',
            {
              class: 'settings-tab',
              type: 'button',
              role: 'tab',
              'aria-selected': selected ? 'true' : 'false',
              'data-group': group.id,
              onclick: () => {
                activeGroup = group.id;
                paint();
              },
            },
            h('span', { class: 'settings-tab__label' }, group.title),
            // 未保存与失败分开两种标记：一个是「你还没保存」，一个是「保存了但被拒」
            pendingInGroup ? h('span', { class: 'settings-tab__dot' }, '未保存') : null,
            failedInGroup
              ? h('span', { class: 'settings-tab__dot settings-tab__dot--bad' }, '失败')
              : null,
          );
        }),
      ),
    );

    const active = data.groups.find((group) => group.id === activeGroup);
    render(
      fieldsSlot,
      h(
        'div',
        { class: 'stack' },
        active
          ? groupCard(
              active,
              data.fields.filter((field) => field.group === active.id),
              context,
            )
          : null,
      ),
    );
  };

  /** 重新读一次；`keepDraft` 为真时保留草稿（保存失败后要留住用户输入） */
  const reload = async (keepDraft: boolean) => {
    if (!keepDraft) draft = {};
    data = await fetchSettings();
    paint();
  };

  const submit = async () => {
    if (!data || !dirty()) return;

    const setMap: Record<string, unknown> = {};
    const unset: string[] = [];
    for (const [path, pending] of Object.entries(draft)) {
      if (pending.kind === 'reset') unset.push(path);
      else setMap[path] = pending.value;
    }

    saving = true;
    conflict = false;
    summary = undefined;
    paintFooter();

    try {
      const response: SaveSettingsResponse = await saveSettings({
        set: Object.keys(setMap).length > 0 ? setMap : undefined,
        unset: unset.length > 0 ? unset : undefined,
        // 原样带回去：服务端据此判断「期间有没有人改过文件」
        mtime: data.config.mtime,
      });

      // 响应里带的是写完之后的实况：直接用它，不必再查一次
      data = response;

      const failed = new Map(
        response.results
          .filter((item) => !item.ok)
          .map((item) => [item.path, item.error ?? '未知原因']),
      );
      const succeeded = new Set(
        response.results.filter((item) => item.ok).map((item) => item.path),
      );

      // 只清成功的项：清掉失败的会让用户重新填一遍，而成功的再提交一次对中断类项是二次伤害
      const nextDraft: Draft = {};
      for (const [path, pending] of Object.entries(draft)) {
        if (!succeeded.has(path)) nextDraft[path] = pending;
      }
      draft = nextDraft;
      errors = Object.fromEntries(failed);

      if (failed.size === 0) {
        summary = { tone: 'ok', text: `已保存 ${succeeded.size} 项` };
      } else {
        summary = {
          tone: 'warn',
          text: `已保存 ${succeeded.size} 项，${failed.size} 项失败（已标在对应项下）`,
        };
      }
      conflict = response.conflict === true;
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      if (error instanceof ApiError && error.status === 409) {
        // 并发冲突：不能自动重试，那会把别人的改动覆盖掉
        conflict = true;
        globalError = describeFailure(error);
      } else {
        globalError = `保存失败：${describeFailure(error)}`;
      }
      summary = { tone: 'bad', text: '保存失败，改动仍留在页面上' };
    } finally {
      saving = false;
      paint();
    }
  };

  // 首屏只放骨架：数据回来之前不能渲染空分组，否则看起来像「一项都没有」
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
          h('h1', { class: 'page-head__title' }, '设置'),
          h('p', { class: 'page-head__desc' }, '改配置不用进容器：这里改完按各档时机生效'),
        ),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn btn--outline',
              type: 'button',
              onclick: () => void boot(),
            },
            '刷新',
          ),
        ),
      ),
      noticeSlot,
      configSlot,
      // 页签紧跟在配置文件状态之后：它下面那块就是「当前选中组」的内容，
      // 放在别处会让「点了页签、内容在很远的地方变」这件事看不出因果
      tabsSlot,
      fieldsSlot,
      footerSlot,
      directSlot,
    ),
  );

  const boot = async () => {
    render(fieldsSlot, loading('正在读取设置…'));
    render(noticeSlot);
    render(footerSlot);
    try {
      await reload(false);
      errors = {};
      globalError = undefined;
      conflict = false;
      summary = undefined;
      paint();
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        options.onUnauthorized();
        return;
      }
      render(
        fieldsSlot,
        card(
          { title: '设置' },
          empty(
            '读取设置失败。',
            h(
              'div',
              null,
              describeFailure(error),
              h(
                'div',
                { class: 'small', style: 'margin-top:6px' },
                '可点右上角「刷新」重试；直编入口也读同一份配置，必要时从那里确认文件是否可读。',
              ),
            ),
          ),
        ),
      );
      return;
    }

    render(
      directSlot,
      directEditCard({
        onSaved: () => void boot(),
        onUnauthorized: options.onUnauthorized,
      }),
    );

    // 冲突与全局错误放在底部提示区之上，避免与各项旁的失败原因挤在一起
    if (conflict || globalError) {
      const extra = h(
        'div',
        { class: 'stack' },
        notice(
          conflict ? 'warn' : 'bad',
          h(
            'div',
            null,
            h('div', null, globalError ?? '配置文件在此期间被改动过。'),
            conflict
              ? h('div', { class: 'small' }, '刷新后重新确认值再保存；直接重试会覆盖掉别人的改动。')
              : null,
            conflict
              ? h(
                  'div',
                  { class: 'row', style: 'margin-top:8px' },
                  h(
                    'button',
                    {
                      class: 'btn btn--outline btn--sm',
                      type: 'button',
                      onclick: () => void boot(),
                    },
                    '刷新并放弃改动',
                  ),
                )
              : null,
          ),
        ),
      );
      // 插到字段列表之前：页面顶部是唯一不会被长列表推到看不见的地方
      noticeSlot.appendChild(extra);
    }
  };

  await boot();
}
