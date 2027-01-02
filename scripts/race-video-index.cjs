// Run one official race-replay index pass. Idempotent: a race already stored is updated in place.
// Usage on the API server, from ~/stayblz-backend: npm run race-videos:index
// Reads YOUTUBE_API_KEY when it is set. With no key, matches the latest channel uploads from RSS.
// Does not print secrets. Exit 2 when the race-video tables are missing.
require("../dist/lib/loadEnv.js");
const { runRaceVideoIndex } = require("../dist/lib/raceVideoIndex");

runRaceVideoIndex()
  .then((result) => {
    console.log(JSON.stringify(result));
    if (result.skipped === "schema_pending") process.exit(2);
  })
  .catch((error) => {
    console.error("[race-video-index]", error instanceof Error ? error.message : error);
    process.exit(1);
  });
