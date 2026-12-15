/**
 * Public Quarter Horse sale catalogs. Fetches stay behind the polite catalog client.
 * Equibase is never requested. Login pages and captcha walls are skipped.
 * Nothing here writes unless saveQhEntries is called, and that stays off until both flags are exactly on.
 */
import { supabase } from "../supabase";
import { qhCatalogsOn } from "../features";
import { catalogFetch } from "./http";
import { hipsFromQhBook, loginOnlyCatalog, parseQhPage, qhNameKey, salesFromQhResults, type QhEntry, type QhSaleRow } from "./qhParse";
import { buildQhOwn, resolveQh, type QhConflict } from "./qhPage";
import type { BuiltCatalog } from "./catalogBuild";
import type { QhHouse } from "./qhHouses";
import { QH_SUGGESTED } from "./qhHouses";

export type QhBook = {
  house: QhHouse;
  saleCode: string;
  saleName: string;
  saleYear: number;
  saleDate: string | null;
  /** Public PDF books. One sale may be split into sessions. */
  urls: string[];
  resultsUrl?: string;
  /** Mixed books: hips below this number are the thoroughbred session. */
  minHip?: number;
};

/**
 * Books checked against robots.txt on 2026-12-14.
 * heritageplace.com allows all. catalogs.robinglenn.com has no robots.txt.
 * losalamitosequinesale.com has no robots.txt. nmhorsebreeders.com is not listed:
 * its robots.txt is a Cloudflare challenge, so that host is not fetched.
 */
export const QH_BOOKS: QhBook[] = [
  {
    house: "heritage",
    saleCode: "2024-qhy",
    saleName: "Heritage Place Quarter Horse Yearling Sale",
    saleYear: 2024,
    saleDate: "2024-09-19",
    urls: [
      "https://heritageplace.com/sales_2024/QHY/SessionOne-Hips1-304.pdf",
      "https://heritageplace.com/sales_2024/QHY/SessionTwo-Hips305-608-090624.pdf",
      "https://heritageplace.com/sales_2024/QHY/SessionThree-Hips609-911.pdf",
    ],
    resultsUrl: "https://heritageplace.com/wp-content/uploads/2024/04/2024-HP-QHY-1-911.pdf",
  },
  {
    house: "ruidoso",
    saleCode: "2026-select",
    saleName: "Ruidoso Select Yearling Sale",
    saleYear: 2026,
    saleDate: "2026-09-04",
    urls: ["https://catalogs.robinglenn.com/Support/3010/SalePDF/RUI26SEL_web.pdf"],
  },
  {
    house: "nmhb",
    saleCode: "2026-nm",
    saleName: "Ruidoso New Mexico Bred Quarter Horse Yearling Sale",
    saleYear: 2026,
    saleDate: "2026-08-15",
    urls: ["https://catalogs.robinglenn.com/Support/2978/SalePDF/Rui26NM_Web.pdf"],
    minHip: 81,
  },
  {
    house: "losalamitos",
    saleCode: "2026",
    saleName: "Los Alamitos Equine Sale",
    saleYear: 2026,
    saleDate: "2026-10-03",
    urls: ["https://www.losalamitosequinesale.com/pdfs/2026/catalog.pdf"],
  },
];

export const QH_NOT_FETCHED: { host: string; reason: string }[] = [
  { host: "nmhorsebreeders.com", reason: "robots.txt is a Cloudflare challenge, so the host is not fetched. The same New Mexico-bred book is read from the public Robin Glenn PDF." },
  { host: "equibase.com", reason: "Equibase is never fetched." },
  { host: "equineline.com", reason: "Equineline is never fetched. A Los Alamitos link to the Equineline catalog app is not followed." },
  { host: "catalogs.robinglenn.com /Account/", reason: "Login and account pages are skipped. Public SalePDF files are read." },
  { host: "www.raceruidoso.com /search", reason: "robots.txt disallows /search. The Select catalog PDF is on Robin Glenn." },
  { host: "Texas Quarter Horse sales", reason: "Heritage Place, Robin Glenn, and Los Alamitos do not publish a Texas sale catalog. No other public PDF is configured, so none is fetched." },
  { host: "heritageplace.com 2026QHY-1-1084-1.pdf", reason: "The file linked from the 2026 yearling sale page has no hip pages, so it is not indexed." },
];

const INDEX_COLS =
  "id,house,sale_code,session,sale_name,sale_date,hip,sire,dam,foaling_year,sex,color,consignor,catalog_url,source_url,registered_name,fetched_at,breed,sale_year,page_no";

export type QhSearchHit = {
  displayName: string;
  hip: string;
  sale: string;
  saleDate: string | null;
  sire: string;
  dam: string;
  foalingYear: number | null;
  officialCatalogUrl: string;
  matchReason: "name" | "sire_dam" | "hip";
  source: "index";
  identity: "exact" | "suggested";
  breed: "QH";
  note: string;
  built?: BuiltCatalog;
};

export async function searchQhCatalog(fields: {
  q?: string;
  name?: string;
  sire?: string;
  dam?: string;
  year?: number | null;
  breed?: string;
}): Promise<{ hits: QhSearchHit[]; conflict: QhConflict | null }> {
  if (!qhCatalogsOn()) return { hits: [], conflict: null };
  if ((fields.breed ?? "").toUpperCase() === "TB") return { hits: [], conflict: null };
  const name = (fields.name || fields.q || "").trim();
  const sire = (fields.sire ?? "").trim();
  const dam = (fields.dam ?? "").trim();
  const year = fields.year ?? null;
  try {
    const rows = await qhRows(name, sire, dam);
    if (!rows.length) return { hits: [], conflict: null };
    const entries = await entriesFor(rows);
    const ask = { name, sire, dam, year, sex: "", color: "" };
    const resolved = entries.length ? resolveQh(ask, entries) : { status: "missing" as const };
    if (resolved.status === "conflict") return { hits: [], conflict: resolved.conflict };
    const hits = rows.slice(0, 8).map((row) => hitFrom(row, ask, resolved.status === "found" || resolved.status === "suggested" ? resolved : null));
    if ((resolved.status === "found" || resolved.status === "suggested") && hits.length === 1) hits[0]!.built = resolved.page;
    return { hits, conflict: null };
  } catch {
    return { hits: [], conflict: null };
  }
}

type IndexHit = {
  id: string;
  house: string;
  sale_code: string;
  session?: string;
  sale_name: string;
  sale_date: string | null;
  hip: string;
  sire: string;
  dam: string;
  foaling_year: number | null;
  sex: string;
  color: string;
  consignor: string;
  catalog_url: string;
  source_url: string;
  registered_name: string;
  fetched_at: string;
  sale_year: number | null;
  page_no: number | null;
};

async function qhRows(name: string, sire: string, dam: string): Promise<IndexHit[]> {
  const found = new Map<string, IndexHit>();
  const take = (rows: IndexHit[] | null) => {
    for (const row of rows ?? []) found.set(`${row.house}:${row.sale_code}:${row.session ?? ""}:${row.hip}`, row);
  };
  const nameKey = qhNameKey(name);
  const sireKey = qhNameKey(sire);
  const damKey = qhNameKey(dam);
  if (nameKey) {
    const named = await supabase.from("auction_hip_index").select(INDEX_COLS).eq("breed", "QH").eq("name_key", nameKey).limit(20);
    if (!named.error) take(named.data as IndexHit[]);
  }
  if (sireKey && damKey) {
    const parents = await supabase.from("auction_hip_index").select(INDEX_COLS).eq("breed", "QH").eq("sire_key", sireKey).eq("dam_key", damKey).limit(20);
    if (!parents.error) take(parents.data as IndexHit[]);
  } else if (sireKey) {
    const bySire = await supabase.from("auction_hip_index").select(INDEX_COLS).eq("breed", "QH").eq("sire_key", sireKey).limit(20);
    if (!bySire.error) take(bySire.data as IndexHit[]);
  } else if (damKey) {
    const byDam = await supabase.from("auction_hip_index").select(INDEX_COLS).eq("breed", "QH").eq("dam_key", damKey).limit(20);
    if (!byDam.error) take(byDam.data as IndexHit[]);
  }
  return [...found.values()];
}

async function entriesFor(rows: IndexHit[]): Promise<QhEntry[]> {
  const hips = [...new Set(rows.map((row) => row.hip))];
  const pages = await supabase.from("catalog_qh_pages").select("house,sale_code,session,hip,page_text,source_url,fetched_at,page_no").in("hip", hips).limit(40);
  if (pages.error || !pages.data) return [];
  const out: QhEntry[] = [];
  for (const row of rows) {
    const page = (pages.data as { house: string; sale_code: string; session?: string; hip: string; page_text: string; source_url: string; fetched_at: string; page_no: number | null }[])
      .find((item) => item.house === row.house && item.sale_code === row.sale_code && (item.session ?? "") === (row.session ?? "") && item.hip === row.hip);
    if (!page?.page_text) continue;
    const parsed = parseQhPage(page.page_text);
    if (!parsed) continue;
    out.push({
      breed: "QH",
      house: row.house as QhHouse,
      saleCode: row.sale_code,
      saleName: row.sale_name,
      saleYear: row.sale_year ?? (row.sale_date ? Number(String(row.sale_date).slice(0, 4)) : new Date().getUTCFullYear()),
      saleDate: row.sale_date,
      sourceUrl: page.source_url || row.source_url,
      fetchedAt: page.fetched_at || row.fetched_at,
      ...parsed,
      name: parsed.name || row.registered_name,
      session: row.session ?? "",
    });
  }
  return out;
}

function hitFrom(row: IndexHit, ask: { name: string; sire: string; dam: string; year: number | null }, resolved: { status: string; page: BuiltCatalog } | null): QhSearchHit {
  const named = qhNameKey(row.registered_name) && qhNameKey(row.registered_name) === qhNameKey(ask.name);
  const parents = !!ask.sire && !!ask.dam && qhNameKey(row.sire) === qhNameKey(ask.sire) && qhNameKey(row.dam) === qhNameKey(ask.dam);
  const exact = resolved?.status === "found" && named;
  return {
    displayName: row.registered_name || `${row.sire} – ${row.dam}`,
    hip: row.hip,
    sale: row.sale_name,
    saleDate: row.sale_date ? String(row.sale_date).slice(0, 10) : null,
    sire: row.sire,
    dam: row.dam,
    foalingYear: row.foaling_year,
    officialCatalogUrl: row.source_url || row.catalog_url,
    matchReason: named ? "name" : parents ? "sire_dam" : "hip",
    source: "index",
    identity: exact ? "exact" : "suggested",
    breed: "QH",
    note: exact ? "" : QH_SUGGESTED,
  };
}

export async function builtQhForRow(row: { house: string; sale_code: string; session?: string; hip: string; sale_name: string; source_url: string; catalog_url: string; sire: string; dam: string; registered_name?: string; fetched_at?: string; sale_date?: string | null; foaling_year?: number | null; sex?: string; color?: string; consignor?: string; page_no?: number | null; sale_year?: number | null }): Promise<BuiltCatalog | null> {
  if (!qhCatalogsOn()) return null;
  const page = await supabase.from("catalog_qh_pages").select("page_text,source_url,fetched_at,page_no").eq("house", row.house).eq("sale_code", row.sale_code).eq("session", row.session ?? "").eq("hip", row.hip).maybeSingle();
  if (page.error || !page.data?.page_text) return null;
  const parsed = parseQhPage(page.data.page_text);
  if (!parsed) return null;
  const entry: QhEntry = {
    breed: "QH",
    house: row.house as QhHouse,
    saleCode: row.sale_code,
    saleName: row.sale_name,
    saleYear: row.sale_year ?? (row.sale_date ? Number(String(row.sale_date).slice(0, 4)) : new Date().getUTCFullYear()),
    saleDate: row.sale_date ?? null,
    sourceUrl: page.data.source_url || row.source_url || row.catalog_url,
    fetchedAt: page.data.fetched_at || row.fetched_at || new Date().toISOString(),
    ...parsed,
    name: parsed.name || row.registered_name || "",
    session: row.session ?? "",
  };
  const saleRow = await supabase.from("catalog_sale_history").select("sale,hip,sale_date,price,buyer,consignor,source_url,fetched_at").eq("hip", row.hip).eq("source_url", entry.sourceUrl).limit(1);
  const sale = saleRow.data?.[0];
  return buildQhOwn(entry, sale ? {
    sale: sale.sale,
    hip: sale.hip,
    date: sale.sale_date,
    price: sale.price,
    buyer: sale.buyer,
    consignor: sale.consignor,
    sourceUrl: sale.source_url,
    fetchedAt: sale.fetched_at,
    inFoalTo: "",
  } : null);
}

export async function saveQhEntries(entries: QhEntry[], sales: QhSaleRow[] = []): Promise<number> {
  if (!qhCatalogsOn()) return 0;
  let saved = 0;
  for (const entry of entries) {
    const row = {
      house: entry.house,
      sale_code: entry.saleCode,
      session: (entry.session ?? "").slice(0, 8),
      sale_name: entry.saleName.slice(0, 160),
      sale_date: entry.saleDate,
      hip: entry.hip,
      sire: entry.sire.slice(0, 80),
      dam: entry.dam.slice(0, 80),
      sire_key: qhNameKey(entry.sire).slice(0, 80),
      dam_key: qhNameKey(entry.dam).slice(0, 80),
      foaling_year: entry.foalingYear,
      sex: entry.sex.slice(0, 20),
      color: entry.color.slice(0, 40),
      consignor: entry.consignor.slice(0, 160),
      catalog_url: entry.sourceUrl,
      source_url: entry.sourceUrl,
      registered_name: entry.name.slice(0, 80),
      name_key: qhNameKey(entry.name).slice(0, 80),
      fetched_at: entry.fetchedAt,
      breed: "QH",
      sale_year: entry.saleYear,
      page_no: entry.page,
    };
    const existing = await supabase.from("auction_hip_index").select("id").eq("house", entry.house).eq("sale_code", entry.saleCode).eq("session", entry.session ?? "").eq("hip", entry.hip).maybeSingle();
    if (existing.error) continue;
    const written = existing.data
      ? await supabase.from("auction_hip_index").update(row).eq("id", existing.data.id)
      : await supabase.from("auction_hip_index").insert(row);
    if (written.error) continue;
    const page = {
      house: entry.house,
      sale_code: entry.saleCode,
      session: (entry.session ?? "").slice(0, 8),
      hip: entry.hip,
      page_no: entry.page,
      page_text: entry.text.slice(0, 100_000),
      source_url: entry.sourceUrl,
      fetched_at: entry.fetchedAt,
    };
    const have = await supabase.from("catalog_qh_pages").select("id").eq("house", entry.house).eq("sale_code", entry.saleCode).eq("session", entry.session ?? "").eq("hip", entry.hip).maybeSingle();
    if (!have.error) {
      if (have.data) await supabase.from("catalog_qh_pages").update(page).eq("id", have.data.id);
      else await supabase.from("catalog_qh_pages").insert(page);
    }
    saved += 1;
  }
  for (const sale of sales) {
    const key = `qh:${sale.sale}:${sale.hip}`.replace(/\s+/g, " ").slice(0, 200);
    const have = await supabase.from("catalog_sale_history").select("id").eq("query_key", key).eq("hip", sale.hip).eq("source_url", sale.sourceUrl).maybeSingle();
    if (have.error || have.data) continue;
    await supabase.from("catalog_sale_history").insert({
      query_key: key,
      sale: sale.sale.slice(0, 160),
      hip: sale.hip,
      sale_date: sale.date.slice(0, 20),
      price: sale.price.slice(0, 40),
      buyer: sale.buyer.slice(0, 80),
      consignor: sale.consignor.slice(0, 160),
      source_url: sale.sourceUrl,
      fetched_at: sale.fetchedAt,
    });
  }
  return saved;
}

export async function fetchQhBookText(url: string): Promise<{ text: string; skipped: string } | { error: string }> {
  if (loginOnlyCatalog(url, 200, "")) return { text: "", skipped: "login" };
  try {
    const file = await catalogFetch(url, { maxBytes: 60 * 1024 * 1024, timeoutMs: 90_000 });
    const body = file.body.toString("utf8");
    if (loginOnlyCatalog(url, file.status, body)) return { text: "", skipped: "login" };
    if (file.status !== 200) return { error: `HTTP ${file.status}` };
    if (file.body.subarray(0, 4).toString("latin1") !== "%PDF") return { error: "not a pdf" };
    return { text: await pdfLayoutText(file.body), skipped: "" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "fetch failed" };
  }
}

export async function pdfLayoutText(body: Buffer): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { writeFile, mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "qh-catalog-"));
  const file = path.join(dir, "book.pdf");
  await writeFile(file, body);
  const text = await new Promise<string>((resolve, reject) => {
    execFile("pdftotext", ["-layout", file, "-"], { maxBuffer: 80_000_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  return text;
}

/** Heritage session books repeat hip numbers. The session is part of the hip key. */
export function qhSession(url: string): string {
  if (/sessionone/i.test(url)) return "1";
  if (/sessiontwo/i.test(url)) return "2";
  if (/sessionthree/i.test(url)) return "3";
  return "";
}

export function booksFromText(
  book: QhBook,
  texts: { url: string; text: string; session?: string }[],
  resultsText: string,
  fetchedAt: string,
): { entries: QhEntry[]; sales: QhSaleRow[] } {
  const entries: QhEntry[] = [];
  for (const file of texts) {
    const { urls: _urls, ...sale } = book;
    void _urls;
    entries.push(...hipsFromQhBook(file.text, { ...sale, session: file.session ?? qhSession(file.url), sourceUrl: file.url, fetchedAt }));
  }
  const sales = resultsText
    ? salesFromQhResults(resultsText, { sale: book.saleName, sourceUrl: book.resultsUrl || "", fetchedAt }).map((sale) => {
        const hip = entries.find((entry) => entry.hip === sale.hip);
        return hip ? { ...sale, consignor: hip.consignor } : sale;
      })
    : [];
  return { entries, sales };
}

export { loginOnlyCatalog };

let qhBooks: Promise<void> | null = null;

/**
 * The hip index is empty until a book is read. One background pass reads the public Quarter Horse books.
 * Tests do not start it. It does not write user accounts or horse records.
 */
export function scheduleQhBooks(): boolean {
  if (!qhCatalogsOn()) return false;
  if (process.env.NODE_ENV === "test" && (process.env.CATALOG_RESOLVE_ASYNC ?? "").trim().toLowerCase() !== "on") return false;
  if (!qhBooks) qhBooks = indexConfiguredBooks().then(() => undefined, () => undefined);
  return true;
}

export async function indexConfiguredBooks(): Promise<{ house: string; saved: number; detail: string }[]> {
  if (!qhCatalogsOn()) return QH_BOOKS.map((book) => ({ house: book.house, saved: 0, detail: "Quarter Horse catalogs are off" }));
  const fetchedAt = new Date().toISOString();
  const out: { house: string; saved: number; detail: string }[] = [];
  for (const book of QH_BOOKS) {
    const texts: { url: string; text: string; session?: string }[] = [];
    const problems: string[] = [];
    for (const url of book.urls) {
      const got = await fetchQhBookText(url);
      if ("text" in got && got.text) texts.push({ url, text: got.text, session: qhSession(url) });
      else if ("error" in got) problems.push(got.error);
      else if ("skipped" in got && got.skipped) problems.push(got.skipped);
    }
    if (!texts.length) {
      out.push({ house: book.house, saved: 0, detail: problems[0] || "No catalog file could be read" });
      continue;
    }
    const built = booksFromText(book, texts, "", fetchedAt);
    const saved = await saveQhEntries(built.entries, built.sales);
    out.push({ house: book.house, saved, detail: `Indexed ${saved} hips` });
  }
  return out;
}
