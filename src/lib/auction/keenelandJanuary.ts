/**
 * Keeneland January Horses of All Ages Sale, 11–12 January 2027.
 * The public catalog indexes are PDFs on secure.keeneland.com. The sale JSON for this
 * catalog is empty, so hips are read from those indexes and from a hip page when the
 * index does not list that hip. Nothing here invents a horse.
 */
import { auctionNameKey } from "./facts";

export const KEENELAND_JANUARY = {
  houseSlug: "keeneland",
  saleCode: "jan-hoa",
  year: 2027,
  name: "January Horses of All Ages Sale",
  saleId: "K427",
  barnIndex: "https://secure.keeneland.com/sales/K427/indexes/202704-barn-1.pdf",
  consignorIndex: "https://secure.keeneland.com/sales/K427/indexes/202704-consignor-1.pdf",
  damsireIndex: "https://secure.keeneland.com/sales/K427/indexes/202704-sire-1.pdf",
  coveringIndex: "https://secure.keeneland.com/sales/K427/indexes/202704-covering-1.pdf",
  hipPdf: (hip: string) => `https://secure.keeneland.com/sales/K427/pdfs/${hip}.pdf`,
};

export type KeenelandHip = {
  hip: string;
  horseName: string;
  sex: string;
  color: string;
  foalingYear: number | null;
  sire: string;
  dam: string;
  damsire: string;
  consignor: string;
  barn: string;
  session: string;
  inFoalTo: string;
  catalogStatus: string;
  catalogUrl: string;
};

const SEX: Record<string, string> = { c: "colt", f: "filly", m: "mare", g: "gelding", h: "horse", r: "ridgling" };

export function saleNameKey(name: string) {
  return name.toLowerCase().replace(/^in[\s-]+person\s+/, "").replace(/[^a-z0-9]+/g, " ").trim();
}

export function isJanuarySale(name: string, year: number, start?: string | null) {
  if (year !== 2027) return false;
  if (start && start !== "2027-01-11") return false;
  return saleNameKey(name) === saleNameKey(KEENELAND_JANUARY.name);
}

export function januarySession(hip: string) {
  const number = Number(hip);
  if (number >= 1 && number <= 525) return "Session 1";
  if (number >= 551 && number <= 1080) return "Session 2";
  return "";
}

function collapseSpaced(text: string) {
  let joined = text.replace(/\b(?:[A-Za-z]\s+){2,}[A-Za-z]\b/g, (part) => part.replace(/\s+/g, ""));
  joined = joined.replace(/\b([A-Za-z]{1,2})\s+([a-z])\b/g, "$1$2");
  return joined.replace(/\b([A-Z][a-z]?)\s+([a-z]{2,})\b/g, "$1$2");
}

function tidy(value: string) {
  return collapseSpaced(value).replace(/\s+/g, " ").replace(/\s+,/g, ",").trim();
}

function indexName(value: string) {
  return tidy(value).replace(/^[A-Za-z]\.\s*/, "").trim();
}

function sexOf(code: string) {
  return SEX[code.toLowerCase()] ?? "";
}

function colorOf(raw: string) {
  const text = raw.toLowerCase();
  if (text.includes("gr")) return "grey";
  if (text.includes("ch")) return "chestnut";
  if (text.includes("blk")) return "black";
  if (text.includes("br")) return "dark bay or brown";
  if (text.includes("b")) return "bay";
  return "";
}

function blankHip(hip: string): KeenelandHip {
  return {
    hip,
    horseName: "",
    sex: "",
    color: "",
    foalingYear: null,
    sire: "",
    dam: "",
    damsire: "",
    consignor: "",
    barn: "",
    session: januarySession(hip),
    inFoalTo: "",
    catalogStatus: "",
    catalogUrl: KEENELAND_JANUARY.hipPdf(hip),
  };
}

/** Barn order list: barn, session, consignor, hip, sex, and sire. */
export function parseBarnIndex(text: string) {
  const rows = new Map<string, { sex: string; sire: string; consignor: string; barn: string; session: string }>();
  for (const raw of text.split(/\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    const match = line.match(/^(.*?)\s+JAN\s+(\d+)\s+(.*?)\s+(\d{1,4})\s+([CFMGH])\s*(.+)$/i);
    if (!match) continue;
    const hip = String(Number(match[4]));
    rows.set(hip, {
      barn: tidy(match[1]!).slice(0, 40),
      session: match[2] === "12" ? "Session 2" : "Session 1",
      consignor: tidy(match[3]!).slice(0, 160),
      sex: sexOf(match[5]!),
      sire: tidy(match[6]!).slice(0, 80),
    });
  }
  return rows;
}

function splitSireDam(rest: string, knownSire: string) {
  const text = tidy(rest);
  const sire = tidy(knownSire);
  if (sire && text.toLowerCase().startsWith(sire.toLowerCase())) {
    return { sire, dam: tidy(text.slice(sire.length)) };
  }
  return { sire: "", dam: "" };
}

/** Index to consignors: hip, color, sex, name, year, sire, and dam. */
export function parseConsignorIndex(text: string, barn = parseBarnIndex("")): KeenelandHip[] {
  const lines = text.split(/\n/).map((line) => tidy(line));
  const hips: KeenelandHip[] = [];
  const seen = new Set<string>();
  let consignor = "";
  let catalogStatus = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const named = line.match(/Consigned by\s+(.+)$/i);
    if (named) consignor = tidy(named[1]!.replace(/\s+-\s*$/, "").replace(/-$/, ""));
    if (/^(Yearlings?|Broodmares?|Broodmare prospects?|Racing or broodmare prospects?|Horses of racing age|Stallion prospects?)$/i.test(line)) {
      catalogStatus = line.toLowerCase();
    }
    const start = line.match(/^(\d{1,4})\s*((?:dk\.\s*)?(?:b|ch|gr\/ro|gr|ro|blk)\.(?:\/br\.)?)\s*([cfmgh])\.(.*)$/i);
    if (!start) continue;
    const hip = String(Number(start[1]));
    if (seen.has(hip)) continue;
    const block = [start[4] ?? ""];
    for (let next = index + 1; next < lines.length && block.join(" ").length < 240; next += 1) {
      const follow = lines[next] ?? "";
      if (!follow) continue;
      if (/^\d{1,4}\s*(?:dk\.\s*)?(?:b|ch|gr\/ro|gr|ro|blk)\./i.test(follow) || /^Barn/i.test(follow) || /Consigned by/i.test(follow)) break;
      if (/^(Yearlings?|Broodmares?|Broodmare prospects?|Racing or broodmare prospects?|Horses of racing age|Stallion prospects?)$/i.test(follow)) break;
      if (/^Index to /i.test(follow) || /^Hip\b/i.test(follow) || /^No\./i.test(follow)) break;
      block.push(follow);
    }
    const joined = tidy(block.join(" "));
    const namedHorse = joined.match(/^(.*?),\s*(19\d{2}|20\d{2})\s*(.*)$/);
    const horseName = namedHorse ? tidy(namedHorse[1]!) : "";
    const foalingYear = namedHorse ? Number(namedHorse[2]) : null;
    const rest = namedHorse ? tidy(namedHorse[3]!) : joined;
    const extra = barn.get(hip);
    const split = splitSireDam(rest, extra?.sire ?? "");
    const row = blankHip(hip);
    row.horseName = /^unnamed$/i.test(horseName) ? "" : horseName.slice(0, 80);
    row.foalingYear = foalingYear;
    row.sex = sexOf(start[3]!) || extra?.sex || "";
    row.color = colorOf(start[2]!);
    row.sire = (split.sire || extra?.sire || "").slice(0, 80);
    row.dam = split.dam.slice(0, 80);
    row.consignor = (consignor || extra?.consignor || "").slice(0, 160);
    row.barn = extra?.barn ?? "";
    row.session = extra?.session || januarySession(hip);
    row.catalogStatus = catalogStatus;
    seen.add(hip);
    hips.push(row);
  }
  return hips;
}

/** Index lines are "Sire .... 22, 831." A letter heading can sit on the same line as the first sire. */
export function parseHipIndex(text: string) {
  const rows = new Map<string, string>();
  let current = "";
  for (const raw of text.split(/\n/)) {
    const line = tidy(raw);
    if (!line || /^Index to /i.test(line) || /Hip No/i.test(line)) continue;
    if (/^[A-Z]\.$/.test(line)) {
      current = "";
      continue;
    }
    const listed = line.match(/^(.+?)\.{2,}\s*([\d,\s]+)\.?$/);
    if (listed) {
      current = indexName(listed[1]!);
      const numbers = listed[2]!.match(/\d{1,4}/g) ?? [];
      if (!current) continue;
      for (const hip of numbers) rows.set(String(Number(hip)), current.slice(0, 80));
      continue;
    }
    if (/^[\d,\s.]+$/.test(line) && current) {
      for (const hip of line.match(/\d{1,4}/g) ?? []) rows.set(String(Number(hip)), current.slice(0, 80));
      continue;
    }
    if (!/\d/.test(line)) current = indexName(line);
  }
  return rows;
}

/** Covering-stallion index: a stallion heading, then mare name and hip. */
export function parseCoveringIndex(text: string) {
  const rows = new Map<string, string>();
  let stallion = "";
  for (const raw of text.split(/\n/)) {
    const line = tidy(raw);
    if (!line || /^Index to /i.test(line) || /Hip No/i.test(line) || /^\d+-i\d+$/i.test(line)) continue;
    const listed = line.match(/^(.+?)\.{2,}\s*(\d{1,4})\.?$/);
    if (listed && stallion) {
      rows.set(String(Number(listed[2])), stallion.slice(0, 80));
      continue;
    }
    if (!/\d/.test(line) && /^[A-Za-z]/.test(line)) stallion = indexName(line).slice(0, 80);
  }
  return rows;
}

/** One hip page from the published catalogue. */
export function parseHipPage(text: string, hip: string): KeenelandHip | null {
  const lines = text.split(/\n/).map((line) => line.trim()).filter(Boolean);
  const head = lines.findIndex((line) => /\b(colt|filly|mare|gelding|horse|ridgling)\b/i.test(line));
  if (head < 0) return null;
  const detail = `${lines[head] ?? ""} ${lines[head + 1] ?? ""}`;
  const year = detail.match(/foaled\s+(?:[A-Za-z]+\s+\d{1,2},\s+)?(\d{4})/i);
  const sex = detail.match(/\b(colt|filly|mare|gelding|horse|ridgling)\b/i)?.[1]?.toLowerCase() ?? "";
  const color = (lines[head] ?? "").match(/^(.*?)\s+(?:colt|filly|mare|gelding|horse|ridgling)\b/i)?.[1]?.toLowerCase() ?? "";
  const consignor = lines.find((line) => /^Consigned by\b/i.test(line))?.replace(/^Consigned by\s+/i, "") ?? "";
  const marker = lines.findIndex((line, at) => at > head && /^\(\d{4}\)$/.test(line));
  const sire = marker >= 2 ? lines[marker - 2] ?? "" : "";
  const dam = marker >= 1 ? lines[marker - 1] ?? "" : "";
  const damAt = lines.findIndex((line) => /^1st dam\b/i.test(line));
  const damsireLine = damAt >= 0 ? `${lines[damAt] ?? ""} ${lines[damAt + 1] ?? ""}` : "";
  const damsire = damsireLine.match(/,\s*by\s+([^.]+)/i)?.[1] ?? (marker >= 4 ? lines[marker - 4] ?? "" : "");
  const named = lines[head - 1] && !/^Consigned by\b/i.test(lines[head - 1]!) && !/colt|filly|mare|gelding/i.test(lines[head - 1]!) ? lines[head - 1]! : "";
  const status = lines.find((line) => /^(Broodmare|Racing|Yearling|Stallion prospect|Horse of racing age)/i.test(line)) ?? "";
  const covered = text.match(/\bMated to\s+([^(.\n]+)/i) ?? text.match(/\b(?:in foal to|covered by)\s+([A-Z][A-Za-z0-9'’ ()./-]{1,60})/i);
  const pregnancy = text.match(/Believed to be\s+(PREGNANT|NOT PREGNANT)/i)?.[1] ?? "";
  if (!sire || !dam) return null;
  const row = blankHip(String(Number(hip)));
  row.horseName = named.replace(/\s+/g, " ").slice(0, 80);
  row.sex = sex;
  row.color = color.replace(/\s+/g, " ").slice(0, 40);
  row.foalingYear = year ? Number(year[1]) : null;
  row.sire = sire.replace(/\.{2,}.*$/, "").trim().slice(0, 80);
  row.dam = dam.replace(/\.{2,}.*$/, "").trim().slice(0, 80);
  row.damsire = damsire.replace(/\.{2,}.*$/, "").trim().slice(0, 80);
  row.consignor = consignor.replace(/\s+/g, " ").slice(0, 160);
  row.catalogStatus = [status.length <= 48 ? status : "", pregnancy].filter(Boolean).join(" · ").slice(0, 80);
  row.inFoalTo = covered?.[1]?.trim().slice(0, 80) ?? "";
  return row;
}

export function mergeJanuaryHips(input: { consignorText: string; barnText: string; damsireText?: string; coveringText?: string }) {
  const barn = parseBarnIndex(input.barnText);
  const hips = parseConsignorIndex(input.consignorText, barn);
  for (const row of hips) {
    const extra = barn.get(row.hip);
    if (extra) {
      if (!row.sex) row.sex = extra.sex;
      if (!row.sire) row.sire = extra.sire;
      if (!row.consignor) row.consignor = extra.consignor;
      if (!row.barn) row.barn = extra.barn;
      if (!row.session) row.session = extra.session;
    }
  }
  for (const [hip, extra] of barn) {
    if (hips.some((row) => row.hip === hip)) continue;
    const row = blankHip(hip);
    row.sex = extra.sex;
    row.sire = extra.sire;
    row.consignor = extra.consignor;
    row.barn = extra.barn;
    row.session = extra.session;
    hips.push(row);
  }
  // The published sire index lists each hip under that hip's own sire, even though the page title says broodmare sires.
  // Broodmare sire stays blank here and is filled from the hip page.
  const covering = input.coveringText ? parseCoveringIndex(input.coveringText) : new Map<string, string>();
  for (const row of hips) {
    if (!row.inFoalTo && covering.get(row.hip)) row.inFoalTo = covering.get(row.hip)!;
  }
  return hips.sort((a, b) => Number(a.hip) - Number(b.hip));
}

export function fillFromHipPage(row: KeenelandHip, page: KeenelandHip) {
  if (!row.horseName) row.horseName = page.horseName;
  if (!row.sex) row.sex = page.sex;
  if (!row.color) row.color = page.color;
  if (!row.foalingYear) row.foalingYear = page.foalingYear;
  if (!row.sire) row.sire = page.sire;
  if (!row.dam) row.dam = page.dam;
  if (!row.damsire) row.damsire = page.damsire;
  if (!row.consignor) row.consignor = page.consignor;
  if (!row.inFoalTo) row.inFoalTo = page.inFoalTo;
  if (!row.catalogStatus) row.catalogStatus = page.catalogStatus;
  return row;
}

export function januaryKeys(row: KeenelandHip) {
  return {
    name_key: auctionNameKey(row.horseName),
    sire_key: auctionNameKey(row.sire),
    dam_key: auctionNameKey(row.dam),
  };
}

export function publishedHipNumbers() {
  const hips: string[] = [];
  for (let hip = 1; hip <= 525; hip += 1) hips.push(String(hip));
  for (let hip = 551; hip <= 1080; hip += 1) hips.push(String(hip));
  return hips;
}
