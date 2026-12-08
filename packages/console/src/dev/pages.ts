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

export { healthCard, renderOverview, runtimeConfigCard } from '../pages/overview.js';
export { renderDevices } from '../pages/devices.js';
export { renderDebug } from '../pages/debug.js';
export { renderMemory } from '../pages/memory.js';
export { renderRequests } from '../pages/requests.js';
/** 请求详情里的「本次上下文」区：四种「没有」与折叠/复制要被直接断言 */
export {
  kNoContextReasons,
  mountRequestContext,
  parseRequestJson,
  splitMessages,
} from '../pages/request-context.js';
/** 侧边抽屉：两个页面共用，摘要与逐字上下文的拼接方式要被直接断言 */
export { kDrawerExitMs, openDrawer, openTraceDrawer } from '../trace-drawer.js';
/** 加载占位：转圈 + 状态角色的结构要被直接断言 */
export { loading } from '../ui.js';
export { renderSessions } from '../pages/sessions.js';
export { renderSettings } from '../pages/settings.js';
export { renderTools } from '../pages/tools.js';
/**
 * 试调用抽屉：参数归一（只留声明键、类型转换）与「必填不提交」是纯逻辑，
 * 直接断言比走一遍界面稳定得多。
 */
export { missingRequired, normalizeArgs, openToolTryDrawer } from '../pages/tool-try.js';
/** 调用记录抽屉：四种「没有」与「切筛选换请求路径」要被直接断言 */
export { openToolRecordsDrawer } from '../pages/tool-records.js';
/**
 * 配置指引：项名必须与服务端设置 schema 同源，本地表漂移要被测试拦住；
 * 链接点击落到字段级子定位。
 */
export { kSettingLinkLabels, settingLink, settingName } from '../setting-links.js';
/**
 * JSON 树视图：默认视图、切换不丢展开状态、复制的是逐字原文、无效与超限的说明——
 * 这几条都只在「读属性与文本」时看得出来，必须能直接断言。
 */
export { jsonView } from '../json-tree.js';
/** 导航清单：`main.ts` 导不进来（它导入时就取 `#app`），所以从这里再导出供路由测试断言 */
export { navPlan } from '../nav.js';
/** 外壳：抽屉开关、`inert` 与焦点往返要被直接断言（`main.ts` 同样导不进来） */
export { createShell } from '../shell.js';
/**
 * 表格助手：窄屏卡片化依赖「每个数据格都有 `data-label`」这条前提，而列名与表头
 * 同源生成是它成立的唯一原因——这条契约必须能直接被断言。
 */
export { dataTable, tableNoticeRow, tablePanelRow } from '../ui.js';
/** 路由的解析与跳转：概览的「去设置页」靠子定位落到具体分组，规则要被断言 */
export { currentRouteId, currentTarget, defineRoute, navigate } from '../router.js';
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
/** 首次设置凭据页：无凭据实例必须先设凭据，校验与失败分支要被直接断言 */
export { kMinTokenLength, renderTokenSetup } from '../setup.js';
/** 登录页：`auth-disabled` 分支必须转首次设置页而不是放行，这条契约要被直接断言 */
export { renderLogin } from '../login.js';
