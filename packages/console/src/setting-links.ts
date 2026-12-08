/**
 * 「去改某一项配置」的提示。
 *
 * # 为什么需要它
 *
 * 页面原来直接甩英文环境变量名（`REQUESTS_MAX_ROWS`、`MEMORY_ENABLED`…）。变量名
 * 不是可执行的下一步：用户要改的是设置页里那一项，而设置页有七个分组页签，只说
 * 「设置页『记录与缓存』组」还得自己再找一遍。
 *
 * # 标签为什么有一份本地表
 *
 * 权威来源是服务端 `packages/server/src/settings/schema.ts` 的 `kSettingFields`，
 * 但控制台不能 import 服务端代码（两个包互不依赖，产物要能单独构建），而提示往往
 * 出现在错误态——那时库都不可用，再发一次 `GET /settings` 未必成功。
 *
 * 防漂移靠测试而不是靠自觉：`tests/console-setting-links.test.mjs` 从服务端构建产物
 * 读 `kSettingFields`，逐条核对这里的键、标签、分组。schema 改名而这里没跟上，
 * 测试直接红。
 */

import { h } from './dom.js';
import { navigate } from './router.js';

/**
 * 字段路径 → 设置页里的中文项名。
 *
 * 只收「页面提示里需要指路」的项，不必把 schema 全抄一遍；新增链接时按需追加，
 * 测试会校验每一条都与服务端完全一致。
 */
export const kSettingLinkLabels: Record<string, string> = {
  // 联网与外部服务（概览页词表卡用它跳到组内第一项）
  'wordlists.fresh': '联网触发词',
  // 记录与缓存
  'requests.enabled': '请求记录',
  'requests.maxRows': '请求记录保留条数',
  'requests.context.enabled': '请求上下文',
  'requests.context.maxTraces': '上下文保留次数',
  'requests.context.maxChars': '单段上下文上限',
  'tools.records.enabled': '工具调用记录',
  'tools.records.maxRows': '工具记录保留条数',
  // 记忆
  'memory.enabled': '工作记忆',
  'memory.episode.enabled': '情节检索',
  'memory.facts.enabled': '长期事实',
  'memory.distill.enabled': '对话蒸馏',
  'memory.historyRetention': '历史对话保留',
  // 音箱与设备
  'devices.enabled': '控制台设备页',
  // 音箱与设备（概览页按变量名反查后要用到）
  MI_USER_ID: '小米账号',
  MI_PASSWORD: '小米密码',
  'mi.did': '音箱名称（MI_DID）',
  // 大模型
  'openai.baseURL': '模型请求地址',
  'openai.apiKey': '模型 API Key',
  'openai.model': '模型名',
};

/**
 * 环境变量名 → 字段路径。
 *
 * 概览页的「缺少配置」拿到的是变量名（`missingEnv` / `missingDetail[].name`），要落
 * 到设置页某一项就必须先反查它对应哪个字段。只收「概览会报缺」的那几组：模型与
 * 音箱凭据——工具类缺失在工具页处理，不跳设置页。
 *
 * 与上面的标签表一样由测试对着服务端 schema 校验，写错名字会直接红。
 */
export const kSettingPathByEnv: Record<string, string> = {
  MI_USER_ID: 'MI_USER_ID',
  MI_PASSWORD: 'MI_PASSWORD',
  MI_DID: 'mi.did',
  OPENAI_BASE_URL: 'openai.baseURL',
  OPENAI_API_KEY: 'openai.apiKey',
  OPENAI_MODEL: 'openai.model',
};

/** 变量名对应的字段路径；查不到时不猜，返回 `undefined` 让调用方保持按组跳 */
export function settingPathForEnv(env: string): string | undefined {
  return kSettingPathByEnv[env];
}

/**
 * 项名，不渲染成链接。
 *
 * 用在「句子中间本来就不适合放按钮」的地方（例如表格单元格），或需要先写死一句
 * 完整句子再单独给入口时。
 */
export function settingName(path: string): string {
  return kSettingLinkLabels[path] ?? path;
}

/**
 * 可点的项名：点击跳到设置页、切到该项所在分组、滚到那一项。
 *
 * 传的是**字段路径**而不是组名：字段级子定位才能让用户跳过「在七个页签里找」这步。
 * 找不到对应项时退化成纯文字（`<span>`）而不是一个点了没反应的按钮——那种按钮比
 * 没有更糟。
 */
export function settingLink(path: string, text?: string): HTMLElement {
  const label = text ?? kSettingLinkLabels[path];
  if (!label) return h('span', null, path);

  return h(
    'button',
    {
      class: 'link',
      type: 'button',
      'data-setting-link': path,
      onclick: () => navigate('settings', false, path),
    },
    label,
  );
}
