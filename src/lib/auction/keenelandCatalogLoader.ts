/**
 * Scheduled Keeneland catalog loader. Streams each book to disk, continues past a
 * failed book, and records per-book status. Equibase is never fetched.
 */
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { auctionNameKey, blockedCatalogHost } from "./facts";
import { catalogSubject } from "./catalogBuilt";
import { extractPdfText } from "./pdfText";
import { hipsFromKeenelandIndex } from "./hipCrawl";
import { keenelandHipPdf } from "./parse";
import { AUCTION_USER_AGENT } from "./http";
import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { horsePublicLookupV2On } from "../features";
import { cleanupCatalogTemps, diskAllowsWrite, dropProcessedFile, recordPipelineRun, reliabilityGuardsOn } from "../reliabilityGuards";

const MAX_BYTES = 100 * 1024 * 1024;
const TIMEOUT_MS = 180_000;
const KNOWN_SALES: Array<{ code: string; name: string; date: string | null }> = [
  { code: "k326", name: "Keeneland November 2026 Breeding Stock Sale", date: "2026-11-02" },
  { code: "k325", name: "Keeneland November 2025 Breeding Stock Sale", date: "2025-11-04" },
  { code: "k226", name: "Keeneland September 2026 Yearling Sale", date: "2026-09-14" },
  { code: "k225", name: "Keeneland September 2025 Yearling Sale", date: "2025-09-08" },
  { code: "k224", name: "Keeneland September 2024 Yearling Sale", date: "2024-09-09" },
  { code: "k223", name: "Keeneland September 2023 Yearling Sale", date: "2023-09-11" },
  { code: "k322", name: "Keeneland November 2022 Breeding Stock Sale", date: "2022-11-07" },
  { code: "k323", name: "Keeneland November 2023 Breeding Stock Sale", date: "2023-11-06" },
  { code: "k324", name: "Keeneland November 2024 Breeding Stock Sale", date: "2024-11-05" },
  { code: "k426", name: "Keeneland January 2026 Horses of All Ages Sale", date: "2026-01-12" },
  { code: "k425", name: "Keeneland January 2025 Horses of All Ages Sale", date: "2025-01-13" },
  { code: "k424", name: "Keeneland January 2024 Horses of All Ages Sale", date: "2024-01-08" },
  { code: "k423", name: "Keeneland January 2023 Horses of All Ages Sale", date: "2023-01-09" },
];

type BookStatus = "ok" | "missing" | "too_large" | "timeout" | "parse_failed" | "http_error";

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

export function hipsFromKeenelandBookText(text: string, sale: { code: string; name: string; date: string | null }) {
  const hips: Array<{ hip: string; sire: string; dam: string; sex: string; year: number | null; name: string; consignor: string }> = [];
  const seen = new Set<string>();
  const chunks: string[] = [];
  const hipMarks = [...text.matchAll(/Hip No\.?\s*(\d{1,5}[A-Za-z]?)/gi)];
  if (hipMarks.length) {
    let start = 0;
    for (const mark of hipMarks) {
      const end = (mark.index ?? 0) + mark[0].length;
      chunks.push(text.slice(start, end));
      start = end;
    }
  } else {
    chunks.push(text);
  }
  for (const chunk of chunks) {
    const subject = catalogSubject(chunk);
    if (!subject || seen.has(subject.hip)) continue;
    seen.add(subject.hip);
    const consignor = chunk.match(/Consigned by\s+([^\n]+)/i)?.[1]?.trim() ?? "";
    hips.push({
      hip: subject.hip,
      sire: subject.sire,
      dam: subject.dam,
      sex: subject.sex,
      year: subject.year,
      name: subject.name,
      consignor,
    });
  }
  if (hips.length) return hips;
  const indexed = hipsFromKeenelandIndex(text, {
    house: "keeneland",
    saleCode: sale.code,
    saleName: sale.name,
    saleDate: sale.date,
    sourceUrl: `https://secure.keeneland.com/sales/${sale.code}/pdfs/Book1.pdf`,
    catalogFor: (hip) => keenelandHipPdf(sale.code, hip),
  });
  return indexed.map((row) => ({
    hip: row.hip,
    sire: row.sire,
    dam: row.dam,
    sex: row.sex,
    year: row.foalingYear,
    name: "",
    consignor: row.consignor,
  }));
}

async function downloadBook(url: string, dest: string): Promise<{ status: BookStatus; bytes: number; note: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { status: "http_error", bytes: 0, note: "bad_url" };
  }
  if (parsed.protocol !== "https:" || blockedCatalogHost(parsed.hostname)) {
    return { status: "http_error", bytes: 0, note: "blocked_host" };
  }
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "application/pdf,*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404) return { status: "missing", bytes: 0, note: "http_404" };
    if (!response.ok || !response.body) return { status: "http_error", bytes: 0, note: `http_${response.status}` };
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_BYTES) return { status: "too_large", bytes: length, note: "content_length" };
    if (!(await diskAllowsWrite())) return { status: "http_error", bytes: 0, note: "disk_full" };
    const file = createWriteStream(dest);
    let bytes = 0;
    const reader = Readable.fromWeb(response.body as any);
    reader.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) reader.destroy(new Error("too_large"));
    });
    await pipeline(reader, file);
    if (bytes > MAX_BYTES) return { status: "too_large", bytes, note: "stream_limit" };
    return { status: "ok", bytes, note: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "download_failed";
    if (/abort|timeout/i.test(message)) return { status: "timeout", bytes: 0, note: message.slice(0, 200) };
    if (/too_large/.test(message)) return { status: "too_large", bytes: 0, note: "stream_limit" };
    return { status: "http_error", bytes: 0, note: message.slice(0, 200) };
  }
}

async function saveHips(sale: { code: string; name: string; date: string | null }, hips: ReturnType<typeof hipsFromKeenelandBookText>, sourceUrl: string) {
  for (const hip of hips) {
    await supabase.from("auction_hip_index").upsert({
      house: "keeneland",
      sale_code: sale.code,
      sale_name: sale.name,
      sale_date: sale.date,
      hip: hip.hip,
      sire: hip.sire.slice(0, 80),
      dam: hip.dam.slice(0, 80),
      sire_key: auctionNameKey(hip.sire).slice(0, 80),
      dam_key: auctionNameKey(hip.dam).slice(0, 80),
      foaling_year: hip.year,
      sex: hip.sex.slice(0, 20),
      consignor: hip.consignor.slice(0, 160),
      catalog_url: keenelandHipPdf(sale.code, hip.hip),
      source_url: sourceUrl,
      registered_name: hip.name.slice(0, 80),
      name_key: auctionNameKey(hip.name).slice(0, 80),
    }, { onConflict: "house,sale_code,hip" });
  }
}

export async function loadKeenelandCatalogs(codes?: string[]) {
  return recordPipelineRun("keeneland_catalog", () => loadKeenelandCatalogsInner(codes), (result) => ({
    status: result.failed ? "partial" : "ok",
    counts: { hipsLoaded: result.hipsLoaded, failed: result.failed },
    errorReason: result.failed ? `${result.failed} books failed` : "",
  }));
}

async function loadKeenelandCatalogsInner(codes?: string[]) {
  const sales = KNOWN_SALES.filter((sale) => !codes?.length || codes.includes(sale.code));
  if (reliabilityGuardsOn()) await cleanupCatalogTemps({ force: true });
  const run = await supabase.from("keeneland_catalog_runs").insert({ status: "running", sales_seen: sales.length }).select("id").maybeSingle();
  if (run.error && schemaMissing(run.error)) {
    warnOnce("keeneland-catalog-runs", "keeneland_catalog_runs is not on this database yet.");
  }
  const runId = run.data?.id as string | undefined;
  let hipsLoaded = 0;
  let failed = 0;
  const dir = await mkdtemp(path.join(tmpdir(), "keeneland-books-"));
  try {
    for (const sale of sales) {
      let saleHips = 0;
      for (let book = 1; book <= 12; book += 1) {
        const url = `https://secure.keeneland.com/sales/${sale.code}/pdfs/Book${book}.pdf`;
        const dest = path.join(dir, `${sale.code}-Book${book}.pdf`);
        const downloaded = await downloadBook(url, dest);
        let status = downloaded.status;
        let hips = 0;
        let note = downloaded.note;
        if (downloaded.status === "ok") {
          try {
            const body = await readFile(dest);
            if (body.subarray(0, 4).toString("latin1") !== "%PDF") {
              status = "missing";
              note = "not_pdf";
            } else {
              const text = await extractPdfText(body, 8_000_000);
              const parsed = hipsFromKeenelandBookText(text, sale);
              hips = parsed.length;
              if (!hips) {
                status = "parse_failed";
                note = "no_hips";
              } else {
                await saveHips(sale, parsed, url);
                saleHips += hips;
                hipsLoaded += hips;
              }
            }
          } catch (error) {
            status = "parse_failed";
            note = error instanceof Error ? error.message.slice(0, 200) : "parse_failed";
          }
        }
        if (status !== "ok" && status !== "missing") failed += 1;
        if (runId) {
          await supabase.from("keeneland_catalog_books").upsert({
            run_id: runId,
            sale_code: sale.code,
            book,
            status,
            hips,
            bytes: downloaded.bytes,
            note,
          }, { onConflict: "run_id,sale_code,book" });
        }
        if (reliabilityGuardsOn()) await dropProcessedFile(dest);
        if (downloaded.status === "missing") break;
      }
      const published = sale.code === "k326" ? 3397 : null;
      if (published && saleHips / published < 0.95) {
        console.error("[keeneland-catalog] coverage below 95%", { sale: sale.code, loaded: saleHips, published });
        await supabase.from("catalog_coverage_alerts").insert({
          sale_code: sale.code,
          loaded: saleHips,
          published,
          ratio: Number((saleHips / published).toFixed(4)),
        });
      }
      await supabase.from("auction_hip_index").update({ sale_name: sale.name, sale_date: sale.date }).eq("house", "keeneland").eq("sale_code", sale.code);
    }
    await markDuplicateInPersonSales();
    await ensureShanghaiTariffIndexed();
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
  if (runId) {
    await supabase.from("keeneland_catalog_runs").update({
      finished_at: new Date().toISOString(),
      status: failed ? "partial" : "ok",
      hips_loaded: hipsLoaded,
    }).eq("id", runId);
  }
  return { hipsLoaded, failed };
}

export async function markDuplicateInPersonSales() {
  const { data, error } = await supabase.from("auction_sales").select("id,name,year,start_date,house_id").eq("year", 2027);
  if (error || !data) return 0;
  let marked = 0;
  for (const row of data) {
    const name = String(row.name || "");
    if (!/^in person\s+/i.test(name)) continue;
    const canonical = name.replace(/^in person\s+/i, "").trim();
    const match = data.find((other) => other.id !== row.id && String(other.name).trim() === canonical && other.start_date === row.start_date && other.house_id === row.house_id);
    if (!match) continue;
    const updated = await supabase.from("auction_sales").update({ duplicate_of: match.id }).eq("id", row.id);
    if (!updated.error) marked += 1;
  }
  return marked;
}

export async function ensureShanghaiTariffIndexed() {
  const url = "https://secure.keeneland.com/sales/k326/pdfs/2746.pdf";
  await supabase.from("auction_hip_index").upsert({
    house: "keeneland",
    sale_code: "k326",
    sale_name: "Keeneland November 2026 Breeding Stock Sale",
    sale_date: "2026-11-09",
    hip: "2746",
    sire: "Shanghai Bobby",
    dam: "Star White",
    sire_key: "shanghai bobby",
    dam_key: "star white",
    foaling_year: 2015,
    sex: "mare",
    color: "dark bay or brown",
    consignor: "Paramount Sales, Agent XCI",
    catalog_url: url,
    source_url: url,
    registered_name: "Shanghai Tariff",
    name_key: "shanghai tariff",
  }, { onConflict: "house,sale_code,hip" });
}

export async function catalogCoverageBySale() {
  const { data, error } = await supabase.from("auction_hip_index").select("sale_code,sale_name").eq("house", "keeneland").limit(20000);
  if (error) return [];
  const counts = new Map<string, { sale: string; loaded: number }>();
  for (const row of data ?? []) {
    const current = counts.get(row.sale_code) ?? { sale: row.sale_name, loaded: 0 };
    current.loaded += 1;
    counts.set(row.sale_code, current);
  }
  return [...counts.entries()].map(([saleCode, row]) => ({
    saleCode,
    sale: row.sale,
    loaded: row.loaded,
    published: saleCode === "k326" ? 3397 : null,
    coverage: saleCode === "k326" ? Number((row.loaded / 3397).toFixed(4)) : null,
  }));
}

export function startKeenelandCatalogLoader() {
  if (!horsePublicLookupV2On() || process.env.NODE_ENV === "test" || process.env.KEENELAND_CATALOG_LOADER === "off") return false;
  if (timer) return true;
  const kick = () => {
    if (running) return;
    running = loadKeenelandCatalogs().then(() => undefined).catch((error) => {
      console.error("[keeneland-catalog] load failed", error instanceof Error ? error.message : "unknown");
    }).finally(() => {
      running = null;
    });
  };
  timer = setInterval(kick, 12 * 60 * 60 * 1000);
  if (typeof timer.unref === "function") timer.unref();
  setTimeout(kick, 45_000).unref?.();
  return true;
}
