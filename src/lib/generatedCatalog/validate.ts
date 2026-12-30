/**
 * Completeness and confidence checklist for a generated catalog page.
 * An official recreation is ready only when its lines match the printed PDF with 0 differences.
 * A Stayblz-generated page needs a full sire paragraph, 1st dam with known produce, 2nd dam,
 * and a race or produce record.
 */
import {
  PLACEHOLDER,
  namesMatch,
  type CatalogChecklist,
  type CatalogValidation,
  type GeneratedCatalogPage,
  type HorseIdentity,
} from "./model";
import { flattenBlocks, lineDiff } from "./printed";

function section(page: GeneratedCatalogPage, id: string) {
  const blocks = page.blocks?.length ? page.blocks : page.sections;
  return blocks.find((row) => row.id === id && row.lines.some((line) => line.text.trim()));
}

function blocksOf(page: GeneratedCatalogPage) {
  return page.blocks?.length ? page.blocks : page.sections;
}

function lineSourcesOk(page: GeneratedCatalogPage): boolean {
  const lines = blocksOf(page).flatMap((row) => row.lines).filter((line) => line.text.trim());
  if (!lines.length) return false;
  return lines.every((line) => {
    const source = line.source;
    if (!source?.label?.trim()) return false;
    if (source.kind === "official_catalog") return !!(source.url && source.url.startsWith("https://"));
    if (source.kind === "public_citation") return !!(source.url && source.url.startsWith("https://"));
    return source.kind === "database";
  });
}

function hasPlaceholder(page: GeneratedCatalogPage): boolean {
  const bits = [
    page.identity.name,
    page.identity.sire,
    page.identity.dam,
    page.header.name,
    page.header.consignor,
    ...page.bracket.map((row) => row.name),
    ...blocksOf(page).flatMap((row) => row.lines.map((line) => line.text)),
  ];
  return bits.some((text) => PLACEHOLDER.test(text));
}

function sireText(page: GeneratedCatalogPage): string {
  return section(page, "sire")?.lines.map((line) => line.text).join(" ") ?? "";
}

function fullSireParagraph(page: GeneratedCatalogPage): boolean {
  const text = sireText(page).replace(/\s+/g, " ").trim();
  if (!/^By\s+\S+/i.test(text)) return false;
  if (page.kind === "official_recreation") return text.length >= 40;
  return text.length >= 80 && !/^By\s+[A-Z0-9'’.\- ]+\.?$/i.test(text);
}

function firstDamProduceOk(page: GeneratedCatalogPage): boolean {
  const dam = section(page, "dam-1");
  if (!dam) return false;
  if (page.kind === "official_recreation") return dam.lines.length > 0;
  const produce = dam.lines.filter((line) => line.kind === "entry" || line.indent > 0);
  return produce.every((line) => !!line.source?.label?.trim());
}

function sireIsBold(page: GeneratedCatalogPage): boolean {
  const sire = section(page, "sire");
  if (!sire) return false;
  const spans = sire.lines.flatMap((line) => line.spans).filter((span) => span.text.trim());
  return spans.length > 0 && spans.every((span) => span.bold);
}

export function officialLineDiff(page: GeneratedCatalogPage) {
  return lineDiff(flattenBlocks(blocksOf(page)), page.printedLines ?? []);
}

export function validateCatalogPage(page: GeneratedCatalogPage, expected: HorseIdentity): CatalogValidation {
  const reasons: string[] = [];
  const official = page.kind === "official_recreation";
  const diff = official ? officialLineDiff(page) : { differences: 0, missing: [], extra: [], changed: [] };

  const identitySire = namesMatch(page.identity.sire, expected.sire);
  const identityDam = namesMatch(page.identity.dam, expected.dam);
  const identityFoalYear = expected.foalYear != null && page.identity.foalYear === expected.foalYear;
  const unnamedPage = !page.identity.name || /^(unnamed|agent|dark bay|bay|chestnut|gray|grey)\b/i.test(page.identity.name);
  const identityName = namesMatch(page.identity.name, expected.name) || (!expected.name && !!page.identity.name) || (unnamedPage && identitySire && identityDam);

  if (expected.name && page.identity.name && !namesMatch(page.identity.name, expected.name) && !/^unnamed\b/i.test(expected.name) && !unnamedPage) {
    reasons.push("Horse name does not match the stored identity.");
  }
  if (expected.sire && page.identity.sire && !identitySire) reasons.push("Sire does not match the stored identity.");
  if (expected.dam && page.identity.dam && !identityDam) reasons.push("Dam does not match the stored identity.");
  if (expected.foalYear != null && page.identity.foalYear != null && page.identity.foalYear !== expected.foalYear) {
    reasons.push("Foal year does not match the stored identity.");
  }

  const conflict = reasons.length > 0;
  if (!expected.name || /^pending\b/i.test(expected.name)) reasons.push("Horse name is missing.");
  if (!expected.sire) reasons.push("Sire is missing.");
  if (!expected.dam) reasons.push("Dam is missing.");
  if (expected.foalYear == null) reasons.push("Foal year is missing.");
  if (!page.identity.name) reasons.push("Page identity name is missing.");
  if (!page.identity.sire) reasons.push("Page identity sire is missing.");
  if (!page.identity.dam) reasons.push("Page identity dam is missing.");
  if (page.identity.foalYear == null) reasons.push("Page identity foal year is missing.");

  const printed = (page.printedLines ?? []).join("\n") || page.printedText || "";
  const checklist: CatalogChecklist = {
    identityName: identityName && !!page.identity.name,
    identitySire: identitySire && !!page.identity.sire,
    identityDam: identityDam && !!page.identity.dam,
    identityFoalYear: identityFoalYear,
    header: !!(page.header.name || page.header.sale || page.header.printed.length || section(page, "header")),
    pedigree: page.bracket.filter((row) => row.name.trim()).length >= 2 || !!section(page, "pedigree") || (!!page.identity.sire && !!page.identity.dam),
    sireParagraph: !!section(page, "sire"),
    firstDam: !!section(page, "dam-1"),
    secondDam: official ? (!/\b2nd dam\b/i.test(printed) || !!section(page, "dam-2")) : !!section(page, "dam-2"),
    thirdDam: official ? (!/\b3rd dam\b/i.test(printed) || !!section(page, "dam-3")) : true,
    raceOrProduce: official
      ? (!/\bRace Record\b/i.test(printed) || !!section(page, "race")) && (!/\bProduce Record\b/i.test(printed) || !!section(page, "produce"))
      : !!(section(page, "race") || section(page, "produce")),
    footer: official ? (!/\bHip No\.?\b/i.test(printed) || !!page.header.hip || !!section(page, "footer")) : true,
    noPlaceholders: !hasPlaceholder(page),
    sourcesPresent: lineSourcesOk(page),
    blackTypeCited: official ? page.emphasisKnown : true,
    emphasisKnown: official ? page.emphasisKnown : true,
    lineDiffZero: official ? diff.differences === 0 && (page.printedLines?.length ?? 0) > 0 : true,
    fullSireParagraph: fullSireParagraph(page),
    firstDamProduce: firstDamProduceOk(page),
  };

  if (!checklist.header) reasons.push("Sale-book header is missing.");
  if (!checklist.pedigree) reasons.push("Pedigree box is missing.");
  if (!checklist.sireParagraph) reasons.push("Sire paragraph is missing.");
  if (!checklist.fullSireParagraph) reasons.push("The full sire paragraph is missing.");
  if (!checklist.firstDam) reasons.push("1st dam is missing.");
  if (!checklist.firstDamProduce) reasons.push("1st dam produce is missing a source.");
  if (!checklist.secondDam) reasons.push("2nd dam is missing.");
  if (!checklist.thirdDam) reasons.push("3rd dam is missing.");
  if (!checklist.raceOrProduce) reasons.push("Race record or produce record is missing.");
  if (!checklist.footer) reasons.push("Footer lines are missing.");
  if (!checklist.noPlaceholders) reasons.push("Unknown placeholders are present.");
  if (!checklist.sourcesPresent) reasons.push("One or more lines have no stored source.");
  if (official && !checklist.emphasisKnown) reasons.push("Black type was not read from the printed catalog fonts.");
  if (official && checklist.sireParagraph && !sireIsBold(page)) reasons.push("The sire paragraph is not bold as printed.");
  if (official && !checklist.lineDiffZero) {
    reasons.push(`Official recreation differs from the printed PDF on ${diff.differences} line${diff.differences === 1 ? "" : "s"}.`);
  }

  const unique = [...new Set(reasons)];
  if (conflict) return { status: "conflict", reasons: unique, checklist };
  const ready = Object.values(checklist).every(Boolean) && unique.length === 0;
  return { status: ready ? "ready" : "incomplete", reasons: unique, checklist };
}

/** A not-ready page is never a catalog payload. */
export function readyPageOrNull(page: GeneratedCatalogPage | null, validation: CatalogValidation | null): GeneratedCatalogPage | null {
  if (!page || !validation || validation.status !== "ready") return null;
  return page;
}
