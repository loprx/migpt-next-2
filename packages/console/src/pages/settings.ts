/**
 * 设置页。
 *
 * # 这一页要回答什么
 *
 * 用户来这里是为了「改一个值」，所以页面必须让他在动手前就知道四件事，缺一件就会
 * 变成「点了保存、不知道生效没有」：
 *
 * 1. **现在是什么值**——普通项直接显示；密钥项在服务端回明文时预填出来（页面给的是
 *    密码框 + 「小眼睛」），服务端因门关着只给掩码时，输入框留空、占位写「已配置」。
 * 2. **这个值从哪来**——环境变量压过设置库里的值。用户改完发现行为没变，绝大多数情况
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
 * - 提交成功后按**响应**回显新值与来源，不自己拼：来源会从 `default` 变成 `store`，
 *   猜一次就会差一拍；
 * - 只有失败的项保留草稿，成功的项清掉。否则用户修好一项重新保存时，会把已经生效
 *   的项再写一遍（对 `basePath`、`apiToken` 这类会中断的项，重复写一次就是又一次
 *   掉线）；
 * - 409 只有一种含义：别人先改过（另一个页面或一次密钥保存）。此时必须提示刷新，
 *   盲目重试只会覆盖掉别人的改动。
 *
 * # 密钥的空输入
 *
 * 服务端在设了登录凭据（`API_TOKEN`）时回明文，输入框预填当前值；没设时只给掩码、
 * 输入框留空。两种情况下空输入都只表示「不改这一项」。页面不再提供「清除库内值」
 * 之类的单项重置按钮：要换值就直接填新值保存，重置入口与「改一项」是两种心智，
 * 混在一起只会让人担心「点保存会不会把 Key 清了」。
 *
 * # 没有直编入口
 *
 * 运行期配置只存在设置库里，不再有 `app.yaml` 之类可整份编辑的文件。页面上的字段
 * 清单是唯一的写入面：它覆盖了全部可调项，并且**每一项都带默认值**，所以「页面没
 * 收录的键」这种情况不再存在，也就不需要留一个直编逃生口。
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
  fetchModels,
  fetchSettings,
  login,
  saveSettings,
} from '../api.js';
import { type Child, h, render } from '../dom.js';
import { infoIcon } from '../icons.js';
import { currentTarget, onSubLocation, replaceSub } from '../router.js';
import { secretInput } from '../secret-input.js';
import { kThemeModes, readThemeMode, setThemeMode } from '../theme.js';
import { badge, card, code, empty, loading, notice, refreshButton, stateDot } from '../ui.js';

/** 一项待提交的改动 */
type Pending = { kind: 'set'; value: unknown };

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
  /**
   * 登录密码不参与「环境变量 vs 页面配置」这套说法。
   *
   * 它是用户自己设的口令，部署时注入的那串随机字符只是初始值（服务端同样把库内值
   * 排在环境变量前面，见 `secrets.ts` 的 `kStoreFirstNames`）。这里若照常画一颗
   * 警示色的「环境变量 API_TOKEN」，用户会以为密码只能去部署配置里改——那正是
   * 这一项要消除的误导。改为只回答「页面上设过没有」。
   */
  if (field.path === 'apiToken') {
    return field.configured ? stateDot('ok', '已设置') : stateDot('idle', '未设置');
  }

  const map: Record<SettingSource, ['ok' | 'warn' | 'bad' | 'idle', string]> = {
    env: ['warn', field.env ? `环境变量 ${field.env}` : '环境变量'],
    store: ['ok', '页面配置'],
    default: ['idle', '代码默认值'],
    missing: ['idle', '未配置'],
  };
  const [tone, text] = map[field.source] ?? ['idle', field.source];
  return stateDot(tone, text);
}

/**
 * 标签旁的提示图标。
 *
 * 承载两类「说完就走」的补充信息：下一步去哪儿做（「保存后要点启动通道」），以及
 * 「立即生效但会中断」这一档的后果（换前缀后当前地址失效、换密码后其它浏览器掉线）。
 * 「为什么这一项不能改」不在这里——那是这一行的答案，必须写在正文里。
 *
 * `tone: 'warn'` 只用于带了代价的提示：图标变警示色，用户扫一眼就知道「这一项
 * 不只是保存一下就完了」，而那段长句不必再占一行、把字段挤成两倍高。
 * `title` 同时服务于鼠标悬停与键盘聚焦，不再自造一层浮层。
 */
function tipIcon(text: string, tone: 'info' | 'warn' = 'info'): HTMLElement {
  const cls = tone === 'warn' ? 'tip tip--warn' : 'tip';
  return h('span', { class: cls, title: text, 'aria-label': text, role: 'img' }, infoIcon());
}

/** 把异常翻译成下一步，而不是只丢一句 message */ function describeFailure(error: unknown): string {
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
  /**
   * 真正接收输入的元素。只在 `el` 是包装层时给（密钥框外面套了一层带「小眼睛」的
   * 容器）——监听要挂在输入框上，挂在容器上收不到 `input` 事件。
   */
  input?: HTMLInputElement;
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

  /**
   * 存密钥表但**不是秘密**的项：模型请求地址。
   *
   * 它必须预填当前值：用户要核对「现在连的是哪台主机」，遮成 `••••/v1` 就做不到
   * ——而这一项写错的后果恰恰是「对话被发往别的服务器」。仍受鉴权门保护（服务端
   * 写入路径没变），只是读回明文。
   */
  if (field.type === 'secret' && field.revealValue) {
    const el = h('input', {
      class: 'input',
      type: 'text',
      spellcheck: 'false',
      placeholder: '例如 https://api.example.com/v1（留空表示不改）',
      disabled,
    }) as HTMLInputElement;
    el.value = typeof current === 'string' ? current : '';
    return {
      el,
      // 空输入不产生改动：与 Key 同一套语义，「清空」走「清除库内值」
      onChange: (value) => {
        if (typeof value === 'string' && value.length > 0) onChange(value);
      },
    };
  }

  // 密钥与账号凭据：password 框 + 「显示 / 隐藏」小眼睛；有值就预填，可核对
  if (field.type === 'secret' || field.type === 'credential') {
    /**
     * 生效方式：可回显时预填当前值（`value` 是明文），否则只能给「已配置 / 未配置」
     * 的占位。回显与否由服务端按鉴权门决定——门关着时不给明文，这里自然退回占位。
     */
    const echo = typeof current === 'string' && current.length > 0;
    const placeholder =
      field.type === 'credential'
        ? field.configured
          ? '已从环境变量提供'
          : '未配置'
        : field.configured
          ? `已配置${field.masked ? `（${field.masked}）` : ''}，留空表示不改`
          : '未配置，填入新值后保存';

    /**
     * 用 `type="password"` + 眼睛按钮，而不是直接明文。
     *
     * 明文框会让「填进去的 Key」留在屏幕上给旁边的人看见；但全遮死又没法核对有没有
     * 打错一位——错了要到下一次请求 401 才知道。眼睛按钮把选择权交给用户，且明暗
     * 只作用于本次编辑，重新渲染就回到遮盖态。
     */
    const built = secretInput({
      placeholder,
      // 账号凭据只从环境变量读：这里连输入框都不该让人以为能填
      disabled: disabled || field.type === 'credential',
      value: typeof current === 'string' ? current : '',
    });

    return {
      el: built.el,
      input: built.input,
      /**
       * 预填值不是改动：用户在没动这一项时点保存，不该把它当成新值再写一遍
       * （对 `apiToken` 这类中断项，重复写一次就是又一次全体掉登录）。只有输入
       * 真的变了才进草稿；清空输入仍只表示「不改」。
       */
      onChange: (value) => {
        if (typeof value !== 'string') return;
        if (value.length === 0) return;
        if (echo && value === current) return;
        onChange(value);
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
        h(
          'option',
          { value: option, selected: option === current },
          // 显示名与存进库里的值分开：值要稳定（环境变量也按它写），页面给人看中文
          field.optionLabels?.[option] ?? option,
        ),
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
  const target = control.input ?? control.el;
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
    // 有包装层时挂到真正的输入框上：容器不会收到 `input` 事件
    target.addEventListener('input', () => {
      control.onChange?.((target as HTMLInputElement).value);
    });
  }

  return h(
    'div',
    { class: 'field__control' },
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
}

/**
 * 词表编辑器当前应显示的条目。
 *
 * 三态映射很关键：草稿优先（保存失败后要留住用户刚改的）→ 库里的值（含显式
 * 空数组＝已关闭）→ 代码内置清单（从未改过时也要看得见，否则用户不知道自己在
 * 「在默认清单上改」还是「从零写」）。
 */
function wordlistItems(field: SettingsField, pending: Pending | undefined): string[] {
  if (pending?.kind === 'set' && Array.isArray(pending.value)) {
    return pending.value as string[];
  }
  if (Array.isArray(field.value)) return field.value as string[];
  return [...(field.defaults ?? [])];
}

/** 这一类当前是否被显式关闭（库里存着空数组） */
function wordlistClosed(field: SettingsField, pending: Pending | undefined): boolean {
  const value = pending?.kind === 'set' ? pending.value : field.value;
  return Array.isArray(value) && value.length === 0;
}

/**
 * 一类词表的条目编辑器。
 *
 * # 为什么不是一个多行文本框
 *
 * 整段文本编辑会把「换行 vs 逗号」「空行算不算一条」这些格式问题丢给用户，还要在
 * 前端再写一遍拆分规则；条目化之后，保存的永远是干净的字符串数组，服务端报错也能
 * 精确到「第几条超长」。
 *
 * # 为什么清空要二次确认
 *
 * 「清空列表」与「沿用默认」在界面上都是「一条都没有」，行为却相反：前者关闭该类
 * 判断，后者按内置清单匹配。没有确认的话，用户删光条目再保存，会以为自己恢复了
 * 默认，实际把天气识别关掉了——这是本页最不容易从外部发现的一种误操作。
 */
function wordlistRow(field: SettingsField, context: RowContext): HTMLElement {
  // `data-path` 是字段级子定位的落点：从别的页面点项名跳过来时靠它找到这一行。
  // 词表不与多行文本同宽：条目与添加行在半宽列里也够用，四类词表正好两两并排。
  const container = h('div', { class: 'field', 'data-path': field.path });
  /**
   * 「清空并关闭该类」的二次确认条是否展开。
   *
   * 放在这个函数作用域里、由 `paint()` 读写，而不是随每次重绘新建：确认条要能
   * 在重绘后继续存在，否则用户点开它、恰好页面刷新一下就自己消失了。
   */
  let confirmClear = false;

  const commit = (items: string[]) => context.onEdit(field.path, { kind: 'set', value: items });

  const paint = () => {
    const pending = context.draft[field.path];
    const error = context.errors[field.path];
    const items = wordlistItems(field, pending);
    const closed = wordlistClosed(field, pending);
    const disabled = !field.editableNow;

    const header = h(
      'div',
      { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
      h('span', { class: 'field__label' }, field.label),
      levelBadge(field.level),
      sourceDot(field),
      badge('neutral', `${items.length} 条`),
      closed ? badge('warn', '已关闭该类') : null,
      pending ? badge('warn', '未保存') : null,
    );

    const children: Child[] = [header];
    if (field.desc) children.push(h('div', { class: 'field__hint' }, field.desc));

    // 关闭状态必须写成一句话，而不是只留一个空列表：空列表看起来像「还没配置」
    if (closed) {
      children.push(
        notice(
          'warn',
          h(
            'div',
            { class: 'small' },
            '这一类当前是「关闭」：命中判定不再使用任何词，直到你点「改为默认」或重新加入条目。',
          ),
        ),
      );
    }

    if (confirmClear) {
      children.push(
        notice(
          'warn',
          h(
            'div',
            null,
            h('div', null, '清空会「关闭这一类判断」，而不是沿用默认清单。确定吗？'),
            h(
              'div',
              { class: 'row', style: 'margin-top:8px;gap:8px' },
              h(
                'button',
                {
                  class: 'btn btn--danger btn--sm',
                  type: 'button',
                  onclick: () => {
                    confirmClear = false;
                    commit([]);
                    paint();
                  },
                },
                '确认关闭该类',
              ),
              h(
                'button',
                {
                  class: 'btn btn--ghost btn--sm',
                  type: 'button',
                  onclick: () => {
                    confirmClear = false;
                    paint();
                  },
                },
                '取消',
              ),
            ),
          ),
        ),
      );
    } else {
      // 条目：每条一行，删除按钮就地；不折叠成整段文本
      const list =
        items.length > 0
          ? h(
              'div',
              { class: 'wordlist' },
              ...items.map((item, index) =>
                h(
                  'div',
                  { class: 'wordlist__row' },
                  h('span', { class: 'wordlist__item' }, item),
                  h(
                    'button',
                    {
                      class: 'btn btn--ghost btn--sm',
                      type: 'button',
                      disabled,
                      onclick: () => {
                        const next = items.slice();
                        next.splice(index, 1);
                        // 删掉最后一条等于清空：走确认，不静默关闭
                        if (next.length === 0) {
                          confirmClear = true;
                          paint();
                          return;
                        }
                        commit(next);
                        paint();
                      },
                    },
                    '删除',
                  ),
                ),
              ),
            )
          : h('div', { class: 'small muted' }, '这一类还没有自定义条目。');

      const addInput = h('input', {
        class: 'input',
        placeholder: '输入一个词后点添加',
        disabled,
      }) as HTMLInputElement;

      /**
       * 添加时统一 `trim` 并去重：服务端也会做一遍，但这里先做能立刻在界面上
       * 看到「没加进去」（重复项），而不是等保存后由服务端回一句「已去重」。
       */
      const add = () => {
        const word = addInput.value.trim();
        if (!word) return;
        if (items.includes(word)) {
          addInput.value = '';
          return;
        }
        commit([...items, word]);
        paint();
      };

      addInput.addEventListener('keydown', (event: KeyboardEvent) => {
        if ((event as unknown as { key?: string }).key === 'Enter') add();
      });

      children.push(
        list,
        h(
          'div',
          { class: 'wordlist__add' },
          addInput,
          h(
            'button',
            { class: 'btn btn--outline btn--sm', type: 'button', disabled, onclick: add },
            '添加',
          ),
        ),
      );

      /**
       * 只留「清空并关闭该类」这一种破坏性动作；「改为默认」已去掉——词表本来就
       * 可逐条增删，多一个重置按钮只是让同一件事多一个入口。
       */
      if (field.editableNow && field.storage !== 'env') {
        children.push(
          h(
            'div',
            { class: 'row', style: 'gap:8px' },
            items.length > 0 && field.source === 'store'
              ? h(
                  'button',
                  {
                    class: 'btn btn--ghost btn--sm',
                    type: 'button',
                    onclick: () => {
                      confirmClear = true;
                      paint();
                    },
                  },
                  '清空并关闭该类',
                )
              : null,
          ),
        );
      }
    }

    if (field.invalid) {
      children.push(
        notice(
          'warn',
          h(
            'div',
            { class: 'small' },
            field.invalidReason ?? '这一类覆盖值无效，当前生效的是内置清单。',
          ),
        ),
      );
    }

    if (error) {
      children.push(notice('bad', h('div', { class: 'small' }, `保存失败：${error}`)));
    }

    render(container, ...children);
  };

  paint();
  return container;
}

/**
 * 「获取模型」：让服务端列一遍可用模型，选中后填进模型名输入框。
 *
 * # 按钮在输入框后面
 *
 * 它服务的是旁边那只输入框，所以跟单位一样贴在控件行右端；下拉与失败说明落在这
 * 一行下方，不把按钮单独占一行。
 *
 * # 为什么还是同一只输入框
 *
 * 列出来的清单只是**候选**：有些供应商的 `/models` 不含实际可用的名字（只列自建
 * 微调模型），有些干脆不支持。所以选中的动作是「替你把名字写进那个文本框」，值仍然
 * 走同一条草稿与保存路径——列不出来时页面回到手动输入，不需要任何额外分支。
 *
 * # 失败必须说清为什么
 *
 * 401、404、超时、格式不对的下一步完全不同（换 Key / 手填 / 重试 / 手填），所以
 * 服务端把原因翻译成一句话随响应下发，这里原样显示。绝不用一句「获取失败」概括。
 */
function modelListPicker(
  field: SettingsField,
  context: RowContext,
  control: Control,
  row: HTMLElement,
): HTMLElement {
  const input = (control.input ?? control.el) as HTMLInputElement;
  // 下拉与失败说明单独成块，挂在控件行下面
  const container = h('div', { class: 'stack', style: 'gap:8px' });

  /** 三种终态各自要说的话；`models` 只在成功时有 */
  type State =
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'ok'; models: string[] }
    | { kind: 'failed'; message: string };

  let state: State = { kind: 'idle' };

  /**
   * 按钮在控件行里、只建一次；每次重绘只改它的文字与禁用态。
   *
   * 每次 `paint()` 都 `append` 一个新按钮会越堆越多（第二遍就并排两枚），而且
   * 旧按钮上的焦点会丢。
   */
  const button = h(
    'button',
    {
      class: 'btn btn--outline btn--sm',
      type: 'button',
      onclick: () => void load(),
    },
    '获取模型',
  ) as HTMLButtonElement;
  row.appendChild(button);

  const paint = () => {
    const children: Child[] = [];

    button.disabled = state.kind === 'loading';
    button.textContent =
      state.kind === 'loading' ? '获取中…' : state.kind === 'failed' ? '重试获取模型' : '获取模型';

    if (state.kind === 'ok') {
      /**
       * 下拉的初始选中项取输入框当前值：已经填了 `deepseek-chat` 的人点「获取模型」
       * 后，下拉不该跳回第一项——那会让他以为模型名被改了。
       */
      const current = input.value;
      const known = state.models.includes(current);
      const select = h(
        'select',
        {
          class: 'input',
          'aria-label': '选择模型',
          onchange: (event: Event) => {
            const value = (event.target as HTMLSelectElement | null)?.value ?? '';
            if (!value) return;
            input.value = value;
            // 与手打一个字符走同一段逻辑：进草稿、清掉上一次的失败标记
            context.onEdit(field.path, { kind: 'set', value });
          },
        },
        h(
          'option',
          { value: '' },
          known ? '已填入当前值，可重新选择' : `共 ${state.models.length} 个模型，请选择`,
        ),
        ...state.models.map((model) =>
          h('option', { value: model, selected: model === current }, model),
        ),
      ) as HTMLSelectElement;
      children.push(select);
    }

    if (state.kind === 'failed') {
      children.push(
        notice(
          'warn',
          h('div', { class: 'small' }, state.message),
          h('div', { class: 'small' }, '也可以直接在上面的输入框里手动填写模型名。'),
        ),
      );
    }

    render(container, ...children);
  };

  const load = async () => {
    state = { kind: 'loading' };
    paint();
    try {
      const result = await fetchModels();
      if (result.ok && Array.isArray(result.models) && result.models.length > 0) {
        state = { kind: 'ok', models: result.models };
      } else {
        state = {
          kind: 'failed',
          message: result.error ?? '服务端没有返回可用的模型清单（可能这家供应商不支持列模型）。',
        };
      }
    } catch (caught) {
      // 401 交给外层页面统一处理；这里只负责把「为什么列不出来」留在原地
      if (caught instanceof UnauthorizedError) {
        state = { kind: 'failed', message: '登录已失效，请重新登录后再试。' };
      } else {
        state = { kind: 'failed', message: describeFailure(caught) };
      }
    }
    paint();
  };

  paint();
  return container;
}

/**
 * 一项设置。
 *
 * 顺序固定为「标签 + 时机 + 来源 → 说明（含为什么不能改）→ 控件 → 动作反馈」。
 *
 * 所有**解释性文字**（这一项是干什么的、为什么此刻改不了、硬上限是多少）都排在控件
 * 上方同一位置、同一个样式：它们回答的是「看输入框之前该知道什么」。排在控件下方会
 * 变成另一种东西——读作「你填错了」「这行出事了」，与真正的保存失败提示混在一起。
 * 动作反馈（值无效、保存失败）仍在下方，那是操作之后才出现的结论。
 *
 * 「保存会有什么代价」与「保存后下一步做什么」不占正文，收进标签旁的 (i)；带代价的
 * 那枚用警示色，免得整段后果说明把每个这类字段都撑成两倍高。
 */
function fieldRow(field: SettingsField, context: RowContext): HTMLElement {
  // 词表有自己的整块编辑器（增删、计数、关闭确认），与单值控件不是同一种交互
  if (field.type === 'wordlist') return wordlistRow(field, context);

  const pending = context.draft[field.path];
  const error = context.errors[field.path];

  const control = buildControl(field, pending, (value) =>
    context.onEdit(field.path, { kind: 'set', value }),
  );
  const controlRow = wrapControl(field, control);

  /**
   * 解释性文字**一律排在控件上方**，与 `desc` 同一位置、同一档字号。
   *
   * 「为什么现在改不了」「硬上限是多少」与「这一项是干什么的」是同一类东西：都是
   * 看输入框之前该知道的前提。排在控件下方会读成另一种意思——像是操作之后的结论
   * （「你填错了」「这行出事了」），与真正的保存失败提示挤在一起。
   *
   * `editableNow === false` 时服务端只在 `lockedReason` / `reason` 里给一句话；
   * `editableNow === true` 且要重启的项，`reason` 解释为什么要重启，同样算前提。
   */
  const explanation: string[] = [];
  if (field.desc) explanation.push(field.desc);
  if (!field.editableNow) {
    explanation.push(field.lockedReason ?? field.reason ?? '这一项当前不可修改。');
  } else if (field.level === 'restart' && field.reason) {
    // 只标「需重启」而不说为什么，用户会去反复点保存
    explanation.push(field.reason);
  }
  // 硬上限：不写出来，用户会以为「填 20000 保存成功」而实际被拒
  if (field.cappedBy !== undefined) explanation.push(`硬上限 ${field.cappedBy}。`);

  const children: Child[] = [
    h(
      'div',
      { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
      h('span', { class: 'field__label' }, field.label),
      levelBadge(field.level),
      sourceDot(field),
      pending ? badge('warn', '未保存') : null,
      // 保存后还要点「启动通道」的项：这句话是「下一步去哪儿」，不是这一项的后果，
      // 常驻一整条 notice 太占地方。收进标签旁的 (i)，悬停/聚焦都能读到。
      field.needsChannelRestart
        ? tipIcon('保存后要点概览页的「重新启动通道」，才会用新凭据重新登录。')
        : null,
      /**
       * 「立即生效，但会中断」的后果也收进 (i)，用警示色。
       *
       * 这两句（换前缀后当前地址失效、换密码后其它浏览器掉线）是整段后果说明，写在
       * 控件下方会把字段撑成两倍高，而宽屏两列时更明显。收进提示后字段回到「标签 →
       * 说明 → 控件」的统一节奏；警示色保证「这一项保存有代价」仍然一眼可见，
       * 不会因为藏进 tooltip 就变成「保存了才知道」。
       */
      field.interrupt ? tipIcon(field.interrupt, 'warn') : null,
    ),
    ...explanation.map((text) => h('div', { class: 'field__hint' }, text)),
    controlRow,
  ];

  /**
   * 模型名：多给一个「获取模型」入口，按钮就排在输入框后面。
   *
   * 名字要从服务商的控制台或文档里抄，一旦多一个字符，下一次对话就 404，而页面上
   * 看不出区别。让服务端拿「当前生效的地址 + Key」去列一遍，选中的值仍走同一条
   * 草稿与保存路径——不是另一套写入。
   *
   * 不可编辑的项不画这个入口：模型名被环境变量固定时，选了也存不进去。
   */
  if (field.path === 'openai.model' && field.editableNow) {
    children.push(modelListPicker(field, context, control, controlRow));
  }

  /**
   * 保存后还要点「启动通道」的项（小米账号、音箱名称）：提示收进了标签旁的 (i)，
   * 这里不再重复一整条 notice——同一句话在字段里出现两遍，用户反而会以为还有
   * 别的步骤没做完。
   */

  // 值写坏了：就地高亮并把读侧的降级行为说清（库里的那一行仍然在，只是不生效）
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

  // 多行文本框在宽屏下独占一行：半宽的 textarea 一屏只看得见五六行，而它是整页最长的字段
  const full = field.type === 'text';

  return h(
    'div',
    { class: full ? 'field field--full' : 'field', 'data-path': field.path },
    ...children,
  );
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
        ? `跟随系统：系统当前是${systemIsDark() ? '深色' : '浅色'}。`
        : `已固定为${current === 'dark' ? '深色' : '浅色'}。`;
  };

  paint();

  return card(
    // 组名已经写着「外观」，副标题不再重复三档名；只留一句三档按钮看不出来的事实
    { title: '外观', desc: '只影响这个浏览器' },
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

  /**
   * 工具归属的字段不在设置页渲染。
   *
   * 这些项（联网搜索、高德、行情、设备）的开关、Key、变量都在工具页同一个面板里，
   * 两边都画就会出现「同一个值两个入口、文案还不一致」。字段本身**没有删**、也没有
   * 换分组（路径、环境变量、反射测试都不动），只是渲染归属变了。
   *
   * 这里**不再**写「以下配置已移到工具页」加一串被移走项名的提示：迁移早已完成，
   * 常驻一条说明不但占地方，点名清单还会随工具增删立刻过时。去哪改由「工具」页
   * 自己回答；只有整组都归工具时才在空位里指一句。
   */
  const own = fields.filter((field) => (field.tools ?? []).length === 0);
  const moved = fields.filter((field) => (field.tools ?? []).length > 0);

  /**
   * 字段行进网格，空态留在纵向栈里。
   *
   * 网格只是布局容器：DOM 顺序就是服务端下发顺序，所以按行从左到右读、Tab 依次
   * 经过，与单列时完全一致（spec 要求）。宽屏两列、窄屏一列都写在样式表里，
   * 页面不读视口宽度。
   */
  if (own.length > 0) {
    return card(
      { title: group.title },
      h('div', { class: 'settings-fields' }, ...own.map((field) => fieldRow(field, context))),
    );
  }

  const placeholder =
    moved.length > 0
      ? empty('这一组的配置在「工具」页。', h('div', null, '展开对应工具的面板即可修改。'))
      : empty(
          '这一组暂时没有可改的项。',
          h('div', null, '分组顺序由服务端下发；该组的内容会在后续版本里接入。'),
        );

  return card({ title: group.title }, h('div', { class: 'stack' }, placeholder));
}

/* ---------- 页面 ---------- */

/**
 * 配置存放状态卡。
 *
 * 两个信息决定「能不能在页面上保存」：存在哪（本版本只有设置库）、库可用吗
 * （不可用时写不进去、只能改环境变量），以及配置本身有没有错。
 */
function configCard(data: SettingsResponse): HTMLElement {
  const config = data.config;
  const lines: Child[] = [
    h(
      'div',
      { class: 'row', style: 'gap:10px;flex-wrap:wrap' },
      code(config.storage),
      stateDot(config.available ? 'ok' : 'warn', config.available ? '可保存' : '库不可用，改不了'),
      stateDot(config.loaded ? 'ok' : 'idle', config.loaded ? '已加载' : '未加载'),
    ),
  ];

  if (config.error) {
    lines.push(notice('bad', h('div', { class: 'small' }, config.error)));
  }
  if (!config.available) {
    lines.push(
      notice(
        'warn',
        h(
          'div',
          { class: 'small' },
          '设置库不可用（目录不可写或文件损坏），当前只能读默认值与环境变量，保存会被拒绝。',
        ),
      ),
    );
  }

  return card(
    { title: '配置存放', desc: '设置与密钥同存 /data/settings.db：保存即生效，不产生配置文件' },
    h('div', { class: 'stack' }, ...lines),
  );
}

/**
 * 全局提示。
 *
 * 三条都属于「整页的前提坏了」，必须放最上面而不是散在各项旁边：密钥库不可用意味着
 * 所有密钥项都改不了；门关着意味着密钥与模型地址都改不了；配置有错意味着保存会被拒。
 */
function globalNotices(data: SettingsResponse, onGotoGroup?: (group: string) => void): Child {
  const children: Child[] = [];

  /**
   * 地区没填：这不是错误，是「会影响天气与本地类问答」的常态提醒。
   *
   * 它必须常驻、且给出入口——藏在「提示词与地区」组里的话，用户根本不会去那一页
   * 看天气为什么不本地。填上之后提示自动消失（判断的是当前生效值，不是草稿）。
   */
  const location = data.fields.find((field) => field.path === 'profile.location');
  const locationEmpty =
    location && typeof location.value === 'string' && location.value.trim().length === 0;

  if (locationEmpty) {
    children.push(
      notice(
        'info',
        h(
          'div',
          null,
          h('div', null, '还没有设置所在地区。'),
          h(
            'div',
            { class: 'small' },
            '不填时「今天天气」「附近限行」这类问题会搜回随机城市的结果。到「提示词与地区」里填上城市名即可，保存后立即生效。',
          ),
          h(
            'div',
            { class: 'row', style: 'margin-top:8px' },
            h(
              'button',
              {
                class: 'btn btn--outline btn--sm',
                type: 'button',
                // 切页签的动作由 `renderSettings` 注入：这里只声明「去哪个组」，
                // 免得全局提示与页签各写一套切页逻辑
                onclick: () => onGotoGroup?.('prompt'),
              },
              '去填写地区',
            ),
          ),
        ),
      ),
    );
  }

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
          h('div', null, '还没有设置控制台登录密码：密钥与模型地址暂时不能在这里改。'),
          h('div', { class: 'small' }, '先给「控制台登录密码」填一个值并保存。'),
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
          h('div', null, `设置库里有 ${data.invalid.length} 项取值无效，这些项当前用的是默认值：`),
          h('div', { class: 'small' }, data.invalid.join('；')),
        ),
      ),
    );
  }

  return children.length > 0 ? h('div', { class: 'stack' }, ...children) : null;
}

/**
 * 页面入口。
 *
 * 状态只有三块：`data`（服务端快照）、`draft`（未提交改动）、`errors`（上次保存的
 * 逐项失败原因）。`draft` 与 `errors` 分开存，是为了「保存部分失败」时只清掉成功的项。
 *
 * # 为什么是页签而不是一条长滚动
 *
 * 七个分组、七十多项字段铺成一列时，找「记忆的过期时长」要滚过整个大模型与外部服务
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
  /**
   * 外部跳转带来的子定位（`#/settings/大模型`），首次渲染时用它选页签。
   *
   * 先记下来、读完配置再消费：`activeGroup` 要等 `data.groups` 到位才能校验，
   * 直接写进去会被「选中项不在清单里」的回落逻辑覆盖掉。
   */
  let pendingSub = currentTarget().sub;
  /**
   * 子定位解析：先按**字段路径**找它所属的组，再按组 id / 组标题。
   *
   * 字段路径优先是因为它是更精确的意图——从「请求记录保留条数」这个链接跳过来时，
   * 用户要看的是那一项，不是整个「记录与缓存」组。分组级跳转（概览页的「去补配置」）
   * 仍然可用，只是排在后面。
   */
  const resolveSub = (sub: string | undefined): { group?: string; path?: string } => {
    if (!sub || !data) return {};
    // 字段路径必须是在本页真实存在的项；只按字符串形状判断会把未来的新组名误当路径
    const field = data.fields.find((item) => item.path === sub);
    if (field) return { group: field.group, path: field.path };
    return {
      group:
        data.groups.find((group) => group.id === sub)?.id ??
        data.groups.find((group) => group.title === sub)?.id,
    };
  };

  /**
   * 滚动到某一项并短暂高亮。
   *
   * 只在浏览器里真正有布局时有效；测试桩没有 `querySelector` 结果与 `scrollIntoView`，
   * 两处都做存在性判断，而不是给测试开一条特例分支。
   */
  let flashTimer: ReturnType<typeof setTimeout> | undefined;
  const revealField = (path: string) => {
    const host = fieldsSlot as HTMLElement & {
      querySelector?: (selector: string) => HTMLElement | null;
    };
    const selector = `[data-path="${path.replace(/["\\]/g, '\\$&')}"]`;
    const target = host.querySelector?.(selector);
    if (!target) return;

    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    target.classList.add('settings-field--flash');
    // 连点两个不同的链接时，旧的定时器必须先清掉，否则它会把新加的高亮提前摘掉
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      target.classList.remove('settings-field--flash');
      flashTimer = undefined;
    }, 2000);
  };
  /**
   * 「只换页签」的回调：同一个设置页已经在屏幕上时，概览点「去补配置」只应切页签，
   * 不该整页重画——重画会丢掉用户正在填的草稿。
   */
  onSubLocation((sub) => {
    const { group, path } = resolveSub(sub);
    if (!group) return;
    activeGroup = group;
    paint();
    // 高亮放到宏任务里：`boot()` 在 `reload()` 内部先画一次、返回后又画一次，
    // 两次之间只隔一个微任务。在微任务里加高亮会被第二次重绘重建字段行时冲掉，
    // 所以等这一轮重绘全部落定再滚。
    if (path) setTimeout(() => revealField(path), 0);
  });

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
        h('div', null, globalError ?? '设置在此期间被改动过。'),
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
    // 这条提示会被紧接着的那次重绘清掉，用户永远看不到「设置被别人改过」
    render(
      noticeSlot,
      globalNotices(data, (group) => {
        activeGroup = group;
        paint();
      }),
      submitNotice(),
    );
    render(configSlot, configCard(data));

    // 外部跳转先于回落逻辑生效：它表达的是「用户明确要看这一组」
    let revealPath: string | undefined;
    if (pendingSub) {
      const resolved = resolveSub(pendingSub);
      activeGroup = resolved.group ?? activeGroup;
      revealPath = resolved.path;
      pendingSub = undefined;
    }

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
    };

    paintTabs(context);

    // 字段级子定位：当前组渲染完、DOM 已挂上，才滚得动。
    // 只在目标项确实落在当前组里时滚动——否则下次切到别的组会莫名其妙地跳。
    // 放到宏任务里：`boot()` 会连画两次（`reload()` 内一次、返回后一次），同步或
    // 微任务里加的高亮会被后一次重绘重建字段行时冲掉。
    if (revealPath && data.fields.find((item) => item.path === revealPath)?.group === activeGroup) {
      const path = revealPath;
      setTimeout(() => revealField(path), 0);
    }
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
                // 选中组同步进地址栏：复制链接、刷新都回到同一个组。
                // 用 replace 而不是新增历史：连点几个页签不该堆出一串「后退」记录
                replaceSub('settings', group.id);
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
    for (const [path, pending] of Object.entries(draft)) {
      setMap[path] = pending.value;
    }

    saving = true;
    conflict = false;
    summary = undefined;
    paintFooter();

    try {
      const response: SaveSettingsResponse = await saveSettings({
        set: Object.keys(setMap).length > 0 ? setMap : undefined,
        // 原样带回去：服务端据此判断「期间有没有别人改过」
        revision: data.config.revision,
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

      /**
       * 换登录凭据后，**保存者本人**要接上新值。
       *
       * 凭据在 Cookie 里，换掉之后浏览器还带着旧值，下一次请求就 401——用户被自己
       * 刚做的操作踢回登录页，还得再输一遍刚设的值。所以这里按响应回显再登录一次
       * （`/auth/login` 会用新值重种 Cookie）。值取回显而不是草稿：`secrets.set`
       * 会 trim 后存库，草稿里带首尾空格时登录会比对不上。
       *
       * 只在这一项 `ok` 时做：部分失败时服务端可能一项都没落盘（先校验后写），
       * 这时换凭据反而把操作者踢出去。
       */
      const tokenTouched = 'apiToken' in setMap;
      if (tokenTouched && succeeded.has('apiToken')) {
        const echo = response.fields.find((field) => field.path === 'apiToken');
        const echoed = echo?.value;
        if (typeof echoed === 'string' && echoed) {
          await login(echoed).catch(() => {
            // 新值已经写进库、但登录没成：下一次请求会 401 并回登录页，照样能进去
          });
        }
      }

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

  /**
   * 页头单独成槽：「刷新」加载态要能在 `boot()` 重画整页时保留。
   * 按钮节点每次重画都会换新，状态只能存在 `refreshing` 上。
   */
  const headSlot = h('div');
  let refreshing = false;
  const paintHead = () => {
    render(
      headSlot,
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
          refreshButton({ busy: refreshing, onclick: () => void refresh() }),
        ),
      ),
    );
  };

  /** 刷新：置加载态 → 重读 → 无论成败都复位 */
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    paintHead();
    try {
      await boot();
    } finally {
      refreshing = false;
      paintHead();
    }
  };

  // 首屏只放骨架：数据回来之前不能渲染空分组，否则看起来像「一项都没有」
  render(
    container,
    h(
      'div',
      { class: 'stack' },
      headSlot,
      noticeSlot,
      configSlot,
      // 页签紧跟在配置存放状态之后：它下面那块就是「当前选中组」的内容，
      // 放在别处会让「点了页签、内容在很远的地方变」这件事看不出因果
      tabsSlot,
      fieldsSlot,
      footerSlot,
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
        card({ title: '设置' }, empty('读取设置失败。', h('div', null, describeFailure(error)))),
      );
      return;
    }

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
            h('div', null, globalError ?? '设置在此期间被改动过。'),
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

  paintHead();
  await boot();
}
