/**
 * Print INSERT statements for parsed Quarter Horse hips.
 * Refuses unless CATALOG_INDEX_WRITE=on. Does not connect to a database.
 *
 * CATALOG_INDEX_WRITE=on node scripts/catalog-qh-load.cjs /tmp/qh-index.json | psql "$DATABASE_URL"
 */
const { readFileSync } = require("node:fs");
const { pedigreeNameKey } = require("../dist/lib/auction/catalogFamily");

if (process.env.CATALOG_INDEX_WRITE !== "on") {
  console.error("Refusing to write. Set CATALOG_INDEX_WRITE=on after the migration is applied.");
  process.exit(1);
}

function saleOf(url) {
  const rules = [
    [/sales_2025\/QHY/i, "heritage", "2025-qhy", "Heritage Place 2025 Quarter Horse Yearling Sale", "2025-09-17"],
    [/sales_2025\/FMX/i, "heritage", "2025-fmx", "Heritage Place 2025 Fall Mixed Sale", "2025-11-01"],
    [/sales_2025\/WMX/i, "heritage", "2025-wmx", "Heritage Place 2025 Winter Mixed Sale", "2025-01-01"],
    [/sales_2026\/QHY/i, "heritage", "2026-qhy", "Heritage Place 2026 Quarter Horse Yearling Sale", "2026-09-01"],
    [/sales_2026\/FMX/i, "heritage", "2026-fmx", "Heritage Place 2026 Fall Mixed Sale", "2026-11-01"],
    [/sales_2027\/WMX/i, "heritage", "2027-wmx", "Heritage Place 2027 Winter Mixed Sale", "2027-01-01"],
    [/RUI25SEL/i, "ruidoso", "2025-select", "Ruidoso Select 2025", "2025-08-29"],
  ];
  for (const [pattern, house, code, name, date] of rules) {
    if (pattern.test(url)) return { house, code, name, date };
  }
  return null;
}

function sql(value) {
  return "'" + String(value ?? "").replace(/'/g, "''") + "'";
}

const file = process.argv[2];
if (!file) {
  console.error("Pass the JSON from catalog-qh-count.cjs.");
  process.exit(1);
}
const parsed = JSON.parse(readFileSync(file, "utf8"));
let rows = 0;
process.stdout.write("begin;\n");
for (const book of parsed.books || []) {
  const sale = saleOf(book.url);
  if (!sale) continue;
  for (const hip of book.hips || []) {
    if (!/^[0-9]{1,5}[A-Za-z]?$/.test(String(hip.hip))) continue;
    rows += 1;
    const year = Number.isInteger(hip.year) ? String(hip.year) : "null";
    process.stdout.write(
      `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, subject, subject_key, sire, dam, sire_key, dam_key, foaling_year, catalog_url) values (${sql(sale.house)}, ${sql(sale.code)}, ${sql(sale.name)}, ${sql(sale.date)}, ${sql(hip.hip)}, ${sql(String(hip.name || "").slice(0, 80))}, ${sql(pedigreeNameKey(hip.name || "").slice(0, 80))}, ${sql(String(hip.sire || "").slice(0, 80))}, ${sql(String(hip.dam || "").slice(0, 80))}, ${sql(pedigreeNameKey(hip.sire || "").slice(0, 80))}, ${sql(pedigreeNameKey(hip.dam || "").slice(0, 80))}, ${year}, ${sql(book.url)}) on conflict (house, sale_code, hip) do nothing;\n`,
    );
  }
}
process.stdout.write("commit;\n");
console.error(JSON.stringify({ rows }));
