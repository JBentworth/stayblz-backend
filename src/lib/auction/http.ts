import { blockedCatalogHost } from "./facts";
import { hostRobotsAllow } from "./robots";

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

export async function robotsAllow(url: URL): Promise<boolean> {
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
    decide = (path: string) => hostRobotsAllow(status, body, AUCTION_USER_AGENT, path);
    robotsDecisions.set(key, decide);
  }
  return decide(url.pathname);
}

/** Tests drop a remembered robots answer so the next fetch reads robots.txt again. */
export function clearRobotsCache() {
  robotsDecisions.clear();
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

/**
 * One catalog request at a time, with the Stayblz user agent, and up to three tries on a
 * timeout, a network error, or HTTP 429/5xx. 404 is final. Equibase is refused before the request.
 */
export async function catalogFetch(url: string, options?: { maxBytes?: number; timeoutMs?: number }): Promise<CatalogResponse> {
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
    return fetchWithRetries(url, options);
  };
  const job = chain.then(run, run);
  chain = job.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

async function fetchWithRetries(url: string, options?: { maxBytes?: number; timeoutMs?: number }): Promise<CatalogResponse> {
  const maxBytes = options?.maxBytes ?? 20 * 1024 * 1024;
  const timeoutMs = options?.timeoutMs ?? 30_000;
  let last = "The catalog did not respond.";
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) {
      await sleep(Math.max(auctionGapMs(), 1000 * 2 ** (attempt - 1)));
      lastAt = Date.now();
    }
    try {
      const response = await http(url, {
        headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const finalHost = (() => {
        try {
          return new URL(response.url || url).hostname;
        } catch {
          return "";
        }
      })();
      if (blockedCatalogHost(finalHost)) throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
      if (response.status === 429 || response.status >= 500) {
        last = `The catalog returned HTTP ${response.status}.`;
        const retryAfter = Number(response.headers.get("retry-after"));
        if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 30) {
          await sleep(retryAfter * 1000);
          lastAt = Date.now();
        }
        continue;
      }
      const body = Buffer.from(await response.arrayBuffer());
      if (body.length > maxBytes) throw new CatalogFetchError("That catalog file is too large.");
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

/**
 * One catalog read that does not wait on the shared queue.
 * A hung book download must not keep every other horse pending.
 */
export async function catalogGet(url: string, timeoutMs = 12_000): Promise<CatalogResponse> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CatalogFetchError("That catalog address is not a URL.");
  }
  if (parsed.protocol !== "https:" || blockedCatalogHost(parsed.hostname))
    throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
  if (!(await robotsAllow(parsed))) throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
  const response = await http(url, {
    headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "*/*" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const finalHost = (() => {
    try {
      return new URL(response.url || url).hostname;
    } catch {
      return "";
    }
  })();
  if (blockedCatalogHost(finalHost)) throw new CatalogFetchError("That catalog address is not one Stayblz will fetch.");
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > 12 * 1024 * 1024) throw new CatalogFetchError("That catalog file is too large.");
  return {
    status: response.status,
    url: response.url || url,
    contentType: response.headers.get("content-type") ?? "",
    body,
  };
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
