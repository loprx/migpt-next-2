/**
 * 标签页图标（favicon）的唯一来源。
 *
 * # 为什么是一段脚本，而不是一个手写的 .svg
 *
 * 同一枚图标要发三种产物：
 * - `favicon.svg`：Chrome / Firefox / Edge 直接用，矢量、任意缩放都清晰；
 * - `favicon-32.png`：Safari 至今不认 SVG favicon，缺了它就只显示一个空白方块；
 * - `apple-touch-icon.png`（180px）：iOS 添加到主屏时用，尺寸不够会被放大成糊图。
 *
 * 手写几份的后果是改了形状忘了改另一份，浏览器之间长得不一样——而「标签页图标对不对」
 * 是一件没人会主动去查的事，错了可以存在很久。所以几何只写一遍，三种产物都从它生成。
 *
 * # 画的是什么
 *
 * 与侧栏左上角的品牌块同源：深底圆角方块 + 浅色「Mi」。字形用线段与矩形画，不用
 * `<text>`：`<text>` 依赖系统字体，同一个文件在 macOS、Windows、Linux 上会渲染成三种
 * 粗细，「i」的点还可能被裁掉。
 *
 * # 栅格化的做法
 *
 * 不引任何图形库：这里只有圆角矩形、圆、描边折线三种图元，按 32×32 的设计网格逐点
 * 求覆盖即可。每像素取 8×8 子采样做抗锯齿，在**预乘 alpha** 空间下平均——直接平均
 * 非预乘的颜色会把透明边缘按满 alpha 的权重摊薄，圆角外侧出现一圈灰边。
 *
 * 几何都定义在 32 单位的网格上，输出尺寸只影响采样密度，不影响比例。
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

/* ---------- 设计参数（改图标只改这里） ---------- */

/** 设计网格边长；所有坐标都在这套单位里 */
const GRID = 32;

/** 直接取 theme.css 的 primary / primary-foreground，与导航品牌块同色 */
const BG = [0x18, 0x18, 0x1b];
const FG = [0xfa, 0xfa, 0xfa];

const TILE = { radius: 7 };

/** 「M」：描边折线的中线依次经过这些点（首尾都在字符基线上） */
const M_POINTS = [
  [8.9, 22.6],
  [8.9, 9.4],
  [13.25, 16.4],
  [17.6, 9.4],
  [17.6, 22.6],
];
const STROKE = 3.2;

/** 「i」：一根竖笔 + 一个圆点 */
const BAR = { x: 21.4, y: 13.6, w: 3.2, h: 9, radius: 1.6 };
const DOT = { cx: 23, cy: 10, r: 1.7 };

/* ---------- 图元求交（设计网格坐标） ---------- */

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const lengthSquared = vx * vx + vy * vy;
  const t = lengthSquared === 0 ? 0 : Math.min(1, Math.max(0, (wx * vx + wy * vy) / lengthSquared));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

/** 该点是什么颜色：字形色 / 底色 / `null`（方块之外，透明） */
function sample(x, y) {
  if (!insideRoundRect(x, y, 0, 0, GRID, GRID, TILE.radius)) return null;

  for (let i = 0; i < M_POINTS.length - 1; i += 1) {
    const [ax, ay] = M_POINTS[i];
    const [bx, by] = M_POINTS[i + 1];
    if (distanceToSegment(x, y, ax, ay, bx, by) <= STROKE / 2) return FG;
  }

  if (insideRoundRect(x, y, BAR.x, BAR.y, BAR.x + BAR.w, BAR.y + BAR.h, BAR.radius)) return FG;
  if ((x - DOT.cx) ** 2 + (y - DOT.cy) ** 2 <= DOT.r ** 2) return FG;

  return BG;
}

/* ---------- 栅格化 ---------- */

const SUBSAMPLES = 8;

/** 渲染成 size×size 的 RGBA 像素（非预乘，alpha 为覆盖率） */
export function renderRgba(size) {
  const px = Buffer.alloc(size * size * 4);
  const step = GRID / size;
  const total = SUBSAMPLES * SUBSAMPLES;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;

      for (let sy = 0; sy < SUBSAMPLES; sy += 1) {
        for (let sx = 0; sx < SUBSAMPLES; sx += 1) {
          const dx = (x + (sx + 0.5) / SUBSAMPLES) * step;
          const dy = (y + (sy + 0.5) / SUBSAMPLES) * step;
          const color = sample(dx, dy);
          if (!color) continue;
          r += color[0];
          g += color[1];
          b += color[2];
          covered += 1;
        }
      }

      const offset = (y * size + x) * 4;
      if (covered > 0) {
        // 除以 covered 得「已覆盖部分」的颜色，alpha 单独记覆盖率
        px[offset] = Math.round(r / covered);
        px[offset + 1] = Math.round(g / covered);
        px[offset + 2] = Math.round(b / covered);
        px[offset + 3] = Math.round((covered / total) * 255);
      }
    }
  }

  return px;
}

/* ---------- PNG 编码（只用 node:zlib） ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

export function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // 位深
  header[9] = 6; // 真彩色 + alpha
  const stride = size * 4;
  // 每行前置一个 filter 字节（0 = 无滤波）：这种平坦图形用不着差分压缩
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- SVG（同一份几何，矢量） ---------- */

const hex = (rgb) =>
  `#${rgb
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;

export function svgSource() {
  const n = (value) => Number(value.toFixed(2));
  const path = M_POINTS.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${n(x)} ${n(y)}`).join('');
  const stroke = n(STROKE);
  const barX = n(BAR.x);
  const barY = n(BAR.y);
  const barW = n(BAR.w);
  const barH = n(BAR.h);
  const barR = n(BAR.radius);
  const dotX = n(DOT.cx);
  const dotY = n(DOT.cy);
  const dotR = n(DOT.r);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID} ${GRID}" width="${GRID}" height="${GRID}" role="img" aria-label="MiGPT 控制台">
  <title>MiGPT 控制台</title>
  <!--
    由 packages/console/scripts/make-favicon.mjs 生成，请勿手改。改图标去改脚本里的设计参数，
    否则 favicon.svg 与 favicon-32.png 会不一致。
    字形用线段与矩形绘制，不用 text 元素：text 依赖系统字体，跨平台粗细会变，i 的点还可能被裁掉。
  -->
  <rect width="${GRID}" height="${GRID}" rx="${TILE.radius}" fill="${hex(BG)}"/>
  <path d="${path}" fill="none" stroke="${hex(FG)}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="${barR}" fill="${hex(FG)}"/>
  <circle cx="${dotX}" cy="${dotY}" r="${dotR}" fill="${hex(FG)}"/>
</svg>
`;
}

/* ---------- 输出 ---------- */

/** 位图尺寸：32 = 标签页与书签；180 = iOS 主屏图标 */
export const PNG_SIZES = [32, 180];

export const kAssets = {
  svg: 'favicon.svg',
  /** 32px：给不认 SVG 的浏览器兜底 */
  png32: 'favicon-32.png',
  /** 180px：iOS 主屏图标 */
  touch: 'apple-touch-icon.png',
};

function writeAssets(outDir) {
  mkdirSync(outDir, { recursive: true });

  const svg = svgSource();
  writeFileSync(join(outDir, kAssets.svg), svg);

  const written = [kAssets.svg];
  for (const size of PNG_SIZES) {
    const name = size === 32 ? kAssets.png32 : kAssets.touch;
    writeFileSync(join(outDir, name), encodePng(size, renderRgba(size)));
    written.push(name);
  }

  return { svgBytes: Buffer.byteLength(svg), written };
}

// 作为脚本运行（构建步骤）时才落盘；被测试 import 时只导出函数，不产生副作用
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outDir = join(dirname(dirname(fileURLToPath(import.meta.url))), 'dist', 'assets');
  const { svgBytes, written } = writeAssets(outDir);
  console.log(`[console] 已生成 dist/assets/${written.join('、')}（SVG ${svgBytes} B）`);
}
