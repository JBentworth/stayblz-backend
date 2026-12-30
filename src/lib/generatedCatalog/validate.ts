/**
 * Completeness and confidence checklist for a generated catalog page.
 * A page is ready only when identity matches, required sections are present,
 * no unknown placeholders remain, and every line has a stored source.
 */
import {
  PLACEHOLDER,
  namesMatch,
  type CatalogChecklist,
  type CatalogValidation,
  type GeneratedCatalogPage,
  type HorseIdentity,
} from "./model";

function section(page: GeneratedCatalogPage, id: string) {
  return page.sections.find((row) => row.id === id && row.lines.some((line) => line.text.trim()));
}

function printedHas(page: GeneratedCatalogPage, pattern: RegExp): boolean {
  return pattern.test(page.printedText || page.sections.map((row) => row.lines.map((line) => line.text).join("\n")).join("\n"));
}

function lineSourcesOk(page: GeneratedCatalogPage): boolean {
  const lines = page.sections.flatMap((row) => row.lines).filter((line) => line.text.trim());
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
    ...page.sections.flatMap((row) => row.lines.map((line) => line.text)),
  ];
  return bits.some((text) => PLACEHOLDER.test(text));
}

function sireIsBold(page: GeneratedCatalogPage): boolean {
  const sire = section(page, "sire");
  if (!sire) return false;
  const spans = sire.lines.flatMap((line) => line.spans).filter((span) => span.text.trim());
  return spans.length > 0 && spans.every((span) => span.bold);
}

export function validateCatalogPage(page: GeneratedCatalogPage, expected: HorseIdentity): CatalogValidation {
  const reasons: string[] = [];
  const official = page.kind === "official_recreation";
  const printedSecond = official ? printedHas(page, /\b2nd dam\b/i) : true;
  const printedThird = official ? printedHas(page, /\b3rd dam\b/i) : true;
  const printedFooter = official ? printedHas(page, /\bHip No\.?\b/i) || !!page.header.hip : true;
  const printedRace = printedHas(page, /\bRace Record\b/i);
  const printedProduce = printedHas(page, /\bProduce Record\b/i);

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

  const checklist: CatalogChecklist = {
    identityName: identityName && !!page.identity.name,
    identitySire: identitySire && !!page.identity.sire,
    identityDam: identityDam && !!page.identity.dam,
    identityFoalYear: identityFoalYear,
    header: !!(page.header.name || page.header.sale || page.header.printed.length),
    pedigree: page.bracket.filter((row) => row.name.trim()).length >= 2 || (!!page.identity.sire && !!page.identity.dam),
    sireParagraph: !!section(page, "sire"),
    firstDam: !!section(page, "dam-1"),
    secondDam: printedSecond ? !!section(page, "dam-2") : true,
    thirdDam: printedThird ? !!section(page, "dam-3") : true,
    raceOrProduce: official
      ? (!printedRace || !!section(page, "race")) && (!printedProduce || !!section(page, "produce"))
      : !!(section(page, "race") || section(page, "produce")),
    footer: printedFooter ? !!(page.header.hip || section(page, "footer") || page.header.printed.some((line) => /hip/i.test(line))) : true,
    noPlaceholders: !hasPlaceholder(page),
    sourcesPresent: lineSourcesOk(page),
    blackTypeCited: official ? page.emphasisKnown : true,
    emphasisKnown: official ? page.emphasisKnown : true,
  };

  if (!checklist.header) reasons.push("Sale-book header is missing.");
  if (!checklist.pedigree) reasons.push("Pedigree box is missing.");
  if (!checklist.sireParagraph) reasons.push("Sire paragraph is missing.");
  if (!checklist.firstDam) reasons.push("1st dam is missing.");
  if (!checklist.secondDam) reasons.push("2nd dam is missing.");
  if (!checklist.thirdDam) reasons.push("3rd dam is missing.");
  if (!checklist.raceOrProduce) reasons.push("Race record or produce record is missing.");
  if (!checklist.footer) reasons.push("Footer lines are missing.");
  if (!checklist.noPlaceholders) reasons.push("Unknown placeholders are present.");
  if (!checklist.sourcesPresent) reasons.push("One or more lines have no stored source.");
  if (official && !checklist.emphasisKnown) reasons.push("Black type was not read from the printed catalog fonts.");
  if (official && checklist.sireParagraph && !sireIsBold(page)) reasons.push("The sire paragraph is not bold as printed.");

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
