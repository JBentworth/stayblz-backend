/**
 * When the horse's own catalog page is missing, a relative's page can fill part of it.
 * Nothing here confirms the horse. A rebuilt page stays a suggestion.
 */
import { auctionNameKey } from "./facts";

export type CatalogFact = {
  name: string;
  sire: string;
  dam: string;
  year: number | null;
  hip: string;
  sale: string;
  url: string;
  fetchedAt: string;
  namedOnPage: boolean;
  coveringSire?: string;
};

export type FallbackKind = "exact" | "parents" | "full_sibling" | "maternal_half" | "paternal_half" | "dam";

export type ChosenCatalog = { fact: CatalogFact; kind: FallbackKind };

export function chooseCatalog(
  ask: { name: string; sire: string; dam: string; year: number | null },
  facts: CatalogFact[],
): ChosenCatalog | null {
  const exact = facts.find((fact) => exactPage(ask, fact));
  if (exact) return { fact: exact, kind: "exact" };
  const ranked = facts
    .map((fact) => ({ fact, kind: fallbackKind(ask, fact) }))
    .filter((row): row is ChosenCatalog => !!row.kind && row.kind !== "exact")
    .sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || b.fact.fetchedAt.localeCompare(a.fact.fetchedAt));
  return ranked[0] ?? null;
}

/** The newest page that shares this dam supplies the dam section. */
export function newestDamPage(dam: string, facts: CatalogFact[]): CatalogFact | null {
  const key = auctionNameKey(dam);
  if (!key) return null;
  return facts
    .filter((fact) => auctionNameKey(fact.dam) === key || auctionNameKey(fact.name) === key)
    .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt))[0] ?? null;
}

function exactPage(ask: { name: string; sire: string; dam: string; year: number | null }, fact: CatalogFact): boolean {
  if (!fact.namedOnPage || !ask.name) return false;
  if (auctionNameKey(fact.name) !== auctionNameKey(ask.name)) return false;
  if (ask.sire && auctionNameKey(fact.sire) !== auctionNameKey(ask.sire)) return false;
  if (ask.dam && auctionNameKey(fact.dam) !== auctionNameKey(ask.dam)) return false;
  if (ask.year != null && fact.year != null && ask.year !== fact.year) return false;
  return true;
}

function fallbackKind(ask: { name: string; sire: string; dam: string }, fact: CatalogFact): FallbackKind | null {
  const sire = auctionNameKey(ask.sire);
  const dam = auctionNameKey(ask.dam);
  const sameSire = !!sire && auctionNameKey(fact.sire) === sire;
  const sameDam = !!dam && auctionNameKey(fact.dam) === dam;
  const sameName = !!ask.name && fact.namedOnPage && auctionNameKey(fact.name) === auctionNameKey(ask.name);
  if (sameSire && sameDam && !fact.namedOnPage) return "parents";
  if (sameSire && sameDam && fact.namedOnPage && !sameName) return "full_sibling";
  if (sameDam && !sameSire) return "maternal_half";
  if (sameSire && !sameDam) return "paternal_half";
  if (dam && auctionNameKey(fact.name) === dam) return "dam";
  return null;
}

function kindRank(kind: FallbackKind): number {
  if (kind === "exact") return 0;
  if (kind === "parents") return 1;
  if (kind === "full_sibling") return 2;
  if (kind === "maternal_half") return 2;
  if (kind === "paternal_half") return 3;
  return 4;
}

/** Produce lines such as "HANSEN (c. by Tapit)" under the first dam. */
export function siblingNames(text: string, sire: string): string[] {
  const wanted = auctionNameKey(sire);
  if (!wanted) return [];
  const names: string[] = [];
  for (const match of text.matchAll(/\n\s*([A-Z][A-Za-z'’.-]+)\s+\([cfghr]\.\s+by\s+([^)]+)\)/g)) {
    if (auctionNameKey(match[2] ?? "") !== wanted) continue;
    const name = (match[1] ?? "").trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}
