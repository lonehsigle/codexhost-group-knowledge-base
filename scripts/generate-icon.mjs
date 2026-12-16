import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = path.resolve(__dirname, "../assets/icon.png");

const SIZE = 128;
const rgba = new Uint8Array(SIZE * SIZE * 4);

function blendPixel(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || a <= 0) return;
  const idx = (y * SIZE + x) * 4;
  const sa = Math.min(1, Math.max(0, a));
  const da = rgba[idx + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  rgba[idx] = Math.round((r * sa + rgba[idx] * da * (1 - sa)) / outA);
  rgba[idx + 1] = Math.round((g * sa + rgba[idx + 1] * da * (1 - sa)) / outA);
  rgba[idx + 2] = Math.round((b * sa + rgba[idx + 2] * da * (1 - sa)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

function roundedRectDist(px, py, x, y, w, h, radius) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const dx = Math.abs(px - cx) - (w / 2 - radius);
  const dy = Math.abs(py - cy) - (h / 2 - radius);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
}

function drawRoundedRect(x, y, w, h, radius, colorFn) {
  const x0 = Math.max(0, Math.floor(x - 2));
  const y0 = Math.max(0, Math.floor(y - 2));
  const x1 = Math.min(SIZE - 1, Math.ceil(x + w + 2));
  const y1 = Math.min(SIZE - 1, Math.ceil(y + h + 2));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const d = roundedRectDist(px + 0.5, py + 0.5, x, y, w, h, radius);
      if (d < 1) {
        const alpha = Math.max(0, Math.min(1, 0.5 - d));
        const [r, g, b, a = 1] = colorFn(px + 0.5, py + 0.5);
        blendPixel(px, py, r, g, b, alpha * a);
      }
    }
  }
}

function drawCircle(cx, cy, radius, color) {
  const x0 = Math.max(0, Math.floor(cx - radius - 2));
  const y0 = Math.max(0, Math.floor(cy - radius - 2));
  const x1 = Math.min(SIZE - 1, Math.ceil(cx + radius + 2));
  const y1 = Math.min(SIZE - 1, Math.ceil(cy + radius + 2));
  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      const d = Math.hypot(px + 0.5 - cx, py + 0.5 - cy) - radius;
      if (d < 1) {
        const alpha = Math.max(0, Math.min(1, 0.5 - d));
        blendPixel(px, py, color[0], color[1], color[2], alpha * (color[3] ?? 1));
      }
    }
  }
}

function drawLine(x1, y1, x2, y2, thickness, color) {
  const minX = Math.max(0, Math.floor(Math.min(x1, x2) - thickness - 2));
  const maxX = Math.min(SIZE - 1, Math.ceil(Math.max(x1, x2) + thickness + 2));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2) - thickness - 2));
  const maxY = Math.min(SIZE - 1, Math.ceil(Math.max(y1, y2) + thickness + 2));
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy || 1;
  for (let py = minY; py <= maxY; py++) {
    for (let px = minX; px <= maxX; px++) {
      const t = Math.max(0, Math.min(1, ((px + 0.5 - x1) * dx + (py + 0.5 - y1) * dy) / lenSq));
      const projX = x1 + t * dx;
      const projY = y1 + t * dy;
      const d = Math.hypot(px + 0.5 - projX, py + 0.5 - projY) - thickness / 2;
      if (d < 1) {
        const alpha = Math.max(0, Math.min(1, 0.5 - d));
        blendPixel(px, py, color[0], color[1], color[2], alpha * (color[3] ?? 1));
      }
    }
  }
}

// Deep emerald-teal to indigo rounded square background
drawRoundedRect(6, 6, 116, 116, 28, (px, py) => {
  const t = ((px - 6) * 0.45 + (py - 6) * 0.55) / 116;
  const r = Math.round(15 + t * 24);
  const g = Math.round(76 + (1 - t) * 44);
  const b = Math.round(92 + t * 62);
  return [r, g, b, 1];
});

// Layered index cards (back card + main card)
drawRoundedRect(26, 22, 74, 56, 12, () => [255, 255, 255, 0.2]);
drawRoundedRect(22, 30, 82, 64, 14, () => [255, 255, 255, 0.95]);

// Index card tab notch
drawRoundedRect(28, 22, 30, 12, 5, () => [52, 211, 153, 0.95]);

// Knowledge index lines inside card
drawRoundedRect(33, 44, 34, 6, 3, () => [15, 118, 110, 0.92]);
drawRoundedRect(33, 56, 56, 4.5, 2.2, () => [71, 85, 105, 0.72]);
drawRoundedRect(33, 66, 44, 4.5, 2.2, () => [71, 85, 105, 0.55]);
drawRoundedRect(33, 76, 30, 4.5, 2.2, () => [16, 185, 129, 0.85]);

// External-brain neural constellation badge on right
drawLine(78, 46, 94, 58, 2.4, [14, 165, 233, 0.85]);
drawLine(78, 46, 76, 72, 2.4, [16, 185, 129, 0.85]);
drawLine(76, 72, 94, 58, 2.4, [99, 102, 241, 0.85]);
drawCircle(78, 46, 5.2, [14, 165, 233, 1]);
drawCircle(94, 58, 5.8, [99, 102, 241, 1]);
drawCircle(76, 72, 4.8, [16, 185, 129, 1]);

// MCP connection node at bottom-right
drawCircle(96, 95, 13, [15, 23, 42, 0.94]);
drawCircle(96, 95, 8.6, [52, 211, 153, 1]);
drawCircle(96, 95, 3.8, [255, 255, 255, 1]);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function encodePng(width, height, pixels) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    const srcOff = y * width * 4;
    const dstOff = y * (width * 4 + 1) + 1;
    Buffer.from(pixels.buffer, pixels.byteOffset + srcOff, width * 4).copy(raw, dstOff);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(path.dirname(outPath), { recursive: true });
const png = encodePng(SIZE, SIZE, rgba);
writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.length} bytes)`);
