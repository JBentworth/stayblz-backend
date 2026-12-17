/**
 * Re-check the nomination hub links. Reads src/data/nominationHubTracks.json and requests each
 * https link once, about every 2 seconds, with the StayblzNominations user agent. Prints any
 * link that is not a 2xx response. Does not change the file.
 *
 *   node scripts/nomination-hub-links.cjs
 */
const { readFileSync } = require("node:fs");
const path = require("node:path");

const UA = "StayblzNominations/1.0 (+https://stayblz-app.com; track directory)";
const FILE = path.join(__dirname, "../src/data/nominationHubTracks.json");
const FIELDS = ["website", "racingOffice", "horsemen", "conditionBook", "stallApplication", "stakes", "association", "bookkeeper"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const tracks = JSON.parse(readFileSync(FILE, "utf8"));
  const jobs = [];
  for (const track of tracks) {
    for (const field of FIELDS) {
      const url = track[field];
      if (typeof url === "string" && url.startsWith("https://")) jobs.push({ id: track.id, field, url });
    }
  }
  let failed = 0;
  for (const job of jobs) {
    await sleep(2000);
    try {
      const response = await fetch(job.url, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(20000) });
      if (response.status < 200 || response.status >= 300) {
        failed++;
        console.log(`${response.status} ${job.id} ${job.field} ${job.url}`);
      }
    } catch (error) {
      failed++;
      console.log(`ERR ${job.id} ${job.field} ${error instanceof Error ? error.message : "failed"}`);
    }
  }
  console.log(`${jobs.length} links checked, ${failed} not ok`);
  process.exitCode = failed ? 1 : 0;
}

main();
