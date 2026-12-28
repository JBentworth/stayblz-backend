// Sets dummy Supabase env before the TypeScript seed loads when --pglite is used.
if (process.argv.includes("--pglite")) {
  process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "seed-only";
}
require("tsx/cjs");
require("./challenge-seed.ts");
