// Clears a dam that is the horse's own name (XS NME stored as its own dam). The sire is left as stored.
//
//   node scripts/clear-self-dam.cjs            dry run: lists rows, changes nothing
//   node scripts/clear-self-dam.cjs --yes      sets that dam to empty
//
// Run only after Jason approves. Do not point this at production before that.
require("../dist/lib/loadEnv");
const { supabase } = require("../dist/lib/supabase");
const { damIsSelf } = require("../dist/lib/horseBackfill");

const write = process.argv.includes("--yes");

async function main() {
  const hits = [];
  for (let from = 0; ; from += 1000) {
    const page = await supabase.from("owner_horses").select("id,name,dam").neq("dam", "").order("id").range(from, from + 999);
    if (page.error) throw new Error(page.error.message || "The horse list could not be read.");
    for (const row of page.data ?? []) if (damIsSelf(row)) hits.push(row);
    if (!page.data || page.data.length < 1000) break;
  }
  console.log((write ? "Writing" : "Dry run") + ": " + hits.length + " self dam" + (hits.length === 1 ? "" : "s") + " to clear.");
  for (const row of hits) console.log("- " + row.id + " " + row.name + ' dam "' + row.dam + '"');
  if (!write) {
    console.log("Nothing was written. Run only after Jason approves, then pass --yes.");
    return;
  }
  for (const row of hits) {
    const saved = await supabase.from("owner_horses").update({ dam: "" }).eq("id", row.id).eq("dam", row.dam);
    if (saved.error) throw new Error(row.name + ": " + saved.error.message);
  }
  console.log("Cleared " + hits.length + ".");
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
