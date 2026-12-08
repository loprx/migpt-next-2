/**
 * 控制台静态托管。
 *
 * 目的只有一个：让控制台与接口**同域同端口**（design D3）。一旦同源，
 * 鉴权、CORS、Cookie 三个问题一起消失，也不需要第二份部署脚本或第二个域名。
 *
 * 页面挂在哪由配置决定（`basePath`，默认 `/`），不再写死 `/console`：同一份镜像
 * 可能放在站点根上，也可能被反向代理塞到 `/migpt` 这类子路径下。所以下面每个路径
 * 都从 `joinBase(basePath, …)` 派生，没有一个字面常量。
 *
 * 三个分支，没有第四种：
 * - `<base>` 或 `<base>/`            → `index.html`（并把基路径写进页面）
 * - `<base>/assets/<file>`           → 按扩展名映射 Content-Type 后返回文件
 * - 其余 `<base>/...`                → `index.html`（SPA 兜底：刷新子路径不返回 404）
 *
 * 必须由 `index.ts` 在**鉴权判断之前**调用：控制台自己要先能返回登录页，若先走
 * `authorized()`，浏览器首次打开拿到的就是 401 JSON，用户永远没有输入凭据的机会。
 * 页面与产物不含任何服务端数据，数据仍由页面带着凭据去请求受保护接口。
 */

import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';

import { createLogger } from '@mi-gpt/utils/log';

import { joinBase } from './base-path.js';

const log = createLogger('console');

/**
 * 允许托管的扩展名。
 *
 * 用白名单而不是「什么都发」：这个目录由构建产出，出现表外的文件说明有东西
 * 不该在那里（`.pem`、`.env`、编辑器备份）。宁可 404 也不要把未知文件按
 * 猜测的类型发给浏览器。
 */
const kTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** 容器内的默认位置（Dockerfile 拷到这里），本地开发回落到仓库内产物 */
const kContainerDist = '/app/console-dist';

/**
 * 页面 HTML 里的基路径占位符。
 *
 * 为什么不在 HTML 里写相对路径：页面要同时能回应 `<base>` 与 `<base>/debug`
 * 两种地址，相对路径在后者会各自解析成不同的目录；带尾斜杠时还会再错一层。
 * 由服务端在**发出页面时**替换成实际前缀，浏览器拿到的就是确定的绝对路径。
 */
export const kBasePrefixToken = '%BASE_PREFIX%';

/**
 * 把页面里的基路径占位符替换成实际前缀。
 *
 * 前缀为根时替换成空串而不是 `/`：`%BASE_PREFIX%/assets/x.js` 要得到
 * `/assets/x.js`，写成 `//assets/x.js` 会被当成协议相对地址，直接指向外部主机。
 */
export function renderPage(html: string, basePath: string): string {
  const prefix = basePath === '/' ? '' : basePath;
  return html.split(kBasePrefixToken).join(prefix);
}

/**
 * 产物目录。
 *
 * 顺序：`CONSOLE_DIST` → 容器默认路径 → 从 cwd 往上找 `packages/console/dist`。
 * 之所以不硬编码单一路径（design D7）：容器里的 cwd 与本地开发不同，硬编码会让
 * 本地调试必须 `cd` 到特定目录才能看到登录页。
 */
export function consoleDistDir(): string {
  const fromEnv = process.env.CONSOLE_DIST?.trim();
  if (fromEnv) return resolve(fromEnv);

  if (existsSync(kContainerDist)) return kContainerDist;

  // 本地：从 cwd 逐级向上找，兼容在仓库根或某个包目录下启动
  let dir = resolve(process.cwd());
  for (let i = 0; i < 6; i += 1) {
    const candidate = resolve(dir, 'packages/console/dist');
    if (existsSync(candidate)) return candidate;
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }

  return resolve(process.cwd(), 'packages/console/dist');
}

function send(
  res: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
  extraHeaders: Record<string, string> = {},
) {
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': payload.byteLength,
    // 产物文件名不带内容指纹，长缓存会让发版后仍跑旧 JS；每次都回源校验
    'Cache-Control': 'no-cache',
    // 明确禁止类型嗅探：白名单之外的扩展名本就不发，这条是第二道闸
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 产物缺失时给一段能照着做的说明，而不是 500 或空白页 */
function sendNotBuilt(
  res: ServerResponse,
  dist: string,
  method: string | undefined,
  basePath: string,
) {
  const page = joinBase(basePath, '');
  const html = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>控制台尚未构建</title>
<style>body{font:14px/1.6 -apple-system,'PingFang SC',sans-serif;color:#0a0a0a;background:#fafafa;padding:40px}
code{background:#f4f4f5;border:1px solid #e4e4e7;border-radius:5px;padding:1px 5px;font-size:12px}
h1{font-size:18px;margin:0 0 12px}p{margin:8px 0;color:#3f3f46}li{margin:4px 0}</style></head>
<body>
<h1>控制台尚未构建</h1>
<p>服务端已在 <code>${escapeHtml(page)}</code> 上接管请求，但没有找到产物目录：</p>
<p><code>${escapeHtml(dist)}</code></p>
<p>构建一次即可，接口服务不受影响：</p>
<ul>
  <li><code>pnpm --filter @mi-gpt/console build</code></li>
  <li>或整体 <code>pnpm build</code></li>
</ul>
<p>产物在别处时，用环境变量 <code>CONSOLE_DIST</code> 指过去（默认容器内为 <code>/app/console-dist</code>）。
页面挂载前缀由 <code>BASE_PATH</code> 决定（当前为 <code>${escapeHtml(basePath)}</code>）。</p>
</body></html>`;

  if (method === 'HEAD') {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  send(res, 404, 'text/html; charset=utf-8', html, { 'Cache-Control': 'no-store' });
}

/**
 * 把 URL 里的相对路径解成一个**确定在 dist 内**的绝对路径。
 *
 * 三件必须做的事：
 * 1. 先 `decodeURIComponent`：URL 解析不会解开 `%2e%2e%2f`，只检查原始字符串会漏；
 * 2. 再 `resolve` 归一化，`../` 只有在归一化之后才能被看穿；
 * 3. 归一化后必须仍以 `dist + 分隔符` 开头（或恰为 dist）。
 *
 * 任何一步失败返回 `undefined`，调用方按 404 处理——不区分「不存在」与「越界」，
 * 免得把目录结构当信息泄露出去。
 */
function resolveInside(base: string, relative: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    // 非法百分号编码
    return undefined;
  }

  // 空字节会在部分系统调用处截断路径，直接拒绝
  if (decoded.includes('\0')) return undefined;

  const target = resolve(base, `.${decoded.startsWith('/') ? '' : '/'}${decoded}`);
  if (target !== base && !target.startsWith(base + sep)) return undefined;
  return target;
}

async function serveFile(
  res: ServerResponse,
  file: string,
  type: string,
  method: string | undefined,
  basePath: string,
) {
  if (method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end();
    return;
  }

  // HTML 一律做前缀替换：`assets/preview.html` 是组件预览页，同样带占位符。
  // 只对 HTML 做（其它类型不含占位符，也不必解码成字符串再编码回去）。
  if (type.startsWith('text/html')) {
    send(res, 200, type, renderPage(await readFile(file, 'utf8'), basePath));
    return;
  }

  const body = await readFile(file);
  send(res, 200, type, body);
}

async function serveIndex(
  res: ServerResponse,
  dist: string,
  method: string | undefined,
  basePath: string,
) {
  const indexFile = resolve(dist, 'index.html');
  if (!existsSync(indexFile)) {
    sendNotBuilt(res, dist, method, basePath);
    return;
  }

  if (method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': kTypes['.html'] as string,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end();
    return;
  }

  // 只有页面本体需要替换基路径：它是唯一带占位符的文件，静态资源与预览页都不带
  const html = renderPage(await readFile(indexFile, 'utf8'), basePath);
  send(res, 200, kTypes['.html'] as string, html);
}

/**
 * 处理页面前缀下的请求（静态资源与页面本体）。
 *
 * @param path 已归一化的路径（`index.ts` 会去掉尾部斜杠），例如 `/`、`/assets/console.js`
 * @param basePath 页面挂载前缀，默认 `/`
 * @returns 命中返回 `true`，未命中返回 `false` 让既有路由继续走
 */
export function handleConsole(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  basePath = '/',
): boolean {
  const pageBase = joinBase(basePath, '');
  const inside = pageBase === '/' || path === pageBase || path.startsWith(`${pageBase}/`);
  if (!inside) return false;

  const method = req.method;

  // 控制台只有静态读取，其余方法直接拒绝；仍返回 true，避免落到接口的 404 JSON
  if (method !== 'GET' && method !== 'HEAD') {
    send(res, 405, 'text/plain; charset=utf-8', '控制台只支持 GET / HEAD');
    return true;
  }

  const dist = consoleDistDir();
  // 前缀为根时整条路径就是子路径；否则去掉前缀，只留页面内部的那一段
  const rest = pageBase === '/' ? path : path.slice(pageBase.length) || '/';

  // 根路径与 SPA 兜底：任何非 assets 的子路径都返回页面本体，
  // 这样在控制台内部导航后刷新不会 404
  if (!rest.startsWith('/assets/')) {
    void serveIndex(res, dist, method, basePath).catch((error) => {
      log.error('返回控制台页面失败', { err: error, dist });
      if (!res.headersSent) sendNotBuilt(res, dist, method, basePath);
    });
    return true;
  }

  const requested = rest.slice('/assets/'.length);
  const file = resolveInside(resolve(dist, 'assets'), requested);

  if (!file) {
    send(res, 404, 'text/plain; charset=utf-8', '资源不存在');
    return true;
  }

  const type = kTypes[extname(file).toLowerCase()];
  if (!type) {
    // 白名单之外的扩展名：不猜类型，也不发文件
    send(res, 404, 'text/plain; charset=utf-8', '不支持的资源类型');
    return true;
  }

  if (!existsSync(file) || !statSync(file).isFile()) {
    // 产物没构建（前端还没 `pnpm build`）时最常走到这里：给说明而不是干巴巴的 404
    sendNotBuilt(res, dist, method, basePath);
    return true;
  }

  void serveFile(res, file, type, method, basePath).catch((error) => {
    log.error('读取控制台资源失败', { err: error, file });
    if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', '读取资源失败');
  });
  return true;
}
