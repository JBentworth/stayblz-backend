/**
 * The auction archive does not fetch on a timer unless AUCTION_INGEST_SCHEDULE=on.
 * Even then it does not pick a sale by itself: an admin or the CLI starts each sale.
 * Off in tests.
 */
export function startAuctionSchedule(): boolean {
  if (process.env.AUCTION_INGEST_SCHEDULE !== "on" || process.env.NODE_ENV === "test") return false;
  console.log("Auction ingest schedule is armed. Weekly hip-index refresh (Fasig, Keeneland, OBS, Heritage Place, Ruidoso, TQHA) waits for the CLI.");
  return true;
}

/** Weekly refresh of upcoming and recent sale indexes. Off unless AUCTION_INGEST_SCHEDULE=on, and off in tests. */
export function catalogIndexRefreshArmed(): boolean {
  return process.env.AUCTION_INGEST_SCHEDULE === "on" && process.env.NODE_ENV !== "test";
}
