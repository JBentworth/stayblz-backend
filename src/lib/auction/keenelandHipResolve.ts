/**
 * Resolve one Keeneland hip from the official PDF.
 * https://secure.keeneland.com/sales/<code>/pdfs/<hip>.pdf
 * Equibase is never requested. A page that does not name this horse is not stored.
 */
import { auctionNameKey, hostAllowed } from "./facts";
import { catalogGet } from "./http";
import { extractPdfText } from "./pdfText";
import { catalogSubject } from "./catalogBuilt";
import { keenelandHipPdf } from "./parse";
import { supabase } from "../supabase";
import type { ResolveAsk, ResolveHit } from "./catalogResolve";

const SALE_CODE = /^[A-Za-z0-9_-]{1,40}$/;
const HIP = /^[0-9]{1,5}[A-Za-z]?$/;

export function keenelandSaleCodeFromUrl(url: string) {
  const match = url.match(/secure\.keeneland\.com\/sales\/([^/]+)\//i);
  return match && SALE_CODE.test(match[1]!) ? match[1]! : null;
}

export async function resolveKeenelandHip(saleCode: string, hip: string, saleName = "", saleDate: string | null = null): Promise<ResolveHit | null> {
  if (!SALE_CODE.test(saleCode) || !HIP.test(hip)) return null;
  const url = keenelandHipPdf(saleCode, hip);
  let text = "";
  try {
    const file = await catalogGet(url, 30_000);
    if (file.status !== 200) return null;
    text = await extractPdfText(file.body, 80_000);
  } catch {
    return null;
  }
  const subject = catalogSubject(text);
  if (!subject) return null;
  const fetchedAt = new Date().toISOString();
  const consignor = text.match(/Consigned by\s+([^\n]+)/i)?.[1]?.trim() ?? "";
  const hit: ResolveHit = {
    identity: "exact",
    reason: "keeneland_hip",
    displayName: subject.name || `${subject.sire} – ${subject.dam}`,
    hip: subject.hip || hip,
    sale: saleName || `Keeneland ${saleCode}`,
    saleDate,
    sire: subject.sire,
    dam: subject.dam,
    foalingYear: subject.year,
    officialCatalogUrl: url,
    imageUrl: "",
    lines: [
      { label: "Hip", value: subject.hip || hip, sourceUrl: url, fetchedAt },
      { label: "Sire", value: subject.sire, sourceUrl: url, fetchedAt },
      { label: "Dam", value: subject.dam, sourceUrl: url, fetchedAt },
      ...(consignor ? [{ label: "Consignor", value: consignor.slice(0, 160), sourceUrl: url, fetchedAt }] : []),
      ...(subject.sex ? [{ label: "Sex", value: subject.sex, sourceUrl: url, fetchedAt }] : []),
    ],
    note: "",
  };
  await rememberKeenelandHit(hit, saleCode, consignor, subject.sex);
  return hit;
}

export async function rememberKeenelandHit(hit: ResolveHit, saleCode: string, consignor = "", sex = "") {
  if (!hostAllowed(hit.officialCatalogUrl, ["keeneland.com"])) return;
  const row = {
    house: "keeneland",
    sale_code: saleCode,
    sale_name: hit.sale.slice(0, 160),
    sale_date: hit.saleDate,
    hip: hit.hip,
    sire: hit.sire.slice(0, 80),
    dam: hit.dam.slice(0, 80),
    sire_key: auctionNameKey(hit.sire).slice(0, 80),
    dam_key: auctionNameKey(hit.dam).slice(0, 80),
    foaling_year: hit.foalingYear,
    sex: sex.slice(0, 20),
    color: "",
    consignor: consignor.slice(0, 160),
    catalog_url: hit.officialCatalogUrl.slice(0, 500),
    source_url: hit.officialCatalogUrl.slice(0, 500),
    registered_name: hit.displayName && auctionNameKey(hit.displayName) !== auctionNameKey(`${hit.sire} ${hit.dam}`) ? hit.displayName.slice(0, 80) : "",
    name_key: auctionNameKey(hit.displayName).slice(0, 80),
  };
  await supabase.from("auction_hip_index").upsert(row, { onConflict: "house,sale_code,hip" });
}

export async function resolveKeenelandAsk(ask: ResolveAsk): Promise<ResolveHit[]> {
  const nameKey = auctionNameKey(ask.name);
  const sireKey = auctionNameKey(ask.sire);
  const damKey = auctionNameKey(ask.dam);
  let query = supabase.from("auction_hip_index").select("sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,catalog_url,registered_name,sex,consignor").eq("house", "keeneland").limit(20);
  if (sireKey && damKey) query = query.eq("sire_key", sireKey).eq("dam_key", damKey);
  else if (nameKey) query = query.eq("name_key", nameKey);
  else return [];
  const found = await query;
  const hits: ResolveHit[] = [];
  for (const row of found.data ?? []) {
    if (ask.year && row.foaling_year && ask.year !== row.foaling_year) continue;
    const url = String(row.catalog_url || "");
    if (!url.startsWith("https://")) continue;
    hits.push({
      identity: "exact",
      reason: "keeneland_index",
      displayName: row.registered_name || ask.name || `${row.sire} – ${row.dam}`,
      hip: String(row.hip),
      sale: String(row.sale_name || ""),
      saleDate: row.sale_date,
      sire: String(row.sire || ""),
      dam: String(row.dam || ""),
      foalingYear: row.foaling_year,
      officialCatalogUrl: url,
      imageUrl: "",
      lines: [],
      note: "",
    });
  }
  if (hits.length) return hits;
  const catalogUrl = typeof (ask as { catalogUrl?: string }).catalogUrl === "string" ? (ask as { catalogUrl?: string }).catalogUrl : "";
  const code = catalogUrl ? keenelandSaleCodeFromUrl(catalogUrl) : null;
  const hip = catalogUrl?.match(/\/pdfs\/([0-9]{1,5}[A-Za-z]?)\.pdf/i)?.[1];
  if (code && hip) {
    const resolved = await resolveKeenelandHip(code, hip);
    if (resolved) return [resolved];
  }
  return [];
}
