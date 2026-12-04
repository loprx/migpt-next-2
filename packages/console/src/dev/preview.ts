/**
 * 组件预览页（仅开发用）。
 *
 * tasks 1.3 要求「列出全部九类组件、能在浏览器里对照 docs/migpt-ui-rules.md 的
 * 尺寸表逐项量取」。手写这一份而不用工具：预览本身就是规则文档的可执行版本，
 * 组件类变了这里就该跟着变，两者对不上时一眼能看出来。
 *
 * 它被打进 `dist/assets/preview.html` + `preview.js`，服务跑起来后访问
 * `<前缀>/assets/preview.html`（挂在根上就是 `/assets/preview.html`）即可查看。
 * **不含任何数据、也不请求任何接口**，
 * 因此留在产物里没有风险；页面带 noindex。
 */

import '../theme.css';
import '../components.css';

import { h } from '../dom.js';
import { badge, card, empty, kv, notice, stateDot } from '../ui.js';

const app = document.getElementById('app');
if (!app) throw new Error('缺少 #app 挂载点');

function block(title: string, rule: string, ...body: Array<Node | string>) {
  return card({ title, desc: rule }, h('div', { class: 'stack', style: 'gap:12px' }, ...body));
}

app.append(
  h(
    'div',
    { class: 'main', style: 'max-width:900px;margin:0 auto' },
    h(
      'div',
      { class: 'page-head' },
      h(
        'div',
        null,
        h('h1', { class: 'page-head__title' }, '组件预览'),
        h(
          'p',
          { class: 'page-head__desc' },
          '对照 docs/migpt-ui-rules.md 的尺寸表逐项量取；令牌来自 @labring/sealos-ui@1.0.2 的 theme.css',
        ),
      ),
    ),

    h(
      'div',
      { class: 'stack' },

      block(
        '1. 按钮 .btn',
        '小/默认/大三档 32 / 36 / 40 px，圆角 6 px，文字 14 px 中等字重；主操作深底浅字，次要操作白底描边',
        h(
          'div',
          { class: 'row' },
          h('button', { class: 'btn btn--primary', type: 'button' }, '主操作'),
          h('button', { class: 'btn btn--outline', type: 'button' }, '次要操作'),
          h('button', { class: 'btn btn--ghost', type: 'button' }, '幽灵'),
          h('button', { class: 'btn btn--danger', type: 'button' }, '危险操作'),
          h('button', { class: 'btn btn--primary', type: 'button', disabled: true }, '禁用'),
        ),
        h(
          'div',
          { class: 'row', style: 'align-items:center' },
          h('button', { class: 'btn btn--primary btn--sm', type: 'button' }, '小号 32px'),
          h('button', { class: 'btn btn--primary', type: 'button' }, '默认 36px'),
          h('button', { class: 'btn btn--primary btn--lg', type: 'button' }, '大号 40px'),
        ),
      ),

      block(
        '2. 输入框 .input / .textarea',
        '默认高 36 px，圆角 8 px，文字 14 px；标签始终可见，占位文字只放输入示例',
        h(
          'div',
          { class: 'field' },
          h('label', { class: 'field__label', for: 'demo-input' }, '字段名'),
          h('input', { class: 'input', id: 'demo-input', placeholder: '输入示例' }),
          h('span', { class: 'field__hint' }, '解释性文字用次要文字色'),
        ),
        h('textarea', { class: 'textarea', rows: '3', placeholder: '多行输入示例' }),
      ),

      block(
        '3. 状态点 .dot',
        '语义不靠颜色单独表达：每个状态点旁都必须有文字',
        h(
          'div',
          { class: 'row', style: 'gap:20px' },
          stateDot('ok', '通道已就绪'),
          stateDot('warn', '配置不完整'),
          stateDot('bad', '通道未就绪'),
          stateDot('idle', '未启动'),
        ),
      ),

      block(
        '4. 标记 .badge',
        '用于短状态，不替代状态点的文字说明',
        h(
          'div',
          { class: 'row' },
          badge('ok', '成功'),
          badge('warn', '注意'),
          badge('bad', '失败'),
          badge('neutral', '中性'),
        ),
      ),

      block(
        '5. 表格 .table',
        '表头高 40 px，文字 14 px，列标题浅灰底，行间细线',
        h(
          'div',
          { class: 'table-wrap' },
          h(
            'table',
            { class: 'table' },
            h(
              'thead',
              null,
              h('tr', null, h('th', null, '时间'), h('th', null, '类型'), h('th', null, '结果')),
            ),
            h(
              'tbody',
              null,
              h(
                'tr',
                null,
                h('td', null, '15:02:13'),
                h('td', null, '提问'),
                h('td', null, '成功'),
              ),
              h(
                'tr',
                null,
                h('td', null, '15:03:01'),
                h('td', null, '播报'),
                h('td', null, '失败'),
              ),
            ),
          ),
        ),
      ),

      block(
        '6. 分段标签 .tabs',
        '选中项用白底与轻阴影',
        h(
          'div',
          { class: 'tabs', role: 'tablist' },
          h('button', { class: 'tabs__item', type: 'button', 'aria-selected': 'true' }, '已选中'),
          h('button', { class: 'tabs__item', type: 'button', 'aria-selected': 'false' }, '未选中'),
        ),
      ),

      block(
        '7. 键值列表 .kv',
        '概览页的主要信息形态',
        kv([
          ['总体状态', stateDot('ok', '正常')],
          ['配置', stateDot('ok', '配置完整')],
          ['运行时长', '3 小时 12 分钟（进程内计数，重启归零）'],
        ]),
      ),

      block(
        '8. 提示 .notice',
        '按语义分 info / ok / warn / bad 四档',
        notice('info', '这是一条普通说明。'),
        notice('ok', '这是一条成功提示。'),
        notice('warn', '这是一条需要注意的提示。'),
        notice('bad', '这是一条失败提示。'),
      ),

      block(
        '9. 空态 .empty',
        '必须写清「现在什么情况 + 下一步做什么」，不能只说暂无数据',
        empty(
          '还没有调试记录。',
          '在调试页提交一次提问，结果会出现在这里。记录只存在当前页面内存里，刷新即清空。',
        ),
      ),

      block(
        '10. 抽屉 .drawer',
        '当前两个页面都没有用到（本版不打开任何抽屉），此处只作样式存在性检查：遮罩 + 右侧滑出面板',
        h(
          'div',
          { class: 'drawer-demo' },
          h('div', { class: 'drawer-overlay' }),
          h(
            'aside',
            { class: 'drawer' },
            h('div', { class: 'drawer__head' }, h('h3', { class: 'card__title' }, '抽屉标题')),
            h(
              'div',
              { class: 'drawer__body' },
              h('p', { class: 'small muted', style: 'margin:0' }, '将来请求详情面板会挂在这里。'),
            ),
          ),
        ),
      ),
    ),
  ),
);
