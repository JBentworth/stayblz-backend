// Queue public lookups for owner horses that still have no career summary.
// Usage: npm run build && node scripts/horse-public-backfill.cjs
// Skips Pending names and horses under 2. Automatic lookups are free.
const { backfillOwnerHorses } = require("../dist/lib/horsePublicBackfill");

backfillOwnerHorses(100)
  .then((result) => {
    console.log(JSON.stringify(result));
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
