// Loaded by `npm test` before the test files start (node --require), so every test file sees the same settings on
// any computer, with or without a local .env. GitHub Actions has no .env: without this, every test that signs in with
// the local test login failed there (2026-12-03). That login only ever works with NODE_ENV=test, never in production.
process.env.ENABLE_PUBLIC_DEMO = "true";
// lib/supabase.ts loads the local .env (dotenv), which never overrides a name that's already set, even to "". So
// settings that make tests depend on this computer are emptied here (2026-12-04: once the real Paddock relay key and
// the live site address were in a developer's .env, tests called Cloudflare and expected the wrong email links).
for (const name of ["PADDOCK_TURN_KEY_ID", "PADDOCK_TURN_KEY_TOKEN", "PADDOCK_TURN_URLS", "PADDOCK_TURN_USERNAME", "PADDOCK_TURN_CREDENTIAL", "AUTH_SITE_URL"])
  process.env[name] = "";
