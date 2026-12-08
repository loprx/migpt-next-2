/**
 * 深色主题的档位与落地方式。
 *
 * 三条约束决定了这里的形状：
 *
 * 1. **不能闪白**。样式表加载完再切 class，会先画一帧浅色再翻黑；所以入口 HTML
 *    里有一段内联脚本，在 `<link rel="stylesheet">` 之前就把 class 写好。那段脚本
 *    与这里的 `applyTheme` 必须走同一套规则——因此规则本体写成字符串 `kThemeScript`，
 *    由 `copy-html.mjs` 注入 HTML、由测试直接 eval 验证，而不是在两处各写一遍。
 *
 * 2. **档位与「实际是不是深色」是两件事**。`auto` 要跟着系统变，`light`/`dark` 是
 *    用户明确定的，系统怎么变都不该覆盖它——用一个 class 的表达力不够，得记住档位。
 *
 * 3. **偏好与凭据分开存**。凭据在 `sessionStorage`（关标签即失效），主题在
 *    `localStorage`（下次打开还得是深色）。存错地方的结果是「每次刷新都变回浅色」。
 */

export type ThemeMode = 'light' | 'dark' | 'auto';

/** 档位在 `localStorage` 里的键；与凭据的 `migpt.apiToken` 无关 */
export const kThemeKey = 'migpt.theme';

export const kThemeModes: Array<{ id: ThemeMode; label: string }> = [
  { id: 'light', label: '浅色' },
  { id: 'dark', label: '深色' },
  { id: 'auto', label: '跟随系统' },
];

/**
 * 首屏内联脚本的正文。
 *
 * 这段代码会被原样放进 `<head>`，在样式表之前执行，所以：不能引用任何模块、不能用
 * 可选链以外的现代语法糖、**存储不可用时必须静默降级**（隐私模式下 `localStorage`
 * 会直接抛错，抛出去就是一个白屏）。任何新增逻辑都要保持可重复执行——`applyTheme`
 * 也会调它。
 *
 * 三档的判定必须与 `resolveDark` 逐字一致：读过 `localStorage` 的值之后，
 * `dark` 档直接为深、`light` 档直接为浅、其余（含读不到）都跟随系统。
 * 存储读不到时不能整个 `try` 一起跳过——那样连系统偏好都不看，会停在浅色。
 */
export const kThemeScript = `(function(){
var m=null;try{m=localStorage.getItem('${kThemeKey}');}catch(_){}
var d;
try{d=m==='dark'||(m!=='light'&&!!(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches));}catch(_){d=false;}
var e=document.documentElement;
if(d){e.classList.add('dark');}else{e.classList.remove('dark');}
e.style.colorScheme=d?'dark':'light';
})();`;

/** 从存储里读档位；读不到或值不认识时按「跟随系统」处理 */
export function readThemeMode(): ThemeMode {
  try {
    const value = localStorage.getItem(kThemeKey);
    if (value === 'light' || value === 'dark' || value === 'auto') return value;
  } catch {
    // 存储不可用：档位当作没设过，走跟随系统
  }
  return 'auto';
}

function systemPrefersDark(): boolean {
  try {
    return (
      typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches
    );
  } catch {
    return false;
  }
}

/** 档位 → 这一档此刻该不该是深色 */
export function resolveDark(mode: ThemeMode): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return systemPrefersDark();
}

/**
 * 把档位落到 `<html>`。
 *
 * `color-scheme` 一起写在内联样式上，而不是只靠 CSS 里的 `.dark`：原生下拉框的弹层
 * 归浏览器画，它只看 `color-scheme`，只看 class 的话弹层仍是白底。
 */
export function applyTheme(mode: ThemeMode) {
  const dark = resolveDark(mode);
  const element = document.documentElement;
  element.classList.toggle('dark', dark);
  element.style.colorScheme = dark ? 'dark' : 'light';
}

/** 存档位并立即生效；存储写不进去不影响这一次会话的观感 */
export function setThemeMode(mode: ThemeMode) {
  try {
    localStorage.setItem(kThemeKey, mode);
  } catch {
    // 隐私模式：只改当前页面，刷新后回落到跟随系统
  }
  applyTheme(mode);
}

/**
 * 跟随系统时的监听：只在 `auto` 档生效，并返回解除函数。
 *
 * 用 `matchMedia` 的 `change` 而不是轮询：轮询会在不可见标签里持续耗电，而且切换
 * 至少延迟一个轮询周期。非 `auto` 档下监听器什么都不做——否则用户明确选了浅色、
 * 系统天黑时页面会自己变黑。
 */
export function watchSystemTheme(getMode: () => ThemeMode): () => void {
  let media: MediaQueryList | undefined;
  try {
    media = window.matchMedia?.('(prefers-color-scheme: dark)');
  } catch {
    return () => {};
  }
  if (!media) return () => {};
  const onChange = () => {
    if (getMode() === 'auto') applyTheme('auto');
  };
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}
