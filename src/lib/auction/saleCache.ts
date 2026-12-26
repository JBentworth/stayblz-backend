/**
 * Public auction reads share one in-process cache. A catalog write or import drops the
 * sale list, that sale, and every hip page for it so the next visitor does not see the
 * previous catalogue.
 */
import { dropFreshPrefix } from "../freshCache";

export function dropAuctionSaleReads(saleId?: string) {
  if (saleId) {
    dropFreshPrefix(`auction-hips:${saleId}:`);
    dropFreshPrefix(`auction-sale:${saleId}`);
    dropFreshPrefix(`auction-sale-row:${saleId}`);
    dropFreshPrefix(`auction-hip-count:${saleId}`);
  } else {
    dropFreshPrefix("auction-hips:");
    dropFreshPrefix("auction-sale:");
    dropFreshPrefix("auction-sale-row:");
    dropFreshPrefix("auction-hip-count:");
  }
  dropFreshPrefix("auction-sales:");
  dropFreshPrefix("auction-sales-all");
  dropFreshPrefix("auction-houses-all");
  dropFreshPrefix("auction-hip-counts:");
}
