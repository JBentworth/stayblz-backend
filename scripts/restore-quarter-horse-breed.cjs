// Restores Quarter Horse on horses whose gallops link overwrote the breed with "Thoroughbred".
// A row is included only when Quarter Horse is still recorded somewhere that link does not write:
// ownership_breed, registry AQHA, or a confirmed catalog hip with breed QH.
// One Famous Star and Kissin Perfect are the kind of horse this is for, when one of those facts remains.
//
//   node scripts/restore-quarter-horse-breed.cjs            dry run: lists rows, changes nothing
//   node scripts/restore-quarter-horse-breed.cjs --yes      writes breed "Quarter Horse"
//
// Run only after Jason approves. Do not point this at production before that.
require("../dist/lib/loadEnv");
const { supabase } = require("../dist/lib/supabase");
const { quarterHorseOverwritten } = require("../dist/lib/horseBackfill");

const write = process.argv.includes("--yes");

async function pages(build) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const page = await build(from);
    if (page.error) throw new Error(page.error.message || "The horse list could not be read.");
    rows.push(...(page.data ?? []));
    if (!page.data || page.data.length < 1000) return rows;
  }
}

async function qhHipIds(horseIds) {
  const found = new Set();
  for (let i = 0; i < horseIds.length; i += 200) {
    const slice = horseIds.slice(i, i + 200);
    const matches = await supabase.from("hip_matches").select("owner_horse_id,hip_id,confirmed").in("owner_horse_id", slice).eq("confirmed", true);
    if (matches.error) {
      console.log("Catalog hips were not read (" + matches.error.message + "). Registry and ownership breed are still checked.");
      return found;
    }
    const hipIds = [...new Set((matches.data ?? []).map((row) => row.hip_id).filter(Boolean))];
    if (!hipIds.length) continue;
    const hips = await supabase.from("auction_hips").select("id,breed").in("id", hipIds);
    if (hips.error) {
      console.log("Catalog hips were not read (" + hips.error.message + "). Registry and ownership breed are still checked.");
      return found;
    }
    const qh = new Set((hips.data ?? []).filter((row) => row.breed === "QH").map((row) => row.id));
    for (const match of matches.data ?? []) if (qh.has(match.hip_id)) found.add(match.owner_horse_id);
  }
  return found;
}

async function main() {
  const linked = await pages((from) =>
    supabase
      .from("owner_horses")
      .select("id,name,breed,formfav_code,ownership_breed,registry")
      .eq("formfav_code", "gallops")
      .eq("breed", "Thoroughbred")
      .order("id")
      .range(from, from + 999),
  );
  const qhHips = await qhHipIds(linked.map((row) => row.id));
  const hits = linked.filter((row) =>
    quarterHorseOverwritten({
      breed: row.breed,
      formfav_code: row.formfav_code,
      ownership_breed: row.ownership_breed,
      registry: row.registry,
      qhCatalog: qhHips.has(row.id),
    }),
  );
  console.log((write ? "Writing" : "Dry run") + ": " + hits.length + " Quarter Horse breed" + (hits.length === 1 ? "" : "s") + " to restore.");
  for (const row of hits) {
    const why = row.ownership_breed === "quarter_horse" ? "ownership breed" : row.registry === "AQHA" ? "AQHA registry" : "confirmed QH catalog hip";
    console.log("- " + row.id + " " + row.name + " (" + why + ")");
  }
  if (!write) {
    console.log("Nothing was written. Run only after Jason approves, then pass --yes.");
    return;
  }
  for (const row of hits) {
    const saved = await supabase.from("owner_horses").update({ breed: "Quarter Horse" }).eq("id", row.id).eq("breed", "Thoroughbred");
    if (saved.error) throw new Error(row.name + ": " + saved.error.message);
  }
  console.log("Restored " + hits.length + ".");
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
