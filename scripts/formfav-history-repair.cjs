#!/usr/bin/env node
/**
 * Fills gaps in the US/Canada race history (formfav_history_*) from FormFav answers kept on this computer.
 *
 *   npm run formfav:repair -- <folder>          compares the folder with the database in .env. Writes nothing.
 *   npm run formfav:repair -- <folder> --yes    also saves the days that have more races than the database holds.
 *
 * <folder> holds <code>-<date>.json files: { code, date, meetings: [{ listing, results }] } (listing = one meeting of
 * /form/meetings, results = its /results/meeting answer or null). No FormFav calls, no alerts to members. Days from the
 * last three days are skipped (results can still change). The .env database is production.
 */
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const yes = args.includes("--yes");
const folder = args.find((a) => !a.startsWith("--"));
if (!folder || !fs.existsSync(folder)) {
  console.error("Usage: npm run formfav:repair -- <folder> [--yes]");
  process.exit(2);
}
require("../dist/lib/loadEnv");
const idx = require("../dist/lib/formFavIndex");
const hist = require("../dist/lib/formFavHistory");

async function main() {
  const have = await hist.storedDays(hist.historySince());
  const settled = idx.shiftDay(idx.indexToday(), -3);
  const totals = { better: 0, racesAdded: 0, saved: 0, failed: 0 };
  for (const file of fs.readdirSync(folder).sort()) {
    const name = /^(gallops|harness)-(\d{4}-\d{2}-\d{2})\.json$/.exec(file);
    if (!name || name[2] >= settled || name[2] < hist.historySince()) continue;
    const kept = JSON.parse(fs.readFileSync(path.join(folder, file), "utf8"));
    const day = idx.dayFromAnswers(name[2], name[1], kept.meetings);
    const races = hist.dayPayload(day).length;
    const held = have.get(`${name[1]}/${name[2]}`);
    if (races <= (held ?? 0)) continue;
    totals.better++;
    totals.racesAdded += races - (held ?? 0);
    console.log(`${name[1]} ${name[2]}: ${held ?? "not stored"} → ${races} races`);
    if (!yes) continue;
    try {
      await hist.saveDay(day);
      totals.saved++;
    } catch {
      totals.failed++;
      console.error("  couldn't be saved");
    }
  }
  console.log(JSON.stringify({ ...totals, wrote: yes }));
  if (totals.failed) process.exitCode = 1;
}
main().catch(() => {
  console.error("The race history couldn't be read.");
  process.exit(1);
});
