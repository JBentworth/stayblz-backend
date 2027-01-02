/**
 * In-process FormFav dependency counts for GET /api/status.
 * Counts live FormFav HTTP calls and answers served from Stayblz's stored copy.
 * The API key is never recorded.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_EVENTS = 20_000;
const TOP_ENDPOINTS = 5;

type UsageEvent = { at: number; endpoint: string; kind: "call" | "store" };

const events: UsageEvent[] = [];

function endpointOf(value: string) {
  const text = value.trim();
  if (!text) return "/unknown";
  try {
    if (text.startsWith("http://") || text.startsWith("https://")) {
      const path = new URL(text).pathname.replace(/^\/v1(?=\/)/, "");
      return path || "/unknown";
    }
  } catch {
    return "/unknown";
  }
  return text.startsWith("/") ? text.slice(0, 80) : `/${text.slice(0, 79)}`;
}

function prune(now = Date.now()) {
  const oldest = now - DAY_MS;
  while (events.length && events[0].at < oldest) events.shift();
  while (events.length > MAX_EVENTS) events.shift();
}

function push(kind: UsageEvent["kind"], endpoint: string) {
  events.push({ at: Date.now(), endpoint: endpointOf(endpoint), kind });
  prune();
}

/** A live FormFav HTTP request left this process. */
export function noteFormFavCall(endpoint: string) {
  push("call", endpoint);
}

/** A FormFav-backed answer was served from Stayblz's stored copy. */
export function noteFormFavStore(endpoint: string) {
  push("store", endpoint);
}

/** Tests reset the in-process counts with the FormFav fetch stub. */
export function clearFormFavUsage() {
  events.length = 0;
}

export interface FormFavUsage {
  callsLastHour: number;
  calls24h: number;
  servedFromStoreLast24h: number;
  byEndpoint: Array<{ endpoint: string; calls: number }>;
}

/** GET /api/status: how many requests still needed FormFav. */
export function formFavUsage(): FormFavUsage {
  const now = Date.now();
  prune(now);
  const hour = now - HOUR_MS;
  let callsLastHour = 0;
  let calls24h = 0;
  let servedFromStoreLast24h = 0;
  const byEndpoint = new Map<string, number>();
  for (const event of events) {
    if (event.kind === "store") {
      servedFromStoreLast24h += 1;
      continue;
    }
    calls24h += 1;
    if (event.at >= hour) callsLastHour += 1;
    byEndpoint.set(event.endpoint, (byEndpoint.get(event.endpoint) ?? 0) + 1);
  }
  return {
    callsLastHour,
    calls24h,
    servedFromStoreLast24h,
    byEndpoint: [...byEndpoint.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, TOP_ENDPOINTS)
      .map(([endpoint, calls]) => ({ endpoint, calls })),
  };
}
