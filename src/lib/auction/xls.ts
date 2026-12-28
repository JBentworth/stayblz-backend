import zlib from "node:zlib";

/**
 * Reads the first worksheet of an old Excel .xls file (the OBS results workbooks) or an .xlsx file.
 * Only cell values are kept: text, numbers and dates. No formulas are executed.
 * A malicious spreadsheet can still be large; callers cap the download size before this runs.
 */

const ENDOFCHAIN = 0xfffffffe;
const FATSECT = 0xfffffffd;
const DIFSECT = 0xfffffffc;

export type SheetGrid = { rows: string[][] };

export function readSpreadsheet(body: Buffer): SheetGrid {
  if (body.length >= 8 && body.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])))
    return { rows: gridFromBiff(workbookStream(body)) };
  if (body.length >= 2 && body[0] === 0x50 && body[1] === 0x4b) return { rows: gridFromXlsx(body) };
  const head = body.subarray(0, 200).toString("utf8").trim().toLowerCase();
  if (head.startsWith("<")) return { rows: gridFromHtml(body.toString("utf8")) };
  throw new Error("That results file is not an Excel workbook.");
}

function gridFromBiff(stream: Buffer): string[][] {
  const records = biffRecords(stream);
  const strings = sharedStrings(records);
  const cells = new Map<string, string>();
  let maxRow = 0;
  let maxCol = 0;
  let pending: { row: number; col: number } | null = null;
  const put = (row: number, col: number, value: string) => {
    if (!value) return;
    cells.set(`${row},${col}`, value);
    if (row > maxRow) maxRow = row;
    if (col > maxCol) maxCol = col;
  };
  for (const rec of records) {
    if (rec.type === 0x00fd && rec.data.length >= 10) {
      pending = null;
      put(rec.data.readUInt16LE(0), rec.data.readUInt16LE(2), strings[rec.data.readUInt32LE(6)] ?? "");
    } else if (rec.type === 0x0203 && rec.data.length >= 14) {
      pending = null;
      put(rec.data.readUInt16LE(0), rec.data.readUInt16LE(2), numberText(rec.data.readDoubleLE(6)));
    } else if (rec.type === 0x027e && rec.data.length >= 10) {
      pending = null;
      put(rec.data.readUInt16LE(0), rec.data.readUInt16LE(2), numberText(decodeRk(rec.data.readUInt32LE(6))));
    } else if (rec.type === 0x00bd && rec.data.length >= 6) {
      pending = null;
      const row = rec.data.readUInt16LE(0);
      let col = rec.data.readUInt16LE(2);
      for (let o = 4; o + 6 <= rec.data.length - 2; o += 6) {
        put(row, col, numberText(decodeRk(rec.data.readUInt32LE(o + 2))));
        col += 1;
      }
    } else if (rec.type === 0x0006 && rec.data.length >= 14) {
      const row = rec.data.readUInt16LE(0);
      const col = rec.data.readUInt16LE(2);
      if (rec.data[6] === 0xff && rec.data[7] === 0xff) pending = { row, col };
      else {
        pending = null;
        put(row, col, numberText(rec.data.readDoubleLE(6)));
      }
    } else if (rec.type === 0x0207 && pending) {
      put(pending.row, pending.col, biffString(rec.data));
      pending = null;
    } else if (rec.type === 0x0204) {
      pending = null;
      put(rec.data.readUInt16LE(0), rec.data.readUInt16LE(2), biffString(rec.data.subarray(6)));
    }
  }
  const rows: string[][] = [];
  for (let r = 0; r <= maxRow; r++) {
    const row: string[] = [];
    for (let c = 0; c <= maxCol; c++) row.push(cells.get(`${r},${c}`) ?? "");
    rows.push(row);
  }
  return rows;
}

function numberText(n: number): string {
  if (!Number.isFinite(n)) return "";
  if (Number.isInteger(n)) return String(n);
  const rounded = Math.round(n * 100) / 100;
  return String(rounded);
}

/** BIFF RK: a compressed integer or float, optionally divided by 100. */
function decodeRk(v: number): number {
  const div = v & 1;
  const integer = v & 2;
  let n: number;
  if (integer) n = v >> 2;
  else {
    const buf = Buffer.alloc(8);
    buf.writeUInt32LE(v & 0xfffffffc, 4);
    n = buf.readDoubleLE(0);
  }
  return div ? n / 100 : n;
}

function biffString(data: Buffer): string {
  if (data.length < 3) return "";
  const count = data.readUInt16LE(0);
  const flags = data[2] ?? 0;
  const wide = (flags & 1) !== 0;
  const start = 3;
  const bytes = wide ? count * 2 : count;
  return (wide ? data.subarray(start, start + bytes).toString("utf16le") : data.subarray(start, start + bytes).toString("latin1")).replace(/\u0000/g, "");
}

type Rec = { type: number; data: Buffer };

function biffRecords(stream: Buffer): Rec[] {
  const out: Rec[] = [];
  let i = 0;
  while (i + 4 <= stream.length) {
    const type = stream.readUInt16LE(i);
    const len = stream.readUInt16LE(i + 2);
    if (i + 4 + len > stream.length) break;
    out.push({ type, data: stream.subarray(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return out;
}

/**
 * Shared-string table. A string's letters can continue into the next CONTINUE record, and that
 * record then starts with a fresh flags byte. A string that ends on the boundary does not.
 */
function sharedStrings(records: Rec[]): string[] {
  const start = records.findIndex((r) => r.type === 0x00fc);
  if (start < 0) return [];
  const chunks: Buffer[] = [records[start]!.data];
  for (let i = start + 1; i < records.length && records[i]!.type === 0x003c; i++) chunks.push(records[i]!.data);
  const cur = { ci: 0, i: 0 };
  const rest = () => (cur.ci < chunks.length ? chunks[cur.ci]!.length - cur.i : 0);
  const hop = () => {
    cur.ci += 1;
    cur.i = 0;
  };
  const take = (n: number) => {
    const out = Buffer.alloc(n);
    let o = 0;
    while (o < n) {
      if (cur.ci >= chunks.length) return out.subarray(0, o);
      if (rest() === 0) {
        hop();
        continue;
      }
      const nTake = Math.min(n - o, rest());
      chunks[cur.ci]!.copy(out, o, cur.i, cur.i + nTake);
      cur.i += nTake;
      o += nTake;
    }
    return out;
  };
  const chars = (count: number, wide: boolean) => {
    let s = "";
    let left = count;
    let isWide = wide;
    while (left > 0) {
      if (rest() === 0) {
        hop();
        if (cur.ci >= chunks.length) break;
        isWide = (chunks[cur.ci]![cur.i++]! & 1) !== 0;
      }
      const width = isWide ? 2 : 1;
      const room = Math.floor(rest() / width);
      const nTake = Math.min(left, room);
      if (nTake === 0) {
        hop();
        if (cur.ci >= chunks.length) break;
        isWide = (chunks[cur.ci]![cur.i++]! & 1) !== 0;
        continue;
      }
      const raw = chunks[cur.ci]!.subarray(cur.i, cur.i + nTake * width);
      cur.i += nTake * width;
      s += isWide ? raw.toString("utf16le") : raw.toString("latin1");
      left -= nTake;
    }
    return s.replace(/\u0000/g, "");
  };
  if (chunks[0]!.length < 8) return [];
  const unique = chunks[0]!.readUInt32LE(4);
  cur.i = 8;
  const strings: string[] = [];
  while (strings.length < unique && cur.ci < chunks.length) {
    if (rest() < 3) {
      const head = take(3);
      if (head.length < 3) break;
      const count = head.readUInt16LE(0);
      const flags = head[2] ?? 0;
      const rich = (flags & 0x08) !== 0;
      const ext = (flags & 0x04) !== 0;
      const runs = rich ? take(2).readUInt16LE(0) : 0;
      const extLen = ext ? take(4).readUInt32LE(0) : 0;
      strings.push(count ? chars(count, (flags & 1) !== 0) : "");
      if (runs) take(runs * 4);
      if (extLen) take(extLen);
      continue;
    }
    const count = chunks[cur.ci]!.readUInt16LE(cur.i);
    const flags = chunks[cur.ci]![cur.i + 2] ?? 0;
    cur.i += 3;
    const rich = (flags & 0x08) !== 0;
    const ext = (flags & 0x04) !== 0;
    const runs = rich ? take(2).readUInt16LE(0) : 0;
    const extLen = ext ? take(4).readUInt32LE(0) : 0;
    strings.push(count ? chars(count, (flags & 1) !== 0) : "");
    if (runs) take(runs * 4);
    if (extLen) take(extLen);
  }
  return strings;
}

function workbookStream(file: Buffer): Buffer {
  const sectorShift = file.readUInt16LE(0x1e);
  const miniShift = file.readUInt16LE(0x20);
  const sectorSize = 1 << sectorShift;
  const miniSize = 1 << miniShift;
  const fatCount = file.readUInt32LE(0x2c);
  const dirStart = file.readUInt32LE(0x30);
  const cutoff = file.readUInt32LE(0x38);
  const miniFatStart = file.readUInt32LE(0x3c);
  const difatStart = file.readUInt32LE(0x44);
  const difatCount = file.readUInt32LE(0x48);
  const fatSectors: number[] = [];
  for (let i = 0; i < 109 && fatSectors.length < fatCount; i++) {
    const id = file.readUInt32LE(0x4c + i * 4);
    if (id <= 0xfffffff9) fatSectors.push(id);
  }
  let difat = difatStart;
  const seenDifat = new Set<number>();
  while (difat <= 0xfffffff9 && fatSectors.length < fatCount && !seenDifat.has(difat)) {
    seenDifat.add(difat);
    const sector = sectorSlice(file, difat, sectorSize);
    const entries = sectorSize / 4 - 1;
    for (let i = 0; i < entries && fatSectors.length < fatCount; i++) {
      const id = sector.readUInt32LE(i * 4);
      if (id <= 0xfffffff9) fatSectors.push(id);
    }
    difat = sector.readUInt32LE(sectorSize - 4);
    if (seenDifat.size > difatCount + 2) break;
  }
  const fat: number[] = [];
  for (const id of fatSectors) {
    const sector = sectorSlice(file, id, sectorSize);
    for (let o = 0; o < sectorSize; o += 4) fat.push(sector.readUInt32LE(o));
  }
  const dir = readChain(file, dirStart, 0, fat, sectorSize);
  let workbook: { start: number; size: number } | null = null;
  let root: { start: number; size: number } | null = null;
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nameLen = dir.readUInt16LE(o + 0x40);
    const name = dir.subarray(o, o + Math.max(0, nameLen - 2)).toString("utf16le").replace(/\u0000/g, "");
    const type = dir[o + 0x42];
    const start = dir.readUInt32LE(o + 0x74);
    const size = dir.readUInt32LE(o + 0x78);
    if (type === 5) root = { start, size };
    if (type === 2 && (name === "Workbook" || name === "Book")) workbook = { start, size };
  }
  if (!workbook) throw new Error("That workbook has no spreadsheet stream.");
  if (workbook.size < cutoff && root && miniFatStart <= 0xfffffff9) {
    const miniFatBuf = readChain(file, miniFatStart, 0, fat, sectorSize);
    const miniFat: number[] = [];
    for (let o = 0; o + 4 <= miniFatBuf.length; o += 4) miniFat.push(miniFatBuf.readUInt32LE(o));
    const mini = readChain(file, root.start, root.size, fat, sectorSize);
    return readChain(mini, workbook.start, workbook.size, miniFat, miniSize);
  }
  return readChain(file, workbook.start, workbook.size, fat, sectorSize).subarray(0, workbook.size);
}

function sectorSlice(file: Buffer, sector: number, sectorSize: number): Buffer {
  const offset = (sector + 1) * sectorSize;
  return file.subarray(offset, offset + sectorSize);
}

function readChain(file: Buffer, start: number, size: number, fat: number[], sectorSize: number): Buffer {
  const parts: Buffer[] = [];
  let sector = start;
  const seen = new Set<number>();
  let guard = 0;
  while (sector <= 0xfffffff9 && !seen.has(sector) && guard < 100000) {
    seen.add(sector);
    guard += 1;
    parts.push(sectorSlice(file, sector, sectorSize));
    const next = fat[sector];
    if (next === undefined || next === ENDOFCHAIN || next === FATSECT || next === DIFSECT) break;
    sector = next;
  }
  const all = Buffer.concat(parts);
  return size > 0 ? all.subarray(0, size) : all;
}

function indexOfOpenTag(lower: string, tag: string, from: number): number {
  let at = from;
  while (at < lower.length) {
    const found = lower.indexOf("<" + tag, at);
    if (found < 0) return -1;
    const next = lower.charCodeAt(found + 1 + tag.length);
    const letter = (next >= 97 && next <= 122) || (next >= 65 && next <= 90) || (next >= 48 && next <= 57);
    if (!letter) return found;
    at = found + 1;
  }
  return -1;
}

function stripTags(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] !== "<") {
      out += value[i];
      continue;
    }
    const end = value.indexOf(">", i + 1);
    if (end < 0) {
      out += value.slice(i);
      break;
    }
    out += " ";
    i = end;
  }
  return out;
}

function cellsFromRow(row: string): string[] {
  const lower = row.toLowerCase();
  const cells: string[] = [];
  let cursor = 0;
  while (cursor < row.length) {
    const td = indexOfOpenTag(lower, "td", cursor);
    const th = indexOfOpenTag(lower, "th", cursor);
    let start = -1;
    if (td >= 0 && (th < 0 || td <= th)) start = td;
    else if (th >= 0) start = th;
    else break;
    const openEnd = row.indexOf(">", start);
    if (openEnd < 0) break;
    const closeTd = lower.indexOf("</td>", openEnd + 1);
    const closeTh = lower.indexOf("</th>", openEnd + 1);
    let closeAt = -1;
    if (closeTd >= 0 && (closeTh < 0 || closeTd <= closeTh)) closeAt = closeTd;
    else if (closeTh >= 0) closeAt = closeTh;
    if (closeAt < 0) break;
    const inner = row.slice(openEnd + 1, closeAt);
    cells.push(decodeHtml(stripTags(inner)).replace(/\s+/g, " ").trim());
    cursor = closeAt + 5;
  }
  return cells;
}

function gridFromHtml(html: string): string[][] {
  const lower = html.toLowerCase();
  const tableStart = indexOfOpenTag(lower, "table", 0);
  const tableEnd = tableStart >= 0 ? lower.indexOf("</table>", tableStart) : -1;
  const table = tableStart >= 0 && tableEnd >= 0 ? html.slice(tableStart, tableEnd + 8) : html;
  const tableLower = table.toLowerCase();
  const rows: string[][] = [];
  let cursor = 0;
  while (cursor < table.length) {
    const rowStart = indexOfOpenTag(tableLower, "tr", cursor);
    if (rowStart < 0) break;
    const rowOpenEnd = table.indexOf(">", rowStart);
    if (rowOpenEnd < 0) break;
    const rowEnd = tableLower.indexOf("</tr>", rowOpenEnd + 1);
    if (rowEnd < 0) break;
    const cells = cellsFromRow(table.slice(rowOpenEnd + 1, rowEnd));
    if (cells.some(Boolean)) rows.push(cells);
    cursor = rowEnd + 5;
  }
  return rows;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

/** A small .xlsx reader: shared strings plus the first worksheet. Enough for a results grid. */
function gridFromXlsx(body: Buffer): string[][] {
  const files = unzip(body);
  const shared = sharedStringsXml(files["xl/sharedStrings.xml"]);
  const sheetName = Object.keys(files).find((n) => /^xl\/worksheets\/sheet1\.xml$/i.test(n))
    ?? Object.keys(files).find((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n));
  if (!sheetName) throw new Error("That workbook has no worksheet.");
  const xml = files[sheetName]!.toString("utf8");
  const cells = new Map<string, string>();
  let maxRow = 0;
  let maxCol = 0;
  for (const cell of xml.match(/<c\b[^>]*>[\s\S]*?<\/c>/gi) ?? []) {
    const ref = cell.match(/\br="([A-Z]+)(\d+)"/i);
    if (!ref) continue;
    const col = colIndex(ref[1]!);
    const row = Number(ref[2]) - 1;
    const type = cell.match(/\bt="([^"]+)"/)?.[1] ?? "";
    const raw = cell.match(/<v>([^<]*)<\/v>/)?.[1] ?? cell.match(/<t[^>]*>([^<]*)<\/t>/)?.[1] ?? "";
    const value = type === "s" ? (shared[Number(raw)] ?? "") : decodeHtml(raw);
    if (!value) continue;
    cells.set(`${row},${col}`, value);
    if (row > maxRow) maxRow = row;
    if (col > maxCol) maxCol = col;
  }
  const rows: string[][] = [];
  for (let r = 0; r <= maxRow; r++) {
    const row: string[] = [];
    for (let c = 0; c <= maxCol; c++) row.push(cells.get(`${r},${c}`) ?? "");
    rows.push(row);
  }
  return rows;
}

function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sharedStringsXml(xml: Buffer | undefined): string[] {
  if (!xml) return [];
  const text = xml.toString("utf8");
  return [...text.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)].map((m) =>
    decodeHtml([...m[1]!.matchAll(/<t[^>]*>([^<]*)<\/t>/gi)].map((t) => t[1] ?? "").join("")),
  );
}

function unzip(body: Buffer): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  let i = 0;
  while (i + 30 < body.length && body.readUInt32LE(i) === 0x04034b50) {
    const flags = body.readUInt16LE(i + 6);
    const method = body.readUInt16LE(i + 8);
    let compSize = body.readUInt32LE(i + 18);
    const nameLen = body.readUInt16LE(i + 26);
    const extraLen = body.readUInt16LE(i + 28);
    const name = body.subarray(i + 30, i + 30 + nameLen).toString("utf8");
    let dataStart = i + 30 + nameLen + extraLen;
    if (flags & 0x08) {
      const end = body.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), dataStart);
      compSize = end < 0 ? body.length - dataStart : end - dataStart;
    }
    const comp = body.subarray(dataStart, dataStart + compSize);
    if (method === 0) files[name] = Buffer.from(comp);
    else if (method === 8) files[name] = zlib.inflateRawSync(comp);
    i = dataStart + compSize + ((flags & 0x08) ? 16 : 0);
  }
  return files;
}
