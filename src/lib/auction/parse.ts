import { readSpreadsheet } from "./xls";
import {
  clip,
  interpretResult,
  parseDate,
  parseMoney,
  tidyName,
  type SaleStatus,
} from "./facts";

export type FamilyRecord = {
  horse: string;
  year?: number;
  wins?: number;
  earnings?: number;
  stakes?: string[];
};

export type CatalogFacts = {
  hip: string;
  horseName: string;
  registrationNumber: string;
  sex: string;
  color: string;
  foalingDate: string | null;
  sire: string;
  dam: string;
  damsire: string;
  stateBred: string;
  consignor: string;
  barn: string;
  inFoalTo: string;
  coverDate: string | null;
  sireSummary: Record<string, unknown>;
  damProduce: Record<string, unknown>;
  familyBlackType: FamilyRecord[];
  buyer: string;
  price: number | null;
  status: SaleStatus | null;
  outDate: string | null;
  photoUrl: string;
  videoUrl: string;
  videoKind: "walk_video" | "breeze";
};

export function emptyFacts(hip = ""): CatalogFacts {
  return {
    hip,
    horseName: "",
    registrationNumber: "",
    sex: "",
    color: "",
    foalingDate: null,
    sire: "",
    dam: "",
    damsire: "",
    stateBred: "",
    consignor: "",
    barn: "",
    inFoalTo: "",
    coverDate: null,
    sireSummary: {},
    damProduce: {},
    familyBlackType: [],
    buyer: "",
    price: null,
    status: null,
    outDate: null,
    photoUrl: "",
    videoUrl: "",
    videoKind: "walk_video",
  };
}

const COLORS = "Dark Bay or Brown|Dark Bay|Bay|Chestnut|Gray|Grey|Roan|Black|Brown|Sorrel|Palomino|Buckskin|Dun|Grullo";
const SEXES = "Filly|Colt|Mare|Gelding|Horse|Ridgling|Stallion";

/** Facts printed on a catalog page. Only labeled fields and stakes lines that name a horse, a count, or a dollar amount. */
export function factsFromCatalogText(text: string): Partial<CatalogFacts> {
  const flat = text.replace(/\s+/g, " ").trim();
  const out: Partial<CatalogFacts> = {};
  const hip = flat.match(/Hip No\.\s*([0-9]{1,5}[A-Za-z]?)/i)?.[1];
  if (hip) out.hip = hip.toUpperCase();
  const barn = flat.match(/Barn\s+([0-9]{1,4}[A-Za-z]?)\s+Hip No\./i)?.[1];
  if (barn) out.barn = barn;
  const consigned = flat.match(/Consigned by\s+(.{3,140}?)(?=\s+(?:Dark Bay|Chestnut|Bay|Gray|Grey|Roan|Black|Brown|Sorrel|Palomino|Buckskin|Dun|Grullo|Barn\b|Hip No\.))/i)?.[1];
  if (consigned) out.consignor = clip(consigned, 160);
  const coat = flat.match(new RegExp(`\\b(${COLORS})\\s+(${SEXES})\\b`, "i"));
  if (coat) {
    out.color = tidyName(coat[1]!);
    out.sex = coat[2]!.toLowerCase();
  }
  const foaled = flat.match(
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/i,
  );
  if (foaled) out.foalingDate = parseDate(foaled[0]);
  const by = flat.match(/\bBy\s+([A-Z][A-Z0-9' .'-]{1,60}?)(?:\((\d{4})\))?\s*\./);
  const damLine = flat.match(/\b1st dam\s+([A-Z][A-Z0-9' .'-]{1,60}?),\s+by\s+([A-Za-z0-9' .()-]{1,60}?)\./i);
  if (by) out.sire = tidyName(by[1]!);
  if (damLine) {
    out.dam = tidyName(damLine[1]!);
    out.damsire = tidyName(damLine[2]!.replace(/\s*\([A-Za-z]{2,3}\)\s*$/, ""));
  }
  const state = flat.match(/\bAccredited\s+([A-Za-z .'-]{2,40}?)-bred\b/i)?.[1];
  if (state) out.stateBred = tidyName(state);
  const reg = flat.match(/\b(?:AQHA|Registration)\s*(?:No\.?|#)?\s*([A-Z0-9-]{4,20})\b/i)?.[1];
  if (reg) out.registrationNumber = reg.toUpperCase();
  const inFoal = flat.match(/\b(?:in foal to|IF to)\s+([A-Za-z0-9' -]{2,60})/i)?.[1];
  if (inFoal) out.inFoalTo = tidyName(inFoal);
  const cover = flat.match(/\b(?:covered|cover date)\s+([A-Za-z0-9, /-]+)/i)?.[1];
  if (cover) out.coverDate = parseDate(cover.trim());

  const byAt = flat.search(/\bBy\s+[A-Z]/);
  const damAt = flat.search(/\b1st dam\b/i);
  const secondAt = flat.search(/\b2nd dam\b/i);
  const byText = byAt >= 0 ? flat.slice(byAt, damAt > byAt ? damAt : byAt + 1200) : "";
  const ownSire = byText.split(/\bSon of\b/i)[0] ?? byText;
  const sireSummary: Record<string, unknown> = {};
  if (out.sire) sireSummary.name = out.sire;
  if (by?.[2]) sireSummary.year = Number(by[2]);
  const sireEarnings = ownSire.match(/\$([0-9,]{3,})/);
  if (sireEarnings) sireSummary.earnings = parseMoney(sireEarnings[1]!) ?? undefined;
  const sireStakes = stakesIn(ownSire);
  if (sireStakes.length) sireSummary.stakes = sireStakes;
  if (Object.keys(sireSummary).length) out.sireSummary = sireSummary;

  const produceText = damAt >= 0 ? flat.slice(damAt, secondAt > damAt ? secondAt : damAt + 4000) : "";
  const produce = produceRecords(produceText);
  const damProduce: Record<string, unknown> = {};
  if (out.dam) damProduce.name = out.dam;
  if (out.damsire) damProduce.damsire = out.damsire;
  const foals = produceText.match(/Dam of\s+(\d+)\s+registered foals?/i);
  const winners = produceText.match(/(\d+)\s+winners?/i);
  if (foals) damProduce.foals = Number(foals[1]);
  if (winners) damProduce.winners = Number(winners[1]);
  if (produce.length) damProduce.progeny = produce;
  if (Object.keys(damProduce).length) out.damProduce = damProduce;
  const blackType = produce.filter((row) => row.stakes && row.stakes.length > 0);
  if (blackType.length) out.familyBlackType = blackType;
  return out;
}

function stakesIn(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/([A-Z][A-Za-z0-9'’.-]*(?:\s+[A-Z][A-Za-z0-9'’.-]*){0,6})\s+S\.?\s*(\[[GL]\d?\])?/g)) {
    const name = `${match[1]!.replace(/\s+/g, " ").trim()} S.${match[2] ? ` ${match[2]}` : ""}`.replace(/\s+/g, " ");
    if (name.length >= 6 && name.length <= 80) found.add(name);
  }
  return [...found].slice(0, 12);
}

function produceRecords(text: string): FamilyRecord[] {
  const records: FamilyRecord[] = [];
  const pattern = /([A-Z][A-Za-z0-9' .-]{1,40}?)\((?:[a-z]\.\s*)?by [^)]+\)\.\s*([^]*?)(?=[A-Z][A-Za-z0-9' .-]{1,40}\((?:[a-z]\.\s*)?by |$)/g;
  for (const match of text.matchAll(pattern)) {
    const horse = tidyName(match[1]!);
    const body = match[2]!.replace(/\s+/g, " ").trim();
    if (!horse || horse.length < 2) continue;
    const wins = body.match(/(\d+)\s+wins?/i);
    const earnings = body.match(/\$([0-9,]{3,})/);
    const stakes = stakesIn(body);
    const year = body.match(/\b(19|20)\d{2}\b/);
    if (!wins && !earnings && !stakes.length) continue;
    const row: FamilyRecord = { horse };
    if (year) row.year = Number(year[0]);
    if (wins) row.wins = Number(wins[1]);
    const amount = earnings ? parseMoney(earnings[1]!) : null;
    if (amount != null) row.earnings = amount;
    if (stakes.length) row.stakes = stakes;
    records.push(row);
    if (records.length >= 40) break;
  }
  return records;
}

function headerName(value: string): string {
  return value.toLowerCase().replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** OBS results workbook: Hip, Name, Color, Sex, Foaling Date, Sire, Dam, Damsire, Consignor, State, Barn, Buyer, Price, PS, Status, Out date. */
export function factsFromSpreadsheet(body: Buffer): CatalogFacts[] {
  const { rows } = readSpreadsheet(body);
  const headerAt = rows.findIndex((row) => {
    const names = row.map(headerName);
    return names.includes("hip") && (names.includes("name") || names.includes("horse"));
  });
  if (headerAt < 0) return [];
  const headers = rows[headerAt]!.map(headerName);
  const at = (row: string[], ...names: string[]) => {
    for (const name of names) {
      const index = headers.indexOf(name);
      if (index >= 0 && row[index]?.trim()) return row[index]!.trim();
    }
    return "";
  };
  const out: CatalogFacts[] = [];
  for (const row of rows.slice(headerAt + 1)) {
    const hip = at(row, "hip").replace(/\s+/g, "").toUpperCase();
    if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) continue;
    const result = interpretResult({ buyer: at(row, "buyer"), price: at(row, "price"), ps: at(row, "ps"), status: at(row, "status", "results") });
    const notes = at(row, "notes");
    const facts = emptyFacts(hip);
    facts.horseName = clip(at(row, "name", "horse"), 80);
    facts.sex = clip(at(row, "sex").toLowerCase(), 20);
    facts.color = clip(at(row, "color", "colour"), 40);
    facts.foalingDate = parseDate(at(row, "foaling date", "foal date", "foaled"));
    facts.sire = clip(at(row, "sire"), 80);
    facts.dam = clip(at(row, "dam"), 80);
    facts.damsire = clip(at(row, "damsire", "dams sire", "dam sire"), 80);
    facts.stateBred = clip(at(row, "state"), 40);
    facts.consignor = clip(at(row, "consignor"), 160);
    facts.barn = clip(at(row, "barn"), 40);
    facts.buyer = result.buyer;
    facts.price = result.price;
    facts.status = result.status;
    facts.outDate = parseDate(at(row, "out date"));
    const foal = notes.match(/\b(?:in foal to|IF to)\s+([A-Za-z0-9' -]{2,60})/i)?.[1];
    if (foal) facts.inFoalTo = tidyName(foal);
    const photo = at(row, "photo");
    const video = at(row, "video");
    if (/^https:\/\//i.test(photo)) facts.photoUrl = photo;
    if (/^https:\/\//i.test(video)) {
      facts.videoUrl = video;
      if (/breeze/i.test(video)) facts.videoKind = "breeze";
    }
    out.push(facts);
  }
  return out;
}

export type LinkCell = { text: string; href: string };

/** Robinglenn (and any HTML results table) with Hip and Horse columns. Photo and Video keep their links. */
export function factsFromHtml(html: string): CatalogFacts[] {
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) ?? [html];
  for (const table of tables) {
    const rows = [...table.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((row) =>
      [...row[0].matchAll(/<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => cellParts(cell[2] ?? "")),
    );
    const headerAt = rows.findIndex((row) => {
      const names = row.map((cell) => headerName(cell.text));
      return names.includes("hip") && names.includes("horse");
    });
    if (headerAt < 0) continue;
    const headers = rows[headerAt]!.map((cell) => headerName(cell.text));
    const value = (row: LinkCell[], name: string) => {
      const index = headers.indexOf(name);
      return index >= 0 ? row[index]! : { text: "", href: "" };
    };
    const out: CatalogFacts[] = [];
    for (const row of rows.slice(headerAt + 1)) {
      const hip = value(row, "hip").text.replace(/\s+/g, "").toUpperCase();
      if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) continue;
      const result = interpretResult({
        buyer: value(row, "buyer").text,
        price: value(row, "price").text,
        status: value(row, "results").text || value(row, "status").text,
      });
      const notes = value(row, "notes").text;
      const facts = emptyFacts(hip);
      facts.horseName = clip(value(row, "horse").text, 80);
      facts.foalingDate = parseDate(value(row, "foal date").text || value(row, "foaling date").text);
      facts.color = clip(value(row, "color").text, 40);
      facts.sex = clip(value(row, "sex").text.toLowerCase(), 20);
      facts.sire = clip(value(row, "sire").text, 80);
      facts.dam = clip(value(row, "dam").text, 80);
      facts.damsire = clip(value(row, "dams sire").text || value(row, "dam sire").text, 80);
      facts.consignor = clip(value(row, "consignor").text, 160);
      facts.buyer = result.buyer;
      facts.price = result.price;
      facts.status = result.status;
      const foal = notes.match(/\b(?:in foal to|IF to)\s+([A-Za-z0-9' -]{2,60})/i)?.[1];
      if (foal) facts.inFoalTo = tidyName(foal);
      const reg = notes.match(/\b(?:AQHA|Reg\.?)\s*#?\s*([A-Z0-9-]{4,20})\b/i)?.[1];
      if (reg) facts.registrationNumber = reg.toUpperCase();
      const photo = value(row, "photo");
      const video = value(row, "video");
      facts.photoUrl = firstHttps(photo.href, photo.text);
      facts.videoUrl = firstHttps(video.href, video.text);
      if (/breeze/i.test(facts.videoUrl) || /breeze/i.test(video.text)) facts.videoKind = "breeze";
      out.push(facts);
    }
    if (out.length) return out;
  }
  return [];
}

function cellParts(html: string): LinkCell {
  const href = html.match(/\b(?:href|src)\s*=\s*["']([^"']+)["']/i)?.[1] ?? "";
  const text = decodeHtml(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  return { text, href: decodeHtml(href) };
}

function firstHttps(...values: string[]): string {
  for (const value of values) if (/^https:\/\//i.test(value)) return value;
  return "";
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

/** Fill blanks only. A results sheet wins over a catalog page when both name the same field. */
export function mergeFacts(base: CatalogFacts, extra: Partial<CatalogFacts>): CatalogFacts {
  const next = { ...base };
  const strings: (keyof CatalogFacts)[] = [
    "horseName", "registrationNumber", "sex", "color", "sire", "dam", "damsire", "stateBred",
    "consignor", "barn", "inFoalTo", "photoUrl", "videoUrl",
  ];
  for (const key of strings) {
    if (!next[key] && typeof extra[key] === "string" && extra[key]) (next[key] as string) = extra[key] as string;
  }
  if (!next.foalingDate && extra.foalingDate) next.foalingDate = extra.foalingDate;
  if (!next.coverDate && extra.coverDate) next.coverDate = extra.coverDate;
  if (!next.hip && extra.hip) next.hip = extra.hip;
  if (extra.sireSummary && Object.keys(extra.sireSummary).length) next.sireSummary = extra.sireSummary;
  if (extra.damProduce && Object.keys(extra.damProduce).length) next.damProduce = extra.damProduce;
  if (extra.familyBlackType && extra.familyBlackType.length) next.familyBlackType = extra.familyBlackType;
  if (extra.videoKind) next.videoKind = extra.videoKind;
  return next;
}

export function obsHipPdf(year: number, saleId: string, hip: string): string {
  return `https://obscatalog.com/${year}/${saleId}/${hip}.pdf`;
}
export function obsHipPhoto(year: number, saleId: string, hip: string): string {
  return `https://obscatalog.com/${year}/${saleId}/${hip}p.jpg`;
}
export function obsHipWalk(year: number, saleId: string, hip: string): string {
  return `https://obscatalog.com/${year}/${saleId}/${hip}w.mp4`;
}
export function heritageHipPdf(year: number, sale: string, hip: string): string {
  const yy = String(year).slice(-2);
  return `https://heritageplace.com/sales_${year}/${sale}/HP${yy}${sale}-Hip${hip}.pdf`;
}
export function keenelandHipPdf(saleCode: string, hip: string): string {
  return `https://secure.keeneland.com/sales/${saleCode}/pdfs/${hip}.pdf`;
}
export function fasigHipPdf(year: number, mmdd: string, hip: string): string {
  return `https://www.fasigtipton.com/catalogs/${year}/${mmdd}/${hip}.pdf`;
}
export function robinglennPreview(catId: string, uid: string): string {
  return `https://catalogs.robinglenn.com/Account/SalePreview?catID=${encodeURIComponent(catId)}&uid=${encodeURIComponent(uid)}`;
}
