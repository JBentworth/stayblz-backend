// Loaded by `npm test` before the test files start (node --require), so every test file sees the same settings on
// any computer, with or without a local .env. GitHub Actions has no .env: without this, every test that signs in with
// the local test login failed there (2026-12-03). That login only ever works with NODE_ENV=test, never in production.
process.env.ENABLE_PUBLIC_DEMO = "true";
// lib/supabase.ts loads the local .env (dotenv), which never overrides a name that's already set, even to "". So
// settings that make tests depend on this computer are emptied here (2026-12-04: once the real Paddock relay key and
// the live site address were in a developer's .env, tests called Cloudflare and expected the wrong email links).
// 2026-12-11: the real R2_* keys too: without this, any test that saved a file through lib/mediaStore (Team tasks,
// community photos) wrote it to the real shared bucket under stayblz/. Tests that need R2 set their own fake keys.
for (const name of [
  "PADDOCK_TURN_KEY_ID", "PADDOCK_TURN_KEY_TOKEN", "PADDOCK_TURN_URLS", "PADDOCK_TURN_USERNAME", "PADDOCK_TURN_CREDENTIAL", "AUTH_SITE_URL",
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_ENDPOINT", "R2_BUCKET_PRIVATE", "R2_BUCKET_PUBLIC", "R2_PUBLIC_URL",
  "REGISTRY_INGEST_SECRET", "REGISTRY_INBOUND_SECRET",
])
  process.env[name] = "";
// These flags are on only when the value is "on". They used to be on when unset, and the rest of the suite
// still exercises them that way. An empty value is filled in here. A test that proves unset is off deletes it.
// Catalog lookup and the paywall stay off unless that test sets them.
for (const name of [
  "FEATURE_OWNERSHIP_STATES",
  "FEATURE_TRANSFERS",
  "FEATURE_BREED_CONFIRMATION",
  "FEATURE_REGISTRY_MEMBERSHIPS",
  "FEATURE_REGISTRY_FILINGS",
  "FEATURE_MATING_MARE_INVENTORY",
  "FEATURE_REGISTRY_DOCUMENT_CENTER",
  "FEATURE_STALLION_BREEDING_REPORT",
  "FEATURE_WORKOUT_VIDEOS",
  "FEATURE_WORKOUT_HORSE_INDEX",
  "FEATURE_AUCTION_ARCHIVE",
  "FEATURE_FILING_WIZARD",
]) {
  if (!process.env[name]) process.env[name] = "on";
}
