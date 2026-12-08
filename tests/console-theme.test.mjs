import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { installDom } from './fixtures/dom-shim.mjs';

/**
 * 深色主题（tasks 6.1 – 6.4）。
 *
 * 这一块最容易「看起来能用」而实际全是漏洞，所以断言围绕四个具体的失败方式：
 *
 * 1. **首屏闪白**：内联脚本必须在样式表之前，而且它判档位的规则要与
 *    `applyTheme` 完全一致——两处各写一份，改了一处就漂开，症状只在刷新的一瞬间可见。
 * 2. **档位被系统覆盖**：`light`/`dark` 是用户明确定的，系统怎么变都不该动它；
 *    只有 `auto` 跟着系统走。
 * 3. **偏好存在错地方**：主题进 `localStorage`（下次打开还得是深色），凭据在
 *    `sessionStorage`（关标签即失效）。存反了就是「每次刷新都变回浅色」。
 * 4. **两套色板对不上**：某个语义色只在浅色里定义，深色下沿用浅色值，对比度就塌了。
 *
 * 主题规则从构建产物 `dist/test/pages.js` 取（与页面同一份源码）；DOM 用
 * `fixtures/dom-shim.mjs`，`localStorage` / `matchMedia` 在本文件里装。
 */

installDom();

/** 最小 `localStorage` / `matchMedia`：主题模块只用到这几样 */
function installEnv({ stored = null, systemDark = false } = {}) {
  const store = new Map(stored === null ? [] : [['migpt.theme', stored]]);
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };

  /** 系统偏好：可改，并把变化推给 `matchMedia` 的监听器 */
  const media = {
    matches: systemDark,
    listeners: [],
    addEventListener: (type, handler) => {
      if (type === 'change') media.listeners.push(handler);
    },
    removeEventListener: (type, handler) => {
      media.listeners = media.listeners.filter((item) => item !== handler);
    },
    /** 测试里模拟「系统切换」 */
    flip(dark) {
      media.matches = dark;
      for (const handler of media.listeners) handler({ matches: dark });
    },
  };
  globalThis.window = {
    matchMedia: (query) => (query.includes('prefers-color-scheme') ? media : undefined),
  };

  return { store, media };
}

const theme = await import('../packages/console/dist/test/pages.js');
const { applyTheme, kThemeKey, kThemeModes, kThemeScript, setThemeMode, watchSystemTheme } = theme;

const isDark = () => document.documentElement.classList.contains('dark');

/* ---------- 6.1 两套色板 ---------- */

test('两套色板的语义色键集合一致，且都声明了 color-scheme', () => {
  const css = readFileSync(new URL('../packages/console/src/theme.css', import.meta.url), 'utf8');

  /** 取一个选择器的声明块；正则里转义 `.` 与 `:` */
  const block = (selector) => {
    const pattern = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
    const match = pattern.exec(css);
    assert.ok(match, `theme.css 里找不到 ${selector}`);
    return match[1];
  };

  const keysOf = (text) => {
    const found = text.match(/--[a-z-]+(?=\s*:)/g) ?? [];
    return [...new Set(found)].sort();
  };

  const light = block(':root');
  const dark = block('.dark');

  assert.match(light, /color-scheme:\s*light/, '浅色要声明 color-scheme，否则原生控件不跟随');
  assert.match(dark, /color-scheme:\s*dark/, '深色要声明 color-scheme，否则下拉弹层仍是白底');

  assert.deepEqual(
    keysOf(dark),
    keysOf(light),
    '两套色板必须有同一组语义色：少一个就意味着深色下沿用了浅色值',
  );
});

test('图表色令牌已删除，且仓内没有任何一处引用', () => {
  const css = readFileSync(new URL('../packages/console/src/theme.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /--chart-/, 'theme.css 里不该再出现图表色令牌');

  const sources = [
    '../packages/console/src/components.css',
    '../packages/console/src/main.ts',
    '../packages/console/src/dev/preview.ts',
  ];
  for (const file of sources) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /var\(--chart-/, `${file} 不该引用图表色`);
  }
});

/* ---------- 6.2 首屏内联脚本 ---------- */

test('首屏脚本位于样式表之前，否则会先画一帧浅色', () => {
  const html = readFileSync(new URL('../packages/console/src/index.html', import.meta.url), 'utf8');
  const scriptAt = html.indexOf('%THEME_SCRIPT%');
  const styleAt = html.indexOf('rel="stylesheet"');

  assert.ok(scriptAt > 0, '入口 HTML 里要有主题脚本占位');
  assert.ok(styleAt > 0, '入口 HTML 里要有样式表');
  assert.ok(scriptAt < styleAt, '脚本必须在样式表之前执行，否则深色用户每次刷新都闪一下');
});

test('内联脚本对三档取值产出正确的 class，且与 applyTheme 一致', () => {
  /** 把脚本正文放进一个带 mini-DOM 的沙箱里执行。它不依赖任何模块，因此可以直 eval */
  function runScript({ stored, systemDark }) {
    const classes = new Set();
    const documentElement = {
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      style: {},
    };
    const sandbox = {
      localStorage: {
        getItem: (key) => (key === kThemeKey && stored !== null ? stored : null),
      },
      window: { matchMedia: () => ({ matches: systemDark }) },
      document: { documentElement },
    };

    // 用函数包一层显式传入沙箱，避免依赖全局 `document` / `window`
    const run = new Function(
      'localStorage',
      'window',
      'document',
      `${kThemeScript}\nreturn document.documentElement;`,
    );
    const element = run(sandbox.localStorage, sandbox.window, sandbox.document);

    return { dark: classes.has('dark'), colorScheme: element.style.colorScheme };
  }

  const cases = [
    { stored: 'dark', systemDark: false, dark: true },
    { stored: 'light', systemDark: true, dark: false },
    { stored: 'auto', systemDark: true, dark: true },
    { stored: 'auto', systemDark: false, dark: false },
    { stored: null, systemDark: true, dark: true },
    { stored: null, systemDark: false, dark: false },
  ];

  for (const item of cases) {
    const result = runScript(item);
    assert.equal(
      result.dark,
      item.dark,
      `stored=${item.stored} system=${item.systemDark ? '深' : '浅'} 应得到 ${item.dark ? '深色' : '浅色'}`,
    );
    assert.equal(result.colorScheme, item.dark ? 'dark' : 'light', 'color-scheme 要同步写');

    // 与模块里的 applyTheme 交叉验证：同一档位下两边结论必须相同
    installEnv({ stored: item.stored, systemDark: item.systemDark });
    const mode = item.stored === 'dark' ? 'dark' : item.stored === 'light' ? 'light' : 'auto';
    applyTheme(mode);
    assert.equal(isDark(), item.dark, `applyTheme(${mode}) 与内联脚本结论不一致`);
  }
});

test('存储不可用时首屏脚本不抛错，并降级为跟随系统', () => {
  const classes = new Set();
  const documentElement = {
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    style: {},
  };
  const run = new Function(
    'localStorage',
    'window',
    'document',
    `${kThemeScript}\nreturn document.documentElement;`,
  );

  // 隐私模式：getItem 直接抛
  const element = run(
    {
      getItem: () => {
        throw new Error('storage disabled');
      },
    },
    { matchMedia: () => ({ matches: true }) },
    { documentElement },
  );

  assert.equal(classes.has('dark'), true, '存储读不到时必须现在跟随系统，而不是停在浅色');
  assert.equal(element.style.colorScheme, 'dark');
});

/* ---------- 6.3 档位切换与系统变更 ---------- */

test('三档齐全，且名字与 spec 一致', () => {
  const ids = kThemeModes.map((mode) => mode.id);
  assert.deepEqual(ids, ['light', 'dark', 'auto']);
  assert.deepEqual(
    kThemeModes.map((mode) => mode.label),
    ['浅色', '深色', '跟随系统'],
  );
});

test('切到深色/浅色立即生效，且非跟随档不被系统变更覆盖', () => {
  const { media } = installEnv({ systemDark: false });

  // 明确选了浅色：系统无论怎么变都不该动它
  watchSystemTheme(() => 'light');
  applyTheme('light');
  assert.equal(isDark(), false);

  media.flip(true);
  assert.equal(isDark(), false, '明确选了浅色时，系统切深色不该把它改掉');

  // 明确选了深色：反向也一样
  applyTheme('dark');
  assert.equal(isDark(), true);

  media.flip(false);
  assert.equal(isDark(), true, '明确选了深色时，系统切浅色同样不该覆盖');
});

test('跟随系统档：系统变深/变浅时页面跟着变', () => {
  const { media } = installEnv({ systemDark: false });
  watchSystemTheme(() => 'auto');

  applyTheme('auto');
  assert.equal(isDark(), false);

  media.flip(true);
  assert.equal(isDark(), true, '跟随系统档要接住系统的深色切换');

  media.flip(false);
  assert.equal(isDark(), false, '系统切回浅色时也要跟着回来');
});

test('监听器解除后不再响应系统变更', () => {
  const { media } = installEnv({ systemDark: false });
  const stop = watchSystemTheme(() => 'auto');
  applyTheme('auto');

  stop();
  media.flip(true);
  assert.equal(isDark(), false, '解除之后系统变更不该再改页面');
});

/* ---------- 6.4 偏好落盘 ---------- */

test('切换档位写进 localStorage 的主题键，不碰凭据所在的 sessionStorage 键', () => {
  const { store } = installEnv({ systemDark: false });

  const credentials = new Map();
  globalThis.sessionStorage = {
    getItem: (key) => credentials.get(key) ?? null,
    setItem: (key, value) => credentials.set(key, value),
    removeItem: (key) => credentials.delete(key),
  };
  credentials.set('migpt.apiToken', 'existing-token');

  setThemeMode('dark');
  assert.equal(store.get(kThemeKey), 'dark', '档位要落在 localStorage 的主题键上');

  setThemeMode('light');
  assert.equal(store.get(kThemeKey), 'light', '再切一次应覆盖同一个键，而不是新开一个');

  assert.equal(credentials.get('migpt.apiToken'), 'existing-token', '凭据不该被主题切换动到');
  assert.equal(credentials.has(kThemeKey), false, '主题不该写进凭据那一份存储');
});

test('存储不可写时切换仍然本次生效，不抛错', () => {
  installEnv({ systemDark: false });
  globalThis.localStorage.setItem = () => {
    throw new Error('quota');
  };

  assert.doesNotThrow(() => setThemeMode('dark'), '隐私模式下切换档位不该抛错');
  assert.equal(isDark(), true, '写不进存储也要让当前会话生效');
});
