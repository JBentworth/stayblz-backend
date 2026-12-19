/**
 * Magic Millions publishes the Gold Coast yearling catalogue as a PDF.
 * The online catalogue blocks automated reads. Lots are copied from that PDF only.
 * Yearlings in this sale are unnamed, so the horse name stays blank.
 */
import { auctionNameKey } from "./facts";

export const GOLD_COAST_PDF = "https://www.magicmillions.com.au/wp-content/uploads/2026/06/27GPR_CataloguePDF.pdf";
export const GOLD_COAST_SALE = { houseSlug: "magic-millions", saleCode: "gc-yrl", year: 2027, name: "Gold Coast Yearling Sale" };

export type GoldCoastHip = {
  hip: string;
  horseName: string;
  sex: string;
  color: string;
  foalingDate: string | null;
  foalingYear: number | null;
  sire: string;
  dam: string;
  consignor: string;
  catalogUrl: string;
};

const MONTHS: Record<string, string> = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

function pedigreeName(line: string) {
  const cleaned = line.replace(/\.{2,}.*$/, "").replace(/\s+/g, " ").trim();
  const kept: string[] = [];
  for (const token of cleaned.split(" ")) {
    if (/^\([A-Z]{2,3}\)$/.test(token) || /^[A-Z0-9][A-Z0-9'’.\-]*$/.test(token)) kept.push(token);
    else break;
  }
  return kept.join(" ").slice(0, 80);
}

function foaledOn(line: string) {
  const match = line.match(/Foaled\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})/i);
  if (!match) return { foalingDate: null, foalingYear: null };
  const month = MONTHS[match[2].toLowerCase()];
  const year = Number(match[3]);
  if (!month || !Number.isInteger(year)) return { foalingDate: null, foalingYear: Number.isInteger(year) ? year : null };
  return { foalingDate: `${year}-${month}-${match[1].padStart(2, "0")}`, foalingYear: year };
}

function consignorBefore(text: string, at: number) {
  const before = text.slice(Math.max(0, at - 400), at);
  const match = before.match(/Account of\s+([^\n,(]+)/i);
  return (match?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** Read every numbered lot in the published catalogue text. A lot without a sire and dam is left out. */
export function parseGoldCoastCatalog(text: string, catalogUrl = GOLD_COAST_PDF): GoldCoastHip[] {
  const hips: GoldCoastHip[] = [];
  const seen = new Set<string>();
  const pattern = /^Lot\s+(\d+)\b([^\n]*)/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const hip = match[1];
    if (seen.has(hip)) continue;
    const start = match.index;
    const next = text.slice(start + match[0].length).search(/^Lot\s+\d+\b/m);
    const block = text.slice(start, next < 0 ? text.length : start + match[0].length + next);
    const lines = block.split(/\n/).map((line) => line.trim()).filter(Boolean);
    const head = match[2] ?? "";
    const sexWord = head.match(/\b(COLT|FILLY|GELDING|HORSE|MARE|RIDGLING)\b/i)?.[1]?.toLowerCase() ?? "";
    const color = head.match(/\b(BAY|BROWN|CHESTNUT|GREY|GRAY|BLACK|ROAN)\b/i)?.[1]?.toLowerCase() ?? "";
    const foaled = foaledOn(lines.find((line) => /^Foaled\b/i.test(line)) ?? "");
    const sireAt = lines.findIndex((line) => /^Sire\b/.test(line));
    const damAt = lines.findIndex((line) => /^Dam\b/.test(line));
    const sire = sireAt >= 0 ? pedigreeName(lines[sireAt + 1] ?? "") : "";
    const dam = damAt >= 0 ? pedigreeName(lines[damAt + 1] ?? "") : "";
    if (!sire || !dam) continue;
    seen.add(hip);
    hips.push({
      hip,
      horseName: "",
      sex: sexWord,
      color: color === "gray" ? "grey" : color,
      foalingDate: foaled.foalingDate,
      foalingYear: foaled.foalingYear,
      sire,
      dam,
      consignor: consignorBefore(text, start),
      catalogUrl,
    });
  }
  return hips;
}

export function goldCoastKeys(row: GoldCoastHip) {
  return {
    name_key: auctionNameKey(row.horseName),
    sire_key: auctionNameKey(row.sire),
    dam_key: auctionNameKey(row.dam),
  };
}
