/**
 * Backfill claim_game_horse_black_type from stored source text and flags.
 * Run by hand after migrations/202612280014_claim_game_horse_black_type.sql.
 * Deploy does not run this script. It writes only that table.
 *
 *   node scripts/backfill-claim-game-black-type.cjs
 */
const { createClient } = require("@supabase/supabase-js");

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    console.error("SUPABASE_URL and SUPABASE_SECRET_KEY are required.");
    process.exit(1);
  }
  const { blackTypeFromSources, mergeBlackType } = require("../dist/lib/claimGameBlackType");
  const supabase = createClient(url, key, { auth: { persistSession: false } });
  const byKey = new Map();
  const add = (row) => {
    const prev = byKey.get(row.horseKey);
    byKey.set(row.horseKey, prev ? mergeBlackType(prev, row) : row);
  };

  const values = await supabase.from("claim_game_value_entries").select("horse_name,own_black_type_confirmed,own_black_type_text,first_dam").limit(5000);
  if (!values.error) {
    for (const row of values.data ?? []) {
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
  }

  const cache = await supabase.from("claim_game_pedigree_cache").select("horse_name,own_black_type,own_black_type_text,dam_black_type,dam_black_type_text").limit(5000);
  if (!cache.error) {
    for (const row of cache.data ?? []) {
      add(blackTypeFromSources({
        horseName: String(row.horse_name ?? ""),
        ownText: row.own_black_type_text,
        damText: row.dam_black_type_text,
        ownKnown: row.own_black_type === true || row.own_black_type === false || !!row.own_black_type_text,
        damKnown: row.dam_black_type === true || row.dam_black_type === false || !!row.dam_black_type_text,
        source: "claim_game_pedigree_cache",
      }));
    }
  }

  const hips = await supabase.from("auction_hips").select("horse_name,dam,family_black_type,dam_produce").limit(5000);
  if (!hips.error) {
    for (const row of hips.data ?? []) {
      const family = Array.isArray(row.family_black_type) ? row.family_black_type : [];
      const damBits = family.map((item) => (typeof item === "string" ? item : Array.isArray(item?.stakes) ? item.stakes.join(", ") : "")).filter(Boolean);
      const progeny = Array.isArray(row.dam_produce?.progeny) ? row.dam_produce.progeny : [];
      const own = progeny.find((item) => String(item?.horse ?? "").trim().toLowerCase() === String(row.horse_name ?? "").trim().toLowerCase());
      const ownText = Array.isArray(own?.stakes) ? own.stakes.join(", ") : own?.stakes;
      if (row.horse_name) {
        add(blackTypeFromSources({
          horseName: String(row.horse_name),
          ownText,
          damText: damBits.join("; "),
          ownKnown: !!ownText,
          damKnown: damBits.length > 0,
          source: "auction_hips",
        }));
      }
    }
  }

  const rows = [...byKey.values()].filter((row) => row.horseKey && row.horseName).map((row) => ({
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
  if (rows.length) {
    const saved = await supabase.from("claim_game_horse_black_type").upsert(rows, { onConflict: "horse_key" });
    if (saved.error) throw saved.error;
  }
  console.log("black type rows written:", rows.length);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "backfill failed");
  process.exit(1);
});
