import assert from 'node:assert/strict';
import test from 'node:test';

import { findAll, findElement, installDom } from './fixtures/dom-shim.mjs';

/**
 * 外壳与抽屉（tasks 1.1 / 1.3 / 1.4）。
 *
 * 这组断言守的是「窄屏下导航仍然可达、且不会把用户困在背景里」：
 *
 * 1. 抽屉关闭时背景可交互，打开时内容区与顶栏都 `inert`、`body` 挂滚动锁；
 * 2. 关闭后一切复原，焦点回到汉堡按钮；
 * 3. `Esc` 只在打开期间生效——关闭后再按不该有任何动作；
 * 4. 点导航项会顺手把抽屉关掉（手机上少一次额外点击）。
 *
 * 形态（侧栏 / 抽屉）由 CSS 决定，单测只验状态与属性——视口交给浏览器验证。
 */

installDom();

const { createShell } = await import('../packages/console/dist/test/pages.js');

/** 造一个外壳；`onExit` 只在需要断言退出入口时传入 */
function makeShell(options = {}) {
  return createShell({
    brand: ['Mi'],
    footer: [],
    ...options,
  });
}

const burgerOf = (shell) => findElement(shell.root, (el) => el.className === 'topbar__burger');
const titleOf = (shell) => findElement(shell.root, (el) => el.className === 'topbar__title');

test('初始状态：抽屉关闭、背景可交互、Esc 监听未挂', () => {
  const shell = makeShell();

  assert.equal(burgerOf(shell).getAttribute('aria-expanded'), 'false');
  assert.equal(shell.content.hasAttribute('inert'), false, '关闭时内容区不该是被禁用的');
  assert.equal(document.listenerCount('keydown'), 0, '常驻 Esc 监听会抢走页面自己的 Esc');
  assert.equal(shell.isOpen(), false);

  shell.dispose();
});

test('打开抽屉：标记、inert、滚动锁与焦点一起到位', () => {
  const shell = makeShell();
  // 打开前的焦点在内容区里的某个按钮上；关闭后要还回这里
  const origin = document.createElement('button');
  origin.focus();

  shell.openNav();

  assert.equal(burgerOf(shell).getAttribute('aria-expanded'), 'true');
  assert.equal(shell.content.hasAttribute('inert'), true, '背景必须 inert，否则 Tab 会跑出抽屉');
  assert.equal(burgerOf(shell).parentNode.hasAttribute('inert'), true, '顶栏也要 inert');
  assert.equal(document.body.classList.contains('shell--nav-open'), true);
  assert.equal(document.activeElement?.getAttribute('aria-label'), '关闭导航');
  assert.equal(document.listenerCount('keydown'), 1);
  assert.equal(shell.isOpen(), true);

  shell.dispose();
});

test('关闭抽屉：全部复原，焦点还给打开前的元素', () => {
  const shell = makeShell();
  const origin = document.createElement('button');
  origin.focus();

  shell.openNav();
  shell.closeNav();

  assert.equal(burgerOf(shell).getAttribute('aria-expanded'), 'false');
  assert.equal(shell.content.hasAttribute('inert'), false);
  assert.equal(burgerOf(shell).parentNode.hasAttribute('inert'), false);
  assert.equal(document.body.classList.contains('shell--nav-open'), false);
  assert.equal(document.activeElement, origin, '焦点必须回到触发者，否则下次 Tab 从页首开始');
  assert.equal(document.listenerCount('keydown'), 0, '关闭后 Esc 监听必须摘掉');
  assert.equal(shell.isOpen(), false);

  shell.dispose();
});

test('Esc 关闭抽屉；关闭后再按 Esc 不再有任何动作', () => {
  const shell = makeShell();

  shell.openNav();
  document.fire('keydown', { key: 'Escape' });
  assert.equal(shell.isOpen(), false, '打开时 Esc 应关闭抽屉');

  // 关闭后监听已摘：再按一次不会把「关闭」变成别的东西
  document.fire('keydown', { key: 'Escape' });
  assert.equal(shell.isOpen(), false);
  assert.equal(document.listenerCount('keydown'), 0);

  shell.dispose();
});

test('点遮罩关闭抽屉', () => {
  const shell = makeShell();
  shell.openNav();

  const overlay = findElement(shell.root, (el) => el.className === 'nav-overlay');
  overlay.click();

  assert.equal(shell.isOpen(), false);
  shell.dispose();
});

test('点导航项后抽屉自动关闭', () => {
  const shell = makeShell();
  // 模拟 main.ts 往 navItems 里画的导航项
  const item = document.createElement('button');
  item.className = 'nav__item';
  item.setAttribute('aria-current', 'page');
  const label = document.createTextNode('概览');
  item.appendChild(label);
  shell.navItems.appendChild(item);

  shell.openNav();

  /*
   * 在浏览器里点击会冒泡到 `.nav`；测试桩刻意没有冒泡（它只证明监听挂在哪儿），
   * 所以这里显式把事件投到 `.nav` 上、目标设为按钮里的文字节点——正好检验
   * 「从子节点往上认出导航项」这段逻辑，而不只是「点了按钮本身」。
   */
  const nav = findElement(shell.root, (el) => el.className === 'nav');
  nav.fire('click', { target: label });

  assert.equal(shell.isOpen(), false, '选完页面不该还留着抽屉');
  shell.dispose();
});

test('点非导航项（配件区、底栏）不关闭抽屉', () => {
  const shell = makeShell();
  const footerThing = document.createElement('button');
  footerThing.className = 'btn';
  shell.settingsItem.appendChild(footerThing);

  shell.openNav();
  footerThing.click();

  assert.equal(shell.isOpen(), true);
  shell.dispose();
});

test('顶栏标题跟随当前页；未匹配到页面时回落品牌名', () => {
  const shell = makeShell();

  shell.setActive('tools', '工具');
  assert.equal(titleOf(shell).textContent, '工具');

  shell.setActive('unknown', '');
  assert.equal(titleOf(shell).textContent, 'MiGPT 控制台');

  shell.dispose();
});

test('导航里八项与「设置」分处两个容器：设置固定在底栏', () => {
  const shell = makeShell();
  const settingsButton = document.createElement('button');
  settingsButton.className = 'nav__item';
  shell.settingsItem.appendChild(settingsButton);

  assert.ok(
    findAll(shell.root, (el) => el.className === 'nav__fixed').includes(shell.settingsItem),
    '设置容器要在导航里，而不是浮在别处',
  );
  assert.equal(findAll(shell.settingsItem, () => true).length, 1);

  shell.dispose();
});

test('退出入口出现在顶栏（窄屏唯一常驻入口）', () => {
  let exited = 0;
  const shell = makeShell({ onExit: () => (exited += 1) });

  const exit = findElement(
    shell.root,
    (el) => el.className.includes('topbar__exit'),
  );
  assert.ok(exit, '窄屏没有侧栏底栏，顶栏必须给退出口');
  exit.click();
  assert.equal(exited, 1);

  shell.dispose();
});
