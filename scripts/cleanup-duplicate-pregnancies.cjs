#!/usr/bin/env node
/**
 * Soft-delete exact duplicate pregnancy rows.
 * Dry run by default. Pass --apply to write deleted_at.
 *
 *   npm run build && node scripts/cleanup-duplicate-pregnancies.cjs
 *   npm run build && node scripts/cleanup-duplicate-pregnancies.cjs --apply
 *
 * Exact duplicate: same carrying mare, stallion name (case and whitespace insensitive),
 * and conception date, among rows that are not already deleted.
 */
"use strict";

const APPLY = process.argv.includes("--apply");

function normalizeStallion(value) {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function historyScore(row) {
  return (
    Number(row.notes_len || 0) +
    Number(row.watch_logs || 0) * 10 +
    Number(row.foalings || 0) * 10 +
    Number(row.checks || 0) * 10 +
    (row.updated_at && row.created_at && String(row.updated_at) !== String(row.created_at) ? 1 : 0)
  );
}

function pickKeeper(rows) {
  return [...rows].sort((a, b) => {
    const score = historyScore(b) - historyScore(a);
    if (score) return score;
    const created = String(a.created_at).localeCompare(String(b.created_at));
    if (created) return created;
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

function groupDuplicates(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = [row.carrying_horse_id, normalizeStallion(row.stallion_name), String(row.conception_date).slice(0, 10)].join("|");
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  return [...groups.values()].filter((list) => list.length > 1);
}

async function main() {
  const { supabase } = require("../dist/lib/supabase");
  const pregnancies = await supabase
    .from("repro_pregnancies")
    .select("id,stable_id,carrying_horse_id,stallion_name,conception_date,status,notes,cycle_id,created_at,updated_at,deleted_at")
    .is("deleted_at", null)
    .limit(5000);
  if (pregnancies.error) {
    const missingDeleted = /deleted_at/i.test(String(pregnancies.error.message ?? ""));
    if (!missingDeleted) throw new Error(pregnancies.error.message || "Could not read pregnancies.");
    const fallback = await supabase
      .from("repro_pregnancies")
      .select("id,stable_id,carrying_horse_id,stallion_name,conception_date,status,notes,cycle_id,created_at,updated_at")
      .limit(5000);
    if (fallback.error) throw new Error(fallback.error.message || "Could not read pregnancies.");
    pregnancies.data = fallback.data;
  }

  const rows = pregnancies.data ?? [];
  const ids = rows.map((row) => row.id);
  const watch = ids.length
    ? await supabase.from("repro_foal_watch_logs").select("pregnancy_id").in("pregnancy_id", ids)
    : { data: [] };
  const foaling = ids.length
    ? await supabase.from("repro_foaling_records").select("pregnancy_id").in("pregnancy_id", ids)
    : { data: [] };
  const cycleIds = [...new Set(rows.map((row) => row.cycle_id).filter(Boolean))];
  const checks = cycleIds.length
    ? await supabase.from("repro_mare_checks").select("cycle_id").in("cycle_id", cycleIds)
    : { data: [] };

  const watchCount = new Map();
  for (const row of watch.data ?? []) watchCount.set(row.pregnancy_id, (watchCount.get(row.pregnancy_id) ?? 0) + 1);
  const foalingCount = new Map();
  for (const row of foaling.data ?? []) foalingCount.set(row.pregnancy_id, (foalingCount.get(row.pregnancy_id) ?? 0) + 1);
  const checkCount = new Map();
  for (const row of checks.data ?? []) checkCount.set(row.cycle_id, (checkCount.get(row.cycle_id) ?? 0) + 1);

  const scored = rows.map((row) => ({
    ...row,
    notes_len: String(row.notes ?? "").trim().length,
    watch_logs: watchCount.get(row.id) ?? 0,
    foalings: foalingCount.get(row.id) ?? 0,
    checks: row.cycle_id ? checkCount.get(row.cycle_id) ?? 0 : 0,
  }));

  const groups = groupDuplicates(scored);
  console.log(APPLY ? "APPLY" : "DRY RUN");
  console.log(`Live pregnancy rows scanned: ${scored.length}`);
  console.log(`Exact duplicate groups: ${groups.length}`);

  const toDelete = [];
  for (const group of groups) {
    const keeper = pickKeeper(group);
    console.log(
      `Group mare=${keeper.carrying_horse_id} stallion=${JSON.stringify(keeper.stallion_name)} conception=${String(keeper.conception_date).slice(0, 10)}`,
    );
    for (const row of group) {
      const action = row.id === keeper.id ? "KEEP" : "SOFT-DELETE";
      console.log(
        `  ${action} id=${row.id} status=${row.status} notes=${row.notes_len} watch_logs=${row.watch_logs} checks=${row.checks} foalings=${row.foalings} created_at=${row.created_at} updated_at=${row.updated_at} score=${historyScore(row)}`,
      );
      if (row.id !== keeper.id) toDelete.push(row);
    }
  }

  console.log(`Would soft-delete ${toDelete.length} row(s).`);
  if (!APPLY) {
    console.log("No rows changed. Re-run with --apply to write deleted_at.");
    return;
  }
  if (!toDelete.length) {
    console.log("Nothing to apply.");
    return;
  }
  const deletedAt = new Date().toISOString();
  for (const row of toDelete) {
    const updated = await supabase
      .from("repro_pregnancies")
      .update({ deleted_at: deletedAt, updated_at: deletedAt })
      .eq("id", row.id)
      .is("deleted_at", null)
      .select("id")
      .maybeSingle();
    if (updated.error || !updated.data) {
      throw new Error(`Could not soft-delete ${row.id}: ${updated.error?.message || "no row updated"}`);
    }
    console.log(`SOFT-DELETED id=${row.id} deleted_at=${deletedAt}`);
  }
}

module.exports = { normalizeStallion, historyScore, pickKeeper, groupDuplicates };

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
