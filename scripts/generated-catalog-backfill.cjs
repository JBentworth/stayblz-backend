const { backfillGeneratedCatalogPages } = require("../dist/lib/generatedCatalog/jobs");

backfillGeneratedCatalogPages(Number(process.env.GENERATED_CATALOG_BACKFILL_LIMIT ?? 200))
  .then((result) => {
    console.log(JSON.stringify(result));
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "generated catalog backfill failed");
    process.exit(1);
  });
