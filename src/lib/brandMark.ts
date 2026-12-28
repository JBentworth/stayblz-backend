/**
 * A small Stayblz card for link previews when a horse has no photo.
 * Solid colour compresses to a few kilobytes. Facebook, iMessage and X accept PNG.
 */
import { deflateSync } from "node:zlib";

export const BRAND_WIDTH = 1200;
export const BRAND_HEIGHT = 630;
const WIDTH = BRAND_WIDTH;
const HEIGHT = BRAND_HEIGHT;

function crc32(buf: Buffer) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
}

/** 5×7 glyphs for the wordmark. */
const GLYPH: Record<string, string[]> = {
  S: ["01110", "10001", "10000", "01110", "00001", "10001", "01110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

function paintWord(raw: Buffer, word: string, scale: number, originX: number, originY: number) {
  const set = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= WIDTH || y >= HEIGHT) return;
    const i = y * (WIDTH * 3 + 1) + 1 + x * 3;
    raw[i] = 232;
    raw[i + 1] = 220;
    raw[i + 2] = 188;
  };
  let cursor = originX;
  for (const letter of word) {
    const rows = GLYPH[letter];
    if (!rows) {
      cursor += 4 * scale;
      continue;
    }
    rows.forEach((row, dy) => {
      for (let dx = 0; dx < row.length; dx++) {
        if (row[dx] !== "1") continue;
        for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++) set(cursor + dx * scale + sx, originY + dy * scale + sy);
      }
    });
    cursor += (rows[0].length + 1) * scale;
  }
}

let cached: Buffer | null = null;

export function brandPng(): Buffer {
  if (cached) return cached;
  const raw = Buffer.alloc((WIDTH * 3 + 1) * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    const row = y * (WIDTH * 3 + 1);
    raw[row] = 0;
    const band = y > HEIGHT - 18;
    for (let x = 0; x < WIDTH; x++) {
      const i = row + 1 + x * 3;
      raw[i] = band ? 196 : 14;
      raw[i + 1] = band ? 164 : 61;
      raw[i + 2] = band ? 92 : 52;
    }
  }
  const scale = 10;
  const word = "STAYBLZ";
  const width = word.length * 6 * scale - scale;
  paintWord(raw, word, scale, Math.round((WIDTH - width) / 2), Math.round((HEIGHT - 7 * scale) / 2));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  cached = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return cached;
}
