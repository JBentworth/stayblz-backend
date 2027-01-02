// Loaded by `npm test` before the test files start (node --require), so every test file sees the same settings on
// any computer, with or without a local .env. GitHub Actions has no .env: without this, every test that signs in with
// the local test login failed there (2026-12-03). That login only ever works with NODE_ENV=test, never in production.
process.env.ENABLE_PUBLIC_DEMO = "true";
// Public read caches stay off in the suite (src/lib/freshCache.ts). Production sets NODE_ENV=production.
if (!process.env.NODE_ENV) process.env.NODE_ENV = "test";
// lib/supabase.ts loads the local .env (dotenv), which never overrides a name that's already set, even to "". So
// settings that make tests depend on this computer are emptied here (2026-12-04: once the real Paddock relay key and
// the live site address were in a developer's .env, tests called Cloudflare and expected the wrong email links).
// 2026-12-11: the real R2_* keys too: without this, any test that saved a file through lib/mediaStore (Team tasks,
// community photos) wrote it to the real shared bucket under stayblz/. Tests that need R2 set their own fake keys.
for (const name of [
  "PADDOCK_TURN_KEY_ID", "PADDOCK_TURN_KEY_TOKEN", "PADDOCK_TURN_URLS", "PADDOCK_TURN_USERNAME", "PADDOCK_TURN_CREDENTIAL", "AUTH_SITE_URL",
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_ENDPOINT", "R2_BUCKET_PRIVATE", "R2_BUCKET_PUBLIC", "R2_PUBLIC_URL",
  "REGISTRY_INGEST_SECRET", "REGISTRY_INBOUND_SECRET",
  // 2026-12-16: the payment processor too: tests use the Stayblz test processor or a pretend Stripe, never a real key.
  "BILLING_PROVIDER", "STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_CONNECT_WEBHOOK_SECRET",
  "CLAIM_GAME_COMPLIMENTARY_EMAILS", "CLAIM_GAME_FREE",
  "POSTGRID_API_KEY", "POSTGRID_BANK_ACCOUNT_ID", "POSTGRID_WEBHOOK_SECRET", "FEATURE_NOMINATION_MAIL",
  // Stayblz AI must not call a real model from the suite. Tests set a fake key when they mock the HTTP call.
  "STAYBLZ_AI_API_KEY", "STAYBLZ_AI_BASE_URL", "STAYBLZ_AI_MODEL", "STAYBLZ_AI_PROVIDER", "STAYBLZ_AI_VISION_MODEL", "STAYBLZ_AI_GEMINI_TIER1_MODEL", "STAYBLZ_AI_GEMINI_TIER2_MODEL", "STAYBLZ_AI_GEMINI_TIER3_MODEL", "STAYBLZ_AI_GEMINI_TIER4_MODEL", "STAYBLZ_AI_GEMINI_PRO_MODEL", "STAYBLZ_AI_TOOLS_GEMINI", "XAI_API_KEY", "OPENAI_API_KEY",
  "STAYBLZ_AI_COMPLIMENTARY_EMAILS", "STAYBLZ_AI_PRICE_CENTS", "STAYBLZ_AI_INCLUDED_CREDITS", "STAYBLZ_AI_OVERAGE_CENTS",
  "STAYBLZ_AI_WEB_SEARCH", "STAYBLZ_AI_WEB_SEARCH_MODEL", "HORSE_WEB_ENRICH_TIMEOUT_MS",
  "HORSE_WEB_CACHE_TTL_MS", "HORSE_WEB_USER_DAILY_CAP", "HORSE_WEB_GEMINI_DAILY_CAP", "HORSE_WEB_XAI_DAILY_CAP",
  "HORSE_WEB_LOOKUP_PRICE_CENTS",
  "CAREER_WEB_USER_DAILY_CAP", "CAREER_WEB_GEMINI_DAILY_CAP", "CAREER_WEB_GEMINI_TIMEOUT_MS",
  "FEATURE_HORSE_AI_FILL", "HORSE_AI_FILL_USER_DAILY_CAP", "HORSE_AI_FILL_GEMINI_DAILY_CAP", "HORSE_AI_FILL_GEMINI_TIMEOUT_MS",
  "FEATURE_HORSE_PAGE_HISTORY_1223",
  "FEATURE_HORSE_PUBLIC_LOOKUP_V2",
  "FEATURE_HORSE_CAREER_SUMMARY",
  "FEATURE_SEARCH_UPCOMING_ENTRIES_1223",
  "FEATURE_COMMUNITY_HORSE_PROFILE_1223",
  "FEATURE_ACCOUNT_DELETION",
  "FEATURE_PREGNANCY_DELETE",
  "FEATURE_REPORTS",
  "FEATURE_APPLE_SIGNIN",
  "FEATURE_APPLE_IAP",
  "FEATURE_AI_PAID_RUNS",
  "AI_CREDIT_PACK_100_PRICE_CENTS", "AI_CREDIT_PACK_300_PRICE_CENTS", "AI_CREDIT_PACK_1000_PRICE_CENTS",
  "AI_CREDIT_PACK_100_STRIPE_PRICE_ID", "AI_CREDIT_PACK_300_STRIPE_PRICE_ID", "AI_CREDIT_PACK_1000_STRIPE_PRICE_ID",
  "AI_CREDIT_PACK_100_APPLE_PRODUCT_ID", "AI_CREDIT_PACK_300_APPLE_PRODUCT_ID", "AI_CREDIT_PACK_1000_APPLE_PRODUCT_ID",
  "AI_CREDIT_AUTO_REFILL_DEBOUNCE_MS", "AI_CREDIT_AUTO_REFILL_MONTHLY_CAP_CENTS", "AI_CREDIT_RUN_COST_CENTS",
  "AI_GLOBAL_DAILY_SPEND_CENTS", "AI_GLOBAL_MONTHLY_SPEND_CENTS",
  "STRIPE_AI_CREDITS_WEBHOOK_SECRET",
  "APPLE_AI_CREDITS_BUNDLE_ID", "APPLE_AI_CREDITS_ISSUER_ID", "APPLE_AI_CREDITS_KEY_ID", "APPLE_AI_CREDITS_PRIVATE_KEY",
  "APPLE_IAP_ISSUER_ID", "APPLE_IAP_KEY_ID", "APPLE_IAP_PRIVATE_KEY",
  "APPLE_SIGNIN_CLIENT_IDS",
  "APPLE_BUNDLE_ID",
  "APPLE_IAP_TEST_MODE",
  "FEATURE_GUEST_ACH",
  "GEMINI_API_KEY", "GEMINI_MODEL", "GEMINI_HORSE_SEARCH_MODEL", "SPEECH_REQUEST_TIMEOUT_MS",
  "HIP_ANALYSIS_GEMINI", "HIP_ANALYSIS_GEMINI_TIMEOUT_MS", "HIP_ANALYSIS_CACHE_TTL_MS", "HIP_ANALYSIS_GEMINI_USER_HOURLY_CAP",
  "FEATURE_HIP_AI_PAYWALL", "HIP_AI_PRICE_ARMS", "FEATURE_PAYWALL_WINBACK", "WINBACK_SMS_DAILY_CAP",
  // Google and passkeys stay off in the suite unless a test turns them on. A developer's client secret must not leak in.
  "FEATURE_GOOGLE_SIGNIN", "FEATURE_PASSKEYS", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET",
  "WEBAUTHN_RP_ID", "WEBAUTHN_ORIGIN", "WEBAUTHN_RP_NAME",
  "EMAIL_PROVIDER", "RESEND_API_KEY", "EMAIL_FROM",
  // A developer's Jameson webhook must not be called from the suite. The webhook test sets its own local URL.
  "JAMESON_WEBHOOK_URL", "JAMESON_WEBHOOK_SECRET",
  "SMS_PROVIDER", "TELNYX_API_KEY", "TELNYX_MESSAGING_PROFILE_ID", "TELNYX_FROM_NUMBER", "TELNYX_PUBLIC_KEY", "TELNYX_CONNECTION_ID",
  "FEATURE_BARN_WATCH", "FEATURE_BARN_WATCH_CALLS", "BARN_CAMERAS_JSON", "BARN_WATCH_TEST_STREAM", "BARN_WATCH_TOKEN_SECRET", "BARN_WATCH_DEVICE_KEYS_JSON", "BARN_WATCH_VIEWERS_JSON", "BARN_WATCH_MAX_SUB_STREAMS",
  "FEATURE_ANNA_PRICING",
  "ESCALATION_SECONDS", "BARN_WATCH_CALL_ROUNDS", "BARN_WATCH_SELF_TEST_TOKEN",
])
  process.env[name] = "";
// Existing notification tests expect the earlier immediate push path. Alert-rule tests turn this on.
if (!process.env.ALERT_RULES) process.env.ALERT_RULES = "off";
if (!process.env.ALERT_SCHEDULER) process.env.ALERT_SCHEDULER = "off";
if (!process.env.ALERT_BUNDLE_MS) process.env.ALERT_BUNDLE_MS = "0";
// Existing horse-page and public-facts tests expect the earlier answers. New tests turn these on.
process.env.FEATURE_HORSE_PUBLIC_LOOKUP_V2 = "off";
process.env.FEATURE_HORSE_CAREER_SUMMARY = "off";
