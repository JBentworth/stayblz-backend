// Each care-network feature can be switched off without breaking the rest.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
for (const name of [
  "FEATURE_OWNERSHIP_STATES",
  "FEATURE_TRANSFERS",
  "FEATURE_BREED_CONFIRMATION",
  "FEATURE_REGISTRY_MEMBERSHIPS",
  "FEATURE_REGISTRY_FILINGS",
  "FEATURE_REGISTRY_DOCUMENT_CENTER",
]) process.env[name] = "off";
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
let db, database, server, origin, token, horseId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, stable } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("switched-off features are hidden and the rest of a horse still works", async () => {
  const flags = await fetch(origin + "/api/features");
  assert.equal(flags.status, 200);
  assert.deepEqual(await flags.json(), {
    ownershipStates: false,
    transfers: false,
    breedConfirmation: false,
    registryMemberships: false,
    registryFilings: false,
    matingMareInventory: true,
    registryDocumentCenter: false,
    stallionBreedingReport: true,
    workoutVideos: true,
    workoutHorseIndex: true,
    auctionArchive: true,
    catalogLookup: false,
    catalogPaywall: false,
    catalogAnyHorse: false,
    qhCatalogs: false,
    filingWizard: true,
    nominationsCalendar: false,
    nominationPay: false,
    nominationChecks: false,
    stableInventoryCards: false,
    nominationsBulkVerify: false,
    nominationsHub: false,
    nominationsHubRefresh: false,
    nominationMail: false,
    trackPhotoUpload: false,
    aiCollections: false,
    bankLink: false,
    sms: false,
    smsSelfServeNumbers: false,
    googleSignIn: false,
    passkeys: false,
    claimGameTrackTrainers: false,
    claimGameValuationV2: false,
    entriesAhead: false,
    resultsArchive: false,
    hipAnalysisGemini: false,
    hipAiPaywall: false,
    paywallWinback: false,
    horseAiFill: false,
    horsePageHistory1223: false,
    searchUpcomingEntries1223: false,
    communityHorseProfile1223: "off",
    guestAch: false,
    barnAssistant: false,
    annaPricing: false,
    barnRacingBooks: false,
    barnWatch: false,
    barnWatchCalls: false,
    barnWatchTv: false,
    barnWatchSelfServe: false,
    quickbooksImport: false,
    stakesUpcomingPast: false,
    jameson: true,
    accountDeletion: false,
    reports: false,
    appleSignIn: false,
    appleIap: false,
    horsePublicLookupV2: false,
    horseCareerSummary: false,
    pregnancyDelete: false,
    catalogBreedingStatus: false,
    pregnancyCheckedOpen: false,
    horseWatchGroups: true,
    reproduction: true,
  });
  const { stableInventoryCardsOn } = require("../dist/lib/features");
  process.env.FEATURE_STABLE_INVENTORY_CARDS = "ON";
  assert.equal(stableInventoryCardsOn(), false);
  process.env.FEATURE_STABLE_INVENTORY_CARDS = "on";
  assert.equal(stableInventoryCardsOn(), true);
  delete process.env.FEATURE_STABLE_INVENTORY_CARDS;
  const created = await call("/api/community/horses", { method: "POST", body: { name: "Plain Horse", breed: "Thoroughbred", status: "racing", visibility: "members" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  horseId = created.data.horse.id;
  for (const key of ["registryDocumented", "owned", "disclaimer", "ownershipStatus", "registry", "registrationNumber", "ownershipFrozen", "breedConfirmed", "breedConfirmationNeeded", "breedConfirmStatus"]) {
    assert.equal(Object.hasOwn(created.data.horse, key), false, key);
  }
  assert.equal((await call(`/api/my-horses/${horseId}/claim`, { method: "POST", body: { evidence: "transfer", breed: "thoroughbred" } })).status, 404);
  assert.equal((await call("/api/ownership-transfers", { method: "POST", body: {} })).status, 404);
  assert.equal((await call(`/api/my-horses/${horseId}/transfers`)).status, 404);
  assert.equal((await call(`/api/my-horses/${horseId}/certificate`, { method: "POST", body: {} })).status, 404);
  assert.equal((await call(`/api/my-horses/${horseId}/registry-inbox`)).status, 404);
  assert.equal((await call("/api/registry-memberships")).status, 404);
  assert.equal((await call(`/api/my-horses/${horseId}/filings/documents`)).status, 404);
  assert.equal((await call(`/api/my-horses/${horseId}/registry-documents`)).status, 404);
  assert.equal((await call(`/api/horses/${horseId}/care`)).status, 404);
  assert.equal((await call("/api/provider-invites/horses")).status, 404);
  assert.equal((await call(`/api/my-horses/${horseId}/filing-photos/check?angle=front`, { method: "POST", body: {} })).status, 404);
  assert.equal((await fetch(origin + "/api/internal/registry-inbound", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404);

  const stable = (await db.query("insert into member_stables(name, owner_id) values ('Barn', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stable, ann]);
  await db.query(
    "insert into member_horses(stable_id, created_by, inventory, tracking, owner_horse_id) values ($1, $2, $3, '{}', $4)",
    [stable, ann, { horseName: "Plain Horse", breed: "Thoroughbred" }, horseId],
  );
  const list = await call("/api/inventory", { stable });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  const item = list.data.items[0];
  assert.equal(item.ownerHorseId, horseId);
  assert.equal(Object.hasOwn(item, "ownerClaim"), false);
  assert.equal(Object.hasOwn(item, "breedConfirmationNeeded"), false);
  assert.equal(list.data.disclaimer, undefined);

  const sent = await call(`/api/my-horses/${horseId}/send`, { method: "POST", body: { providerType: "trainer", providerId: ben, access: "view" } });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));
});
