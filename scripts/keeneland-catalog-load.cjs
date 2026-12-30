// Load Keeneland catalog books into auction_hip_index.
// Usage: npm run build && node scripts/keeneland-catalog-load.cjs [saleCode]
const { loadKeenelandCatalogs } = require("../dist/lib/auction/keenelandCatalogLoader");

const code = process.argv[2];
loadKeenelandCatalogs(code ? [code] : undefined)
  .then((result) => {
    console.log(JSON.stringify(result));
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
