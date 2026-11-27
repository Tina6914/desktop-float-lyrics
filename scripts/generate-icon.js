'use strict';

/**
 * 零依赖生成程序图标：
 *   assets/icon.ico  -> 16/32/48/64/128/256 多尺寸（安装包、EXE、窗口）
 *   assets/tray.ico  -> 16/32（托盘备用）
 *   assets/tray.png  -> 32（托盘运行时使用）
 * 图形：深色圆角底 + 青色/白色“歌词条”
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ASSETS_DIR = path.join(__dirname, '..', 'assets');

/* ---------------- PNG 编码 ---------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(6, 9); // color type RGBA
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

/* ---------------- 形状绘制 ---------------- */

function insideRoundRect(px, py, x0, y0, x1, y1, r) {
  if (px < x0 || px > x1 || py < y0 || py > y1) return false;
  const cx = Math.min(Math.max(px, x0 + r), x1 - r);
  const cy = Math.min(Math.max(py, y0 + r), y1 - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function renderIcon(size) {
  const SS = 4;
  const W = size * SS;
  const canvas = new Float32Array(W * W * 4); // r,g,b,a (0..255)

  const bgTop = [44, 54, 74];
  const bgBottom = [16, 21, 31];
  const pad = W * 0.035;
  const radius = W * 0.235;

  const bars = [
    { y: 0.335, x0: 0.215, x1: 0.785, h: 0.088, color: [255, 255, 255], alpha: 0.96 },
    { y: 0.5, x0: 0.215, x1: 0.665, h: 0.088, color: [255, 255, 255], alpha: 0.6 },
    { y: 0.665, x0: 0.215, x1: 0.58, h: 0.088, color: [95, 227, 192], alpha: 1 },
  ];

  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const idx = (y * W + x) * 4;

      if (!insideRoundRect(px, py, pad, pad, W - pad, W - pad, radius)) continue;

      const t = y / W;
      let r = lerp(bgTop[0], bgBottom[0], t);
      let g = lerp(bgTop[1], bgBottom[1], t);
      let b = lerp(bgTop[2], bgBottom[2], t);

      // 顶部柔光
      const glow = Math.max(0, 1 - t * 1.5) * 0.1;
      r += 255 * glow;
      g += 255 * glow;
      b += 255 * glow;

      // 内描边
      const inset = insideRoundRect(px, py, pad + W * 0.012, pad + W * 0.012, W - pad - W * 0.012, W - pad - W * 0.012, radius * 0.92);
      if (!inset) {
        r = lerp(r, 255, 0.14);
        g = lerp(g, 255, 0.14);
        b = lerp(b, 255, 0.14);
      }

      // 歌词条
      for (const bar of bars) {
        const by0 = bar.y * W;
        const bh = bar.h * W;
        const bx0 = bar.x0 * W;
        const bx1 = bar.x1 * W;
        if (insideRoundRect(px, py, bx0, by0, bx1, by0 + bh, bh / 2)) {
          const a = bar.alpha;
          r = lerp(r, bar.color[0], a);
          g = lerp(g, bar.color[1], a);
          b = lerp(b, bar.color[2], a);
        }
      }

      canvas[idx] = r;
      canvas[idx + 1] = g;
      canvas[idx + 2] = b;
      canvas[idx + 3] = 255;
    }
  }

  // 超采样降采样
  const out = Buffer.alloc(size * size * 4);
  const samples = SS * SS;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const si = ((y * SS + sy) * W + (x * SS + sx)) * 4;
          r += canvas[si];
          g += canvas[si + 1];
          b += canvas[si + 2];
          a += canvas[si + 3];
        }
      }
      const di = (y * size + x) * 4;
      out[di] = Math.round(r / samples);
      out[di + 1] = Math.round(g / samples);
      out[di + 2] = Math.round(b / samples);
      out[di + 3] = Math.round(a / samples);
    }
  }
  return out;
}

/* ---------------- ICO 封装 ---------------- */

function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  const images = [];
  let offset = 6 + 16 * count;

  for (const entry of entries) {
    const img = entry.png;
    const e = Buffer.alloc(16);
    e.writeUInt8(entry.size >= 256 ? 0 : entry.size, 0);
    e.writeUInt8(entry.size >= 256 ? 0 : entry.size, 1);
    e.writeUInt8(0, 2);
    e.writeUInt8(0, 3);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(img.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += img.length;
    dirEntries.push(e);
    images.push(img);
  }

  return Buffer.concat([header, ...dirEntries, ...images]);
}

/* ---------------- 主流程 ---------------- */

function main() {
  fs.mkdirSync(ASSETS_DIR, { recursive: true });

  const iconSizes = [16, 32, 48, 64, 128, 256];
  const iconEntries = iconSizes.map((size) => ({ size, png: encodePng(size, renderIcon(size)) }));
  fs.writeFileSync(path.join(ASSETS_DIR, 'icon.ico'), buildIco(iconEntries));

  const traySizes = [16, 32];
  const trayEntries = traySizes.map((size) => ({ size, png: encodePng(size, renderIcon(size)) }));
  fs.writeFileSync(path.join(ASSETS_DIR, 'tray.ico'), buildIco(trayEntries));

  const tray32 = renderIcon(32);
  fs.writeFileSync(path.join(ASSETS_DIR, 'tray.png'), encodePng(32, tray32));

  console.log('图标已生成：');
  console.log('  assets/icon.ico  (' + iconSizes.join('/') + ')');
  console.log('  assets/tray.ico  (' + traySizes.join('/') + ')');
  console.log('  assets/tray.png  (32)');
}

main();