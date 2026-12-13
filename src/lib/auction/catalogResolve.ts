/**
 * A catalog page for a Stayblz horse: its own hip, a sibling's family, a shift up from a foal's page, or the dam's page.
 * Rebuilt sections are copied from the PDFs. A conflict or a missing catalog date returns official links and no family text.
 */
import { createHash } from "node:crypto";
import { supabase } from "../supabase";
import { catalogPaywallOn } from "../features";
import { catalogFetch } from "./http";
import { extractPdfText } from "./pdfText";
import { openIndexedHip } from "./catalogLookup";
import { BLACK_TYPE_NOTE } from "./catalogAccuracy";
import {
  buildFromDam,
  buildSibling,
  buildShift,
  catalogDate,
  isBlocked,
  pedigreeNameKey,
  type BuiltCatalogPage,
  type CatalogText,
  type HorseHeader,
} from "./catalogFamily";

type HorseRow = {
  id: string;
  name: string;
  sire: string;
  dam: string;
  dam_sire: string;
  foaled_year: number | null;
  sex: string;
};

type HipRow = {
  id: string;
  house: string;
  sale_name: string;
  sale_date: string | null;
  hip: string;
  sire: string;
  dam: string;
  sire_key: string;
  dam_key: string;
  foaling_year: number | null;
  catalog_url: string;
  subject: string;
  subject_key: string;
};

const HIP_COLS =
  "id,house,sale_name,sale_date,hip,sire,dam,sire_key,dam_key,foaling_year,catalog_url,subject,subject_key";

type TextLoader = (url: string) => Promise<{ text: string; sha256: string; emphasisKnown?: boolean } | null>;
let texts: TextLoader | null = null;

export function useCatalogTexts(loader: TextLoader | null) {
  texts = loader;
}

async function readCatalog(url: string): Promise<{ text: string; sha256: string; emphasisKnown?: boolean } | null> {
  if (!url.startsWith("https://")) return null;
  if (texts) return texts(url);
  const file = await catalogFetch(url);
  if (file.status !== 200 || file.body.length < 5) return null;
  const text = await extractPdfText(file.body);
  if (!text.trim()) return null;
  return { text, sha256: createHash("sha256").update(file.body).digest("hex") };
}

export async function catalogPageForHorse(horseId: string, buyerId: string | null) {
  const horse = await supabase.from("racing_horses").select("id,name,sire,dam,dam_sire,foaled_year,sex").eq("id", horseId).maybeSingle();
  if (horse.error) return { status: 503 as const, body: { error: "Catalog pages are unavailable right now." } };
  if (!horse.data) return { status: 404 as const, body: { error: "Horse not found." } };
  const row = horse.data as HorseRow;
  const header: HorseHeader = {
    name: row.name,
    sex: row.sex,
    year: row.foaled_year,
    sire: row.sire,
    dam: row.dam,
  };
  const own = await ownHip(row);
  if (own) {
    const opened = await openIndexedHip({ hipIndexId: own.id, buyerId, idempotencyKey: null, unlock: false });
    if ("error" in opened) return { status: opened.status as 404 | 409 | 502, body: { error: opened.error, source: "own" as const, official: [{ url: own.catalog_url, sale: own.sale_name, hip: own.hip }] } };
    return { status: 200 as const, body: { ...opened, source: "own" as const } };
  }
  const sirePages = await loadHips(await hipsWhere("sire_key", pedigreeNameKey(row.sire)), false);
  const siblings = await loadHips(await hipsWhere("dam_key", pedigreeNameKey(row.dam)), true);
  if (siblings.length) {
    const built = buildSibling(siblings, header, sirePages);
    return { status: 200 as const, body: present(built) };
  }
  const foals = await loadHips(await hipsWhere("dam_key", pedigreeNameKey(row.name)), true);
  if (foals.length) {
    const built = buildShift(foals, header, sirePages);
    return { status: 200 as const, body: present(built) };
  }
  const damPages = await loadHips(await hipsWhere("subject_key", pedigreeNameKey(row.dam)), true);
  if (damPages.length) {
    const built = buildFromDam(damPages, header, sirePages);
    return { status: 200 as const, body: present(built) };
  }
  return {
    status: 200 as const,
    body: {
      state: "unavailable",
      source: null,
      charged: false,
      reason: "no-source",
      official: [],
      note: "No catalog page on file. The official sale catalog is the record.",
    },
  };
}

async function ownHip(row: HorseRow): Promise<HipRow | null> {
  const sire = pedigreeNameKey(row.sire);
  const dam = pedigreeNameKey(row.dam);
  if (!sire || !dam || !row.foaled_year) return null;
  const found = await supabase.from("auction_hip_index").select(HIP_COLS).eq("sire_key", sire).eq("dam_key", dam).eq("foaling_year", row.foaled_year).limit(5);
  if (found.error || !found.data?.length) return null;
  const rows = found.data as HipRow[];
  return rows.find((hip) => hip.catalog_url.startsWith("https://")) ?? null;
}

async function hipsWhere(column: "sire_key" | "dam_key" | "subject_key", key: string): Promise<HipRow[]> {
  if (!key) return [];
  const found = await supabase.from("auction_hip_index").select(HIP_COLS).eq(column, key).order("sale_date", { ascending: false }).limit(6);
  if (found.error) return [];
  return (found.data ?? []) as HipRow[];
}

async function loadHips(rows: HipRow[], requireText: boolean): Promise<CatalogText[]> {
  const pages: CatalogText[] = [];
  for (const row of rows) {
    if (!row.catalog_url.startsWith("https://")) continue;
    const loaded = await readCatalog(row.catalog_url);
    if (!loaded && requireText) continue;
    const text = loaded?.text ?? "";
    pages.push({
      sale: row.sale_name,
      hip: row.hip,
      url: row.catalog_url,
      sha256: loaded?.sha256 ?? "",
      date: catalogDate(text) || (row.sale_date ?? "").slice(0, 7),
      text,
      emphasisKnown: loaded?.emphasisKnown === true,
    });
  }
  return pages.filter((page) => page.text.trim());
}

function present(page: BuiltCatalogPage | ReturnType<typeof buildShift>) {
  if (isBlocked(page)) {
    return {
      state: "unavailable",
      source: null,
      charged: false,
      reason: page.reason,
      official: page.official,
      note: page.reason === "conflict"
        ? "Catalogs disagree, so this page is not shown. Use the official catalog."
        : page.reason === "undated"
          ? "The catalog date is missing, so older stats are not shown."
          : "No catalog page on file. The official sale catalog is the record.",
    };
  }
  const hide = catalogPaywallOn() && page.chargeable;
  return {
    state: hide ? "preview" : "page",
    source: page.source,
    charged: false,
    chargeable: page.chargeable && catalogPaywallOn(),
    label: page.label,
    asOf: page.asOf,
    asOfLabel: page.asOfLabel,
    header: page.header,
    sections: hide
      ? page.sections.map((section) => ({ ...section, text: "" }))
      : page.sections,
    official: page.official,
    note: page.note ?? (page.emphasisKnown ? null : BLACK_TYPE_NOTE),
  };
}
