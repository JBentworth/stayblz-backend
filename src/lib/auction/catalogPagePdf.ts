/**
 * One catalog page as a small PDF the Stayblz app can show.
 * The source file is fetched only from a known auction-house host, or read from the private catalog bucket.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { supabase } from "../supabase";
import { CATALOG_BUCKET } from "./storage";
import { catalogHostAllowed } from "./hipCrawl";

export const CATALOG_PAGE_MISSING = "Catalog page not on file for this hip.";
export const CATALOG_PDF_HOSTS = [
  "heritageplace.com",
  "secure.keeneland.com",
  "keeneland.com",
  "magicmillions.com.au",
  "fasigtipton.com",
  "obssales.com",
  "obscatalog.com",
  "tattersalls.com",
  "ctba.com",
  "robinglenn.com",
  "losalamitosequinesale.com",
  "raceruidoso.com",
];

const SOURCE_DIR = "/tmp/stayblz-catalog-pdfs";
const PAGE_DIR = "/tmp/stayblz-catalog-pages";
const MAX_SOURCE_BYTES = 45 * 1024 * 1024;
const MAX_PAGE_FILES = 400;
const MAX_PAGE_BYTES = 80 * 1024 * 1024;
const MAX_SOURCE_FILES = 40;
const MAX_SOURCE_TOTAL_BYTES = 300 * 1024 * 1024;
const sourceInflight = new Map<string, Promise<Buffer>>();

export class CatalogPageError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function hostAllowed(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  if (CATALOG_PDF_HOSTS.some((root) => host === root || host.endsWith(`.${root}`))) return true;
  const supabaseHost = (() => {
    try {
      return new URL(process.env.SUPABASE_URL ?? "").hostname.toLowerCase();
    } catch {
      return "";
    }
  })();
  return host === supabaseHost || host.endsWith(".supabase.co");
}

/** True only for an https catalog URL on a known auction house. Used by the built-page PDF proxy. */
export function builtPdfUrlAllowed(raw: string) {
  if (!catalogHostAllowed(raw)) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    return hostAllowed(url.hostname) && !url.hostname.toLowerCase().endsWith("supabase.co");
  } catch {
    return false;
  }
}

/** True only for an https catalog URL on a known auction house or Supabase storage. */
export function catalogPdfUrlAllowed(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    return hostAllowed(url.hostname);
  } catch {
    return false;
  }
}

function hipNumber(hip: string, hipNum?: number | null) {
  if (typeof hipNum === "number" && Number.isInteger(hipNum) && hipNum > 0) return hipNum;
  const parsed = Number(String(hip).replace(/[^0-9]/g, ""));
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

function pageFragment(url: string) {
  const match = /#page=(\d{1,5})\b/i.exec(url);
  return match ? Number(match[1]) : null;
}

function clampPage(page: number, pageCount?: number) {
  const safe = Number.isInteger(page) && page > 0 ? page : 1;
  if (!pageCount || pageCount < 1) return safe;
  return Math.min(Math.max(safe, 1), pageCount);
}

/** 1-based page for this hip. pageCount, when known, keeps the result inside the file. */
export function catalogPageNumber(
  input: { hip: string; hipNum?: number | null; url: string; storedPage?: number | null },
  pageCount?: number,
) {
  const stored = Number(input.storedPage);
  if (Number.isInteger(stored) && stored > 0) return clampPage(stored, pageCount);
  const fragment = pageFragment(input.url);
  if (fragment) return clampPage(fragment, pageCount);
  const hip = hipNumber(input.hip, input.hipNum);
  const url = input.url;
  if (/\/pdfs\/[^/]+\.pdf(?:$|[?#])/i.test(url)) return 1;
  if (/SessionOne\.pdf/i.test(url)) return clampPage(hip + 2, pageCount);
  if (/SessionTwo\.pdf/i.test(url)) return clampPage(hip - 353, pageCount);
  if (/SessionThree\.pdf/i.test(url)) return clampPage(hip - 709, pageCount);
  if (/27GPR_CataloguePDF\.pdf/i.test(url) || /magicmillions\.com\.au/i.test(url)) return clampPage(hip + 1, pageCount);
  return clampPage(1, pageCount);
}

export function singleHipPdf(url: string) {
  return /\/pdfs\/[^/]+\.pdf(?:$|[?#])/i.test(url);
}

function cacheName(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

async function readCached(dir: string, key: string) {
  try {
    return await readFile(path.join(dir, cacheName(key)));
  } catch {
    return null;
  }
}

async function writeCached(dir: string, key: string, body: Buffer) {
  await mkdir(dir, { recursive: true });
  // Written beside its place, then moved in: a reader never gets half a file.
  const target = path.join(dir, cacheName(key));
  const part = `${target}.${randomUUID()}.part`;
  try {
    await writeFile(part, body);
    await rename(part, target);
  } catch (error) {
    await unlink(part).catch(() => undefined);
    throw error;
  }
}

/** Deletes the oldest files until the folder is inside both limits. The server's disk is small. */
export async function trimCache(dir: string, maxFiles: number, maxBytes: number) {
  await mkdir(dir, { recursive: true });
  const names = await readdir(dir);
  const files = [];
  for (const name of names) {
    const full = path.join(dir, name);
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) files.push({ full, mtime: info.mtimeMs, size: info.size });
  }
  files.sort((a, b) => a.mtime - b.mtime);
  let bytes = files.reduce((sum, file) => sum + file.size, 0);
  while (files.length > maxFiles || bytes > maxBytes) {
    const oldest = files.shift();
    if (!oldest) break;
    bytes -= oldest.size;
    await unlink(oldest.full).catch(() => undefined);
  }
}

const trimPageCache = () => trimCache(PAGE_DIR, MAX_PAGE_FILES, MAX_PAGE_BYTES);
const trimSourceCache = () => trimCache(SOURCE_DIR, MAX_SOURCE_FILES, MAX_SOURCE_TOTAL_BYTES);

async function downloadCatalog(url: string) {
  if (!catalogPdfUrlAllowed(url)) throw new CatalogPageError(400, "That catalog address is not one Stayblz will fetch.");
  let current = url.split("#")[0];
  for (let hop = 0; hop < 4; hop += 1) {
    const response = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(90_000),
      headers: { Accept: "application/pdf,*/*", "User-Agent": "StayblzArchiveBot/1.0 (+https://stayblz-app.com)" },
    });
    if (response.status >= 300 && response.status < 400) {
      const next = response.headers.get("location");
      if (!next) throw new CatalogPageError(502, "The catalog page could not be read.");
      current = new URL(next, current).toString();
      if (!catalogPdfUrlAllowed(current)) throw new CatalogPageError(400, "That catalog address is not one Stayblz will fetch.");
      continue;
    }
    if (!response.ok) throw new CatalogPageError(502, "The catalog page could not be read.");
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length < 5 || body.length > MAX_SOURCE_BYTES || body.subarray(0, 4).toString("latin1") !== "%PDF")
      throw new CatalogPageError(502, "The catalog page could not be read.");
    return body;
  }
  throw new CatalogPageError(400, "That catalog address is not one Stayblz will fetch.");
}

async function sourcePdf(url: string, storagePath?: string | null) {
  const key = storagePath || url.split("#")[0];
  const cached = await readCached(SOURCE_DIR, key);
  if (cached) return cached;
  const running = sourceInflight.get(key);
  if (running) return running;
  const job = (async () => {
    if (storagePath) {
      const stored = await supabase.storage.from(CATALOG_BUCKET).download(storagePath);
      if (!stored.error && stored.data) {
        const body = Buffer.from(await stored.data.arrayBuffer());
        if (body.subarray(0, 4).toString("latin1") === "%PDF") {
          await writeCached(SOURCE_DIR, key, body);
          await trimSourceCache();
          return body;
        }
      }
    }
    const body = await downloadCatalog(url);
    await writeCached(SOURCE_DIR, key, body);
    await trimSourceCache();
    return body;
  })().finally(() => sourceInflight.delete(key));
  sourceInflight.set(key, job);
  return job;
}

let extracting: Promise<unknown> = Promise.resolve();

/** Copy one page into a new PDF. A one-page source is returned unchanged. One at a time: a whole catalog is up to 45 MB in memory. */
export function extractCatalogPage(source: Buffer, pageNumber: number) {
  const work = extracting.then(() => copyPage(source, pageNumber));
  extracting = work.catch(() => undefined);
  return work;
}

async function copyPage(source: Buffer, pageNumber: number) {
  const pdf = await PDFDocument.load(source, { ignoreEncryption: true });
  const pageCount = pdf.getPageCount();
  const page = clampPage(pageNumber, pageCount);
  if (pageCount === 1) return { bytes: source, pageNumber: 1, pageCount };
  const out = await PDFDocument.create();
  const [copied] = await out.copyPages(pdf, [page - 1]);
  out.addPage(copied);
  return { bytes: Buffer.from(await out.save()), pageNumber: page, pageCount };
}

export async function catalogPagePdfForHip(hipId: string) {
  const hip = await supabase
    .from("auction_hips")
    .select("id,sale_id,hip,hip_num,source_pdf_url,private_storage_path")
    .eq("id", hipId)
    .maybeSingle();
  if (hip.error) throw hip.error;
  if (!hip.data) throw new CatalogPageError(404, "Hip not found.");
  const url = String(hip.data.source_pdf_url ?? "").trim();
  if (!url && !hip.data.private_storage_path) throw new CatalogPageError(404, CATALOG_PAGE_MISSING);
  if (url && !catalogPdfUrlAllowed(url)) throw new CatalogPageError(400, "That catalog address is not one Stayblz will fetch.");
  const pageKey = `${hip.data.id}:${url}:${hip.data.private_storage_path ?? ""}`;
  const cached = await readCached(PAGE_DIR, pageKey);
  const planned = catalogPageNumber({
    hip: String(hip.data.hip ?? ""),
    hipNum: hip.data.hip_num,
    url,
    storedPage: null,
  });
  if (cached) return { bytes: cached, pageNumber: planned, hip: String(hip.data.hip ?? "") };
  const source = await sourcePdf(url, hip.data.private_storage_path);
  if (singleHipPdf(url)) {
    await writeCached(PAGE_DIR, pageKey, source);
    await trimPageCache();
    return { bytes: source, pageNumber: 1, hip: String(hip.data.hip ?? "") };
  }
  const extracted = await extractCatalogPage(source, planned);
  await writeCached(PAGE_DIR, pageKey, extracted.bytes);
  await trimPageCache();
  return { bytes: extracted.bytes, pageNumber: extracted.pageNumber, hip: String(hip.data.hip ?? "") };
}
