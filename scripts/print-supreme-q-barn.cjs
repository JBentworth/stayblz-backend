// Prints the Supreme Q barn id and name. Never prints DATABASE_URL.
"use strict";

const { connectionConfig, formatError } = require("./apply-claim-game-sql.cjs");

async function main() {
  const url = (process.env.DATABASE_URL || "").trim();
  console.log("DATABASE_URL present: " + (url ? "yes" : "no"));
  if (!url) return;
  const { Client } = require("pg");
  const config = connectionConfig(url);
  const secret = typeof config.password === "string" ? config.password : "";
  const client = new Client(config);
  try {
    await client.connect();
    const result = await client.query(
      `select s.id, s.name
       from public.member_stables s
       left join public.accounts a on a.id = s.owner_id
       where s.name ilike '%Supreme Q%' or lower(a.email) = 'jason@supremeqracing.com'
       order by s.name, s.id`,
    );
    if (!result.rows.length) console.log("Supreme Q barn: not found");
    for (const row of result.rows) console.log("Supreme Q barn: " + row.id + " " + row.name);
  } catch (error) {
    error.secret = secret;
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(formatError(error, error && error.secret));
  process.exit(1);
});
