/**
 * Bulk verify of nomination drafts. The database function does the writes in one transaction.
 * Ineligible rows are left alone. NOMINATIONS_BULK_VERIFY gates the routes.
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

async function call(name: "nomination_bulk_verify" | "nomination_bulk_unverify", adminId: string, body: Record<string, unknown>) {
  const parsed = parseBulk(body);
  const { data, error } = await supabase.rpc(name, {
    p_admin: adminId,
    p_race_ids: parsed.raceIds,
    p_all: parsed.all,
    p_dry: parsed.dryRun,
  });
  if (error || !data || typeof data !== "object") throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return data as Record<string, unknown>;
}

export function verifyBulk(adminId: string, body: Record<string, unknown>) {
  return call("nomination_bulk_verify", adminId, body);
}

export function unverifyBulk(adminId: string, body: Record<string, unknown>) {
  return call("nomination_bulk_unverify", adminId, body);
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
