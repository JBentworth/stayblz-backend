/**
 * Copies FormFav meetings into the horse database.
 *   node scripts/formfav-backfill.cjs --dry-run
 *   node scripts/formfav-backfill.cjs --date=2026-04-04
 * Dry-run prints the plan and does not write. A live run needs FEATURE_FORMFAV_INGEST=on and FORMFAV_API_KEY.
 * The key is never printed.
 */
const dry = process.argv.includes("--dry-run");
const dateArg = process.argv.find((arg) => arg.startsWith("--date="));
const date = dateArg ? dateArg.slice("--date=".length) : new Date().toISOString().slice(0, 10);

async function main() {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error("Pass --date=YYYY-MM-DD");
    process.exit(1);
  }
  if (dry) {
    const key = process.env.FORMFAV_API_KEY?.trim();
    console.log(JSON.stringify({
      dryRun: true,
      date,
      wouldFetch: ["GET /form/meetings", "GET /form", "GET /results"],
      keySet: !!key,
      writes: false,
    }));
    return;
  }
  if ((process.env.FEATURE_FORMFAV_INGEST ?? "").trim() !== "on") {
    console.error("FEATURE_FORMFAV_INGEST is not on. Nothing was fetched.");
    process.exit(1);
  }
  if (!process.env.FORMFAV_API_KEY?.trim()) {
    console.error("FORMFAV_API_KEY is not set. Nothing was fetched.");
    process.exit(1);
  }
  const { formfavGet, persistFormFav } = require("../dist/lib/formfavIngest");
  const meetings = await formfavGet("/form/meetings", { date, race_code: "gallops" });
  await persistFormFav(`https://api.formfav.com/v1/form/meetings?date=${date}`, meetings);
  const list = Array.isArray(meetings?.meetings) ? meetings.meetings : [];
  let races = 0;
  for (const meeting of list) {
    const track = meeting?.slug;
    if (!track) continue;
    for (let race = 1; race <= 12; race++) {
      try {
        const form = await formfavGet("/form", { date, track, race, race_code: "gallops" });
        await persistFormFav(`https://api.formfav.com/v1/form?date=${date}&track=${track}&race=${race}`, form);
        races += 1;
      } catch (error) {
        if (String(error.message) === "formfav_404") continue;
        throw error;
      }
    }
  }
  console.log(JSON.stringify({ date, meetings: list.length, races }));
}

main().catch((error) => {
  console.error(String(error.message || "backfill failed").slice(0, 180));
  process.exit(1);
});
