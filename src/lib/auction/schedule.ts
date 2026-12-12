/**
 * The auction archive does not fetch on a timer unless AUCTION_INGEST_SCHEDULE=on.
 * Even then it does not pick a sale by itself: an admin or the CLI starts each sale.
 * Off in tests.
 */
export function startAuctionSchedule(): boolean {
  if (process.env.AUCTION_INGEST_SCHEDULE !== "on" || process.env.NODE_ENV === "test") return false;
  console.log("Auction ingest schedule is armed. No sale runs until an admin or the CLI starts one.");
  return true;
}
