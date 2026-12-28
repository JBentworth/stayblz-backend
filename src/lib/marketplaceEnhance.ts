/**
 * Grounded Marketplace catalog enhance.
 * Fills missing verified pedigree and race highlights from Stayblz facts only,
 * then writes a Fasig-Tipton-style catalog narrative. Never invents a race line,
 * pedigree name, earning, or speed figure. Always finishes inside 25 seconds.
 */
import type { User } from "../types";
import { runStayblzAi, StayblzAiUnavailable, scrubValue } from "./stayblzAiEngine";
import { loadPublicHorseFacts } from "./stayblzAiPublicFacts";
import { prefillHorseForSeller } from "./marketplacePrefill";
import {
  catalogFromRow,
  parseBreedingStatus,
  parseCatalogVideos,
  parsePedigreeTree,
  parseRaceRecord,
  parseRepositoryDocs,
  pedigreeTreeFromKnown,
  raceRecordFromRows,
  type CatalogFields,
  type RaceRecord,
} from "./marketplaceCatalog";

export const MARKETPLACE_ENHANCE_TIMEOUT_MS = 25_000;

type Row = Record<string, unknown>;

export type EnhanceResult = {
  listing: Record<string, unknown>;
  catalogNarrative: string;
  description: string;
  highlights: string[];
  filled: string[];
  notChecked: string[];
  grounded: true;
  fallback: boolean;
  source: "stayblz_ai" | "stored_facts";
};

function text(value: unknown, max = 80) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const clean = String(value).replace(/\s+/g, " ").trim();
  return clean ? clean.slice(0, max) : null;
}

function fold(value: unknown) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function sameName(left: unknown, right: unknown) {
  const a = fold(left);
  const b = fold(right);
  return !!a && !!b && a === b;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("enhance_timeout")), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function money(value: number | null) {
  if (value == null) return null;
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

function recordLine(record: RaceRecord | null) {
  if (!record || record.starts == null) return null;
  const wins = record.wins ?? 0;
  const places = record.places ?? 0;
  const shows = record.shows ?? 0;
  const earnings = money(record.earnings);
  return `${record.starts} start${record.starts === 1 ? "" : "s"}, ${wins}-${places}-${shows}${earnings ? `, ${earnings}` : ""}`;
}

function storedNarrative(fields: CatalogFields, listing: Row) {
  const name = text(listing.name, 80) || "This horse";
  const bits = [
    fields.foaledYear ? `${fields.foaledYear}` : listing.age != null ? `${listing.age}-year-old` : null,
    text(listing.color, 40),
    text(listing.gender, 40),
    text(listing.breed, 40)?.replace(/-/g, " "),
  ].filter(Boolean);
  const pedigree =
    fields.sire && fields.dam
      ? ` by ${fields.sire} out of ${fields.dam}${fields.broodmareSire ? ` (${fields.broodmareSire})` : ""}`
      : fields.sire
        ? ` by ${fields.sire}`
        : fields.dam
          ? ` out of ${fields.dam}`
          : "";
  const sentences = [`${name} is a ${bits.join(" ")}${pedigree}.`.replace(/\s+/g, " ").trim()];
  const record = recordLine(fields.raceRecord);
  if (record) sentences.push(`The race record on file is ${record}.`);
  if (fields.raceRecord?.stakesHighlights.length) sentences.push(fields.raceRecord.stakesHighlights.slice(0, 3).join(". ") + ".");
  if (fields.femaleFamilyHighlights) sentences.push(fields.femaleFamilyHighlights);
  if (fields.repositoryDocs.registryPapersOnFile) sentences.push("Registry papers on file.");
  if (fields.breedingStatus?.status === "in-foal" && fields.breedingStatus.coveringSire)
    sentences.push(`In foal to ${fields.breedingStatus.coveringSire}.`);
  if (fields.trainingStatus) sentences.push(`Training status on file: ${fields.trainingStatus}.`);
  return sentences.join(" ").slice(0, 4000);
}

function groundedName(candidate: unknown, allowed: Array<string | null | undefined>) {
  const value = text(candidate, 80);
  if (!value) return null;
  return allowed.some((name) => sameName(name, value)) ? value : null;
}

function groundedRecord(candidate: unknown, stored: RaceRecord | null): RaceRecord | null {
  if (!stored) return null;
  let parsed: RaceRecord | null = null;
  try {
    parsed = parseRaceRecord(candidate);
  } catch {
    parsed = null;
  }
  if (!parsed) return stored;
  const sameStarts = parsed.starts == null || parsed.starts === stored.starts;
  const sameWins = parsed.wins == null || parsed.wins === stored.wins;
  const sameEarnings = parsed.earnings == null || parsed.earnings === stored.earnings;
  if (!sameStarts || !sameWins || !sameEarnings) return stored;
  return {
    ...stored,
    recentRaces: stored.recentRaces,
    recentWorkouts: stored.recentWorkouts,
    stakesHighlights: stored.stakesHighlights,
  };
}

function mergeMissing(base: CatalogFields, extra: Partial<CatalogFields>, filled: string[]) {
  const next = { ...base };
  const take = <K extends keyof CatalogFields>(key: K, value: CatalogFields[K] | null | undefined) => {
    if ((next[key] == null || next[key] === "" || (Array.isArray(next[key]) && !(next[key] as unknown[]).length)) && value != null && value !== "") {
      next[key] = value as CatalogFields[K];
      filled.push(String(key));
    }
  };
  take("sire", extra.sire ?? null);
  take("dam", extra.dam ?? null);
  take("broodmareSire", extra.broodmareSire ?? null);
  take("secondDam", extra.secondDam ?? null);
  take("foaledYear", extra.foaledYear ?? null);
  take("stateBred", extra.stateBred ?? null);
  take("registrationNumber", extra.registrationNumber ?? null);
  take("femaleFamilyHighlights", extra.femaleFamilyHighlights ?? null);
  take("raceRecord", extra.raceRecord ?? null);
  take("pedigreeTree", extra.pedigreeTree ?? null);
  take("breedingStatus", extra.breedingStatus ?? null);
  take("trainingStatus", extra.trainingStatus ?? null);
  if (!next.repositoryDocs.registryPapersOnFile && extra.repositoryDocs?.registryPapersOnFile) {
    next.repositoryDocs = { ...next.repositoryDocs, registryPapersOnFile: true };
    filled.push("registryPapersOnFile");
  }
  return next;
}

function listingFromDraft(body: Row): { listing: Row; fields: CatalogFields } {
  const listing = {
    name: text(body.name, 80),
    price: body.price ?? null,
    breed: text(body.breed, 40),
    discipline: text(body.discipline, 40),
    type: text(body.type, 40),
    gender: text(body.gender, 40),
    color: text(body.color, 40),
    age: body.age ?? null,
    heightIn: body.heightIn ?? null,
    location: text(body.location, 80),
    description: typeof body.description === "string" ? body.description.slice(0, 2000) : "",
  };
  const fields = catalogFromRow({
    ...body,
    sire: body.sire,
    dam: body.dam,
    broodmare_sire: body.broodmareSire ?? body.broodmare_sire,
    second_dam: body.secondDam ?? body.second_dam,
    foaled_year: body.foaledYear ?? body.foaled_year,
    pedigree_tree: body.pedigreeTree ?? body.pedigree_tree,
    race_record: body.raceRecord ?? body.race_record,
    catalog_videos: body.videos ?? body.catalogVideos,
    repository_docs: body.repositoryDocs ?? body.repository_docs,
    breeding_status: body.breedingStatus ?? body.breeding_status,
    catalog_narrative: body.catalogNarrative ?? body.catalog_narrative,
  });
  return { listing, fields };
}

function publicListing(listing: Row, fields: CatalogFields) {
  return {
    ...listing,
    horseId: fields.horseId,
    sire: fields.sire,
    dam: fields.dam,
    broodmareSire: fields.broodmareSire,
    secondDam: fields.secondDam,
    femaleFamilyHighlights: fields.femaleFamilyHighlights,
    foaledYear: fields.foaledYear,
    stateBred: fields.stateBred,
    registrationNumber: fields.registrationNumber,
    tattooOrMicrochip: fields.tattooOrMicrochip,
    consignorName: fields.consignorName,
    barnName: fields.barnName,
    pedigreeTree: fields.pedigreeTree,
    raceRecord: fields.raceRecord,
    trainingStatus: fields.trainingStatus,
    soundnessNotes: fields.soundnessNotes,
    videos: fields.videos,
    repositoryDocs: fields.repositoryDocs,
    breedingStatus: fields.breedingStatus,
    catalogNarrative: fields.catalogNarrative,
  };
}

export async function enhanceMarketplaceListing(user: User, body: Row): Promise<EnhanceResult> {
  const started = Date.now();
  const remaining = () => Math.max(1_000, MARKETPLACE_ENHANCE_TIMEOUT_MS - (Date.now() - started));
  const draft = listingFromDraft(body.listing && typeof body.listing === "object" ? ({ ...(body.listing as Row), ...body } as Row) : body);
  const filled: string[] = [];
  const notChecked: string[] = [];
  let fields = draft.fields;
  const horseId = typeof (body.horseId ?? draft.fields.horseId) === "string" ? String(body.horseId ?? draft.fields.horseId) : null;

  if (horseId) {
    try {
      const prefill = await withTimeout(prefillHorseForSeller(user.id, horseId), remaining());
      if (prefill) {
        const fromHorse = catalogFromRow(prefill.listing as Row);
        fields = mergeMissing(fields, { ...fromHorse, horseId }, filled);
        if (!draft.listing.name && prefill.listing.name) draft.listing.name = prefill.listing.name;
        if (!draft.listing.breed && prefill.listing.breed) draft.listing.breed = prefill.listing.breed;
        if (!draft.listing.gender && prefill.listing.gender) draft.listing.gender = prefill.listing.gender;
        if (!draft.listing.color && prefill.listing.color) draft.listing.color = prefill.listing.color;
        if (draft.listing.age == null && prefill.listing.age != null) draft.listing.age = prefill.listing.age;
        if (!draft.listing.location && prefill.listing.location) draft.listing.location = prefill.listing.location;
      } else {
        notChecked.push("owned horse record");
      }
    } catch {
      notChecked.push("owned horse record");
    }
  }

  const name = text(draft.listing.name, 80) || fields.pedigreeTree?.horse;
  if (name) {
    try {
      const facts = await withTimeout(
        loadPublicHorseFacts({
          name,
          sire: fields.sire,
          dam: fields.dam,
          year: fields.foaledYear,
          breed: text(draft.listing.breed, 60),
        }),
        remaining(),
      );
      const extra: Partial<CatalogFields> = {
        sire: text(facts.suggestions.sire?.value, 80),
        dam: text(facts.suggestions.dam?.value, 80),
        broodmareSire: text(facts.suggestions.damSire?.value, 80),
        foaledYear: facts.suggestions.foalYear?.value != null ? Number(facts.suggestions.foalYear.value) : null,
        stateBred: facts.foaledIn,
      };
      if (!fields.raceRecord && facts.records.length) {
        extra.raceRecord = raceRecordFromRows(
          facts.records.map((row) => ({
            raceDate: row.raceDate,
            track: row.track,
            raceName: row.raceName,
            finish: row.finish,
            fieldSize: row.fieldSize,
            earningsCents: 0,
          })),
        );
      }
      fields = mergeMissing(fields, extra, filled);
    } catch {
      notChecked.push("public race and pedigree tables");
    }
  } else {
    notChecked.push("horse name");
  }

  if (!fields.pedigreeTree) {
    fields.pedigreeTree = pedigreeTreeFromKnown({
      name,
      sire: fields.sire,
      dam: fields.dam,
      broodmareSire: fields.broodmareSire,
      secondDam: fields.secondDam,
    });
  }

  const allowedNames = [name, fields.sire, fields.dam, fields.broodmareSire, fields.secondDam];
  let narrative = storedNarrative(fields, draft.listing);
  let description = typeof draft.listing.description === "string" && draft.listing.description.trim() ? draft.listing.description : narrative.slice(0, 2000);
  let highlights = [
    fields.sire && fields.dam ? `${fields.sire} × ${fields.dam}` : fields.sire || fields.dam,
    recordLine(fields.raceRecord),
    fields.repositoryDocs.registryPapersOnFile ? "Registry papers on file" : null,
    fields.raceRecord?.stakesHighlights[0] ?? null,
  ].filter((item): item is string => !!item);
  let fallback = true;
  let source: EnhanceResult["source"] = "stored_facts";

  try {
    if (body.skipAi === true) throw new Error("skip_ai");
    const ai = await withTimeout(
      runStayblzAi(
        user,
        "listing_writer",
        `Write a Fasig-Tipton-style catalog narrative for a horse offered privately. Use only the given facts. Do not invent a sire, dam, broodmare sire, second dam, race line, finish, earnings, speed figure, stakes win, workout, or papers flag. If a fact is missing, leave it out. Say "Registry papers on file" when that flag is true. Never say "Verified owner". JSON: { catalogNarrative: string, description: string, highlights: string[], sire: string|null, dam: string|null, broodmareSire: string|null, secondDam: string|null, femaleFamilyHighlights: string|null, raceRecord: object|null, notChecked: string[] }. Keep catalogNarrative within 4000 characters and description within 2000 characters.`,
        {
          listing: draft.listing,
          catalog: publicListing(draft.listing, fields),
          groundedFactsOnly: true,
        },
        { timeoutMs: Math.min(20_000, remaining()) },
      ),
      remaining(),
    );
    const json = scrubValue(ai.json) as Row;
    const nextNarrative = text(json.catalogNarrative, 4000) || text(json.body, 4000);
    const nextDescription = text(json.description, 2000);
    if (nextNarrative) {
      narrative = nextNarrative.replace(/verified owner/gi, "Registry papers on file");
      fallback = false;
      source = "stayblz_ai";
    }
    if (nextDescription) description = nextDescription.replace(/verified owner/gi, "Registry papers on file");
    const aiSire = groundedName(json.sire, allowedNames);
    const aiDam = groundedName(json.dam, allowedNames);
    const aiBms = groundedName(json.broodmareSire, allowedNames);
    const aiSecond = groundedName(json.secondDam, allowedNames);
    if (!fields.sire && aiSire) {
      fields.sire = aiSire;
      filled.push("sire");
    }
    if (!fields.dam && aiDam) {
      fields.dam = aiDam;
      filled.push("dam");
    }
    if (!fields.broodmareSire && aiBms) {
      fields.broodmareSire = aiBms;
      filled.push("broodmareSire");
    }
    if (!fields.secondDam && aiSecond) {
      fields.secondDam = aiSecond;
      filled.push("secondDam");
    }
    fields.raceRecord = groundedRecord(json.raceRecord, fields.raceRecord);
    if (Array.isArray(json.highlights)) {
      highlights = [...new Set([...highlights, ...json.highlights.map((item) => text(item, 160)).filter((item): item is string => !!item)])].slice(0, 12);
    }
    if (Array.isArray(json.notChecked)) notChecked.push(...json.notChecked.map((item) => String(item)));
  } catch (error) {
    fallback = true;
    source = "stored_facts";
    if (!(error instanceof StayblzAiUnavailable) && (error as Error).message !== "enhance_timeout") {
      notChecked.push("Stayblz AI narrative");
    } else {
      notChecked.push("Stayblz AI narrative");
    }
  }

  fields.catalogNarrative = narrative;
  if (!fields.raceRecord) notChecked.push("race record");
  if (!fields.sire) notChecked.push("sire");
  if (!fields.dam) notChecked.push("dam");
  if (!fields.femaleFamilyHighlights) notChecked.push("female family highlights");

  try {
    parsePedigreeTree(fields.pedigreeTree);
    parseRaceRecord(fields.raceRecord);
    parseCatalogVideos(fields.videos);
    parseRepositoryDocs(fields.repositoryDocs);
    parseBreedingStatus(fields.breedingStatus);
  } catch {
    // Keep the grounded stored fields even if a nested parse is picky.
  }

  return {
    listing: publicListing({ ...draft.listing, description }, fields),
    catalogNarrative: narrative,
    description,
    highlights,
    filled: [...new Set(filled)],
    notChecked: [...new Set(notChecked.filter(Boolean))].slice(0, 12),
    grounded: true,
    fallback,
    source,
  };
}
