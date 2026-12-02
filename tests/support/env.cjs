// Loaded by `npm test` before the test files start (node --require), so every test file sees the same settings on
// any computer, with or without a local .env. GitHub Actions has no .env: without this, every test that signs in with
// the local test login failed there (2026-12-03). That login only ever works with NODE_ENV=test, never in production.
process.env.ENABLE_PUBLIC_DEMO = "true";
