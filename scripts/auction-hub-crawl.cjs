#!/usr/bin/env node
/**
 * Read upcoming-sale facts from each company's public page. Does not write to Supabase.
 *
 *   npm run auction:hub -- --dry
 *
 * Obeys robots.txt. About one request every 2.5 seconds. A captcha or a disallow is reported and skipped.
 */
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "offline-check";
process.env.NODE_ENV = "test";

async function main() {
  const { crawlHub } = require("../dist/lib/auction/hubCrawl");
  const { upcomingOnly } = require("../dist/lib/auction/hubParse");
  const today = new Date().toISOString().slice(0, 10);
  const results = await crawlHub(today);
  for (const company of results) {
    const upcoming = upcomingOnly(company.sales, today);
    if (company.blocked) console.log(`${company.label}: BLOCKED (${company.reason})`);
    else console.log(`${company.label}: ${upcoming.length} upcoming, ${company.sales.length} dated sales on ${company.page}`);
    for (const sale of upcoming) console.log(`  ${sale.startDate}  ${sale.name}  ${sale.format}  ${sale.status}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "The crawl stopped.");
  process.exit(1);
});
