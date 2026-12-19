/**
 * Catalog and result writes only fill a blank. A later sync does not replace a stored
 * pedigree field or a stored sale result.
 */

export function keptText(prior: unknown, next: unknown, max: number) {
  const before = typeof prior === "string" ? prior.trim() : "";
  const incoming = typeof next === "string" ? next.trim() : "";
  return (before || incoming).slice(0, max);
}

export function keptNumber(prior: unknown, next: unknown) {
  if (typeof prior === "number" && Number.isFinite(prior)) return prior;
  if (typeof next === "number" && Number.isFinite(next)) return next;
  return null;
}

export function keptResult<T extends { status?: unknown; price?: unknown; buyer?: unknown }>(prior: T | null, next: T) {
  if (!prior) return next;
  return {
    ...next,
    status: prior.status || next.status,
    price: prior.price ?? next.price ?? null,
    buyer: keptText(prior.buyer, next.buyer, 160),
  };
}
