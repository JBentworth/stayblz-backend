/**
 * Preview and commit a foaling-sheet import onto existing reproduction tables.
 * Preview never writes. Commit matches the owner's horses by name, creates
 * missing horses, and enrolls each row idempotently.
 */
import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { horseName } from "./repro";
import { pregnancyDates } from "./reproTiming";
import { utahToday } from "./appTime";
import { trackingInput } from "./workspace";
import {
  foldName,
  horseNameIssue,
  normalizeStallionName,
  parseWorkbook,
  readUploadTabs,
  type ColumnMapping,
  type ParsedImportRow,
  type ParsedIssue,
  type SheetPreviewParse,
} from "./reproSheetParse";

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

export type HorseMatch = {
  name: string;
  horseId: string | null;
  action: "match" | "create" | "ambiguous" | "missing";
  candidates?: { id: string; name: string }[];
};

export type PreviewRow = ParsedImportRow & {
  damMatch: HorseMatch;
  recipMatch: HorseMatch | null;
  carryingMatch: HorseMatch;
  stallionId: string | null;
  stallionMatched: boolean;
};

export type ImportPreview = SheetPreviewParse & {
  rows: PreviewRow[];
  summary: {
    dataRows: number;
    dams: number;
    issueRows: number;
    skipped: number;
  };
};

type StableHorse = { id: string; name: string };
type KnownStallion = { id: string; name: string };

function importMarker(stableId: string, sheetName: string, row: ParsedImportRow) {
  const key = [
    stableId,
    sheetName,
    String(row.sheetRow),
    foldName(row.damName),
    foldName(row.recipId),
    foldName(row.sireName || row.sireNameRaw),
    row.breedDateRaw,
    row.foalingDateRaw,
    foldName(row.statusRaw),
  ].join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

function markerNote(marker: string) {
  return `[repro-import:${marker}]`;
}

export async function loadStableHorses(stableId: string): Promise<StableHorse[]> {
  const { data, error } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId).limit(2000);
  if (error) throw error;
  return (data ?? []).map((row) => ({ id: String(row.id), name: horseName(row.inventory) }));
}

export async function loadKnownStallions(): Promise<KnownStallion[]> {
  const published = await supabase.from("stallions").select("id,name").eq("status", "published").limit(2000);
  if (published.error && !schemaMissing(published.error)) throw published.error;
  const fromPregnancies = await supabase.from("repro_pregnancies").select("stallion_id,stallion_name").limit(2000);
  const known = new Map<string, KnownStallion>();
  for (const row of published.data ?? []) {
    const name = String(row.name ?? "").trim();
    if (name) known.set(foldName(name), { id: String(row.id), name });
  }
  if (!fromPregnancies.error) {
    for (const row of fromPregnancies.data ?? []) {
      const name = String(row.stallion_name ?? "").trim();
      if (!name || known.has(foldName(name))) continue;
      known.set(foldName(name), { id: row.stallion_id ? String(row.stallion_id) : "", name });
    }
  }
  return [...known.values()];
}

function matchHorse(name: string, horses: StableHorse[]): HorseMatch {
  const trimmed = name.trim();
  if (!trimmed) return { name: trimmed, horseId: null, action: "missing" };
  const hits = horses.filter((horse) => foldName(horse.name) === foldName(trimmed));
  if (hits.length === 1) return { name: hits[0]!.name, horseId: hits[0]!.id, action: "match" };
  if (hits.length > 1) return { name: trimmed, horseId: null, action: "ambiguous", candidates: hits };
  return { name: trimmed, horseId: null, action: "create" };
}

function extraIssues(row: ParsedImportRow, damMatch: HorseMatch, recipMatch: HorseMatch | null, carryingMatch: HorseMatch): ParsedIssue[] {
  const issues = [...row.issues];
  if (damMatch.action === "ambiguous") {
    issues.push({ code: "ambiguous_horse_name", field: "dam", message: `More than one horse is named "${row.damName}".`, raw: row.damName });
  }
  if (recipMatch?.action === "ambiguous") {
    issues.push({ code: "ambiguous_horse_name", field: "recip", message: `More than one horse is named "${row.recipId}".`, raw: row.recipId });
  }
  if (carryingMatch.action === "ambiguous") {
    issues.push({ code: "ambiguous_horse_name", field: "carrying", message: `More than one horse is named "${row.carryingName}".`, raw: row.carryingName });
  }
  return issues;
}

export async function previewImport(input: {
  stableId: string;
  filename: string;
  body: Buffer;
  sheetName?: string;
  mapping?: ColumnMapping;
}): Promise<ImportPreview> {
  const tabs = readUploadTabs(input.filename, input.body);
  const parsed = parseWorkbook(tabs, input.sheetName, input.mapping);
  const [horses, stallions] = await Promise.all([loadStableHorses(input.stableId), loadKnownStallions()]);
  const rows: PreviewRow[] = parsed.rows.map((row) => {
    const stallion = normalizeStallionName(row.sireNameRaw, stallions);
    const next = { ...row, sireName: stallion.name || row.sireName };
    if (stallion.alias || (stallion.matched && foldName(stallion.name) !== foldName(row.sireNameRaw))) {
      next.issues = [
        ...next.issues,
        {
          code: "stallion_normalized",
          field: "sire",
          message: `Stallion "${row.sireNameRaw}" matched "${stallion.name}".`,
          raw: row.sireNameRaw,
        },
      ];
    }
    const damMatch = matchHorse(next.damName, horses);
    const recipMatch = next.mareType === "recip" ? matchHorse(next.carryingName === next.damName ? next.recipId : next.carryingName, horses) : null;
    const carryingMatch = matchHorse(next.carryingName, horses);
    next.issues = extraIssues(next, damMatch, recipMatch, carryingMatch);
    return {
      ...next,
      damMatch,
      recipMatch,
      carryingMatch,
      stallionId: stallion.stallionId || null,
      stallionMatched: stallion.matched,
    };
  });
  const dams = new Set(rows.map((row) => foldName(row.damName)).filter(Boolean));
  return {
    ...parsed,
    rows,
    summary: {
      dataRows: rows.length,
      dams: dams.size,
      issueRows: rows.filter((row) => row.issues.some((issue) => issue.code !== "stallion_normalized")).length,
      skipped: parsed.skipped.length,
    },
  };
}

function blocking(issues: ParsedIssue[]) {
  return issues.filter((issue) => issue.code !== "stallion_normalized");
}

function newHorseInventory(name: string) {
  return {
    horseName: name.slice(0, 120),
    breed: "Quarter Horse",
    age: 0,
    sex: "Mare",
    status: "Active",
    ownership: "stable" as const,
    clientName: "",
    clientUserId: null,
    billingClientId: null,
    stable: "Stable",
    valueUsd: 0,
    acquiredAt: utahToday(),
    saddlecloth: 0,
    silksColor: "#365b43",
    coatColor: "#704a32",
    maneColor: "#2f261e",
    blaze: false,
  };
}

async function ensureHorse(stableId: string, userId: string, name: string, horses: StableHorse[]) {
  const match = matchHorse(name, horses);
  if (match.action === "match" && match.horseId) return { id: match.horseId, created: false };
  if (match.action === "ambiguous") return { id: null, created: false, ambiguous: true };
  const issue = horseNameIssue(name, "carrying");
  if (issue) return { id: null, created: false, blocked: issue };
  const inserted = await supabase
    .from("member_horses")
    .insert({
      stable_id: stableId,
      created_by: userId,
      inventory: newHorseInventory(name),
      tracking: trackingInput({}),
    })
    .select("id,inventory")
    .single();
  if (inserted.error || !inserted.data) throw inserted.error ?? new Error("horse_create");
  const horse = { id: String(inserted.data.id), name: horseName(inserted.data.inventory) };
  horses.push(horse);
  return { id: horse.id, created: true };
}

async function upsertMare(input: {
  stableId: string;
  userId: string;
  horseId: string;
  role: "broodmare" | "donor" | "recip" | "both";
  status: string;
  notes: string;
  locationName: string;
}) {
  const existing = await supabase
    .from("repro_mares")
    .select("id,role,notes,reproductive_status")
    .eq("stable_id", input.stableId)
    .eq("member_horse_id", input.horseId)
    .maybeSingle();
  if (existing.error) throw existing.error;
  const notes = clipNotes([existing.data?.notes, input.notes].filter(Boolean).join("\n"));
  const role = mergeRole(String(existing.data?.role ?? ""), input.role);
  const status = pickStatus(String(existing.data?.reproductive_status ?? ""), input.status);
  const row = {
    stable_id: input.stableId,
    member_horse_id: input.horseId,
    role,
    reproductive_status: status,
    recip_status: role === "recip" || role === "both" ? (status === "in_foal" ? "pregnant" : "available") : null,
    notes,
    location_name: input.locationName || null,
    created_by: input.userId,
    updated_at: new Date().toISOString(),
  };
  const written = await supabase.from("repro_mares").upsert(row, { onConflict: "stable_id,member_horse_id" }).select("id").single();
  if (written.error) {
    if (schemaMissing(written.error) && /location_name|service_mode/i.test(String(written.error.message ?? ""))) {
      const { location_name: _location, ...rest } = row;
      const retry = await supabase.from("repro_mares").upsert(rest, { onConflict: "stable_id,member_horse_id" }).select("id").single();
      if (retry.error) throw retry.error;
      return retry.data;
    }
    throw written.error;
  }
  return written.data;
}

function mergeRole(current: string, next: string) {
  if (!current) return next;
  if (current === next) return current;
  if ((current === "donor" && next === "recip") || (current === "recip" && next === "donor") || current === "both" || next === "both") return "both";
  if (current === "broodmare") return next;
  return current;
}

function pickStatus(current: string, next: string) {
  if (current === "in_foal" || current === "foal_watch") return current;
  return next || current || "open";
}

function clipNotes(value: string) {
  return value.replace(/\n{3,}/g, "\n\n").trim().slice(0, 4000);
}

async function findImportedPregnancy(stableId: string, marker: string) {
  const { data, error } = await supabase
    .from("repro_pregnancies")
    .select("id,notes,carrying_horse_id,status")
    .eq("stable_id", stableId)
    .ilike("notes", `%${markerNote(marker)}%`)
    .limit(5);
  if (error) throw error;
  return data?.[0] ?? null;
}

async function findNaturalPregnancy(stableId: string, carryingHorseId: string, stallionName: string, conceptionDate: string | null) {
  if (!conceptionDate) return null;
  const { data, error } = await supabase
    .from("repro_pregnancies")
    .select("id,stallion_name,conception_date,status,notes")
    .eq("stable_id", stableId)
    .eq("carrying_horse_id", carryingHorseId)
    .eq("conception_date", conceptionDate)
    .limit(20);
  if (error) throw error;
  return (data ?? []).find((row) => foldName(String(row.stallion_name ?? "")) === foldName(stallionName)) ?? null;
}

async function writeCheck(stableId: string, userId: string, horseId: string, notes: string) {
  if (!notes.trim()) return;
  await supabase.from("repro_mare_checks").insert({
    stable_id: stableId,
    member_horse_id: horseId,
    checked_by: userId,
    check_type: "pregnancy_check",
    notes: notes.slice(0, 4000),
  });
}

export type CommitRowInput = Partial<ParsedImportRow> & {
  sheetRow?: number;
  damName?: string;
  skip?: boolean;
  acceptIssues?: boolean;
  damHorseId?: string | null;
  recipHorseId?: string | null;
  carryingHorseId?: string | null;
};

export async function commitImport(input: {
  stableId: string;
  userId: string;
  sheetName?: string;
  mapping?: ColumnMapping;
  rows: CommitRowInput[];
}) {
  const horses = await loadStableHorses(input.stableId);
  const stallions = await loadKnownStallions();
  const sheetName = input.sheetName || "Sheet1";
  const createdHorses: { id: string; name: string }[] = [];
  const enrolled: Record<string, unknown>[] = [];
  const skipped: { sheetRow: number; reason: string; issues?: ParsedIssue[] }[] = [];
  let deduplicated = 0;

  for (const raw of input.rows) {
    const row = raw as ParsedImportRow;
    const sheetRow = Number(row.sheetRow) || 0;
    if (row.skip) {
      skipped.push({ sheetRow, reason: "Marked skip." });
      continue;
    }
    const stallion = normalizeStallionName(row.sireNameRaw || row.sireName || "", stallions);
    const issues = blocking(row.issues ?? []);
    if (issues.length && !raw.acceptIssues) {
      skipped.push({ sheetRow, reason: "Row still has preview issues.", issues });
      continue;
    }
    const damName = String(row.damName ?? "").trim();
    if (!damName) {
      skipped.push({ sheetRow, reason: "Missing dam name." });
      continue;
    }
    const mareType = row.mareType || (row.recipId ? "recip" : "primary");
    const carryingName = String(row.carryingName || (mareType === "recip" ? row.recipId : damName) || "").trim();
    const damHorse = raw.damHorseId
      ? { id: raw.damHorseId, created: false }
      : await ensureHorse(input.stableId, input.userId, damName, horses);
    if (!damHorse.id) {
      skipped.push({ sheetRow, reason: "Dam horse could not be matched or created." });
      continue;
    }
    if (damHorse.created) createdHorses.push({ id: damHorse.id, name: damName });

    let carryingId = raw.carryingHorseId || null;
    if (!carryingId) {
      if (mareType === "recip" && carryingName && foldName(carryingName) !== foldName(damName)) {
        const recipHorse = raw.recipHorseId
          ? { id: raw.recipHorseId, created: false }
          : await ensureHorse(input.stableId, input.userId, carryingName, horses);
        if (!recipHorse.id) {
          skipped.push({ sheetRow, reason: "Recipient horse could not be matched or created." });
          continue;
        }
        if (recipHorse.created) createdHorses.push({ id: recipHorse.id, name: carryingName });
        carryingId = recipHorse.id;
      } else {
        carryingId = damHorse.id;
      }
    }

    const donorId = mareType === "recip" && carryingId !== damHorse.id ? damHorse.id : null;
    const mareStatus =
      row.status === "in_foal" ? "in_foal" : row.status === "died" ? "resting" : "open";
    const notes = clipNotes([row.notes, markerNote(importMarker(input.stableId, sheetName, { ...row, sheetRow }))].filter(Boolean).join("\n"));

    await upsertMare({
      stableId: input.stableId,
      userId: input.userId,
      horseId: damHorse.id,
      role: donorId ? "donor" : "broodmare",
      status: donorId && row.status === "in_foal" ? "open" : mareStatus,
      notes,
      locationName: row.location && row.location !== "-" ? row.location : "",
    });
    if (carryingId !== damHorse.id) {
      await upsertMare({
        stableId: input.stableId,
        userId: input.userId,
        horseId: carryingId,
        role: "recip",
        status: mareStatus,
        notes,
        locationName: row.location && row.location !== "-" ? row.location : "",
      });
    }

    const marker = importMarker(input.stableId, sheetName, { ...row, sheetRow });
    const existing = (await findImportedPregnancy(input.stableId, marker))
      ?? (await findNaturalPregnancy(input.stableId, carryingId, stallion.name, row.breedDate ?? null));
    if (existing) {
      deduplicated += 1;
      enrolled.push({
        sheetRow,
        pregnancyId: existing.id,
        damHorseId: damHorse.id,
        carryingHorseId: carryingId,
        deduplicated: true,
      });
      continue;
    }

    let pregnancyId: string | null = null;
    const conception = row.breedDate;
    const pregnancyStatus =
      row.status === "in_foal" ? "in_foal" : row.status === "open" ? "open" : row.status === "aborted" || row.status === "died" ? "lost" : null;
    if (pregnancyStatus && conception) {
      const dates = pregnancyDates(conception);
      const inserted = await supabase
        .from("repro_pregnancies")
        .insert({
          stable_id: input.stableId,
          carrying_horse_id: carryingId,
          donor_horse_id: donorId,
          stallion_id: stallion.stallionId || null,
          stallion_name: stallion.name,
          conception_date: conception,
          expected_foaling_date: row.foalingDate ?? dates.expectedFoalingDate,
          foal_watch_start_date: dates.foalWatchStartDate,
          status: pregnancyStatus,
          notes: clipNotes(`${notes}\n${markerNote(marker)}`),
          created_by: input.userId,
        })
        .select("id")
        .single();
      if (inserted.error) {
        if (pregnancyStatus === "open" && /status|check/i.test(String(inserted.error.message ?? ""))) {
          skipped.push({ sheetRow, reason: "Open pregnancy status is not on this database yet; mare was enrolled as open." });
        } else {
          throw inserted.error;
        }
      } else {
        pregnancyId = String(inserted.data.id);
      }
    } else if (pregnancyStatus && !conception) {
      skipped.push({
        sheetRow,
        reason: "Pregnancy was not created because the breed date is missing or invalid. The mare was still enrolled.",
        issues: row.issues,
      });
    }

    if (row.breedDate) {
      await supabase.from("repro_cycles").insert({
        stable_id: input.stableId,
        member_horse_id: carryingId,
        season_year: Number(row.breedDate.slice(0, 4)),
        cycle_number: 1,
        breeding_method: donorId ? "embryo_transfer" : "cooled_ai",
        stallion_id: stallion.stallionId || null,
        stallion_name: stallion.name,
        breeding_dates: [row.breedDate],
        status: row.status === "in_foal" ? "pregnant" : row.status === "open" ? "open" : "bred",
        notes: clipNotes(notes),
        created_by: input.userId,
      });
    }

    const recordNotes = [row.vetChecks, row.comments].filter((value) => value && value !== "-").join("\n");
    if (recordNotes) await writeCheck(input.stableId, input.userId, carryingId, recordNotes);

    enrolled.push({
      sheetRow,
      pregnancyId,
      damHorseId: damHorse.id,
      carryingHorseId: carryingId,
      status: row.status,
      stallionName: stallion.name,
      deduplicated: false,
    });
  }

  return {
    ok: true,
    createdHorses,
    enrolled,
    skipped,
    deduplicated,
    createdCount: enrolled.filter((row) => !row.deduplicated).length,
  };
}
