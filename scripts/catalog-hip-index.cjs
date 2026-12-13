// Dry-run the public hip lists. Does not write to the database.
// node scripts/catalog-hip-index.cjs
const { samplePublicIndexes } = require("../dist/lib/auction/hipCrawl");

async function main() {
  const rows = await samplePublicIndexes();
  for (const row of rows) console.log(JSON.stringify(row));
}

main();
