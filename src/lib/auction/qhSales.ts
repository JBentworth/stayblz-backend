/**
 * Public Quarter Horse catalog locations. These are sale-company PDFs, not Equibase, DRF, or an aggregator.
 */
import { damIdentity } from "./catalogFamily";

export type BookHip = { hip: string; name: string; sire: string; dam: string; year: number | null };

/** One hip per catalog page that has a 1st dam. The foal's name, sire, and dam come from that page. */
export function hipsFromQuarterHorseBook(text: string): BookHip[] {
  const pages = text.includes("\f") ? text.split("\f") : [text];
  const out: BookHip[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    if (!/\b1st dam\b/i.test(page) || !/\bBy\s+[A-Z0-9]/.test(page)) continue;
    const dam = damIdentity(page);
    const hip = page.match(/(?:^|\n)\s*(\d{1,4})\s+([A-Z][A-Za-z0-9'’ .-]{1,40})/);
    const by = page.match(/\n\s*By\s+(.+?)\s*\((?:19|20)\d{2}\)/);
    const year = page.match(/\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s*((?:19|20)\d{2})\b/i);
    if (!hip || !dam) continue;
    if (seen.has(hip[1]!)) continue;
    seen.add(hip[1]!);
    out.push({
      hip: hip[1]!,
      name: hip[2]!.replace(/\s+/g, " ").trim(),
      sire: (by?.[1] ?? "").replace(/\s+/g, " ").trim(),
      dam: dam.name,
      year: year ? Number(year[1]) : null,
    });
  }
  return out;
}

export function heritageYearlingCatalog(year: number): string {
  return `https://heritageplace.com/sales_${year}/QHY/${year}QHYCatalog.pdf`;
}

export function heritageMixedCatalog(year: number): string {
  return `https://heritageplace.com/sales_${year}/FMX/CatalogAll.pdf`;
}

/** PDF links on a Heritage Place sale page. */
export function heritageCatalogLinks(html: string, origin = "https://heritageplace.com"): string[] {
  const found = new Set<string>();
  for (const match of html.matchAll(/href="([^"]+\.pdf)"/gi)) {
    const href = match[1] ?? "";
    if (!/\/sales_\d{4}\//i.test(href) && !/catalog/i.test(href)) continue;
    found.add(href.startsWith("http") ? href : new URL(href, origin).href);
  }
  return [...found];
}

export function ruidosoPreview(catId: string, uid: string): string {
  return `https://catalogs.robinglenn.com/Account/SalePreview?catID=${encodeURIComponent(catId)}&uid=${encodeURIComponent(uid)}`;
}

/**
 * TQHA's public homepage did not link a sale-catalog PDF when this was checked.
 * No address is invented. The hip index stays empty for TQHA until a public catalog URL is known.
 */
export function tqhaCatalog(): string {
  return "";
}
