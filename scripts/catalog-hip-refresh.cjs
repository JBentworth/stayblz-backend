/**
 * Weekly hip-index refresh. Does nothing unless AUCTION_INGEST_SCHEDULE=on.
 * It does not write production from this change. A person still starts each sale.
 */
const { catalogIndexRefreshArmed } = require("../dist/lib/auction/schedule");

if (!catalogIndexRefreshArmed()) {
  console.log("Catalog index refresh is off (AUCTION_INGEST_SCHEDULE is not on). Nothing was fetched or written.");
  process.exit(0);
}

console.log("Catalog index refresh is armed for Fasig, Keeneland, OBS, Heritage Place, Ruidoso Select, Ruidoso Fall, and TQHA.");
console.log("Run npm run catalog:index for one sale. This command does not crawl on its own.");
