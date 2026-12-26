/**
 * Black type comes from the catalog's own fonts and strike lines, not from guessing at capital letters.
 * Helvetica-Bold / Helvetica-Black are bold. A source with no font names is emphasis "unknown".
 */
import { inflateRawSync, inflateSync } from "node:zlib";
import pdfParse from "pdf-parse";
import { yieldLoop } from "../yieldLoop";

export type GradeTag = "G1" | "G2" | "G3" | "L";
export type Emphasis = "winner" | "placed" | "none" | "unknown";

export type CatalogRun = {
  text: string;
  bold: boolean | null;
  /** True when this span's font is italic or oblique. */
  italic: boolean;
  caps: boolean;
  strike: boolean;
  updated: boolean;
  emphasis: Emphasis;
  grade?: GradeTag;
};

export type CatalogParagraph = {
  kind: "sire" | "damHeading" | "dam" | "produce" | "race" | "record" | "footer";
  indentLevel: number;
  updatedMarker: boolean;
  emphasis: Emphasis;
  runs: CatalogRun[];
};

type RawRun = { text: string; font: string | null; x: number; y: number; width: number; order: number; strike: boolean; red: boolean; updated: boolean };
type Cover = { x: number; y: number; w: number; h: number; at: number };
type Rule = { x: number; y: number; x2: number };

/** Line order as the PDF draws it, for tests that check a page was not merged across columns. */
export function catalogDrawnLines(body: Buffer): { x: number; y: number; text: string }[] {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return [];
  const decoded = decompressStreams(body);
  const content = decoded
    .filter((text) => text.includes("BT") && (text.includes("Tj") || text.includes("TJ")))
    .sort((a, b) => contentRank(b) - contentRank(a))[0];
  if (!content) return [];
  const raw = readRuns(content);
  const lines: { x: number; y: number; text: string }[] = [];
  for (const run of raw.runs) {
    const line = lines[lines.length - 1];
    const gap = line ? run.x - (line.x + line.text.length * 4) : 0;
    if (line && Math.abs(line.y - run.y) < 2 && gap < 55 && run.x + 8 >= line.x) line.text += run.text;
    else lines.push({ x: run.x, y: run.y, text: run.text });
  }
  return lines;
}

export function catalogParagraphsFromPdf(body: Buffer): { known: boolean; paragraphs: CatalogParagraph[] } | null {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return null;
  const decoded = decompressStreams(body);
  const fonts = fontMap(decoded);
  const known = Object.keys(fonts).length > 0;
  const content = decoded
    .filter((text) => text.includes("BT") && (text.includes("Tj") || text.includes("TJ")))
    .sort((a, b) => contentRank(b) - contentRank(a))[0];
  if (!content) return { known: false, paragraphs: [] };
  const raw = readRuns(content);
  if (raw.runs.length === 0) return { known: false, paragraphs: [] };
  markStrikes(raw.runs, raw.rules);
  const runs = raw.runs.map((run) => toRun(run, fonts, known));
  const paragraphs = groupParagraphs(runs, raw.runs);
  if (paragraphs.length === 0) return { known: false, paragraphs: [] };
  return { known, paragraphs };
}

function contentRank(text: string): number {
  const ops = text.match(/\b(?:Tj|TJ)\b/g)?.length ?? 0;
  return (/\bBy [A-Z]/.test(text) ? 1_000_000 : 0) + ops;
}

function toRun(run: RawRun, fonts: Record<string, Face>, known: boolean): CatalogRun {
  const face = run.font ? fonts[run.font] : undefined;
  const punctuation = /^[\s.,;:)]+$/.test(run.text);
  const bold = punctuation ? false : face ? fontBold(face) : null;
  const grade = gradeOf(run.text);
  const caps = isCaps(run.text);
  const emphasis = emphasisOf(bold, caps, grade);
  return {
    text: run.text,
    bold: known && bold !== null ? bold : null,
    italic: face ? fontItalic(face) : false,
    caps,
    strike: run.strike,
    updated: run.updated,
    emphasis: known && bold !== null ? emphasis : "unknown",
    ...(grade ? { grade } : {}),
  };
}

type Face = { name: string; forceBold: boolean; stemV: number };

function fontItalic(face: Face): boolean {
  return /italic|oblique/.test(face.name.toLowerCase());
}

function fontBold(face: Face): boolean | null {
  const name = face.name.toLowerCase();
  if (/bold|black|heavy|demi/.test(name) || face.forceBold) return true;
  if (/light/.test(name)) return false;
  if (face.stemV >= 130) return true;
  if (face.stemV > 0 && face.stemV < 90) return false;
  if (/helvetica|times|roman|narrow|regular|arial|courier/.test(name)) return false;
  return null;
}

function isCaps(text: string): boolean {
  const letters = text.replace(/[^A-Za-z]/g, "");
  return letters.length > 0 && letters === letters.toUpperCase();
}

function gradeOf(text: string): GradeTag | undefined {
  const match = text.trim().match(/^\[?(G[123]|L)\]?$/);
  return match ? (match[1] as GradeTag) : undefined;
}

function emphasisOf(bold: boolean | null, caps: boolean, grade?: GradeTag): Emphasis {
  if (grade) return "none";
  if (bold === null) return "unknown";
  if (bold && caps) return "winner";
  if (bold) return "placed";
  return "none";
}

function markStrikes(runs: RawRun[], rules: Rule[]) {
  for (const run of runs) {
    if (!/^\$[\d,]+$/.test(run.text.trim())) continue;
    const width = Math.max(12, run.text.length * 5.2);
    run.strike = rules.some((rule) => Math.abs(rule.y - run.y) <= 6 && rule.x < run.x + width && rule.x2 > run.x - 1);
  }
  let struckMoney = false;
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i]!;
    if (!/^\$[\d,]+$/.test(run.text.trim())) continue;
    if (run.strike) struckMoney = true;
    else if (struckMoney || run.red) {
      run.updated = true;
      struckMoney = false;
    }
  }
}

function groupParagraphs(runs: CatalogRun[], raw: RawRun[]): CatalogParagraph[] {
  const lines: { runs: CatalogRun[]; x: number; y: number; end: number }[] = [];
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    const at = raw[index]!;
    if (/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/i.test(run.text.trim())) continue;
    const damLabel = run.text.match(/^(1st|2nd|3rd|4th) dam\b/i);
    let piece = run;
    let place = at;
    if (damLabel && run.text.trim() !== damLabel[0]) {
      lines.push({ runs: [{ ...run, text: damLabel[0] }], x: at.x, y: at.y, end: at.x + 40 });
      const rest = run.text.slice(damLabel[0].length).replace(/^\s+/, "");
      if (!rest) continue;
      piece = { ...run, text: rest };
      place = { ...at, x: at.x + 48, text: rest };
    } else if (/^(1st|2nd|3rd|4th) dam$/i.test(run.text.trim())) {
      lines.push({ runs: [run], x: at.x, y: at.y, end: at.x + at.width });
      continue;
    }
    // Same baseline, in stream order. A correction is painted later with an absolute
    // position that can fall backward over the line, so x proximity is not the join test.
    const candidate = lines[lines.length - 1];
    const line = candidate && Math.abs(candidate.y - place.y) < 2 && place.x + 12 >= candidate.x && !/^(1st|2nd|3rd|4th) dam$/i.test(lineText(candidate.runs).trim()) ? candidate : undefined;
    if (line) {
      line.runs.push(piece);
      line.end = Math.max(line.end, place.x + place.width);
      line.x = Math.min(line.x, place.x);
    } else lines.push({ runs: [piece], x: place.x, y: place.y, end: place.x + place.width });
  }
  lines.sort((a, b) => b.y - a.y);
  const start = lines.findIndex((line) => /^By [A-Z]/.test(lineText(line.runs).trim()));
  if (start < 0) return [];
  const paragraphs: CatalogParagraph[] = [];
  let baseX = lines[start]?.x ?? 0;
  for (const line of lines.slice(start)) {
    const text = lineText(line.runs).trim();
    const previous = paragraphs[paragraphs.length - 1];
    const kind = classifyLine(text, previous);
    if (kind === "skip") continue;
    if (kind === null && previous) {
      let kept = line.runs.filter((run) => run.text !== "" && !/^\d{1,2}-\d{2}$/.test(run.text.trim()));
      const lastRun = previous.runs[previous.runs.length - 1];
      const next = kept[0]?.text ?? "";
      const hyphen = !!(lastRun && next && /[A-Za-z]-$/.test(lastRun.text) && /^[A-Za-z]/.test(next));
      if (hyphen && lastRun) {
        lastRun.text = lastRun.text.slice(0, -1) + next;
        lastRun.caps = isCaps(lastRun.text);
        lastRun.emphasis = emphasisOf(lastRun.bold, lastRun.caps, lastRun.grade);
        kept = kept.slice(1);
      } else if (previous.kind === "race" || previous.kind === "record") {
        const fresh = kept.map((run) => run.text).join("").trim();
        const nextClause = previous.kind === "record" ? /^(?:\d{4}\s|Not mated\b)/i.test(fresh) : /^(?:at\s+\d|Totals:)/i.test(fresh);
        if (nextClause && kept.length) {
          paragraphs.push({
            kind: previous.kind,
            indentLevel: 0,
            updatedMarker: kept.some((run) => run.strike || run.updated),
            emphasis: "none",
            runs: kept,
          });
          continue;
        }
      }
      if (lastRun && next && !/[\s\-/[]$/.test(lastRun.text) && !/^[\s,.;:)\]]/.test(next)) {
        previous.runs.push({ text: " ", bold: lastRun.bold, italic: lastRun.italic, caps: false, strike: false, updated: false, emphasis: "none" });
      }
      previous.runs.push(...kept);
      previous.updatedMarker = previous.updatedMarker || kept.some((run) => run.strike || run.updated);
      continue;
    }
    if (!kind) continue;
    if (kind === "damHeading") baseX = line.x;
    const indentLevel = kind === "produce" ? indentFrom(line.x, baseX) : 0;
    paragraphs.push({
      kind,
      indentLevel,
      updatedMarker: line.runs.some((run) => run.strike || run.updated),
      emphasis: kind === "footer" ? "none" : paragraphEmphasis(line.runs, text),
      runs: line.runs.filter((run) => run.text !== "" && !/^\d{1,2}-\d{2}$/.test(run.text.trim())),
    });
  }
  return paragraphs.filter((paragraph) => paragraph.runs.length > 0);
}

/** A new offspring line: a name, an optional SI number, an optional parenthetical, then the record. */
function isProduceStart(text: string): boolean {
  const head = text.slice(0, 110);
  if (/,\s+by\s+/.test(head) && !/\)\.\s/.test(head)) return false;
  if (!/^(?:[A-Z][\w'’]*(?:\s+[A-Z][\w'’]*){0,8})(?:\s+SI\s+\d+)?/.test(text)) return false;
  return /(?:\)\s*)?\.\s+(?:Winner|Unraced|Unplaced|Placed|Stakes|Black type|\d+\s+wins)\b/.test(head);
}

function classifyLine(text: string, previous: CatalogParagraph | undefined): CatalogParagraph["kind"] | "skip" | null {
  if (!text || /^\{+$/.test(text) || /^[\u0000-\u001f]+$/.test(text)) return "skip";
  if (/^\d{1,2}-\d{2}$/.test(text) || /^Hip No/.test(text) || /^Barn\b/.test(text) || /^Consigned by/.test(text) || /^\d{1,5}$/.test(text)) return "skip";
  if (/^By [A-Z]/.test(text)) return "sire";
  if (/^(1st|2nd|3rd|4th) dam$/i.test(text)) return "damHeading";
  if (/^Race Record:/i.test(text)) return "race";
  if (/^Produce Record:/i.test(text)) return "record";
  if (/^Breeders['’'\u0092] Cup nominated|^KTDF\b|^Engagements:|^Accredited |^Foaled in |^Registered |^Conceived |^Embryo transfer\b/i.test(text)) return "footer";
  if (/^QData\b/.test(text)) return "skip";
  if (isProduceStart(text)) return "produce";
  if (/^[A-Z][A-Za-z0-9'’ .-]{1,60}(?:\s+\([A-Z]{2,5}\))?,\s+by\s+/.test(text)) return "damHeading";
  if (previous && /[-–—\u0096]$/.test(lineText(previous.runs).trim())) return null;
  if (previous && /[A-Z]{3,}$/.test(lineText(previous.runs).trim()) && /^[A-Z]{2,}(?:\s|\[|$)/.test(text)) return null;
  if (previous?.kind === "damHeading" && !/^(1st|2nd|3rd|4th) dam$/i.test(lineText(previous.runs).trim())) {
    const prev = lineText(previous.runs).trim();
    if (!/,\s+by\s+[^.]+\.\s+\S/.test(prev)) return "dam";
  }
  if (!previous) return "sire";
  return null;
}

function indentFrom(x: number, baseX: number): number {
  const delta = x - baseX;
  if (delta > 22) return 2;
  if (delta > 8) return 1;
  return 0;
}

function paragraphEmphasis(runs: CatalogRun[], text: string): Emphasis {
  if (/^(1st|2nd|3rd|4th) dam$/i.test(text.trim())) return "none";
  const named = runs.find((run) => /[A-Za-z]{3,}/.test(run.text) && !run.grade);
  return named?.emphasis ?? "unknown";
}

function lineText(runs: CatalogRun[]): string {
  return runs.map((run) => run.text).join("");
}

function readRuns(content: string): { runs: RawRun[]; rules: Rule[]; covers: Cover[] } {
  const tokens = tokenize(content);
  const runs: RawRun[] = [];
  const rules: Rule[] = [];
  const covers: Cover[] = [];
  let clock = 0;
  let pendingRect: { x: number; y: number; w: number; h: number } | null = null;
  let font: string | null = null;
  let tm = [1, 0, 0, 1, 0, 0];
  let leading = 0;
  let fill = [0, 0, 0];
  const stack: { font: string | null; tm: number[]; leading: number; fill: number[] }[] = [];
  let path: { x: number; y: number } | null = null;
  const ctm = [1, 0, 0, 1, 0, 0];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "name" && tokens[i + 1]?.kind === "num" && tokens[i + 2]?.value === "Tf") {
      font = token.value.slice(1);
      i += 2;
      continue;
    }
    if (token.value === "Tm" && i >= 6) {
      const n = nums(tokens, i, 6);
      if (n) tm = n;
      continue;
    }
    if ((token.value === "Td" || token.value === "TD") && i >= 2) {
      const tx = number(tokens[i - 2]);
      const ty = number(tokens[i - 1]);
      if (tx != null && ty != null) {
        tm = [tm[0]!, tm[1]!, tm[2]!, tm[3]!, tm[4]! + tx * tm[0]! + ty * tm[2]!, tm[5]! + tx * tm[1]! + ty * tm[3]!];
        if (token.value === "TD") leading = -ty;
      }
      continue;
    }
    if (token.value === "TL" && tokens[i - 1]?.kind === "num") {
      const n = number(tokens[i - 1]);
      if (n != null) leading = n;
      continue;
    }
    if (token.value === "T*") {
      tm = [tm[0]!, tm[1]!, tm[2]!, tm[3]!, tm[4]! + -leading * tm[2]!, tm[5]! + -leading * tm[3]!];
      continue;
    }
    // Quote shows the preceding string on the next line (T* then Tj).
    if (token.value === "'" && tokens[i - 1]?.kind === "str") {
      tm = [tm[0]!, tm[1]!, tm[2]!, tm[3]!, tm[4]! + -leading * tm[2]!, tm[5]! + -leading * tm[3]!];
      clock = emit(runs, decodePdfString(tokens[i - 1]!.value), font, tm, fill, clock);
      continue;
    }
    if (token.value === "Tj" && tokens[i - 1]?.kind === "str") {
      clock = emit(runs, decodePdfString(tokens[i - 1]!.value), font, tm, fill, clock);
      continue;
    }
    if (token.value === "re" && i >= 4) {
      const x = number(tokens[i - 4]);
      const y = number(tokens[i - 3]);
      const w = number(tokens[i - 2]);
      const h = number(tokens[i - 1]);
      if (x != null && y != null && w != null && h != null) pendingRect = { x, y, w, h };
      continue;
    }
    // A narrow fill painted after the words is the correction bar. The words under it are the old line.
    if ((token.value === "f" || token.value === "f*") && pendingRect && pendingRect.w > 0 && pendingRect.w < 80) {
      covers.push({ ...pendingRect, at: clock });
      pendingRect = null;
      continue;
    }
    if (token.value === "TJ" && tokens[i - 1]?.value === "]") {
      const parts: string[] = [];
      for (let j = i - 2; j >= 0; j--) {
        const part = tokens[j]!;
        // A bracket inside a string is text. Only the array's own "[" ends the operand.
        if (part.kind === "op" && part.value === "[") break;
        if (part.kind === "str") parts.push(decodePdfString(part.value));
      }
      clock = emit(runs, parts.reverse().join(""), font, tm, fill, clock);
      continue;
    }
    if (token.value === "rg" && i >= 3) {
      const n = nums(tokens, i, 3);
      if (n) fill = n;
      continue;
    }
    if (token.value === "q") stack.push({ font, tm: [...tm], leading, fill: [...fill] });
    if (token.value === "Q" && stack.length) {
      const saved = stack.pop()!;
      font = saved.font;
      tm = saved.tm;
      leading = saved.leading;
      fill = saved.fill;
    }
    if (token.value === "cm" && i >= 6) {
      const n = nums(tokens, i, 6);
      if (n) {
        ctm[0] = n[0]!;
        ctm[1] = n[1]!;
        ctm[2] = n[2]!;
        ctm[3] = n[3]!;
        ctm[4] = n[4]!;
        ctm[5] = n[5]!;
      }
      continue;
    }
    if (token.value === "m" && i >= 2) {
      const x = number(tokens[i - 2]);
      const y = number(tokens[i - 1]);
      if (x != null && y != null) path = { x: ctm[4]! + x, y: ctm[5]! + y };
      continue;
    }
    if (token.value === "l" && path && i >= 2) {
      const x = number(tokens[i - 2]);
      const y = number(tokens[i - 1]);
      if (x != null && y != null && Math.abs(y) < 0.5) rules.push({ x: path.x, y: path.y, x2: ctm[4]! + x });
      path = null;
      continue;
    }
  }
  return { runs, rules, covers };
}

function dropCovered(runs: RawRun[], covers: Cover[]): RawRun[] {
  return runs.filter((run) => {
    const center = run.x + run.width / 2;
    return !covers.some((cover) => {
      if (cover.at <= run.order || cover.w <= 0) return false;
      const top = Math.max(cover.y, cover.y + cover.h);
      const bottom = Math.min(cover.y, cover.y + cover.h);
      return center >= cover.x && center <= cover.x + cover.w && run.y >= bottom - 1 && run.y <= top + 1;
    });
  });
}

function emit(runs: RawRun[], text: string, font: string | null, tm: number[], fill: number[], clock: number): number {
  if (!text) return clock;
  const red = fill[0]! > 0.8 && fill[1]! < 0.2 && fill[2]! < 0.2;
  const pieces = splitGrade(text);
  let x = tm[4]!;
  const scale = Math.abs(tm[0] || 1);
  for (const piece of pieces) {
    for (const part of splitLeadingName(piece)) {
      const width = Math.max(scale * 0.4, part.length * scale * 0.48);
      runs.push({ text: part, font, x, y: tm[5]!, width, order: clock, strike: false, red, updated: false });
      clock += 1;
      x += width;
    }
  }
  // Tj does not move the text matrix. A following Td is relative to the Tm that
  // was set, and a following Tj on this baseline is joined in stream order.
  return clock;
}

function splitLeadingName(text: string): string[] {
  const match = text.match(/^([A-Z][A-Z .']{2,40}?),\s+by\s+/);
  if (!match) return [text];
  return [match[1]!, text.slice(match[1]!.length)];
}

function splitGrade(text: string): string[] {
  const opened = text.replace(/\[RG([123])\]/g, "[R] [G$1]");
  const parts = opened.split(/(\[G[123]\]|\[L\]|\[R\])/g).filter((part) => part !== "");
  return parts.length ? parts : [text];
}

function nums(tokens: { kind: string; value: string }[], op: number, count: number): number[] | null {
  const out: number[] = [];
  for (let i = op - count; i < op; i++) {
    const n = number(tokens[i]);
    if (n == null) return null;
    out.push(n);
  }
  return out;
}

function number(token: { kind: string; value: string } | undefined): number | null {
  if (!token || token.kind !== "num") return null;
  const n = Number(token.value);
  return Number.isFinite(n) ? n : null;
}

function tokenize(source: string): { kind: "name" | "str" | "num" | "op"; value: string }[] {
  const tokens: { kind: "name" | "str" | "num" | "op"; value: string }[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "(") {
      let j = i + 1;
      let value = "";
      while (j < source.length) {
        if (source[j] === "\\") {
          value += source[j]! + (source[j + 1] ?? "");
          j += 2;
          continue;
        }
        if (source[j] === ")") break;
        value += source[j];
        j++;
      }
      tokens.push({ kind: "str", value });
      i = j + 1;
      continue;
    }
    if (ch === "/") {
      let j = i + 1;
      while (j < source.length && /[A-Za-z0-9]/.test(source[j]!)) j++;
      tokens.push({ kind: "name", value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9.+\-]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[0-9.]/.test(source[j]!)) j++;
      tokens.push({ kind: "num", value: source.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z*]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[A-Za-z*]/.test(source[j]!)) j++;
      tokens.push({ kind: "op", value: source.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: "op", value: ch });
    i++;
  }
  return tokens;
}

function decodePdfString(value: string): string {
  return value
    .replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)))
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\n/g, "\n");
}

function decompressStreams(body: Buffer): string[] {
  const data = body.toString("latin1");
  const out: string[] = [data];
  const bytes = body;
  let i = 0;
  while (i < bytes.length) {
    const j = bytes.indexOf("stream", i);
    if (j < 0) break;
    const start = bytes.indexOf(0x0a, j) + 1;
    const end = bytes.indexOf("endstream", start);
    if (start <= 0 || end < 0) break;
    const chunk = bytes.subarray(start, end);
    i = end + 9;
    for (const inflate of [inflateSync, inflateRawSync]) {
      try {
        out.push(inflate(chunk).toString("latin1"));
        break;
      } catch {
        /* not this wrapper */
      }
    }
  }
  return out;
}

function fontMap(streams: string[]): Record<string, Face> {
  const objects: Record<string, string> = {};
  for (const text of streams) {
    readObjectStream(text, objects);
    if (!text.includes("/BaseFont") && !text.includes("/FontDescriptor") && !text.includes("/Font")) continue;
    for (const match of text.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)\bendobj\b/g)) objects[match[1]!] = match[2] ?? "";
  }
  const faces: Record<string, Face> = {};
  for (const [id, body] of Object.entries(objects)) {
    const base = body.match(/\/BaseFont\s*\/([^\s/>]+)/);
    if (!base) continue;
    const descId = body.match(/\/FontDescriptor\s+(\d+)\s+0\s+R/)?.[1];
    const desc = descId ? (objects[descId] ?? body) : body;
    const flags = Number(desc.match(/\/Flags\s+(\d+)/)?.[1] ?? 0);
    const stemV = Number(desc.match(/\/StemV\s+(\d+)/)?.[1] ?? 0);
    faces[id] = { name: cleanFont(base[1]!), forceBold: (flags & 262144) !== 0, stemV };
  }
  const map: Record<string, Face> = {};
  for (const text of streams) {
    for (const block of text.matchAll(/\/Font\s*<<([\s\S]*?)>>/g)) {
      for (const ref of block[1]!.matchAll(/\/([A-Za-z][A-Za-z0-9_]*)\s+(\d+)\s+0\s+R/g)) {
        const direct = faces[ref[2]!];
        if (direct) {
          map[ref[1]!] = direct;
          continue;
        }
        const child = objects[ref[2]!]?.match(/\/DescendantFonts\s*\[\s*(\d+)\s+0\s+R/)?.[1];
        if (child && faces[child]) map[ref[1]!] = faces[child]!;
      }
    }
  }
  return map;
}

function readObjectStream(text: string, objects: Record<string, string>) {
  const header = text.split("<<", 1)[0] ?? "";
  const nums = header.trim().split(/\s+/).filter(Boolean);
  if (nums.length < 4 || nums.length % 2 || nums.some((part) => !/^\d+$/.test(part))) return;
  const data = text.slice(header.length);
  for (let i = 0; i < nums.length; i += 2) {
    const id = nums[i]!;
    const offset = Number(nums[i + 1]);
    if (!Number.isFinite(offset) || offset < 0 || offset >= data.length) continue;
    const slice = data.slice(offset, offset + 1800);
    if (slice.includes("/BaseFont") || slice.includes("/FontDescriptor") || slice.includes("/Flags")) objects[id] = slice;
  }
}

function cleanFont(name: string): string {
  return name.replace(/^[A-Z]{6}\+/, "");
}

type ParagraphSource = {
  sireParagraph?: string;
  dams?: { generation: 1 | 2 | 3; name: string; intro: string; entries: { name: string; sexSire: string }[] }[];
  flags?: string[];
};

/** A catalog we can read as words but not as fonts. Bold stays unset. */
export function unknownCatalogParagraphs(page: ParagraphSource): CatalogParagraph[] {
  const paragraphs: CatalogParagraph[] = [];
  if (page.sireParagraph) paragraphs.push(unknownParagraph("sire", page.sireParagraph));
  for (const dam of page.dams ?? []) {
    const label = dam.generation === 1 ? "1st dam" : dam.generation === 2 ? "2nd dam" : "3rd dam";
    paragraphs.push(unknownParagraph("damHeading", label));
    if (dam.name) paragraphs.push(unknownParagraph("damHeading", dam.name));
    if (dam.intro) paragraphs.push(unknownParagraph("dam", dam.intro));
    for (const entry of dam.entries) paragraphs.push(unknownParagraph("produce", [entry.name, entry.sexSire].filter(Boolean).join(" ")));
  }
  for (const flag of page.flags ?? []) paragraphs.push(unknownParagraph("footer", flag));
  return paragraphs;
}

function unknownParagraph(kind: CatalogParagraph["kind"], text: string): CatalogParagraph {
  return {
    kind,
    indentLevel: 0,
    updatedMarker: false,
    emphasis: "unknown",
    runs: [{ text, bold: null, italic: false, caps: isCaps(text), strike: false, updated: false, emphasis: "unknown" }],
  };
}

type Paintable = {
  paragraphs?: CatalogParagraph[];
  dams?: { entries: { name: string; blackType: boolean }[] }[];
};

/** Replace unknown paragraphs when the PDF names its fonts. Leave the page unknown when it does not. */
export function withPdfEmphasis(page: Paintable, body: Buffer): void {
  const parsed = catalogParagraphsFromPdf(body);
  if (!parsed?.known || parsed.paragraphs.length === 0) return;
  page.paragraphs = parsed.paragraphs;
  paintBlackType(page);
}

export function useKnownParagraphs(page: Paintable, paragraphs: CatalogParagraph[] | undefined): void {
  if (!paragraphs?.some((paragraph) => paragraph.emphasis !== "unknown")) return;
  page.paragraphs = paragraphs;
  paintBlackType(page);
}

export function catalogFamilyNames(paragraphs: CatalogParagraph[] | undefined): string[] {
  const names: string[] = [];
  for (const paragraph of paragraphs ?? []) {
    if (paragraph.emphasis !== "winner" && paragraph.emphasis !== "placed") continue;
    if (paragraph.kind !== "produce" && paragraph.kind !== "damHeading") continue;
    const run = paragraph.runs.find((item) => (item.emphasis === "winner" || item.emphasis === "placed") && !item.grade);
    const name = nameOf(run?.text ?? "");
    if (name.length < 3 || /^(1st|2nd|3rd|4th) dam$/i.test(name)) continue;
    names.push(name);
  }
  return [...new Set(names)];
}

function paintBlackType(page: Paintable) {
  for (const dam of page.dams ?? []) {
    for (const entry of dam.entries) {
      const match = (page.paragraphs ?? []).find(
        (paragraph) => paragraph.kind === "produce" && paragraph.runs.some((run) => nameOf(run.text) === entry.name),
      );
      entry.blackType = !!match && (match.emphasis === "winner" || match.emphasis === "placed");
    }
  }
}

function nameOf(text: string): string {
  return text.replace(/\s*\(.*$/, "").replace(/[,.].*$/, "").trim();
}

export type ClientRun = {
  text: string;
  bold: boolean;
  italic: boolean;
  caps: boolean;
  strike: boolean;
  updated: boolean;
  grade?: GradeTag;
  emphasis: Emphasis;
};

export type ClientBlock = { indentLevel: number; updatedMarker: boolean; runs: ClientRun[] };

/** The blocks Stayblz's catalog sheet reads: a sire block, then each dam's paragraphs. */
export function catalogSheet(paragraphs: CatalogParagraph[] | undefined): { sireParagraph: ClientBlock; dams: { label: string; paragraphs: ClientBlock[] }[] } | null {
  if (!paragraphs?.length) return null;
  const sireRuns = paragraphs.filter((paragraph) => paragraph.kind === "sire").flatMap((paragraph) => paragraph.runs.map(clientRun));
  const dams: { label: string; paragraphs: ClientBlock[] }[] = [];
  let current: { label: string; paragraphs: ClientBlock[] } | null = null;
  for (const paragraph of paragraphs) {
    const text = paragraph.runs.map((run) => run.text).join("").trim();
    const label = text.match(/^(1st|2nd|3rd|4th) dam$/i);
    if (label && paragraph.kind === "damHeading") {
      current = { label: label[0], paragraphs: [] };
      dams.push(current);
      continue;
    }
    if (!current || paragraph.kind === "sire" || paragraph.kind === "footer" || paragraph.kind === "race" || paragraph.kind === "record") continue;
    current.paragraphs.push({
      indentLevel: paragraph.indentLevel,
      updatedMarker: paragraph.updatedMarker,
      runs: paragraph.runs.map(clientRun),
    });
  }
  if (!sireRuns.length && !dams.length) return null;
  return { sireParagraph: { indentLevel: 0, updatedMarker: false, runs: sireRuns }, dams };
}

function decodePdfName(name: string): string {
  return name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/^[A-Z]{6}\+/, "");
}

function faceIsBold(name: string): boolean {
  return /bold|black|heavy|demi/i.test(decodePdfName(name));
}

/** Object streams and ordinary objects, so a BaseFont can be read back by its id. */
function pdfObjects(body: Buffer): { objects: Record<number, string>; streams: string[] } {
  const objects: Record<number, string> = {};
  const streams: string[] = [body.toString("latin1")];
  let cursor = 0;
  while (cursor < body.length) {
    const at = body.indexOf("stream", cursor);
    if (at < 0) break;
    const dict = body.subarray(Math.max(0, at - 240), at).toString("latin1");
    const start = body.indexOf(0x0a, at) + 1;
    const end = body.indexOf("endstream", start);
    if (start <= 0 || end < 0) break;
    cursor = end + 9;
    let text = "";
    for (const inflate of [inflateSync, inflateRawSync]) {
      try {
        text = inflate(body.subarray(start, end)).toString("latin1");
        break;
      } catch {
        /* this stream is not deflated */
      }
    }
    if (!text) continue;
    streams.push(text);
    if (!dict.includes("/ObjStm")) continue;
    const count = Number(dict.match(/\/N\s+(\d+)/)?.[1] ?? 0);
    const first = Number(dict.match(/\/First\s+(\d+)/)?.[1] ?? 0);
    if (!count || !first) continue;
    const nums = text.slice(0, first).trim().split(/\s+/).map(Number);
    const pairs: { id: number; at: number }[] = [];
    for (let i = 0; i < count * 2; i += 2) pairs.push({ id: nums[i] ?? 0, at: first + (nums[i + 1] ?? 0) });
    pairs.sort((a, b) => a.at - b.at);
    for (let i = 0; i < pairs.length; i++) {
      const next = pairs[i + 1]?.at ?? text.length;
      if (pairs[i]!.id) objects[pairs[i]!.id] = text.slice(pairs[i]!.at, next);
    }
  }
  for (const text of streams) {
    for (const match of text.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)\bendobj\b/g)) {
      const id = Number(match[1]);
      if (id && !objects[id]) objects[id] = match[2] ?? "";
    }
  }
  return { objects, streams };
}

function fontWeightByResource(body: Buffer): Map<string, boolean> | null {
  const { objects } = pdfObjects(body);
  const dict = Object.values(objects).find((value) => /\/F\d+\s+\d+\s+0\s+R/.test(value));
  if (!dict) return null;
  const weight = new Map<string, boolean>();
  for (const match of dict.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
    const base = objects[Number(match[2])]?.match(/\/BaseFont\s*\/([^\s/>]+)/)?.[1];
    if (base) weight.set(match[1]!, faceIsBold(base));
  }
  return weight.size ? weight : null;
}

/**
 * One text item and whether its font is a bold, black, or heavy face.
 * pdf.js names the face `g_d0_f1`. That id is paired with the page's `/F0` resource in the order each is first used.
 */
export async function catalogFontSpans(body: Buffer): Promise<{ text: string; bold: boolean }[] | null> {
  if (body.length < 5 || body.subarray(0, 4).toString("latin1") !== "%PDF") return null;
  // A multi-megabyte catalog parsed on this thread spikes RAM on the 903 MB API box.
  if (body.length > 1_500_000 && process.env.NODE_ENV !== "test") return null;
  const parsedPdf = pdfObjects(body);
  const weight = fontWeightByResource(body);
  const content = parsedPdf.streams.find((value) => value.includes("BT") && value.includes("Tf"));
  const resourceOrder: string[] = [];
  if (content && weight) {
    for (const match of content.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf/g)) {
      if (!resourceOrder.includes(match[1]!)) resourceOrder.push(match[1]!);
    }
  }
  try {
    const seen: string[] = [];
    const items: { text: string; font: string }[] = [];
    const parse = pdfParse as (data: Uint8Array, options: { pagerender: (page: { getTextContent: (options: object) => Promise<{ items: { str?: string; fontName?: string }[] }> }) => Promise<string> }) => Promise<unknown>;
    // As in pdfText.ts: pdf-parse ignores a Buffer's place in Node's pool, so it gets a copy that starts at byte 0.
    await parse(new Uint8Array(body), {
      pagerender(page) {
        return page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then(async (text) => {
          for (const item of text.items) {
            const value = item.str ?? "";
            if (!value) continue;
            const font = item.fontName ?? "";
            if (font && !seen.includes(font)) seen.push(font);
            items.push({ text: value, font });
          }
          await yieldLoop();
          return "";
        });
      },
    });
    if (weight && resourceOrder.length && resourceOrder.length === seen.length && [...weight.values()].some(Boolean)) {
      const boldOf = new Map(seen.map((font, index) => [font, weight.get(resourceOrder[index]!) === true]));
      return items.map((item) => ({ text: item.text, bold: boldOf.get(item.font) === true }));
    }
  } catch {
    /* the text layer can still come from the catalog parser below */
  }
  const parsed = catalogParagraphsFromPdf(body);
  if (!parsed?.known) return null;
  const runs = parsed.paragraphs.flatMap((paragraph) => paragraph.runs.filter((run) => run.text).map((run) => ({ text: run.text, bold: run.bold === true })));
  return runs.some((run) => run.bold) ? runs : null;
}

function clientRun(run: CatalogRun): ClientRun {
  return {
    text: run.text,
    bold: run.bold === true,
    italic: run.italic === true,
    caps: run.caps,
    strike: run.strike,
    updated: run.updated,
    emphasis: run.emphasis,
    ...(run.grade ? { grade: run.grade } : {}),
  };
}
