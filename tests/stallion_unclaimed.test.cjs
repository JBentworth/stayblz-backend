// Unclaimed stallions: platform listings, shared farms, claims, held breeding requests, bulk import.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");

const owner = "11111111-1111-4111-8111-111111111111",
  breeder = "22222222-2222-4222-8222-222222222222",
  other = "33333333-3333-4333-8333-333333333333",
  admin = "44444444-4444-4444-8444-444444444444";
const tokens = new Map();
let server, origin, database, db;
const season = new Date().getUTCFullYear();

before(async () => {
  database = await installDatabase(require("../dist/lib/supabase").supabase);
  db = database.db;
  for (const [id, first, last, role] of [
    [owner, "Olive", "Owner", "member"],
    [breeder, "Bree", "Breeder", "member"],
    [other, "Otto", "Other", "member"],
    [admin, "Ada", "Admin", "admin"],
  ]) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

const claimedBody = (over = {}) => ({
  name: "Homebred",
  breed: "thoroughbred",
  foaled: 2018,
  farm: "Olive Farm",
  farmPhone: "405-555-0199",
  farmEmail: "olive@farm.example",
  farmWebsite: "olivefarm.example",
  location: "Lexington, Kentucky",
  region: "US-KY",
  seasonYear: season,
  fee: 4000,
  methods: ["live_cover"],
  pedigree: { s: "Home Sire", d: "Home Dam" },
  confirm: true,
  ...over,
});

const unclaimedBody = (over = {}) => ({
  name: "Public Hero",
  breed: "quarter_horse",
  foaled: 2016,
  registration: "QH-100",
  registry: "AQHA",
  farm: "Lazy E Ranch",
  farmPhone: "405-555-0100",
  farmEmail: "stud@lazye.example",
  farmWebsite: "https://lazye.example",
  location: "Guthrie, Oklahoma",
  region: "US-OK",
  seasonYear: season,
  fee: 5000,
  methods: ["cooled", "frozen"],
  pedigree: { s: "Easy Jet", d: "Public Dam" },
  source: "Lazy E roster",
  sourceUrl: "https://lazye.example/stallions",
  attestPublic: true,
  publish: true,
  ...over,
});

const claimBody = (over = {}) => ({
  confirm: true,
  contactName: "Bree Breeder",
  roleAtFarm: "Farm manager",
  phone: "405-555-0177",
  email: "bree@lazye.example",
  evidence: "I manage the breeding office and can be reached on the farm line.",
  ...over,
});

test("a normal listing still needs the ownership attestation and shows the owner", async () => {
  assert.equal((await call(null, "/api/stallions", { body: claimedBody() })).status, 401);
  const missing = await call(owner, "/api/stallions", { body: claimedBody({ confirm: false }) });
  assert.equal(missing.status, 400);
  assert.match(missing.data.error, /Confirm/);
  const badPhone = await call(owner, "/api/stallions", { body: claimedBody({ farmPhone: "call me" }) });
  assert.equal(badPhone.status, 400);
  assert.match(badPhone.data.error, /phone/i);
  const badSite = await call(owner, "/api/stallions", { body: claimedBody({ farmWebsite: "javascript:alert(1)" }) });
  assert.equal(badSite.status, 400);
  const r = await call(owner, "/api/stallions", { body: { ...claimedBody(), publish: true } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.stallion.unclaimed, false);
  assert.equal(r.data.stallion.listedBy, "owner");
  assert.equal(r.data.stallion.ownerName, "Olive Owner");
  assert.equal(r.data.stallion.farmContact.phone, "405-555-0199");
  assert.equal(r.data.stallion.farmContact.email, "olive@farm.example");
  assert.match(r.data.stallion.farmContact.website, /^https:\/\/olivefarm\.example\/?$/);
  assert.equal(r.data.stallion.farmContact.claimed, true);
  assert.equal("ownerId" in r.data.stallion || "owner_id" in r.data.stallion, false);
});

let hero, second;
test("only an admin can post an unclaimed stallion, and nobody is shown as the owner", async () => {
  assert.equal((await call(null, "/api/stallions/unclaimed", { body: unclaimedBody() })).status, 401);
  assert.equal((await call(owner, "/api/stallions/unclaimed", { body: unclaimedBody() })).status, 403);
  const noAttest = await call(admin, "/api/stallions/unclaimed", { body: unclaimedBody({ attestPublic: false }) });
  assert.equal(noAttest.status, 400);
  assert.match(noAttest.data.error, /public information/);
  const noFarm = await call(admin, "/api/stallions/unclaimed", { body: unclaimedBody({ farm: "" }) });
  assert.equal(noFarm.status, 400);
  let r = await call(admin, "/api/stallions/unclaimed", { body: unclaimedBody() });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  hero = r.data.stallion;
  assert.equal(hero.unclaimed, true);
  assert.equal(hero.listedBy, "stayblz");
  assert.equal(hero.ownerName, "");
  assert.equal(hero.mine, false);
  assert.equal(hero.claimPending, false);
  assert.equal(hero.claim.mine, null);
  assert.equal(hero.source, "Lazy E roster");
  assert.match(hero.sourceUrl, /^https:\/\/lazye\.example\/stallions/);
  assert.ok(hero.sourceUpdatedAt);
  assert.equal(hero.farmContact.name, "Lazy E Ranch");
  assert.equal(hero.farmContact.phone, "405-555-0100");
  assert.equal(hero.farmContact.email, "stud@lazye.example");
  assert.equal(hero.farmContact.claimed, false);
  assert.equal("ownerId" in hero || "postedBy" in hero, false);

  r = await call(admin, "/api/stallions/unclaimed", { body: unclaimedBody({ name: "Second Horse", registration: "QH-200", pedigree: { s: "Dash", d: "Mare" } }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  second = r.data.stallion;
  const beforeName = hero.name;
  const classified = await call(admin, "/api/stallions/discipline", { body: { rows: [{ stallionId: hero.id, discipline: "barrel" }] } });
  assert.equal(classified.status, 200, JSON.stringify(classified.data));
  const after = await call(null, `/api/public/stallions/${hero.id}`);
  assert.equal(after.data.stallion.discipline, "barrel");
  assert.equal(after.data.stallion.name, beforeName);
  assert.equal((await call(owner, "/api/stallions/discipline", { body: { rows: [{ stallionId: hero.id, discipline: "racing" }] } })).status, 403);
  assert.equal(second.farmContact.id, hero.farmContact.id, "both horses stand at the one farm");

  const mine = await call(admin, "/api/stallions/mine");
  assert.equal(mine.data.stallions.some((s) => s.id === hero.id), false, "an unclaimed listing is not in the poster's stable");
  const list = await call(admin, "/api/stallions/unclaimed");
  assert.equal(list.status, 200);
  assert.ok(list.data.stallions.some((s) => s.id === hero.id));
  assert.equal((await call(owner, "/api/stallions/unclaimed")).status, 403);

  const pub = await call(null, `/api/public/stallions/${hero.id}`);
  assert.equal(pub.status, 200);
  assert.equal(pub.data.stallion.unclaimed, true);
  assert.equal(pub.data.stallion.ownerName, "");
  const directory = await call(null, "/api/public/stallions?q=Public%20Hero");
  assert.equal(directory.data.stallions[0].listedBy, "stayblz");
  const farm = await call(null, `/api/public/stallions/farms/${hero.farmContact.id}`);
  assert.equal(farm.status, 200);
  assert.equal(farm.data.farm.listedBy, "stayblz");
  assert.equal(farm.data.farm.unclaimedStallions, 2);
  assert.deepEqual(farm.data.farm.stallions.map((s) => s.name).sort(), ["Public Hero", "Second Horse"]);

  assert.equal((await call(owner, `/api/stallions/${hero.id}`, { method: "PATCH", body: unclaimedBody({ fee: 1 }) })).status, 404);
  const edited = await call(admin, `/api/stallions/${hero.id}`, { method: "PATCH", body: unclaimedBody({ fee: 5500 }) });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.stallion.fee, 550000);
  assert.equal(edited.data.stallion.unclaimed, true);
  assert.equal(edited.data.stallion.ownerName, "");
});

let heldRequest;
test("a breeding request on an unclaimed stallion is held for the farm and is not sent as a chat", async () => {
  const before = await db.query("select count(*)::int as n from personal_messages");
  const body = {
    message: "We would like to book Public Hero.",
    clientId: randomUUID(),
    seasonYear: season,
    method: "cooled",
    mare: { name: "Held Mare", sire: "Some Sire", dam: "Some Dam" },
  };
  assert.equal((await call(null, `/api/stallions/${hero.id}/request`, { body })).status, 401);
  const r = await call(other, `/api/stallions/${hero.id}/request`, { body });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.held, true);
  assert.equal(r.data.conversationId, null);
  assert.equal(r.data.farm.phone, "405-555-0100");
  assert.match(r.data.notice, /wasn't sent as a chat/);
  heldRequest = r.data.requestId;
  const again = await call(other, `/api/stallions/${hero.id}/request`, { body });
  assert.equal(again.status, 200);
  assert.equal(again.data.requestId, heldRequest);
  const after = await db.query("select count(*)::int as n from personal_messages");
  assert.equal(after.rows[0].n, before.rows[0].n, "no chat message was created");
  const adminIn = await call(admin, "/api/stallions/requests?side=received");
  assert.equal(adminIn.data.requests.length, 0, "the poster does not receive the request");
  const sent = await call(other, "/api/stallions/requests?side=sent");
  assert.equal(sent.data.requests[0].status, "held");
  assert.equal(sent.data.requests[0].farmContact.email, "stud@lazye.example");
  assert.equal("ownerNote" in sent.data.requests[0], false);
});

test("claims are one at a time, and approving a farm claim transfers every unclaimed horse there", async () => {
  const noConfirm = await call(breeder, `/api/stallions/farms/${hero.farmContact.id}/claim`, { body: claimBody({ confirm: false }) });
  assert.equal(noConfirm.status, 400);
  assert.match(noConfirm.data.error, /represent this farm/);
  const thin = await call(breeder, `/api/stallions/farms/${hero.farmContact.id}/claim`, { body: claimBody({ phone: "", email: "", evidence: "" }) });
  assert.equal(thin.status, 400);
  let r = await call(breeder, `/api/stallions/${hero.id}/claim`, { body: claimBody() });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.claim.scope, "farm");
  assert.equal(r.data.claim.status, "pending");
  const farmId = hero.farmContact.id;
  assert.equal((await call(other, `/api/stallions/farms/${farmId}/claim`, { body: claimBody({ contactName: "Otto Other" }) })).status, 409);
  assert.equal((await call(other, `/api/stallions/${second.id}/claim`, { body: { ...claimBody({ contactName: "Otto Other" }), scope: "stallion" } })).status, 409);
  const page = await call(breeder, `/api/public/stallions/${hero.id}`);
  assert.equal(page.data.stallion.claimPending, true);
  assert.equal(page.data.stallion.claim.mine.status, "pending");
  assert.equal(page.data.stallion.claim.mine.scope, "farm");
  const queue = await call(admin, "/api/stallions/claims");
  assert.equal(queue.data.claims.length, 1);
  assert.equal(queue.data.claims[0].evidence.length > 0, true);
  assert.equal((await call(owner, "/api/stallions/claims")).status, 403);

  const withdrawn = await call(breeder, `/api/stallions/claims/${r.data.claim.id}/withdraw`, { body: {} });
  assert.equal(withdrawn.status, 200);
  const one = await call(other, `/api/stallions/${hero.id}/claim`, { body: { ...claimBody({ contactName: "Otto Other", email: "otto@example.test" }), scope: "stallion" } });
  assert.equal(one.status, 201, JSON.stringify(one.data));
  assert.equal(one.data.claim.scope, "stallion");
  const blocked = await call(breeder, `/api/stallions/farms/${farmId}/claim`, { body: claimBody() });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, "stallion_claims_pending");
  const rejected = await call(admin, `/api/stallions/claims/${one.data.claim.id}/decide`, { body: { decision: "reject", note: "No" } });
  assert.equal(rejected.status, 400, "a rejection needs a reason");
  const no = await call(admin, `/api/stallions/claims/${one.data.claim.id}/decide`, { body: { decision: "reject", note: "Could not confirm this person works at the farm." } });
  assert.equal(no.status, 200);
  assert.equal(no.data.claim.status, "rejected");
  const still = await call(null, `/api/public/stallions/${hero.id}`);
  assert.equal(still.data.stallion.unclaimed, true, "a rejected claim leaves the listing unclaimed");

  r = await call(breeder, `/api/stallions/farms/${farmId}/claim`, { body: claimBody() });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const approved = await call(admin, `/api/stallions/claims/${r.data.claim.id}/decide`, { body: { decision: "approve", note: "Spoke to the farm office." } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  assert.equal(approved.data.stallionCount, 2);
  assert.equal(approved.data.requestCount, 1);
  const owned = await call(breeder, `/api/public/stallions/${hero.id}`);
  assert.equal(owned.data.stallion.unclaimed, false);
  assert.equal(owned.data.stallion.listedBy, "owner");
  assert.equal(owned.data.stallion.ownerName, "Bree Breeder");
  assert.equal(owned.data.stallion.mine, true);
  const secondPage = await call(null, `/api/public/stallions/${second.id}`);
  assert.equal(secondPage.data.stallion.ownerName, "Bree Breeder");
  const received = await call(breeder, "/api/stallions/requests?side=received");
  assert.equal(received.data.requests.length, 1);
  assert.equal(received.data.requests[0].id, heldRequest);
  assert.equal(received.data.requests[0].status, "new");
  const home = await call(owner, "/api/stallions/mine");
  assert.equal(home.data.stallions.some((s) => s.name === "Homebred"), true, "an already claimed stallion is not taken");
  assert.equal(home.data.stallions.some((s) => s.id === hero.id), false);

  const chat = await call(other, `/api/stallions/${hero.id}/request`, {
    body: { message: "Following up now that you're on Stayblz.", clientId: randomUUID(), method: "frozen", mare: { name: "Held Mare" } },
  });
  assert.equal(chat.status, 201, JSON.stringify(chat.data));
  assert.equal(chat.data.held, false);
  assert.ok(chat.data.conversationId);
  const thread = await call(breeder, `/api/messages/${chat.data.conversationId}`);
  assert.equal(thread.status, 200, "the request now goes to the farm's account");
  const events = await db.query("select event from account_events where event like 'stallion.claim%' or event like 'stallion.farm_claim%' or event = 'stallion.unclaimed_created'");
  assert.ok(events.rows.some((e) => e.event === "stallion.claim_approved"));
  assert.ok(events.rows.some((e) => e.event === "stallion.unclaimed_created"));
});

test("a re-import updates unclaimed horses and leaves a claimed horse's edits alone", async () => {
  const meadow = [
    "name,breed,foaled,registration,farm,farm_phone,location,region,fee,sire,dam,methods",
    "Easy Jet,Quarter Horse,1979,111111,Open Meadows,405-555-0133,Guthrie,Oklahoma,5000,Jet Deck,Lena,cooled|frozen",
    "Easy Jet,QH,1979,111111,Open Meadows,405-555-0133,Guthrie,US-OK,5000,Jet Deck,Lena,",
    "No Papers,quarter_horse,1984,,Open Meadows,405-555-0133,Guthrie,US-OK,1000,Some Sire,Some Dam,",
    "Draft Only,quarter_horse,1990,555,Open Meadows,405-555-0133,Guthrie,US-OK,2000,Only Sire,,",
    "Frozen TB,thoroughbred,2012,444,Open Meadows,405-555-0133,Guthrie,US-OK,3000,Northern Dancer,Natalma,frozen",
    ",quarter_horse,2000,999,Open Meadows,405-555-0133,Guthrie,US-OK,1,S,D,",
  ].join("\n");
  let r = await call(admin, "/api/stallions/import", { body: { csv: meadow } });
  assert.equal(r.status, 400, "the file-level attestation is required");
  r = await call(owner, "/api/stallions/import", { body: { attestPublic: true, csv: meadow } });
  assert.equal(r.status, 403);
  r = await call(admin, "/api/stallions/import", { body: { attestPublic: true, csv: meadow, source: "Meadow roster", sourceUrl: "https://meadow.example/stallions" } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.created, 3, JSON.stringify(r.data.results));
  assert.equal(r.data.duplicates, 1);
  assert.equal(r.data.errors, 2);
  assert.ok(r.data.results.some((row) => row.status === "error" && /live cover/.test(row.message)));
  assert.ok(r.data.results.some((row) => row.status === "created" && row.published === false), "missing dam stays a draft");
  const published = r.data.results.filter((row) => row.status === "created" && row.published);
  assert.equal(published.length, 2);
  const easyId = published[0].stallionId;
  const page = await call(null, `/api/public/stallions/${easyId}`);
  assert.equal(page.data.stallion.name, "Easy Jet");
  assert.equal(page.data.stallion.fee, 500000);
  assert.equal(page.data.stallion.unclaimed, true);
  assert.equal(page.data.stallion.ownerName, "");
  assert.equal(page.data.stallion.source, "Meadow roster");
  assert.equal(page.data.stallion.farmContact.phone, "405-555-0133");
  const sameFarm = published.every((row) => row.farmId === page.data.stallion.farmContact.id);
  assert.equal(sameFarm, true);

  const again = [
    "name,breed,foaled,registration,farm,location,region,fee,sire,dam",
    "Easy Jet Too,quarter_horse,1979,111111,Open Meadows,Guthrie,US-OK,8000,Jet Deck,Lena",
    "No Papers,quarter_horse,1984,,Open Meadows,Guthrie,US-OK,1500,Some Sire,Some Dam",
  ].join("\n");
  r = await call(admin, "/api/stallions/import", { body: { attestPublic: true, csv: again, source: "Meadow roster" } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.created, 0);
  assert.equal(r.data.updated, 2);
  const renamed = await call(null, `/api/public/stallions/${easyId}`);
  assert.equal(renamed.data.stallion.name, "Easy Jet Too");
  assert.equal(renamed.data.stallion.fee, 800000);
  assert.equal(renamed.data.stallion.unclaimed, true);

  const meadowId = page.data.stallion.farmContact.id;
  const filed = await call(breeder, `/api/stallions/farms/${meadowId}/claim`, { body: claimBody() });
  assert.equal(filed.status, 201, JSON.stringify(filed.data));
  const approved = await call(admin, `/api/stallions/claims/${filed.data.claim.id}/decide`, { body: { decision: "approve" } });
  assert.equal(approved.status, 200, JSON.stringify(approved.data));
  const edited = await call(breeder, `/api/stallions/${easyId}`, {
    method: "PATCH",
    body: {
      name: "Easy Jet Too",
      breed: "quarter_horse",
      foaled: 1979,
      registration: "111111",
      farm: "Open Meadows",
      location: "Guthrie, Oklahoma",
      region: "US-OK",
      seasonYear: season,
      fee: 9000,
      methods: ["cooled", "frozen"],
      pedigree: { s: "Jet Deck", d: "Lena" },
      description: "The farm rewrote this.",
      confirm: true,
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.stallion.description, "The farm rewrote this.");
  r = await call(admin, "/api/stallions/import", { body: { attestPublic: true, csv: again, source: "Meadow roster" } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.skippedClaimed, 2);
  assert.equal(r.data.updated, 0);
  const kept = await call(breeder, `/api/public/stallions/${easyId}`);
  assert.equal(kept.data.stallion.fee, 900000);
  assert.equal(kept.data.stallion.description, "The farm rewrote this.");

  const added = await call(admin, "/api/stallions/import", {
    body: {
      attestPublic: true,
      rows: [{ name: "Late Arrival", breed: "quarter_horse", foaled: 2015, registration: "LATE-1", farm: "Lazy E Ranch", location: "Guthrie, Oklahoma", region: "US-OK", fee: 2500, sire: "Dash", dam: "Mare" }],
      source: "Lazy E roster",
    },
  });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.createdAssigned, 1);
  const late = await call(null, `/api/public/stallions/${added.data.results[0].stallionId}`);
  assert.equal(late.data.stallion.unclaimed, false);
  assert.equal(late.data.stallion.ownerName, "Bree Breeder");
  assert.equal(late.data.stallion.farmContact.id, hero.farmContact.id);
});

test("the same file can be large, and a second run does not duplicate horses", async () => {
  const rows = Array.from({ length: 210 }, (_, i) => ({
    name: `Roster Horse ${i + 1}`,
    breed: "quarter_horse",
    foaled: 2001,
    registration: `BATCH-${i + 1}`,
    farm: "Roster Farm",
    location: "Weatherford, Texas",
    region: "US-TX",
    fee: 1000,
    sire: "Roster Sire",
    dam: "Roster Dam",
    source: "Public roster",
  }));
  let r = await call(admin, "/api/stallions/import", { body: { attestPublic: true, rows, source: "Public roster", sourceUrl: "https://roster.example/stallions" } });
  assert.equal(r.status, 200, JSON.stringify({ errors: r.data.errors, created: r.data.created, message: r.data.results?.find((x) => x.status === "error") }));
  assert.equal(r.data.batches, 2);
  assert.equal(r.data.created, 210);
  assert.equal(r.data.errors, 0);
  const farms = await db.query("select count(*)::int as n from stallion_farms where name = 'Roster Farm'");
  assert.equal(farms.rows[0].n, 1);
  rows.forEach((row) => { row.fee = 1200; });
  r = await call(admin, "/api/stallions/import", { body: { attestPublic: true, rows, source: "Public roster" } });
  assert.equal(r.status, 200, JSON.stringify(r.data.results?.find((x) => x.status === "error")));
  assert.equal(r.data.created, 0);
  assert.equal(r.data.updated, 210);
  const horses = await db.query("select count(*)::int as n from stallions where name like 'Roster Horse %'");
  assert.equal(horses.rows[0].n, 210);
  const sample = await db.query("select fee_cents, source, source_updated_at from stallions where registration = 'BATCH-1'");
  assert.equal(Number(sample.rows[0].fee_cents), 120000);
  assert.equal(sample.rows[0].source, "Public roster");
  assert.ok(sample.rows[0].source_updated_at);
});

test("two existing horses that both match a row are reported and left unchanged", async () => {
  await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, claimed, posted_by, name, breed, foaled_year, location, region, season_year, methods, farm)
     values ($1, 'Olive Owner', now(), true, $1, 'Twin Name', 'thoroughbred', 2010, 'Lexington, Kentucky', 'US-KY', $2, '{live_cover}', 'Twin Farm'),
            ($1, 'Olive Owner', now(), true, $1, 'Twin Name', 'thoroughbred', 2010, 'Lexington, Kentucky', 'US-KY', $2, '{live_cover}', 'Twin Farm')`,
    [owner, season],
  );
  const r = await call(admin, "/api/stallions/import", {
    body: {
      attestPublic: true,
      rows: [{ name: "Twin Name", breed: "thoroughbred", foaled: 2010, farm: "Twin Farm", location: "Lexington, Kentucky", region: "US-KY", fee: 50, sire: "A", dam: "B" }],
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.errors, 1);
  assert.match(r.data.results[0].message, /more than one/);
  const fees = await db.query("select count(*)::int as n from stallions where name = 'Twin Name' and fee_cents is not null");
  assert.equal(fees.rows[0].n, 0, "neither twin was overwritten");
});

test("an unclaimed stallion cannot be featured by someone who does not own him", async () => {
  const draft = await call(admin, "/api/stallions/unclaimed", {
    body: unclaimedBody({ name: "Not For Sale", registration: "QH-900", farm: "Unclaimed Acres", region: "US-TX", location: "Pilot Point, Texas", publish: true }),
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  assert.equal(draft.data.stallion.unclaimed, true);
  const card = await call(breeder, "/api/billing/methods", { body: { type: "card", token: "tok_visa", holderName: "Bree", expMonth: 12, expYear: 2034 } });
  assert.equal(card.status, 201, JSON.stringify(card.data));
  const r = await call(breeder, "/api/billing/purchases", {
    body: { productId: "stallion_feature_7", stallionId: draft.data.stallion.id, methodId: card.data.method.id, key: randomUUID() },
  });
  assert.equal(r.status, 403, JSON.stringify(r.data));
});
