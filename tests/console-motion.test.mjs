import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findAll,
  findElement,
  installDom,
  makeContainer,
  textOf,
} from './fixtures/dom-shim.mjs';

/**
 * 动效与加载反馈的契约。
 *
 * 两半：
 * - **样式**：转圈关键帧、抽屉过渡时长、降级块都在 `components.css` 一处；脚本不写
 *   内联时长。这一类东西改错不会报错，只在真机上表现为「点了没反应」或「关不掉」，
 *   所以断言读源码。
 * - **行为**：抽屉关闭立即解锁、节点按收尾时长移除；加载占位的结构；刷新按钮的
 *   加载态与恢复。
 */

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(join(root, 'packages/console/src/components.css'), 'utf8');

installDom();
// 路由与页面都读 `location`；测试桩只给 hash，够了
const pages = await import('../packages/console/dist/test/pages.js');
const { loading, openDrawer } = pages;

const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

/* ---------- 样式 ---------- */

test('转圈：关键帧、时长与尺寸都在样式表一处', () => {
  assert.match(css, /@keyframes console-spin\s*\{[^}]*rotate\(360deg\)/, '缺少转圈关键帧');
  assert.match(css, /\.spinner\s*\{[^}]*animation:\s*console-spin\s+0\.8s\s+linear\s+infinite/);
  assert.match(css, /\.spinner\s*\{[^}]*border-top-color:\s*currentColor/, '转圈要跟随文字色');
  assert.match(css, /\.spinner--sm\s*\{[^}]*width:\s*14px/, '按钮里的转圈要小一号');
});

test('加载占位横向排版：转圈在左、文字在右', () => {
  assert.match(css, /\.empty--loading\s*\{[^}]*flex-direction:\s*row/);
  assert.match(css, /\.empty--loading\s*\{[^}]*align-items:\s*center/);
});

test('抽屉过渡：默认关闭态、打开回正、退场反向，时长 180ms', () => {
  assert.match(
    css,
    /\.trace-drawer__panel\s*\{[^}]*translateX\(100%\)[^}]*transition:\s*transform\s+0\.18s/,
    '面板默认在右侧外面，过渡写在样式表',
  );
  assert.match(
    css,
    /\.trace-drawer__overlay\s*\{[^}]*opacity:\s*0[^}]*transition:\s*opacity\s+0\.18s/,
  );
  assert.match(css, /\.trace-drawer--open \.trace-drawer__panel\s*\{[^}]*transform:\s*none/);
  assert.match(css, /\.trace-drawer--open \.trace-drawer__overlay\s*\{[^}]*opacity:\s*1/);
  assert.match(css, /\.trace-drawer--closing \.trace-drawer__panel\s*\{[^}]*translateX\(100%\)/);
});

test('时长只在样式表：脚本里的 kDrawerExitMs 与 CSS 一致', () => {
  const raw = readFileSync(join(root, 'packages/console/src/trace-drawer.ts'), 'utf8');
  // 注释里会引用 CSS 的时长做解释，先剥掉注释再查代码本身
  const script = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(script, /kDrawerExitMs\s*=\s*180/, '脚本侧的收尾常量要写明');
  assert.doesNotMatch(
    script,
    /\.style\.(transition|animation)|style:\s*['"][^'"]*transition/,
    '脚本里不许写动画时长或过渡，应由样式表决定',
  );
});

test('降级：prefers-reduced-motion 一处声明，覆盖抽屉、导航与转圈', () => {
  const start = css.indexOf('@media (prefers-reduced-motion: reduce)');
  assert.notEqual(start, -1, '缺少减少动态效果的分支');
  const block = css.slice(start);
  for (const selector of [
    '.trace-drawer__overlay',
    '.trace-drawer__panel',
    '.nav',
    '.nav-overlay',
  ]) {
    assert.ok(block.includes(selector), `降级块要覆盖 ${selector}`);
  }
  assert.match(block, /transition-duration:\s*0\.01ms/, '不能写 0s：transitionend 就不再触发');
  assert.match(block, /\.spinner\s*\{[^}]*animation:\s*none/);
});

test('按钮加载态：禁用时转圈仍然清晰', () => {
  assert.match(css, /\.btn--loading:disabled\s*\{[^}]*opacity:/);
  assert.match(css, /\.btn--loading:disabled \.spinner\s*\{[^}]*opacity:\s*1/);
});

/* ---------- 行为 ---------- */

test('加载占位：转圈 + role=status，文字不变', () => {
  const node = loading('正在读取链路摘要…');
  assert.equal(node.getAttribute('role'), 'status');
  assert.ok(findElement(node, (el) => el.className === 'spinner'), '要有转圈节点');
  const spinner = findElement(node, (el) => el.className === 'spinner');
  assert.equal(spinner.getAttribute('aria-hidden'), 'true', '转圈对读屏是装饰');
  assert.match(textOf(node), /正在读取链路摘要…/);
});

/** 抽屉根节点：开启后会带 `--open`，所以按前缀找而不是全等 */
const drawerRoots = () =>
  findAll(document.body, (el) =>
    (el.className ?? '').split(/\s+/).includes('trace-drawer'),
  );

test('抽屉：无动画宿主里关闭立即摘掉，交互锁同步解除', async () => {
  openDrawer({ title: '无动画', render: () => {} });
  await flush(2);
  assert.equal(document.body.classList.contains('trace-drawer-open'), true);

  assert.equal(drawerRoots().length, 1, '抽屉要挂到 body 上');
  const closeBtn = findElement(document.body, (el) => el.textContent === '关闭');
  closeBtn.fire('click');

  assert.equal(document.body.classList.contains('trace-drawer-open'), false, '关闭瞬间就解锁');
  assert.equal(drawerRoots().length, 0, '无动画环境里不必等收尾');
});

test('抽屉：有动画能力时关闭先解锁、节点等收尾再摘', async () => {
  // 模拟浏览器：有 rAF，过渡不触发（桩里没有渲染），所以只能走超时兜底
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  try {
    openDrawer({ title: '有动画', motionMs: 20, render: () => {} });
    await flush(3);
    assert.equal(drawerRoots().length, 1);

    const root = drawerRoots()[0];
    findElement(document.body, (el) => el.textContent === '关闭').fire('click');

    // 关闭瞬间：交互锁已解，节点还在（正在播退场）
    assert.equal(document.body.classList.contains('trace-drawer-open'), false);
    assert.equal(drawerRoots().length, 1, '退场期间节点要留着，否则没有动画可看');
    assert.ok(root.className.includes('trace-drawer--closing'), '退场要切到 closing 态');
    assert.ok(!root.className.includes('trace-drawer--open'));

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(drawerRoots().length, 0, '收尾后节点必须摘掉，不能留在 DOM 里');
  } finally {
    delete globalThis.requestAnimationFrame;
  }
});

test('抽屉：被新抽屉顶掉时立即移除旧的，不叠两层', async () => {
  openDrawer({ title: '第一只', render: () => {} });
  await flush(2);
  openDrawer({ title: '第二只', render: () => {} });
  await flush(2);

  assert.equal(drawerRoots().length, 1, '旧抽屉要被立即摘掉，而不是留到退场结束');
  assert.match(textOf(document.body), /第二只/);
  findElement(document.body, (el) => el.textContent === '关闭')?.fire('click');
  await flush(2);
});

/* ---------- 刷新按钮 ---------- */

/**
 * 可控的 fetch：请求先挂起，测试决定何时让它返回。
 *
 * 页面在请求期间会禁用刷新按钮，用它自己再点一次不会真的发请求；所以必须能在
 * 外部放行，而不是「再点一下碰运气」。
 */
function deferredFetch() {
  const pending = [];
  globalThis.fetch = () =>
    new Promise((resolve) => {
      pending.push(() =>
        resolve({
          ok: true,
          status: 200,
          text: async () => '{"ok":true}',
          headers: { get: () => 'application/json' },
        }),
      );
    });
  return {
    release() {
      const batch = pending.splice(0);
      for (const done of batch) done();
      return batch.length;
    },
  };
}

const renderers = {
  overview: pages.renderOverview,
  requests: pages.renderRequests,
  tools: pages.renderTools,
  memory: pages.renderMemory,
  sessions: pages.renderSessions,
  settings: pages.renderSettings,
};

for (const [name, render] of Object.entries(renderers)) {
  test(`刷新加载态：${name} 页点刷新后进入进行中，结束后恢复`, async () => {
    const net = deferredFetch();
    const container = makeContainer();
    void render(container, { onUnauthorized: () => {} });
    await flush(3);

    const refresh = findElement(
      container,
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('刷新'),
    );
    assert.ok(refresh, '页头要有刷新按钮');
    assert.equal(refresh.textContent.includes('刷新中'), false, '初始不是进行中');

    refresh.fire('click');
    await flush(2);

    const busy = findElement(
      container,
      (el) => el.tagName === 'BUTTON' && el.textContent.includes('刷新中'),
    );
    assert.ok(busy, '点刷新后按钮要写「刷新中…」');
    assert.equal(busy.disabled, true, '进行中不许再点');
    assert.equal(busy.getAttribute('aria-busy'), 'true');
    assert.ok(findElement(busy, (el) => el.className === 'spinner spinner--sm'));

    // 放行首屏与刷新两轮请求，页面收尾后按钮必须恢复
    for (let round = 0; round < 4; round += 1) {
      net.release();
      await flush(6);
    }

    const restored = findElement(
      container,
      (el) => el.tagName === 'BUTTON' && el.textContent.trim().endsWith('刷新'),
    );
    assert.ok(restored, '请求结束后按钮要恢复成「刷新」');
    assert.equal(restored.disabled, false);
    assert.equal(restored.getAttribute('aria-busy'), null);
  });
}

/* ---------- 文档 ---------- */

test('规则文档与实现一致：时长、刷新中与降级都写了', (t) => {
  // 规则文档在**父仓**（`migpt-next-2/` 的上一级）。子仓单独 clone 时它不存在，
  // 而 CI 只 checkout 子仓——此时这条交叉校验没有对象，跳过而不是失败。
  const docPath = join(root, '..', 'docs/migpt-ui-rules.md');
  if (!existsSync(docPath)) {
    t.skip('父仓的 docs/migpt-ui-rules.md 不在（子仓独立 clone），跳过交叉校验');
    return;
  }
  const doc = readFileSync(docPath, 'utf8');
  for (const fact of ['180 ms', '刷新中', '减少动态效果', 'prefers-reduced-motion', '加载占位']) {
    assert.ok(doc.includes(fact), `文档里少了「${fact}」`);
  }
  // 文档说 180 ms，样式表里的抽屉过渡也必须是 0.18s
  assert.ok(css.includes('transition: transform 0.18s'), '文档与样式表的时长要对得上');
});
