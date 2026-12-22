/**
 * Backfill claim_game_horse_black_type from stored source text and flags.
 * Run by hand after migrations/202612280014_claim_game_horse_black_type.sql.
 * Deploy does not run this script. It writes only that table.
 *
 *   node scripts/backfill-claim-game-black-type.cjs
 */
"use strict";

const { createClient } = require("@supabase/supabase-js");

// PostgREST caps a response at 1000 rows unless the project max is lower.
// Pages advance by the rows actually returned, so a lower cap still reads every row.
const PAGE = 1000;
const WRITE_BATCH = 100;

const SOURCES = [
  {
    table: "claim_game_value_entries",
    columns: "id,horse_name,own_black_type_confirmed,own_black_type_text,first_dam",
    order: "id",
  },
  {
    table: "claim_game_pedigree_cache",
    columns: "name_key,horse_name,own_black_type,own_black_type_text,dam_black_type,dam_black_type_text",
    order: "name_key",
  },
  {
    table: "auction_hips",
    columns: "id,horse_name,dam,family_black_type,dam_produce",
    order: "id",
  },
];

function tableMissing(error) {
  if (!error) return false;
  const code = String(error.code ?? "");
  const message = String(error.message ?? "");
  return code === "42P01" || code === "PGRST205" || /Could not find the table|relation .* does not exist/i.test(message);
}

function readFailure(table, error) {
  const detail = error && error.message ? String(error.message) : "read failed";
  return new Error("Could not read " + table + ": " + detail);
}

async function readAll(supabase, source, log = console.log) {
  const rows = [];
  let from = 0;
  let previousLast = null;
  for (;;) {
    const result = await supabase
      .from(source.table)
      .select(source.columns)
      .order(source.order, { ascending: true })
      .range(from, from + PAGE - 1);
    if (result.error) {
      if (tableMissing(result.error)) {
        log("Skipping missing table: " + source.table);
        return [];
      }
      throw readFailure(source.table, result.error);
    }
    const page = Array.isArray(result.data) ? result.data : [];
    if (!page.length) break;
    const last = page[page.length - 1] ? page[page.length - 1][source.order] : null;
    if (previousLast !== null && last != null && String(last) === String(previousLast)) {
      throw new Error("Paging " + source.table + " did not advance.");
    }
    rows.push(...page);
    previousLast = last;
    from += page.length;
  }
  return rows;
}

function addValueRow(row, add, blackTypeFromSources) {
  const dam = row.first_dam && typeof row.first_dam === "object" ? row.first_dam : {};
  add(blackTypeFromSources({
    horseName: String(row.horse_name ?? ""),
    ownText: row.own_black_type_text,
    damText: dam.dam_black_type_text,
    ownKnown: row.own_black_type_confirmed === true || row.own_black_type_confirmed === false || !!row.own_black_type_text,
    damKnown: dam.dam_black_type_confirmed === true || dam.dam_black_type_confirmed === false || !!dam.dam_black_type_text,
    source: "claim_game_value_entries",
  }));
}

function addCacheRow(row, add, blackTypeFromSources) {
  add(blackTypeFromSources({
    horseName: String(row.horse_name ?? ""),
    ownText: row.own_black_type_text,
    damText: row.dam_black_type_text,
    ownKnown: row.own_black_type === true || row.own_black_type === false || !!row.own_black_type_text,
    damKnown: row.dam_black_type === true || row.dam_black_type === false || !!row.dam_black_type_text,
    source: "claim_game_pedigree_cache",
  }));
}

function addHipRow(row, add, blackTypeFromSources) {
  const family = Array.isArray(row.family_black_type) ? row.family_black_type : [];
  const damBits = family.map((item) => (typeof item === "string" ? item : Array.isArray(item?.stakes) ? item.stakes.join(", ") : "")).filter(Boolean);
  const progeny = Array.isArray(row.dam_produce?.progeny) ? row.dam_produce.progeny : [];
  const own = progeny.find((item) => String(item?.horse ?? "").trim().toLowerCase() === String(row.horse_name ?? "").trim().toLowerCase());
  const ownText = Array.isArray(own?.stakes) ? own.stakes.join(", ") : own?.stakes;
  if (!row.horse_name) return;
  add(blackTypeFromSources({
    horseName: String(row.horse_name),
    ownText,
    damText: damBits.join("; "),
    ownKnown: !!ownText,
    damKnown: damBits.length > 0,
    source: "auction_hips",
  }));
}

function payloadOf(byKey) {
  return [...byKey.values()].filter((row) => row.horseKey && row.horseName).map((row) => ({
    horse_key: row.horseKey,
    horse_name: row.horseName,
    own_stakes_winner: row.ownStakesWinner,
    own_stakes_placed: row.ownStakesPlaced,
    dam_stakes_winner: row.damStakesWinner,
    dam_stakes_placed: row.damStakesPlaced,
    own_black_type_text: row.ownBlackTypeText,
    dam_black_type_text: row.damBlackTypeText,
    source: row.source,
    updated_at: new Date().toISOString(),
  }));
}

async function writeRows(supabase, rows) {
  for (let index = 0; index < rows.length; index += WRITE_BATCH) {
    const saved = await supabase.from("claim_game_horse_black_type").upsert(rows.slice(index, index + WRITE_BATCH), { onConflict: "horse_key" });
    if (saved.error) throw saved.error;
  }
}

async function backfill(supabase, helpers, log = console.log) {
  const { blackTypeFromSources, mergeBlackType } = helpers;
  const byKey = new Map();
  const add = (row) => {
    const prev = byKey.get(row.horseKey);
    byKey.set(row.horseKey, prev ? mergeBlackType(prev, row) : row);
  };

  const values = await readAll(supabase, SOURCES[0], log);
  for (const row of values) addValueRow(row, add, blackTypeFromSources);

  const cache = await readAll(supabase, SOURCES[1], log);
  for (const row of cache) addCacheRow(row, add, blackTypeFromSources);

  const hips = await readAll(supabase, SOURCES[2], log);
  for (const row of hips) addHipRow(row, add, blackTypeFromSources);

  const rows = payloadOf(byKey);
  if (rows.length) await writeRows(supabase, rows);
  log("black type rows written: " + rows.length);
  return rows.length;
}

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    console.error("SUPABASE_URL and SUPABASE_SECRET_KEY are required.");
    process.exit(1);
  }
  const helpers = require("../dist/lib/claimGameBlackType");
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  await backfill(supabase, helpers);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "backfill failed");
    process.exit(1);
  });
}

module.exports = {
  PAGE,
  SOURCES,
  WRITE_BATCH,
  backfill,
  readAll,
  tableMissing,
};
