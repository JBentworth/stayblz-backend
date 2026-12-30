/**
 * Versioned storage for generated catalog pages.
 * The current page is the highest version for that horse. A new version is written
 * when inputs change or the nightly validate run rebuilds the page.
 */
import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { generatedCatalogPagesOn } from "../features";
import { generateFromStoredFacts, officialIdentityConflict, recreateOfficialCatalogPage } from "./generate";
import { loadCatalogInputs } from "./inputs";
import { catalogPageUrl, emptyCatalogField, type CatalogPageField, type CatalogPageKind, type CatalogPageStatus, type GeneratedCatalogPage, type HorseKind } from "./model";
import { readyPageOrNull, validateCatalogPage } from "./validate";

type Row = Record<string, any>;

export type StoredCatalogPage = {
  horseKind: HorseKind;
  horseId: string;
  version: number;
  kind: CatalogPageKind;
  status: CatalogPageStatus;
  reasons: string[];
  checklist: Record<string, boolean>;
  page: GeneratedCatalogPage;
  officialUrl: string | null;
  inputHash: string;
};

function missing(error: { code?: string; message?: string } | null, key: string) {
  if (error && schemaMissing(error)) {
    warnOnce(key, `${key} is not on this database yet.`);
    return true;
  }
  return !!error;
}

export async function latestCatalogPage(kind: HorseKind, horseId: string): Promise<StoredCatalogPage | null> {
  const { data, error } = await supabase
    .from("generated_catalog_pages")
    .select("horse_kind,horse_id,version,kind,status,reasons,checklist,page,official_url,input_hash")
    .eq("horse_kind", kind)
    .eq("horse_id", horseId)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (missing(error, "generated_catalog_pages") || !data) return null;
  return {
    horseKind: data.horse_kind,
    horseId: data.horse_id,
    version: data.version,
    kind: data.kind,
    status: data.status,
    reasons: Array.isArray(data.reasons) ? data.reasons : [],
    checklist: data.checklist && typeof data.checklist === "object" ? data.checklist : {},
    page: data.page,
    officialUrl: data.official_url,
    inputHash: data.input_hash,
  };
}

async function nextVersion(kind: HorseKind, horseId: string): Promise<number> {
  const current = await latestCatalogPage(kind, horseId);
  return (current?.version ?? 0) + 1;
}

export async function saveCatalogPage(row: {
  horseKind: HorseKind;
  horseId: string;
  kind: CatalogPageKind;
  status: CatalogPageStatus;
  reasons: string[];
  checklist: Record<string, boolean>;
  identity: GeneratedCatalogPage["identity"];
  page: GeneratedCatalogPage;
  inputHash: string;
  officialUrl: string | null;
}): Promise<StoredCatalogPage | null> {
  const version = await nextVersion(row.horseKind, row.horseId);
  const { error } = await supabase.from("generated_catalog_pages").insert({
    horse_kind: row.horseKind,
    horse_id: row.horseId,
    version,
    kind: row.kind,
    status: row.status,
    reasons: row.reasons,
    checklist: row.checklist,
    identity: row.identity,
    page: row.page,
    input_hash: row.inputHash,
    official_url: row.officialUrl,
  });
  if (missing(error, "generated_catalog_pages")) return null;
  return latestCatalogPage(row.horseKind, row.horseId);
}

export async function generateAndStore(kind: HorseKind, horseId: string, options?: { force?: boolean }): Promise<StoredCatalogPage | null> {
  if (!generatedCatalogPagesOn()) return null;
  const inputs = await loadCatalogInputs(kind, horseId);
  if (!inputs) return null;
  const current = await latestCatalogPage(kind, horseId);
  if (!options?.force && current && current.inputHash === inputs.inputHash) return current;

  let page: GeneratedCatalogPage | null = null;
  if (inputs.official?.sourceUrl) {
    if (inputs.official.pdf || inputs.official.text) {
      page = await recreateOfficialCatalogPage(inputs.official);
    }
    if (!page) {
      page = {
        kind: "official_recreation",
        identity: inputs.identity,
        header: { name: inputs.identity.name, sex: "", color: "", foaled: "", consignor: inputs.official.consignor ?? "", sale: inputs.official.sale, hip: inputs.official.hip, barn: "", printed: [] },
        bracket: [],
        blocks: [],
        sections: [],
        printedLines: [],
        officialUrl: inputs.official.sourceUrl,
        printedText: "",
        emphasisKnown: false,
      };
    }
    if (officialIdentityConflict(page, inputs.identity) && page.identity.sire && page.identity.dam) {
      const validation = validateCatalogPage(page, inputs.identity);
      return saveCatalogPage({
        horseKind: kind,
        horseId,
        kind: page.kind,
        status: "conflict",
        reasons: validation.reasons.length ? validation.reasons : ["Official catalog identity does not match this horse."],
        checklist: validation.checklist,
        identity: page.identity,
        page,
        inputHash: inputs.inputHash,
        officialUrl: inputs.officialUrl,
      });
    }
  } else {
    page = generateFromStoredFacts(inputs.facts);
  }

  const validation = validateCatalogPage(page, inputs.identity);
  return saveCatalogPage({
    horseKind: kind,
    horseId,
    kind: page.kind,
    status: validation.status,
    reasons: validation.reasons,
    checklist: validation.checklist,
    identity: page.identity,
    page,
    inputHash: inputs.inputHash,
    officialUrl: inputs.officialUrl,
  });
}

export async function catalogPageField(kind: HorseKind, horseId: string): Promise<CatalogPageField> {
  if (!generatedCatalogPagesOn()) return emptyCatalogField();
  const current = await latestCatalogPage(kind, horseId);
  if (!current || current.status !== "ready") return emptyCatalogField();
  const ready = readyPageOrNull(current.page, { status: current.status, reasons: current.reasons, checklist: current.checklist as never });
  if (!ready) return emptyCatalogField();
  return { ready: true, url: catalogPageUrl(horseId), kind: current.kind };
}

export async function readReadyCatalogPage(kind: HorseKind, horseId: string): Promise<
  | { ok: true; page: GeneratedCatalogPage; kind: CatalogPageKind; version: number }
  | { ok: false; status: CatalogPageStatus | "missing"; reasons: string[] }
> {
  let current = await latestCatalogPage(kind, horseId);
  if (!current) current = await generateAndStore(kind, horseId);
  if (!current) return { ok: false, status: "missing", reasons: ["No catalog page is stored for this horse."] };
  const fresh = validateCatalogPage(current.page, current.page.identity);
  if (fresh.status !== "ready" || current.status !== "ready") {
    return { ok: false, status: fresh.status === "ready" ? current.status : fresh.status, reasons: fresh.reasons.length ? fresh.reasons : current.reasons };
  }
  const ready = readyPageOrNull(current.page, fresh);
  if (!ready) return { ok: false, status: current.status, reasons: current.reasons };
  return { ok: true, page: ready, kind: current.kind, version: current.version };
}

export async function catalogStatusCounts(): Promise<{ ready: number; incomplete: number; conflict: number }> {
  const counts = { ready: 0, incomplete: 0, conflict: 0 };
  const { data, error } = await supabase.from("generated_catalog_pages").select("horse_kind,horse_id,version,status").limit(20000);
  if (missing(error, "generated_catalog_pages") || !data) return counts;
  const latest = new Map<string, Row>();
  for (const row of data) {
    const key = `${row.horse_kind}:${row.horse_id}`;
    const have = latest.get(key);
    if (!have || row.version > have.version) latest.set(key, row);
  }
  for (const row of latest.values()) {
    if (row.status === "ready") counts.ready += 1;
    else if (row.status === "conflict") counts.conflict += 1;
    else counts.incomplete += 1;
  }
  return counts;
}
