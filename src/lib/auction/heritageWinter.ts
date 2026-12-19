/**
 * Heritage Place Winter Mixed Sale catalog. Session books are public PDFs.
 * A hip is kept only when the page names that hip.
 */
import { auctionNameKey } from "./facts";

export const HERITAGE_WINTER = {
  houseSlug: "heritage-place",
  saleCode: "winter",
  year: 2027,
  name: "Winter Mixed Sale",
  books: [
    "https://heritageplace.com/sales_2027/WMX/SessionOne.pdf",
    "https://heritageplace.com/sales_2027/WMX/SessionTwo.pdf",
    "https://heritageplace.com/sales_2027/WMX/SessionThree.pdf",
    "https://heritageplace.com/sales_2027/WMX/Yearlings.pdf",
    "https://heritageplace.com/sales_2027/WMX/FIU.pdf",
  ],
};

export type HeritageHip = {
  hip: string;
  horseName: string;
  sex: string;
  color: string;
  foalingYear: number | null;
  sire: string;
  dam: string;
  damsire: string;
  consignor: string;
  session: string;
  catalogUrl: string;
};

export function parseHeritageBook(text: string, session: string, catalogUrl: string): HeritageHip[] {
  const lines = text.split(/\n/).map((line) => line.trim());
  const hips: HeritageHip[] = [];
  const seen = new Set<string>();
  let consignor = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const named = line.match(/^Consigned by\s+(.+)$/i);
    if (named) consignor = named[1]!.trim().slice(0, 160);
    if (line !== "Hip No.") continue;
    const hip = lines[index + 1] ?? "";
    if (!/^\d{1,4}$/.test(hip) || seen.has(hip)) continue;
    const horseName = (lines[index + 2] ?? "").slice(0, 80);
    const detail = lines[index + 4] ?? "";
    const born = detail.match(/(19\d{2}|20\d{2})\s+(.+?)\s+(Colt|Filly|Gelding|Mare|Horse|Ridgling|Stallion)$/i);
    const block = lines.slice(index, index + 80).join("\n");
    const sire = block.match(/\nBy\s+([^\n.(]+)/i)?.[1]?.trim() ?? "";
    const damLine = block.match(/\n1st dam\s*\n([^\n]+)/i)?.[1] ?? "";
    const dam = damLine.split(",")[0]?.trim() ?? "";
    const damsire = damLine.match(/,\s*by\s+([^.]+)/i)?.[1]?.trim() ?? "";
    if (!horseName || horseName === "Hip No.") continue;
    seen.add(hip);
    hips.push({
      hip,
      horseName,
      sex: born?.[3]?.toLowerCase() ?? "",
      color: born?.[2]?.toLowerCase() ?? "",
      foalingYear: born ? Number(born[1]) : null,
      sire: sire.slice(0, 80),
      dam: dam.slice(0, 80),
      damsire: damsire.slice(0, 80),
      consignor,
      session,
      catalogUrl,
    });
  }
  return hips;
}

export function heritageKeys(row: HeritageHip) {
  return {
    name_key: auctionNameKey(row.horseName),
    sire_key: auctionNameKey(row.sire),
    dam_key: auctionNameKey(row.dam),
  };
}
