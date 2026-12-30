/**
 * Stayblz catalog page assembled in printed sale-book format.
 * Every line carries the stored source it came from. Unknown stays empty.
 */

export type HorseKind = "owner" | "racing" | "stayblz";
export type CatalogPageKind = "official_recreation" | "stayblz_generated";
export type CatalogPageStatus = "ready" | "incomplete" | "conflict";

export type CatalogSource = {
  kind: "database" | "official_catalog" | "public_citation";
  label: string;
  url: string | null;
  table?: string;
};

export type CatalogSpan = { text: string; bold: boolean; italic: boolean };

export type CatalogLine = {
  text: string;
  kind: "lead" | "entry" | "footer" | "header" | "bracket";
  indent: number;
  spans: CatalogSpan[];
  source: CatalogSource;
};

export type CatalogSection = {
  id: string;
  label: string;
  lines: CatalogLine[];
};

export type HorseIdentity = {
  name: string;
  sire: string;
  dam: string;
  foalYear: number | null;
};

export type GeneratedCatalogPage = {
  kind: CatalogPageKind;
  identity: HorseIdentity;
  header: {
    name: string;
    sex: string;
    color: string;
    foaled: string;
    consignor: string;
    sale: string;
    hip: string;
    barn: string;
    printed: string[];
  };
  bracket: { role: string; name: string; year: string }[];
  /** Sale-book blocks in printed order. The frontend renders these lines exactly. */
  blocks: CatalogSection[];
  sections: CatalogSection[];
  /** Canonical printed lines. Official recreations must match these with 0 differences. */
  printedLines: string[];
  officialUrl: string | null;
  printedText: string;
  emphasisKnown: boolean;
};

export type CatalogChecklist = {
  identityName: boolean;
  identitySire: boolean;
  identityDam: boolean;
  identityFoalYear: boolean;
  header: boolean;
  pedigree: boolean;
  sireParagraph: boolean;
  firstDam: boolean;
  secondDam: boolean;
  thirdDam: boolean;
  raceOrProduce: boolean;
  footer: boolean;
  noPlaceholders: boolean;
  sourcesPresent: boolean;
  blackTypeCited: boolean;
  emphasisKnown: boolean;
  lineDiffZero: boolean;
  fullSireParagraph: boolean;
  firstDamProduce: boolean;
};

export type CatalogValidation = {
  status: CatalogPageStatus;
  reasons: string[];
  checklist: CatalogChecklist;
};

export type CatalogPageField = {
  ready: boolean;
  url: string | null;
  kind: CatalogPageKind | null;
};

export const PLACEHOLDER = /\b(unknown|tbd|n\/a|not available|placeholder|name pending|\?\?\?)\b/i;

export function foldName(value: string): string {
  return value
    .replace(/\s*\([A-Za-z]{2,3}\)\s*$/g, "")
    .replace(/\s+si\s+\d{2,3}\s*$/i, "")
    .replace(/['’.]/g, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function namesMatch(left: string, right: string): boolean {
  const a = foldName(left);
  const b = foldName(right);
  return !!a && a === b;
}

export function catalogPageUrl(horseId: string): string {
  return `/api/horses/${horseId}/catalog-page`;
}

export function emptyCatalogField(): CatalogPageField {
  return { ready: false, url: null, kind: null };
}
