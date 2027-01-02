/**
 * Parse a barn foaling spreadsheet (CSV or .xlsx) into tabs, a header row,
 * a suggested column mapping, and typed rows. Title and KPI blocks above the
 * header are skipped. Invalid dates stay as the raw cell text.
 */
import zlib from "node:zlib";

export const IMPORT_FIELDS = [
  "flag",
  "foalingDate",
  "dam",
  "sire",
  "recipId",
  "breedDate",
  "status",
  "sourceGroup",
  "location",
  "vetChecks",
  "comments",
  "mareType",
  "sheetRow",
] as const;

export type ImportField = (typeof IMPORT_FIELDS)[number];
export type ColumnMapping = Partial<Record<ImportField, string>>;

export type SheetTab = {
  name: string;
  rows: string[][];
};

export type ParsedIssue = {
  code: string;
  field?: string;
  message: string;
  raw?: string;
};

export type ParsedImportRow = {
  sheetRow: number;
  raw: Record<string, string>;
  flag: string;
  foalingDate: string | null;
  foalingDateRaw: string;
  damName: string;
  sireName: string;
  sireNameRaw: string;
  recipId: string;
  breedDate: string | null;
  breedDateRaw: string;
  status: "in_foal" | "open" | "aborted" | "died" | "unknown";
  statusRaw: string;
  sourceGroup: string;
  location: string;
  vetChecks: string;
  comments: string;
  mareType: "primary" | "recip" | "";
  mareTypeRaw: string;
  carryingName: string;
  donorName: string;
  notes: string;
  issues: ParsedIssue[];
  skip: boolean;
};

export type SheetPreviewParse = {
  tabs: { name: string; rowCount: number }[];
  sheetName: string;
  headerRow: number;
  headers: string[];
  mapping: ColumnMapping;
  rows: ParsedImportRow[];
  skipped: { sheetRow: number; reason: string }[];
};

const HEADER_ALIASES: Record<ImportField, string[]> = {
  flag: ["column a (no header)", "column a", "flag", "mark"],
  foalingDate: ["foaling date", "expected foaling", "due date", "foaling"],
  dam: ["dam", "donor", "donor mare", "mare", "broodmare"],
  sire: ["sire", "stallion", "in foal to", "in-foal sire"],
  recipId: ["recip / mare id", "recip/mare id", "recip mare id", "recip", "recipient", "mare id", "recip id"],
  breedDate: ["breed date", "breeding date", "cover date", "bred"],
  status: ["status / pregnancy", "status", "pregnancy", "pregnancy status"],
  sourceGroup: ["source / group", "source", "group"],
  location: ["location", "place"],
  vetChecks: ["vet checks / accreditation notes", "vet checks", "vet check", "accreditation notes"],
  comments: ["comments / vaccination details", "comments", "vaccination details", "vaccine schedule", "vaccines", "wy accreditation"],
  mareType: ["mare type", "type"],
  sheetRow: ["sheetrow", "sheet row", "row"],
};

const STALLION_ALIASES: Record<string, string> = {
  "open me a corona": "Open Me a Corona",
  "openmeacorona": "Open Me a Corona",
  "panthers island": "Panther Island",
  "panther island": "Panther Island",
  "b theone": "B The One",
  "b the one": "B The One",
  "btheone": "B The One",
};

const PLACEHOLDER_RECIP = new Set(["", "-", "—", "n/a", "na", "none", "out", "recipient", "?"]);

export function foldName(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export function compactName(value: string) {
  return foldName(value).replace(/[^a-z0-9]+/g, "");
}

export function titleCaseName(value: string) {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .map((word) => (word ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word))
    .join(" ");
}

function levenshtein(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = a[i - 1] === b[j - 1] ? prev : Math.min(prev, row[j - 1]!, row[j]!) + 1;
      prev = row[j]!;
      row[j] = next;
    }
  }
  return row[b.length]!;
}

export function nameSimilarity(a: string, b: string) {
  const left = compactName(a);
  const right = compactName(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  return 1 - levenshtein(left, right) / Math.max(left.length, right.length);
}

export function validIsoDay(value: string): string | null {
  const text = value.trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return calendarDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (us) {
    const year = us[3]!.length === 2 ? 2000 + Number(us[3]) : Number(us[3]);
    return calendarDay(year, Number(us[1]), Number(us[2]));
  }
  if (/^\d+(\.\d+)?$/.test(text)) {
    const serial = Number(text);
    if (serial > 20000 && serial < 80000) return excelSerialToIso(serial);
  }
  return null;
}

function calendarDay(year: number, month: number, day: number) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function excelSerialToIso(serial: number) {
  const utc = Date.UTC(1899, 11, 30) + Math.round(serial) * 86_400_000;
  return new Date(utc).toISOString().slice(0, 10);
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const input = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function tabsFromCsv(text: string): SheetTab[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const tabs: SheetTab[] = [];
  let current: { name: string; lines: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").trim();
    if (body) tabs.push({ name: current.name, rows: parseCsv(body) });
    current = null;
  };
  for (const line of lines) {
    const tab = line.match(/^#\s+(.+)$/);
    if (tab && !line.includes(",")) {
      flush();
      current = { name: tab[1]!.trim(), lines: [] };
      continue;
    }
    if (!current) current = { name: "Sheet1", lines: [] };
    current.lines.push(line);
  }
  flush();
  return tabs.length ? tabs : [{ name: "Sheet1", rows: parseCsv(text) }];
}

export function tabsFromXlsx(body: Buffer): SheetTab[] {
  const files = unzip(body);
  const workbook = files["xl/workbook.xml"]?.toString("utf8") ?? "";
  const rels = files["xl/_rels/workbook.xml.rels"]?.toString("utf8") ?? "";
  const shared = sharedStringsXml(files["xl/sharedStrings.xml"]);
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*>/gi)].map((match) => {
    const tag = match[0]!;
    const name = decodeXml(tag.match(/\bname="([^"]*)"/i)?.[1] ?? "Sheet");
    const rid = tag.match(/\br:id="([^"]+)"/i)?.[1] ?? "";
    return { name, rid };
  });
  const targets = new Map<string, string>();
  for (const match of rels.matchAll(/<Relationship\b[^>]*>/gi)) {
    const tag = match[0]!;
    const id = tag.match(/\bId="([^"]+)"/i)?.[1];
    const target = tag.match(/\bTarget="([^"]+)"/i)?.[1];
    if (id && target) targets.set(id, target.replace(/^\//, ""));
  }
  const tabs: SheetTab[] = [];
  const listed: { name: string; rid: string; file?: string }[] = sheets.length
    ? sheets
    : Object.keys(files)
        .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
        .map((name, i) => ({ name: `Sheet${i + 1}`, rid: "", file: name }));
  for (const sheet of listed) {
    const target = sheet.file
      ? sheet.file
      : targets.get(sheet.rid) ?? `xl/worksheets/sheet${tabs.length + 1}.xml`;
    const path = target.startsWith("xl/") ? target : `xl/${target.replace(/^\.\//, "")}`;
    const xml = files[path]?.toString("utf8");
    if (!xml) continue;
    tabs.push({ name: sheet.name, rows: gridFromSheetXml(xml, shared) });
  }
  if (!tabs.length) throw new Error("That workbook has no worksheet.");
  return tabs;
}

export function readUploadTabs(filename: string, body: Buffer): SheetTab[] {
  const lower = (typeof filename === "string" ? filename : "").toLowerCase();
  const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  if (lower.endsWith(".xlsx") || (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b)) {
    return tabsFromXlsx(bytes);
  }
  return tabsFromCsv(bytes.toString("utf8"));
}

export function detectHeaderRow(rows: string[][]): number {
  let best = -1;
  let bestScore = 0;
  const limit = Math.min(rows.length, 30);
  for (let i = 0; i < limit; i++) {
    const score = headerScore(rows[i] ?? []);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  return bestScore >= 3 ? best : -1;
}

function headerScore(row: string[]) {
  const cells = row.map((cell) => foldName(cell));
  let score = 0;
  if (cells.some((cell) => cell === "dam" || cell.includes("donor"))) score += 2;
  if (cells.some((cell) => cell === "sire" || cell.includes("stallion"))) score += 2;
  if (cells.some((cell) => cell.includes("foaling date") || cell === "foaling")) score += 2;
  if (cells.some((cell) => cell.includes("breed date"))) score += 1;
  if (cells.some((cell) => cell.includes("status"))) score += 1;
  if (cells.some((cell) => cell.includes("recip"))) score += 1;
  if (cells.some((cell) => cell.includes("mare type"))) score += 1;
  return score;
}

export function suggestMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<number>();
  for (const field of IMPORT_FIELDS) {
    const aliases = HEADER_ALIASES[field];
    let found = -1;
    for (let i = 0; i < headers.length; i++) {
      if (used.has(i)) continue;
      const header = foldName(headers[i] ?? "");
      if (!header) continue;
      if (aliases.some((alias) => header === alias || header.includes(alias))) {
        found = i;
        break;
      }
    }
    if (found >= 0) {
      mapping[field] = headers[found]!;
      used.add(found);
    }
  }
  return mapping;
}

export function normalizeStallionName(raw: string, known: { id: string; name: string }[] = []) {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (!trimmed) return { name: "", stallionId: null as string | null, matched: false, alias: false };
  const alias = STALLION_ALIASES[foldName(trimmed)] ?? STALLION_ALIASES[compactName(trimmed)];
  const candidate = alias ?? trimmed;
  let best: { id: string; name: string; score: number } | null = null;
  let second = 0;
  for (const stallion of known) {
    const score = Math.max(nameSimilarity(candidate, stallion.name), nameSimilarity(trimmed, stallion.name));
    if (!best || score > best.score) {
      second = best?.score ?? 0;
      best = { id: stallion.id, name: stallion.name, score };
    } else if (score > second) second = score;
  }
  if (best && best.score >= 0.86 && best.score - second >= 0.04) {
    return { name: best.name, stallionId: best.id, matched: true, alias: !!alias && foldName(alias) !== foldName(trimmed) };
  }
  if (alias) return { name: alias, stallionId: null, matched: foldName(alias) !== foldName(trimmed), alias: true };
  return { name: titleCaseName(trimmed), stallionId: null, matched: false, alias: false };
}

export function classifyStatus(raw: string): ParsedImportRow["status"] {
  const text = foldName(raw);
  if (!text) return "unknown";
  if (/\bdied\b|\bdead\b|\bdeceased\b/.test(text)) return "died";
  if (/\babort/.test(text)) return "aborted";
  if (/\bopen\b/.test(text) && !/\bin foal\b|\bpregnant\b/.test(text)) return "open";
  if (/\bin foal\b|\bpregnant\b|\bbred\b/.test(text)) return "in_foal";
  return "unknown";
}

export function classifyMareType(raw: string, recipId: string): ParsedImportRow["mareType"] {
  const text = foldName(raw);
  if (text.includes("recip")) return "recip";
  if (text.includes("primary") || text.includes("donor") || text.includes("farm")) return "primary";
  if (recipId && !PLACEHOLDER_RECIP.has(foldName(recipId))) return "recip";
  return raw.trim() ? "" : "primary";
}

export function horseNameIssue(name: string, role: "dam" | "recip" | "carrying"): ParsedIssue | null {
  const trimmed = name.trim();
  if (!trimmed) return { code: "missing_horse_name", field: role, message: `This row has no ${role} name.` };
  const folded = foldName(trimmed);
  if (PLACEHOLDER_RECIP.has(folded) && role !== "dam") {
    return { code: "ambiguous_horse_name", field: role, message: `"${trimmed}" is not a usable mare name.`, raw: trimmed };
  }
  if (/\bno change needed\b/.test(folded) || /\bprearranged\b/.test(folded) || /\bweding\b/.test(folded)) {
    return { code: "ambiguous_horse_name", field: role, message: `"${trimmed}" looks ambiguous. Confirm the horse before import.`, raw: trimmed };
  }
  if (/[?]/.test(trimmed)) {
    return { code: "ambiguous_horse_name", field: role, message: `"${trimmed}" looks uncertain. Confirm the horse before import.`, raw: trimmed };
  }
  return null;
}

function cell(row: string[], headers: string[], mapping: ColumnMapping, field: ImportField) {
  const header = mapping[field];
  if (!header) return "";
  const index = headers.findIndex((item) => item === header);
  if (index < 0) return "";
  return String(row[index] ?? "").trim();
}

function blankish(value: string) {
  const text = value.trim();
  return !text || text === "-" || text === "—";
}

export function parseSheetTab(tab: SheetTab, mappingOverride?: ColumnMapping): SheetPreviewParse {
  const headerIndex = detectHeaderRow(tab.rows);
  if (headerIndex < 0) {
    return {
      tabs: [{ name: tab.name, rowCount: tab.rows.length }],
      sheetName: tab.name,
      headerRow: 0,
      headers: [],
      mapping: {},
      rows: [],
      skipped: [{ sheetRow: 0, reason: "No header row with Dam / Sire / Foaling Date was found." }],
    };
  }
  const headers = (tab.rows[headerIndex] ?? []).map((item) => String(item ?? "").trim());
  const mapping = { ...suggestMapping(headers), ...(mappingOverride ?? {}) };
  const rows: ParsedImportRow[] = [];
  const skipped: { sheetRow: number; reason: string }[] = [];
  for (let i = headerIndex + 1; i < tab.rows.length; i++) {
    const source = tab.rows[i] ?? [];
    const sheetRowGuess = Number(cell(source, headers, mapping, "sheetRow")) || i + 1;
    if (source.every((value) => !String(value ?? "").trim())) {
      skipped.push({ sheetRow: sheetRowGuess, reason: "Blank row." });
      continue;
    }
    const damName = cell(source, headers, mapping, "dam");
    const recipRaw = cell(source, headers, mapping, "recipId");
    const sireRaw = cell(source, headers, mapping, "sire");
    if (!damName && !sireRaw && blankish(recipRaw)) {
      skipped.push({ sheetRow: sheetRowGuess, reason: "Junk or summary row." });
      continue;
    }
    if (headerScore(source) >= 3) {
      skipped.push({ sheetRow: sheetRowGuess, reason: "Repeated header row." });
      continue;
    }
    const parsed = buildRow(source, headers, mapping, sheetRowGuess);
    if (parsed.skip) skipped.push({ sheetRow: parsed.sheetRow, reason: "Junk or blank row." });
    else rows.push(parsed);
  }
  return {
    tabs: [{ name: tab.name, rowCount: tab.rows.length }],
    sheetName: tab.name,
    headerRow: headerIndex + 1,
    headers,
    mapping,
    rows,
    skipped,
  };
}

function buildRow(source: string[], headers: string[], mapping: ColumnMapping, sheetRow: number): ParsedImportRow {
  const raw: Record<string, string> = {};
  headers.forEach((header, index) => {
    if (header) raw[header] = String(source[index] ?? "").trim();
  });
  const flag = cell(source, headers, mapping, "flag");
  const foalingDateRaw = cell(source, headers, mapping, "foalingDate");
  const damName = cell(source, headers, mapping, "dam").replace(/\s+/g, " ").trim();
  const sireNameRaw = cell(source, headers, mapping, "sire");
  const recipId = cell(source, headers, mapping, "recipId");
  const breedDateRaw = cell(source, headers, mapping, "breedDate");
  const statusRaw = cell(source, headers, mapping, "status");
  const sourceGroup = cell(source, headers, mapping, "sourceGroup");
  const location = cell(source, headers, mapping, "location");
  const vetChecks = cell(source, headers, mapping, "vetChecks");
  const comments = cell(source, headers, mapping, "comments");
  const mareTypeRaw = cell(source, headers, mapping, "mareType");
  const issues: ParsedIssue[] = [];
  const foalingDate = foalingDateRaw ? validIsoDay(foalingDateRaw) : null;
  const breedDate = breedDateRaw ? validIsoDay(breedDateRaw) : null;
  if (foalingDateRaw && !foalingDate) {
    issues.push({ code: "invalid_date", field: "foalingDate", message: `Foaling date "${foalingDateRaw}" is not a real calendar day.`, raw: foalingDateRaw });
  }
  if (breedDateRaw && !breedDate) {
    issues.push({ code: "invalid_date", field: "breedDate", message: `Breed date "${breedDateRaw}" is not a real calendar day.`, raw: breedDateRaw });
  }
  const status = classifyStatus(statusRaw);
  if (statusRaw && status === "unknown") {
    issues.push({ code: "unknown_status", field: "status", message: `Status "${statusRaw}" is not In foal, Open, Aborted, or Died.`, raw: statusRaw });
  }
  const mareType = classifyMareType(mareTypeRaw, recipId);
  const recipUsable = recipId && !PLACEHOLDER_RECIP.has(foldName(recipId));
  const carryingName = mareType === "recip" && recipUsable ? recipId.trim() : damName;
  const donorName = damName;
  const damIssue = horseNameIssue(damName, "dam");
  if (damIssue) issues.push(damIssue);
  if (mareType === "recip") {
    const recipIssue = horseNameIssue(recipUsable ? recipId : recipId || "Recipient", "recip");
    if (recipIssue) issues.push(recipIssue);
  }
  const stallion = normalizeStallionName(sireNameRaw);
  const notes = [
    flag && flag.toLowerCase() !== "good" ? `Sheet flag: ${flag}` : flag ? `Sheet flag: ${flag}` : "",
    sourceGroup && !blankish(sourceGroup) ? `Source / Group: ${sourceGroup}` : "",
    location && !blankish(location) ? `Location: ${location}` : "",
    vetChecks && !blankish(vetChecks) ? `Vet Checks: ${vetChecks}` : "",
    comments && !blankish(comments) ? comments : "",
    mareTypeRaw ? `Mare Type: ${mareTypeRaw}` : "",
    recipId && !blankish(recipId) ? `Recip / Mare ID: ${recipId}` : "",
    foalingDateRaw && !foalingDate ? `Raw foaling date: ${foalingDateRaw}` : "",
    breedDateRaw && !breedDate ? `Raw breed date: ${breedDateRaw}` : "",
  ].filter(Boolean).join("\n");
  const skip = !damName && !sireNameRaw;
  return {
    sheetRow,
    raw,
    flag,
    foalingDate,
    foalingDateRaw,
    damName,
    sireName: stallion.name,
    sireNameRaw,
    recipId,
    breedDate,
    breedDateRaw,
    status,
    statusRaw,
    sourceGroup,
    location,
    vetChecks,
    comments,
    mareType,
    mareTypeRaw,
    carryingName,
    donorName,
    notes,
    issues,
    skip,
  };
}

export function parseWorkbook(tabs: SheetTab[], sheetName?: string, mapping?: ColumnMapping): SheetPreviewParse {
  const chosen = (sheetName && tabs.find((tab) => tab.name === sheetName)) || tabs[0];
  if (!chosen) {
    return { tabs: [], sheetName: "", headerRow: 0, headers: [], mapping: {}, rows: [], skipped: [{ sheetRow: 0, reason: "The file has no sheets." }] };
  }
  const parsed = parseSheetTab(chosen, mapping);
  parsed.tabs = tabs.map((tab) => ({ name: tab.name, rowCount: tab.rows.length }));
  return parsed;
}

function headerString(value: unknown) {
  return typeof value === "string" ? value : "";
}

function bodyBuffer(value: unknown) {
  if (Array.isArray(value)) return Buffer.alloc(0);
  if (typeof value === "string") return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.alloc(0);
}

export function parseMultipart(body: unknown, contentType: unknown): { fields: Record<string, string>; file?: { filename: string; mime: string; body: Buffer } } {
  const type = headerString(contentType);
  const payload = bodyBuffer(body);
  const boundaryMatch = type.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = (boundaryMatch?.[1] || boundaryMatch?.[2] || "").trim();
  if (!boundary) throw new Error("multipart");
  const sep = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  let file: { filename: string; mime: string; body: Buffer } | undefined;
  let start = payload.indexOf(sep);
  while (start >= 0) {
    const next = payload.indexOf(sep, start + sep.length);
    if (next < 0) break;
    let part = payload.subarray(start + sep.length, next);
    if (part.subarray(0, 2).equals(Buffer.from("\r\n"))) part = part.subarray(2);
    if (part.subarray(part.length - 2).equals(Buffer.from("\r\n"))) part = part.subarray(0, part.length - 2);
    const split = part.indexOf(Buffer.from("\r\n\r\n"));
    if (split >= 0) {
      const header = part.subarray(0, split).toString("utf8");
      const content = part.subarray(split + 4);
      const name = header.match(/name="([^"]+)"/i)?.[1] ?? "";
      const filename = header.match(/filename="([^"]*)"/i)?.[1];
      const mime = header.match(/Content-Type:\s*([^\r\n]+)/i)?.[1]?.trim() ?? "application/octet-stream";
      if (filename != null && filename !== "") file = { filename, mime, body: Buffer.from(content) };
      else if (name) fields[name] = content.toString("utf8");
    }
    start = next;
  }
  return { fields, file };
}

function gridFromSheetXml(xml: string, shared: string[]): string[][] {
  const cells = new Map<string, string>();
  let maxRow = 0;
  let maxCol = 0;
  for (const cell of xml.match(/<c\b[^>]*(?:\/>|>[\s\S]*?<\/c>)/gi) ?? []) {
    const ref = cell.match(/\br="([A-Z]+)(\d+)"/i);
    if (!ref) continue;
    const col = colIndex(ref[1]!);
    const row = Number(ref[2]) - 1;
    const type = cell.match(/\bt="([^"]+)"/)?.[1] ?? "";
    let value = "";
    if (type === "s") value = shared[Number(cell.match(/<v>([^<]*)<\/v>/)?.[1] ?? "")] ?? "";
    else if (type === "inlineStr") value = decodeXml([...cell.matchAll(/<t[^>]*>([^<]*)<\/t>/gi)].map((item) => item[1] ?? "").join(""));
    else value = decodeXml(cell.match(/<v>([^<]*)<\/v>/)?.[1] ?? cell.match(/<t[^>]*>([^<]*)<\/t>/)?.[1] ?? "");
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

function colIndex(letters: string) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function sharedStringsXml(xml: Buffer | undefined): string[] {
  if (!xml) return [];
  const text = xml.toString("utf8");
  return [...text.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)].map((match) =>
    decodeXml([...match[1]!.matchAll(/<t[^>]*>([^<]*)<\/t>/gi)].map((item) => item[1] ?? "").join("")),
  );
}

function decodeXml(value: string) {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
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
    const dataStart = i + 30 + nameLen + extraLen;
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
