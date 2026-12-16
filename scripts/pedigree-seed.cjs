/**
 * Seeds horses_pedigree from horses already in Stayblz that have a sire and a dam.
 *   node scripts/pedigree-seed.cjs --dry-run
 * Dry-run counts rows and does not write. A live run needs FEATURE_PEDIGREE_DB=on.
 */
const dry = process.argv.includes("--dry-run");

function counted(rows) {
  return rows.filter((row) => row.name && row.sire && row.dam).length;
}

async function main() {
  if (dry && !process.env.SUPABASE_URL) {
    console.log(JSON.stringify({ dryRun: true, wouldRead: ["racing_horses", "owner_horses"], writes: false }));
    return;
  }
  const { supabase } = require("../dist/lib/supabase");
  const { stayblzPedigree, savePedigree } = require("../dist/lib/pedigree");
  const [racing, owners] = await Promise.all([
    supabase.from("racing_horses").select("id,name,sire,dam,foaled_year,breed").limit(5000),
    supabase.from("owner_horses").select("id,name,sire,dam,foaled_year,breed").limit(5000),
  ]);
  if (racing.error || owners.error) throw new Error("The horse lists could not be read.");
  const rows = [
    ...(racing.data ?? []).map((row) => ({ ...row, kind: "racing" })),
    ...(owners.data ?? []).map((row) => ({ ...row, kind: "owner" })),
  ];
  const ready = rows.map(stayblzPedigree).filter(Boolean);
  if (dry) {
    console.log(JSON.stringify({ dryRun: true, horses: rows.length, withParents: ready.length, writes: false }));
    return;
  }
  if ((process.env.FEATURE_PEDIGREE_DB ?? "").trim() !== "on") {
    console.error("FEATURE_PEDIGREE_DB is not on. Nothing was written.");
    process.exit(1);
  }
  let saved = 0;
  for (const row of ready) if (await savePedigree(row)) saved += 1;
  console.log(JSON.stringify({ saved }));
}

main().catch((error) => {
  console.error(String(error.message || "seed failed").slice(0, 180));
  process.exit(1);
});
