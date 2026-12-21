// Index recent Fasig-Tipton and Keeneland hips from each house's public JSON.
//   node scripts/house-json-sync.cjs              count only
//   node scripts/house-json-sync.cjs --yes        save to the .env database
//   node scripts/house-json-sync.cjs --yes --years 8
const write = process.argv.includes("--yes");
const yearsFlag = process.argv.findIndex((arg) => arg === "--years");
const years = yearsFlag >= 0 ? Number(process.argv[yearsFlag + 1]) : 8;
if (write) require("../dist/lib/loadEnv");
const { syncHouseJsonIndex } = require("../dist/lib/auction/houseJsonSync");

syncHouseJsonIndex({ years: Number.isInteger(years) ? years : 8, write })
  .then((report) => {
    console.log(JSON.stringify(report, null, 2));
    if (report.status === "failed") process.exitCode = 1;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "sync failed");
    process.exitCode = 1;
  });
