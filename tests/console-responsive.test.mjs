import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * 窄屏布局的样式契约（tasks 4.1 / 4.2）。
 *
 * 这些是没法用 DOM 测试桩验证的东西：断点个数、媒体查询里的选择器、色值是否走变量。
 * 它们恰恰是最容易在日后被「顺手清理」掉的部分——把 `.98` 改成整数、把 `env()` 换成
 * 固定值、在媒体查询里补一个 `#fff` 都看不出报错，只在真机上表现为布局坏掉。
 *
 * 断言读源码而不是构建产物：`dist` 里的 CSS 被压过，选择器与注释都不可读。
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(join(root, 'packages/console/src/components.css'), 'utf8');

/** 取出窄屏媒体查询块的正文（按花括号配对，避免嵌套规则截断） */
function narrowBlock(source) {
  const marker = '@media (max-width: 767.98px)';
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, '找不到窄屏媒体查询：断点被改掉或整块被删了');

  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error('窄屏媒体查询块没有闭合');
}

const block = narrowBlock(css);

test('只有一个断点，且写成 767.98px', () => {
  const markers = css.match(/@media\s*\(max-width:/g) ?? [];
  assert.equal(markers.length, 1, '断点必须只有一处；多处阈值必然漂开');

  assert.ok(
    css.includes('@media (max-width: 767.98px)'),
    '必须用 767.98px：767px 与 min-width: 768px 之间会留下亚像素空档',
  );
  assert.ok(
    !css.includes('@media (max-width: 767px)'),
    '整数 767px 会让断点两端同时不命中，不要「清理」成整数',
  );
});

test('默认（宽屏）下顶栏与遮罩不占据空间', () => {
  // 媒体查询之外的规则：宽屏必须把它们藏起来，否则桌面上会出现一条空顶栏
  const outside = css.slice(0, css.indexOf('@media (max-width: 767.98px)'));
  assert.match(outside, /\.topbar\s*\{[^}]*display:\s*none/, '宽屏顶栏要 display: none');
  assert.match(outside, /\.nav-overlay\s*\{[^}]*display:\s*none/, '宽屏遮罩要 display: none');
});

test('设置页字段宽屏两列、窄屏一列', () => {
  const outside = css.slice(0, css.indexOf('@media (max-width: 767.98px)'));

  /*
   * 宽屏必须是**恰好两项**：`auto-fit` / `minmax(320px, 1fr)` 会在中等宽度退回一列、
   * 在超宽屏排出三列，而设置页要的是稳定的两列，所以直接断言 `repeat(2, …)`。
   */
  assert.match(
    outside,
    /\.settings-fields\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    '宽屏字段网格要固定两列，且用 minmax(0, 1fr) 防止长 URL 撑破列宽',
  );
  assert.match(
    outside,
    /\.field--full\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/,
    '整宽字段（多行文本）要横跨两列',
  );
  assert.match(
    block,
    /\.settings-fields\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    '窄屏字段网格要回到一列',
  );
  assert.ok(
    !outside.includes('grid-template-columns: repeat(3'),
    '字段网格不要三列：宽屏两项是产品规则，不是自适应结果',
  );
});

test('窄屏块含外壳、抽屉、遮罩与安全区', () => {
  for (const selector of ['.topbar {', '.nav-overlay {', '.shell--nav-open .nav {', 'body.shell--nav-open']) {
    assert.ok(block.includes(selector), `窄屏块缺少 ${selector}`);
  }
  assert.match(block, /env\(safe-area-inset-/, '安全区不能省：刘海屏会压住顶栏与底部按钮');
});

test('窄屏块含触控尺寸下限', () => {
  assert.match(block, /\.btn--sm\s*\{[^}]*min-height:\s*40px/, '小号按钮在触屏上要 40px');
  assert.match(block, /\.nav__item\s*\{[^}]*min-height:\s*44px/, '导航项在触屏上要 44px');
  assert.match(block, /\.topbar__burger\s*\{[^}]*width:\s*44px/, '汉堡按钮要 44×44');
});

test('窄屏块含表格卡片化：data-label 与跨列豁免', () => {
  assert.match(block, /\.table td\[data-label\]::before/, '列名要靠 data-label 渲染');
  assert.match(block, /content:\s*attr\(data-label\)/, '列名文案取自 data-label');
  assert.match(
    block,
    /\.table td:not\(\[data-label\]\)::before\s*\{[^}]*content:\s*none/,
    '跨列行（行内面板、确认条）不能显示列名',
  );
  assert.match(block, /\.table thead\s*\{[^}]*position:\s*absolute/, '表头要视觉隐藏但保留给读屏');
  assert.match(block, /\.table-wrap\s*\{[^}]*overflow-x:\s*visible/, '卡片形态下不能再横向滚动');
});

test('窄屏块内的颜色都走语义变量', () => {
  /*
   * 只查「看起来像色值」的写法：`#` 开头的十六进制、`rgb(`/`hsl(`。`var(--…)` 与
   * `color-mix(in srgb, var(--x) …)` 都不含这些前缀，因此不会被误报。
   */
  const offenders = block
    .split('\n')
    .filter((line) => !line.trim().startsWith('*') && !line.trim().startsWith('/*'))
    .filter((line) => /#[0-9a-fA-F]{3,8}\b/.test(line) || /\b(rgb|hsl)a?\(/.test(line));

  assert.deepEqual(
    offenders,
    [],
    `窄屏样式里出现了字面色值，应改用 theme.css 的语义变量：\n${offenders.join('\n')}`,
  );
});

test('文档里的取值与实现一致', (t) => {
  // 规则文档在外层仓库根上（`migpt-next-2/` 的上一级），与源码不在同一棵树里。
  // 子仓单独 clone 时它不存在，CI 只 checkout 子仓——此时跳过而不是失败。
  const docPath = join(root, '..', 'docs/migpt-ui-rules.md');
  if (!existsSync(docPath)) {
    t.skip('父仓的 docs/migpt-ui-rules.md 不在（子仓独立 clone），跳过交叉校验');
    return;
  }
  const doc = readFileSync(docPath, 'utf8');
  const chapter = doc.slice(doc.indexOf('## 窄屏布局'));
  assert.ok(chapter.length > 0, '规则文档缺少「窄屏布局」一章');

  for (const fact of ['768 px', '767.98px', '48 px', '44 px', '40 px', '16 px', '12 px']) {
    assert.ok(chapter.includes(fact), `文档里少了「${fact}」这条取值`);
  }
  // 文档提到的写法的实现依据也必须在样式里找得到
  assert.ok(css.includes('767.98px'), '文档说断点写在样式表里，样式表却找不到');
  assert.ok(css.includes('min-height: 44px'), '文档说导航项 44px，样式表却找不到');
});
