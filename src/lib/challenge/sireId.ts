import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { stallionKey } from "../stallionInput";

const SIRE_ID_MAX = 64;
const PENDING_PREFIX = "pending:";

function quietMissing(error: { code?: string; message?: string } | null | undefined) {
  return !error || schemaMissing(error);
}

function cleanId(value: unknown): string {
  return String(value ?? "").trim();
}

function usableSireId(value: unknown): string | null {
  const id = cleanId(value);
  if (!id || id.length > SIRE_ID_MAX) return null;
  return id;
}

/** Foals use the sire's advertised fee from the conception year, never a later season. */
export function conceptionYearFromFoalYear(foalYear: number | null | undefined): number | null {
  if (foalYear == null || !Number.isInteger(foalYear) || foalYear < 1990 || foalYear > 2100) return null;
  return foalYear - 1;
}

/** Body may send camelCase or snake_case. Blank values count as omitted. */
export function readProvidedSireId(body: Record<string, unknown>): string {
  return cleanId(body.equibaseSireId ?? body.equibase_sire_id ?? body.sireId ?? "");
}

export function readStallionName(body: Record<string, unknown>): string {
  return cleanId(body.stallionName ?? body.stallion_name ?? "");
}

export function pendingSireId(stallionName: string): string {
  const slug = stallionKey(stallionName)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SIRE_ID_MAX - PENDING_PREFIX.length);
  return `${PENDING_PREFIX}${slug || "stallion"}`;
}

function nameNeedle(stallionName: string): string {
  return stallionName.replace(/\s*\([A-Za-z]{2,3}\)\s*$/, "").replace(/[%_]/g, "").trim();
}

async function lookupStallionRegistration(stallionName: string): Promise<string | null> {
  const needle = nameNeedle(stallionName);
  if (!needle) return null;
  const key = stallionKey(stallionName);
  const { data, error } = await supabase
    .from("stallions")
    .select("name,registration")
    .ilike("name", `${needle}%`)
    .limit(10);
  if (!quietMissing(error) || !data?.length) return null;
  for (const row of data) {
    if (stallionKey(String(row.name ?? "")) !== key) continue;
    const registration = usableSireId(row.registration);
    if (registration) return registration;
  }
  return null;
}

async function lookupRacingEquibaseId(stallionName: string): Promise<string | null> {
  const needle = nameNeedle(stallionName);
  if (!needle) return null;
  const key = stallionKey(stallionName);
  const { data, error } = await supabase
    .from("racing_horses")
    .select("name,source,source_ref")
    .ilike("name", `${needle}%`)
    .limit(10);
  if (!quietMissing(error) || !data?.length) return null;
  for (const row of data) {
    if (stallionKey(String(row.name ?? "")) !== key) continue;
    if (String(row.source ?? "") !== "equibase") continue;
    const sourceRef = usableSireId(row.source_ref);
    if (sourceRef) return sourceRef;
  }
  return null;
}

async function lookupStayblzExternalId(stallionName: string): Promise<string | null> {
  const key = stallionKey(stallionName);
  if (!key) return null;
  const needle = nameNeedle(stallionName);
  const { data, error } = await supabase
    .from("stayblz_horses")
    .select("horse_name,name_norm,external_id")
    .ilike("horse_name", `${needle}%`)
    .limit(10);
  if (!quietMissing(error) || !data?.length) return null;
  for (const row of data) {
    if (stallionKey(String(row.horse_name ?? row.name_norm ?? "")) !== key) continue;
    const externalId = usableSireId(row.external_id);
    if (externalId) return externalId;
  }
  return null;
}

async function unusedSlotSireId(candidate: string): Promise<string> {
  let id = candidate.slice(0, SIRE_ID_MAX);
  for (let n = 2; n < 1000; n += 1) {
    const { data, error } = await supabase
      .from("challenge_stallion_slots")
      .select("id")
      .eq("equibase_sire_id", id)
      .maybeSingle();
    if (!quietMissing(error)) return id;
    if (!data) return id;
    const suffix = `-${n}`;
    id = `${candidate.slice(0, SIRE_ID_MAX - suffix.length)}${suffix}`;
  }
  return `${PENDING_PREFIX}${Date.now().toString(36)}`.slice(0, SIRE_ID_MAX);
}

/**
 * Use a provided Equibase sire ID when present. Otherwise match Stayblz
 * stallion/racing records by name, then store a deterministic pending slug.
 * Enrollment must not 400 just because the owner omitted the sire ID.
 */
export async function resolveEquibaseSireId(stallionName: string, provided: unknown): Promise<string> {
  const given = usableSireId(provided);
  if (given) return given;
  const matched =
    (await lookupStallionRegistration(stallionName)) ||
    (await lookupRacingEquibaseId(stallionName)) ||
    (await lookupStayblzExternalId(stallionName));
  if (matched) return matched;
  return unusedSlotSireId(pendingSireId(stallionName));
}
