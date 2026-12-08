/**
 * 页面测试入口。
 *
 * `node --test` 需要能 `import` 到页面函数，但页面模块用的是 `.js` 后缀的 ESM 源码，
 * Node 不会自己去编译 TypeScript。所以走 tsup 多出一个入口，和 `dist/test/api.js`
 * 同样的道理：产物落在 `dist/test/` 下，**不在 `dist/assets/` 里**，服务端只从
 * `assets` 目录取文件，因此它永远不会被 HTTP 发出去。
 *
 * 只做再导出，不写任何 Logic：这里一旦出现测试专用的分支，被测试的就不再是线上那份
 * 代码了。
 */

export { renderDevices } from '../pages/devices.js';
export { renderDebug } from '../pages/debug.js';
export { renderMemory } from '../pages/memory.js';
export { renderRequests } from '../pages/requests.js';
export { renderSessions } from '../pages/sessions.js';
export { renderSettings } from '../pages/settings.js';
export { renderTools } from '../pages/tools.js';
/** 导航清单：`main.ts` 导不进来（它导入时就取 `#app`），所以从这里再导出供路由测试断言 */
export { navPlan } from '../nav.js';
/**
 * 主题规则：`applyTheme` / `watchSystemTheme` 要被直接调用（三档切换、系统变更），
 * 而内联首屏脚本 `kThemeScript` 要与它同源验证——两处各写一份规则正是要防的事。
 */
export {
  applyTheme,
  kThemeKey,
  kThemeModes,
  kThemeScript,
  readThemeMode,
  setThemeMode,
  watchSystemTheme,
} from '../theme.js';
