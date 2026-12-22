/**
 * Bulk review of nomination drafts. NOMINATIONS_BULK_VERIFY gates the routes.
 *
 * Stage 1 safety fix: bulk verify is a dry-run review list only. A real run is refused here and in the
 * database, because a PDF on file is not proof that a deadline matches its official source. Each deadline is
 * verified on its own (POST /deadlines/:id/verify) and each race is published on its own (POST /races/:id/publish).
 *
 * Undo stays for batches made before this fix. It takes one exact batch id and only reverts rows that nobody
 * has changed since that batch; the rest are listed as skipped.
 */
import { NominationError } from "./nominations";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

type BulkBody = { all: boolean; raceIds: string[] | null; dryRun: boolean };

function parseBulk(body: Record<string, unknown>): BulkBody {
  if (typeof body.dryRun !== "boolean") throw new NominationError(400, "dryRun must be true or false.", "invalid");
  const hasScope = body.scope === "all_drafts";
  const hasIds = Array.isArray(body.raceIds);
  if (hasScope === hasIds) throw new NominationError(400, "Send scope all_drafts or a list of race ids.", "invalid");
  if (hasScope) return { all: true, raceIds: null, dryRun: body.dryRun };
  const ids = (body.raceIds as unknown[]).map((id) => String(id));
  if (!ids.length || ids.length > 500 || ids.some((id) => !isUuid(id))) {
    throw new NominationError(400, "Race ids must be a short list of ids.", "invalid");
  }
  return { all: false, raceIds: ids, dryRun: body.dryRun };
}

/** Dry run only. dryRun:false is refused before the database is called. */
export async function verifyBulk(adminId: string, body: Record<string, unknown>) {
  const parsed = parseBulk(body);
  if (!parsed.dryRun) {
    throw new NominationError(
      409,
      "Bulk verify is turned off. Verify each deadline against its official source, then publish its race.",
      "bulk_verify_disabled",
    );
  }
  const { data, error } = await supabase.rpc("nomination_bulk_verify", {
    p_admin: adminId,
    p_race_ids: parsed.raceIds,
    p_all: parsed.all,
    p_dry: true,
  });
  if (error || !data || typeof data !== "object") throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return data as Record<string, unknown>;
}

/** Undo one earlier batch by its exact id. */
export async function unverifyBulk(adminId: string, body: Record<string, unknown>) {
  if (typeof body.dryRun !== "boolean") throw new NominationError(400, "dryRun must be true or false.", "invalid");
  if (!isUuid(body.batchId)) throw new NominationError(400, "Send the batchId of the batch to undo.", "invalid");
  const { data, error } = await supabase.rpc("nomination_bulk_unverify", {
    p_admin: adminId,
    p_batch: body.batchId,
    p_dry: body.dryRun,
  });
  if (error || !data || typeof data !== "object") throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const result = data as Record<string, unknown>;
  if (result.found === false) throw new NominationError(404, "That batch was not found.", "not_found");
  return result;
}

/** Recent bulk batches, newest first, so an admin can find the batch id to undo. */
export async function listBatches() {
  const batches = await supabase
    .from("nomination_verify_batches")
    .select("id,created_by,scope,race_ids,created_at,undone_at,undone_by")
    .order("created_at", { ascending: false })
    .limit(50);
  if (batches.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const ids = (batches.data ?? []).map((row) => row.id as string);
  const counts = new Map<string, { races: number; deadlines: number; documents: number }>();
  if (ids.length) {
    const rows = await supabase.from("nomination_verify_batch_rows").select("batch_id,entity").in("batch_id", ids).limit(10000);
    if (rows.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    for (const row of rows.data ?? []) {
      const count = counts.get(row.batch_id as string) ?? { races: 0, deadlines: 0, documents: 0 };
      if (row.entity === "race") count.races += 1;
      else if (row.entity === "deadline") count.deadlines += 1;
      else if (row.entity === "document") count.documents += 1;
      counts.set(row.batch_id as string, count);
    }
  }
  return {
    batches: (batches.data ?? []).map((row) => ({
      id: row.id,
      createdBy: row.created_by ?? null,
      scope: row.scope,
      raceIds: row.race_ids ?? [],
      createdAt: row.created_at,
      undoneAt: row.undone_at ?? null,
      undoneBy: row.undone_by ?? null,
      counts: counts.get(row.id as string) ?? { races: 0, deadlines: 0, documents: 0 },
    })),
  };
}

export async function draftCounts(adminId: string) {
  const report = await verifyBulk(adminId, { scope: "all_drafts", dryRun: true });
  const ineligible = Array.isArray(report.ineligible) ? report.ineligible : [];
  const attention = ineligible.filter((row) => row && typeof row === "object" && (row as { kind?: string }).kind === "race").length;
  const counts = (report.counts ?? {}) as { races?: number };
  const [noTrack, noState] = await Promise.all([
    supabase.from("nomination_races").select("id,name,year,track_id,state").is("track_id", null).limit(200),
    supabase.from("nomination_races").select("id,name,year,track_id,state").is("state", null).limit(200),
  ]);
  if (noTrack.error || noState.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const byId = new Map<string, { id: string; name: string; year: number; missing: string[] }>();
  for (const row of [...(noTrack.data ?? []), ...(noState.data ?? [])]) {
    const current = byId.get(row.id as string) ?? {
      id: row.id as string,
      name: String(row.name),
      year: Number(row.year),
      missing: [],
    };
    if (!row.track_id && !current.missing.includes("track")) current.missing.push("track");
    if (!row.state && !current.missing.includes("state")) current.missing.push("state");
    byId.set(row.id as string, current);
  }
  return {
    ready: Number(counts.races ?? 0),
    attention,
    counts: report.counts,
    ineligible,
    unmapped: [...byId.values()],
  };
}
