/**
 * Public Quarter Horse sale catalogs. Fetches stay behind the polite catalog client.
 * Equibase is never requested. Login pages and captcha walls are skipped.
 * Nothing here writes unless saveQhEntries is called, and that stays off until both flags are exactly on.
 */
import { supabase } from "../supabase";
import { qhCatalogsOn } from "../features";
import { catalogFetch } from "./http";
import { applyQhPdfPage, findQhPdfPage, readQhPdfPage } from "./qhPdf";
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
];

const INDEX_COLS =
  "id,house,sale_code,sale_name,sale_date,hip,sire,dam,foaling_year,sex,color,consignor,catalog_url,source_url,registered_name,fetched_at,breed,sale_year,page_no";

export type QhSearchHit = {
  /** The index row, so a result opens its own page. */
  id: string;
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

/** Quarter Horses whose sire or dam is the name typed. "Flying Cowboy" also finds the foals of Flying Cowboy 123. */
export async function qhFoalsOf(parent: string): Promise<QhSearchHit[]> {
  const key = qhNameKey(parent);
  if (!qhCatalogsOn() || key.length < 4) return [];
  try {
    const answers = await Promise.all(
      ["sire_key", "dam_key"].map((column) =>
        supabase.from("auction_hip_index").select(INDEX_COLS).eq("breed", "QH").ilike(column, `${key}%`).order("sale_date", { ascending: false }).limit(8),
      ),
    );
    const rows = answers.flatMap((answer) => (answer.error ? [] : (answer.data as IndexHit[])));
    return rows.slice(0, 8).map((row) => ({ ...hitFrom(row, { name: "", sire: "", dam: "", year: null }, null), matchReason: "sire_dam", note: "" }));
  } catch {
    return [];
  }
}

type IndexHit = {
  id: string;
  house: string;
  sale_code: string;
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
    for (const row of rows ?? []) found.set(`${row.house}:${row.sale_code}:${row.hip}`, row);
  };
  const nameKey = qhNameKey(name);
  const sireKey = qhNameKey(sire);
  const damKey = qhNameKey(dam);
  const horses = () => supabase.from("auction_hip_index").select(INDEX_COLS).eq("breed", "QH");
  const [named, parents] = await Promise.all([
    nameKey ? horses().eq("name_key", nameKey).limit(20) : null,
    sireKey && damKey ? horses().eq("sire_key", sireKey).eq("dam_key", damKey).limit(20)
      : sireKey ? horses().eq("sire_key", sireKey).limit(20)
      : damKey ? horses().eq("dam_key", damKey).limit(20)
      : null,
  ]);
  if (named && !named.error) take(named.data as IndexHit[]);
  if (parents && !parents.error) take(parents.data as IndexHit[]);
  return [...found.values()];
}

async function entriesFor(rows: IndexHit[]): Promise<QhEntry[]> {
  const hips = [...new Set(rows.map((row) => row.hip))];
  const sales = [...new Set(rows.map((row) => row.sale_code))];
  // Every sale numbers its hips from 1, so one hip number has a page in several books.
  const pages = await supabase.from("catalog_qh_pages").select("house,sale_code,hip,page_text,source_url,fetched_at,page_no").in("hip", hips).in("sale_code", sales).limit(200);
  if (pages.error || !pages.data) return [];
  const out: QhEntry[] = [];
  for (const row of rows) {
    const page = (pages.data as { house: string; sale_code: string; hip: string; page_text: string; source_url: string; fetched_at: string; page_no: number | null }[])
      .find((item) => item.house === row.house && item.sale_code === row.sale_code && item.hip === row.hip);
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
    });
  }
  return out;
}

function hitFrom(row: IndexHit, ask: { name: string; sire: string; dam: string; year: number | null }, resolved: { status: string; page: BuiltCatalog } | null): QhSearchHit {
  const named = qhNameKey(row.registered_name) && qhNameKey(row.registered_name) === qhNameKey(ask.name);
  const parents = !!ask.sire && !!ask.dam && qhNameKey(row.sire) === qhNameKey(ask.sire) && qhNameKey(row.dam) === qhNameKey(ask.dam);
  const exact = resolved?.status === "found" && named;
  return {
    id: row.id,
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

export async function builtQhForRow(row: { house: string; sale_code: string; hip: string; sale_name: string; source_url: string; catalog_url: string; sire: string; dam: string; registered_name?: string; fetched_at?: string; sale_date?: string | null; foaling_year?: number | null; sex?: string; color?: string; consignor?: string; page_no?: number | null; sale_year?: number | null }, options?: { stored?: boolean }): Promise<BuiltCatalog | null> {
  // Search stays behind the flag. A hip the reader already opened uses the page on file.
  if (!options?.stored && !qhCatalogsOn()) return null;
  const page = await supabase.from("catalog_qh_pages").select("page_text,source_url,fetched_at,page_no").eq("house", row.house).eq("sale_code", row.sale_code).eq("hip", row.hip).maybeSingle();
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
  };
  const saleRow = await supabase.from("catalog_sale_history").select("sale,hip,sale_date,price,buyer,consignor,source_url,fetched_at").eq("hip", row.hip).eq("source_url", entry.sourceUrl).limit(1);
  const sale = saleRow.data?.[0];
  const built = buildQhOwn(entry, sale ? {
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
  return withQhPdf(built, row.catalog_url || row.source_url || page.data.source_url, page.data.page_no, row.hip, entry.name);
}

const qhPdfCache = new Map<string, Buffer>();

/** The sale PDF supplies chart height and bold faces. A failed read leaves the text page as it was. */
async function withQhPdf(built: BuiltCatalog, url: string, pageNo: number | null, hip: string, name: string): Promise<BuiltCatalog> {
  // The suite opens stored pages without downloading the sale book.
  if (!url || process.env.NODE_ENV === "test") return built;
  try {
    let pdf = qhPdfCache.get(url);
    if (!pdf) {
      const file = await catalogFetch(url, { timeoutMs: 180_000, maxBytes: 64 * 1024 * 1024 });
      if (file.status !== 200 || file.body.subarray(0, 4).toString("latin1") !== "%PDF") return built;
      pdf = file.body;
      if (qhPdfCache.size > 8) qhPdfCache.clear();
      qhPdfCache.set(url, pdf);
    }
    const page = pageNo && pageNo > 0 ? pageNo : await findQhPdfPage(pdf, hip, name);
    const printed = page ? await readQhPdfPage(pdf, page) : null;
    return printed ? applyQhPdfPage(built, printed) : built;
  } catch {
    return built;
  }
}

export async function saveQhEntries(entries: QhEntry[], sales: QhSaleRow[] = []): Promise<number> {
  if (!qhCatalogsOn()) return 0;
  let saved = 0;
  for (const entry of entries) {
    const row = {
      house: entry.house,
      sale_code: entry.saleCode,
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
      // "Name Pending" is printed where a name will go. It isn't one, and dozens of horses share it.
      registered_name: entry.namedOnPage ? entry.name.slice(0, 80) : "",
      name_key: entry.namedOnPage ? qhNameKey(entry.name).slice(0, 80) : "",
      fetched_at: entry.fetchedAt,
      breed: "QH",
      sale_year: entry.saleYear,
      page_no: entry.page,
    };
    const existing = await supabase.from("auction_hip_index").select("id").eq("house", entry.house).eq("sale_code", entry.saleCode).eq("hip", entry.hip).maybeSingle();
    if (existing.error) continue;
    const written = existing.data
      ? await supabase.from("auction_hip_index").update(row).eq("id", existing.data.id)
      : await supabase.from("auction_hip_index").insert(row);
    if (written.error) continue;
    const page = {
      house: entry.house,
      sale_code: entry.saleCode,
      hip: entry.hip,
      page_no: entry.page,
      page_text: entry.text.slice(0, 100_000),
      source_url: entry.sourceUrl,
      fetched_at: entry.fetchedAt,
    };
    const have = await supabase.from("catalog_qh_pages").select("id").eq("house", entry.house).eq("sale_code", entry.saleCode).eq("hip", entry.hip).maybeSingle();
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
    // A whole book: up to 47 MB so far.
    const file = await catalogFetch(url, { timeoutMs: 180_000, maxBytes: 64 * 1024 * 1024 });
    const body = file.body.subarray(0, 4000).toString("latin1");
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
  const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const dir = await mkdtemp(path.join(tmpdir(), "qh-catalog-"));
  const file = path.join(dir, "book.pdf");
  await writeFile(file, body);
  return new Promise<string>((resolve, reject) => {
    execFile("pdftotext", ["-layout", file, "-"], { maxBuffer: 80_000_000 }, (error, stdout) => {
      if (error) reject(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "pdftotext is not installed here" : "the book could not be read"));
      else resolve(stdout);
    });
  }).finally(() => rm(dir, { recursive: true, force: true }).catch(() => undefined));
}

export function booksFromText(
  book: QhBook,
  texts: { url: string; text: string }[],
  resultsText: string,
  fetchedAt: string,
): { entries: QhEntry[]; sales: QhSaleRow[] } {
  const entries: QhEntry[] = [];
  for (const file of texts) {
    entries.push(...hipsFromQhBook(file.text, { ...book, sourceUrl: file.url, fetchedAt }));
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
let qhBooksDone = false;

/**
 * Reads the public Quarter Horse books that aren't in the index yet, in one background pass per start of the server.
 * True while that pass is running. A book that is already loaded is not downloaded again, and a book that can't be
 * read is named in the log (`scripts/qh-catalog-index.cjs --yes` loads it from a computer with pdftotext).
 * Tests do not start it. It does not write user accounts or horse records.
 */
export function scheduleQhBooks(): boolean {
  if (!qhCatalogsOn()) return false;
  if (process.env.NODE_ENV === "test" && (process.env.CATALOG_RESOLVE_ASYNC ?? "").trim().toLowerCase() !== "on") return false;
  if (!qhBooks) {
    qhBooks = indexConfiguredBooks()
      .catch((error: unknown) => console.error("[qh-catalogs] stopped:", error instanceof Error ? error.message : "failed"))
      .finally(() => {
        qhBooksDone = true;
      });
  }
  return !qhBooksDone;
}

/** A sale with rows in the index has been read. */
export async function qhBookLoaded(book: Pick<QhBook, "house" | "saleCode">): Promise<boolean> {
  const found = await supabase.from("auction_hip_index").select("id").eq("house", book.house).eq("sale_code", book.saleCode).limit(1);
  // When the index can't be read, don't start large downloads that couldn't be saved either.
  return !!found.error || !!found.data?.length;
}

async function canReadBooks(): Promise<boolean> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile("pdftotext", ["-v"], (error) => resolve((error as NodeJS.ErrnoException | null)?.code !== "ENOENT"));
  });
}

async function indexConfiguredBooks(): Promise<void> {
  const fetchedAt = new Date().toISOString();
  const waiting: QhBook[] = [];
  for (const book of QH_BOOKS) if (!(await qhBookLoaded(book))) waiting.push(book);
  if (!waiting.length) return;
  // Don't download a book this machine can't read.
  if (!(await canReadBooks())) return console.error(`[qh-catalogs] ${waiting.length} sale books are not loaded: pdftotext is not installed here`);
  for (const book of waiting) {
    const texts: { url: string; text: string }[] = [];
    for (const url of book.urls) {
      const got = await fetchQhBookText(url);
      if ("text" in got && got.text) texts.push({ url, text: got.text });
      else console.error(`[qh-catalogs] ${book.saleName}: ${"error" in got ? got.error : `skipped (${got.skipped || "no text"})`}`);
    }
    // Part of a sale would look complete and never be read again.
    if (texts.length < book.urls.length) continue;
    const built = booksFromText(book, texts, "", fetchedAt);
    await saveQhEntries(built.entries, built.sales);
  }
}
