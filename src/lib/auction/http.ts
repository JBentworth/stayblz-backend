import { blockedCatalogHost } from "./facts";
import { crawlBlocked, robotsAllows } from "./robots";

export const AUCTION_USER_AGENT = "StayblzArchiveBot/1.0 (+https://stayblz-app.com)";

/** About one request every 2–3 seconds. Tests set AUCTION_FETCH_GAP_MS=0. */
export function auctionGapMs(): number {
  const raw = Number(process.env.AUCTION_FETCH_GAP_MS ?? 2500);
  if (!Number.isFinite(raw) || raw < 0) return 2500;
  return Math.min(raw, 30_000);
}

let http: typeof fetch = globalThis.fetch.bind(globalThis);
let chain: Promise<void> = Promise.resolve();
let lastAt = 0;
const robotsDecisions = new Map<string, (path: string) => boolean>();

async function robotsAllow(url: URL): Promise<boolean> {
  const key = url.origin;
  let decide = robotsDecisions.get(key);
  if (!decide) {
    const wait = Math.max(0, lastAt + auctionGapMs() - Date.now());
    if (wait) await sleep(wait);
    lastAt = Date.now();
    let status = 0;
    let body = "";
    try {
      const response = await http(key + "/robots.txt", {
        headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "text/plain" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      status = response.status;
      body = status === 200 ? (await response.text()).slice(0, 100_000) : "";
    } catch {
      status = 0;
    }
    if (crawlBlocked(status, body)) decide = () => false;
    else decide = (path: string) => robotsAllows(body, AUCTION_USER_AGENT, path);
    robotsDecisions.set(key, decide);
  }
  return decide(url.pathname);
}

/** Tests pass a stand-in. Pass null to put the real fetch back. */
export function useAuctionHttp(next: typeof fetch | null) {
  http = next ? next.bind(globalThis) : globalThis.fetch.bind(globalThis);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class CatalogFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogFetchError";
  }
}

export type CatalogResponse = { status: number; url: string; contentType: string; body: Buffer };

/** Sale-company book PDFs can be larger than a single hip. Other hosts stay at 20MB. */
export function catalogBodyCap(hostname: string): number {
  const host = hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (host === "heritageplace.com" || host === "catalogs.robinglenn.com" || host === "raceruidoso.com" || host === "nmhorsebreeders.com") {
    return 80 * 1024 * 1024;
  }
  return 20 * 1024 * 1024;
}

async function readCapped(response: Response, cap: number): Promise<Buffer> {
  const stream = response.body;
  if (!stream || typeof stream.getReader !== "function") {
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > cap) throw new CatalogFetchError("That catalog file is too large.");
    return body;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    size += step.value.byteLength;
    if (size > cap) {
      await reader.cancel();
      throw new CatalogFetchError("That catalog file is too large.");
    }
    chunks.push(step.value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/**
 * One catalog request at a time, with the Stayblz user agent, and up to three tries on a
 * timeout, a network error, or HTTP 429/5xx. 404 is final. Equibase is refused before the request.
 */
export async function catalogFetch(url: string): Promise<CatalogResponse> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CatalogFetchError("That catalog address is not a URL.");
  }
  if (parsed.protocol !== "https:" || blockedCatalogHost(parsed.hostname))
    throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
  const run = async () => {
    if (parsed.pathname !== "/robots.txt" && !(await robotsAllow(parsed)))
      throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
    const wait = Math.max(0, lastAt + auctionGapMs() - Date.now());
    if (wait) await sleep(wait);
    lastAt = Date.now();
    return fetchWithRetries(url);
  };
  const job = chain.then(run, run);
  chain = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

async function fetchWithRetries(url: string): Promise<CatalogResponse> {
  let last = "The catalog did not respond.";
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      await sleep(Math.max(auctionGapMs(), 1000 * 2 ** (attempt - 1)));
      lastAt = Date.now();
    }
    try {
      const host = (() => {
        try {
          return new URL(url).hostname;
        } catch {
          return "";
        }
      })();
      const response = await http(url, {
        headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(catalogBodyCap(host) > 20 * 1024 * 1024 ? 120_000 : 30_000),
      });
      const finalHost = (() => {
        try {
          return new URL(response.url || url).hostname;
        } catch {
          return "";
        }
      })();
      if (blockedCatalogHost(finalHost)) throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
      if (response.status === 403) {
        return { status: 403, url: response.url || url, contentType: response.headers.get("content-type") ?? "", body: Buffer.alloc(0) };
      }
      if (response.status === 429 || response.status >= 500) {
        last = `The catalog returned HTTP ${response.status}.`;
        const retryAfter = Number(response.headers.get("retry-after"));
        if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 30) {
          await sleep(retryAfter * 1000);
          lastAt = Date.now();
        }
        continue;
      }
      const cap = catalogBodyCap(finalHost);
      const body = await readCapped(response, cap);
      return {
        status: response.status,
        url: response.url || url,
        contentType: response.headers.get("content-type") ?? "",
        body,
      };
    } catch (error) {
      if (error instanceof CatalogFetchError) throw error;
      last = "The catalog did not respond.";
    }
  }
  throw new CatalogFetchError(last);
}

/** A HEAD, still through the same polite queue. Used to see if a walk video exists without downloading it. */
export async function catalogHead(url: string): Promise<number> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 0;
  }
  if (parsed.protocol !== "https:" || blockedCatalogHost(parsed.hostname)) return 0;
  const run = async () => {
    const wait = Math.max(0, lastAt + auctionGapMs() - Date.now());
    if (wait) await sleep(wait);
    lastAt = Date.now();
    try {
      const response = await http(url, {
        method: "HEAD",
        headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(20_000),
      });
      return response.status;
    } catch {
      return 0;
    }
  };
  const job = chain.then(run, run);
  chain = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}
