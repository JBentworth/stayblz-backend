// A feature is on only when its env value is "on". Unset, empty, and any other value is off.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const horse = "c3333333-3333-4333-8333-333333333333";
const OFF_VALUES = ["true", "1", "off", ""];

// path is null when the flag has no route of its own. Off is then the boolean on GET /api/features.
const FLAGS = [
  { env: "FEATURE_OWNERSHIP_STATES", key: "ownershipStates", method: "POST", path: `/api/my-horses/${horse}/claim` },
  { env: "FEATURE_TRANSFERS", key: "transfers", method: "GET", path: `/api/my-horses/${horse}/transfers` },
  { env: "FEATURE_BREED_CONFIRMATION", key: "breedConfirmation", method: "GET", path: `/api/my-horses/${horse}/registry-inbox` },
  { env: "FEATURE_REGISTRY_MEMBERSHIPS", key: "registryMemberships", method: "GET", path: "/api/registry-memberships" },
  { env: "FEATURE_REGISTRY_FILINGS", key: "registryFilings", method: "GET", path: `/api/my-horses/${horse}/filings/documents` },
  { env: "FEATURE_MATING_MARE_INVENTORY", key: "matingMareInventory", method: "GET", path: "/api/my-horses/mares" },
  { env: "FEATURE_REGISTRY_DOCUMENT_CENTER", key: "registryDocumentCenter", method: "GET", path: `/api/my-horses/${horse}/registry-documents` },
  { env: "FEATURE_STALLION_BREEDING_REPORT", key: "stallionBreedingReport", method: "GET", path: `/api/stallions/${horse}/breeding-reports` },
  { env: "FEATURE_WORKOUT_VIDEOS", key: "workoutVideos", method: "GET", path: "/api/tv/workouts" },
  { env: "FEATURE_WORKOUT_HORSE_INDEX", key: "workoutHorseIndex", method: "GET", path: `/api/workout-horses/${horse}` },
  { env: "FEATURE_AUCTION_ARCHIVE", key: "auctionArchive", method: "GET", path: `/api/horses/${horse}/catalog-pages` },
  { env: "FEATURE_CATALOG_LOOKUP", key: "catalogLookup", method: "GET", path: `/api/catalog-hips/${horse}/page` },
  { env: "FEATURE_CATALOG_PAYWALL", key: "catalogPaywall", method: null, path: null },
  { env: "FEATURE_FILING_WIZARD", key: "filingWizard", method: null, path: null },
];

let database, server, origin, token;
const saved = {};

before(async () => {
  for (const flag of FLAGS) saved[flag.env] = process.env[flag.env];
  database = await installDatabase(supabase);
  await database.db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await database.db.query("update accounts set email=$2, first_name='Ann', last_name='Archer' where id=$1", [ann, "ann@example.test"]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const flag of FLAGS) {
    if (saved[flag.env] === undefined) delete process.env[flag.env];
    else process.env[flag.env] = saved[flag.env];
  }
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

function setFlag(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

async function call(flag) {
  const response = await fetch(origin + flag.path, {
    method: flag.method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    ...(flag.method === "POST" ? { body: "{}" } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

async function flags() {
  const response = await fetch(origin + "/api/features");
  assert.equal(response.status, 200);
  return response.json();
}

function hidden(result) {
  return result.status === 404 && result.data && result.data.code === "route_not_found";
}

test("each feature flag is off unless the value is on", async () => {
  for (const flag of FLAGS) {
    const label = (value, note) => `${flag.env} ${note} ${value === undefined ? "unset" : JSON.stringify(value)}`;
    setFlag(flag.env, undefined);
    let reported = await flags();
    assert.equal(reported[flag.key], false, label(undefined, "reports"));
    if (flag.path) assert.equal(hidden(await call(flag)), true, label(undefined, "hides"));

    setFlag(flag.env, "on");
    reported = await flags();
    assert.equal(reported[flag.key], true, label("on", "reports"));
    if (flag.path) assert.equal(hidden(await call(flag)), false, label("on", "serves"));

    for (const value of OFF_VALUES) {
      setFlag(flag.env, value);
      reported = await flags();
      assert.equal(reported[flag.key], false, label(value, "reports"));
      if (flag.path) assert.equal(hidden(await call(flag)), true, label(value, "hides"));
    }
    setFlag(flag.env, saved[flag.env]);
  }
});
