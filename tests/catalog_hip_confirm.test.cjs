// Horse-profile catalog matches: confirm, dismiss, unlink, and ownership by horse id.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_AUCTION_ARCHIVE = "on";
process.env.FEATURE_CATALOG_LOOKUP = "on";

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ownerId = "22222222-2222-4222-8222-222222222222";
const strangerId = "44444444-4444-4444-8444-444444444444";
const adminId = "55555555-5555-4555-8555-555555555555";

let database, server, origin, ownerToken, strangerToken, adminToken;
let horseId, siblingId, strangerHorseId, racingHorseId, hipIndexId, otherHipId;

async function json(path, { method = "GET", token, body } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

before(async () => {
  database = await installDatabase(supabase);
  const db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4), ($5, $6)", [
    ownerId, "owner@example.test",
    strangerId, "stranger@example.test",
    adminId, "admin@example.test",
  ]);
  await db.query("update accounts set email='owner@example.test', first_name='Owen', last_name='Owner', status='active' where id=$1", [ownerId]);
  await db.query("update accounts set email='stranger@example.test', first_name='Sam', last_name='Stranger', status='active' where id=$1", [strangerId]);
  await db.query("update accounts set email='admin@example.test', first_name='Ada', last_name='Admin', status='active', platform_role='admin' where id=$1", [adminId]);
  ownerToken = auth.createSession({ id: ownerId, username: "owner@example.test", displayName: "Owen Owner", role: "member", email: "owner@example.test" });
  strangerToken = auth.createSession({ id: strangerId, username: "stranger@example.test", displayName: "Sam Stranger", role: "member", email: "stranger@example.test" });
  adminToken = auth.createSession({ id: adminId, username: "admin@example.test", displayName: "Ada Admin", role: "admin", email: "admin@example.test" });

  horseId = (
    await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status, visibility)
       values ($1, 'Sota Summers', 'Thoroughbred', 'filly', 2022, 'Omaha Beach', 'Blenheim Palace', 'racing', 'members') returning id`,
      [ownerId],
    )
  ).rows[0].id;
  siblingId = (
    await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status, visibility)
       values ($1, 'Palace Sister', 'Thoroughbred', 'filly', 2021, 'Omaha Beach', 'Blenheim Palace', 'racing', 'members') returning id`,
      [ownerId],
    )
  ).rows[0].id;
  strangerHorseId = (
    await db.query(
      `insert into owner_horses (owner_id, name, breed, sex, foaled_year, sire, dam, status, visibility)
       values ($1, 'Other Foal', 'Thoroughbred', 'colt', 2022, 'Omaha Beach', 'Blenheim Palace', 'racing', 'members') returning id`,
      [strangerId],
    )
  ).rows[0].id;
  racingHorseId = (
    await db.query(
      `insert into racing_horses (name, country, foaled_year, sex, sire, dam, breed)
       values ('Sota Summers', 'US', 2022, 'filly', 'Omaha Beach', 'Blenheim Palace', 'thoroughbred') returning id`,
    )
  ).rows[0].id;
  hipIndexId = (
    await db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, sire, dam, sire_key, dam_key, foaling_year, sex, consignor, catalog_url, source_url)
       values ('fasig', '1023', 'Kentucky October Yearlings', '2023-10-23', '155', 'Omaha Beach', 'Blenheim Palace', 'omaha beach', 'blenheim palace', 2022, 'filly', 'Indian Creek, Agent',
               'https://www.fasigtipton.com/catalogs/2023/1023/155.pdf', 'https://www.fasigtipton.com/2023/Kentucky-October-Yearlings')
       returning id`,
    )
  ).rows[0].id;
  otherHipId = (
    await db.query(
      `insert into auction_hip_index (house, sale_code, sale_name, sale_date, hip, sire, dam, sire_key, dam_key, foaling_year, sex, catalog_url, source_url)
       values ('keeneland', 'k223', 'September Yearling', '2023-09-11', '802', 'Omaha Beach', 'Blenheim Palace', 'omaha beach', 'blenheim palace', 2022, 'filly',
               'https://secure.keeneland.com/sales/k223/pdfs/802.pdf', 'https://www.keeneland.com/sales')
       returning id`,
    )
  ).rows[0].id;

  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

test("confirm checks that the caller owns that horse id, not another horse with the same parents", async () => {
  const stolen = await json(`/api/horses/${horseId}/catalog-hips/${hipIndexId}/confirm`, { method: "POST", token: strangerToken });
  assert.equal(stolen.status, 403, JSON.stringify(stolen.data));

  const sibling = await json("/api/catalog-hips/" + hipIndexId + "/confirm", {
    method: "POST",
    token: ownerToken,
    body: { horseId: siblingId },
  });
  assert.equal(sibling.status, 409, JSON.stringify(sibling.data));

  const own = await json(`/api/horses/${horseId}/catalog-hips/${hipIndexId}/confirm`, { method: "POST", token: ownerToken });
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.equal(own.data.status, "confirmed");
  assert.equal(own.data.horseId, horseId);
  const saved = await database.db.query("select status, horse_id from auction_hip_suggestions where hip_index_id=$1", [hipIndexId]);
  assert.equal(saved.rows.length, 1);
  assert.equal(saved.rows[0].status, "confirmed");
  assert.equal(saved.rows[0].horse_id, horseId);
});

test("a confirmed hip appears on GET /api/horses/:id/catalog-pages with the stored sale facts", async () => {
  const pages = await json(`/api/horses/${horseId}/catalog-pages`);
  assert.equal(pages.status, 200, JSON.stringify(pages.data));
  assert.equal(pages.data.horseId, horseId);
  assert.equal(pages.data.pages.length, 1);
  const page = pages.data.pages[0];
  assert.equal(page.saleName, "Kentucky October Yearlings");
  assert.equal(page.hip, "155");
  assert.equal(page.sire, "Omaha Beach");
  assert.equal(page.dam, "Blenheim Palace");
  assert.equal(page.foalingYear, 2022);
  assert.equal(page.consignor, "Indian Creek, Agent");
  assert.equal(page.officialCatalogUrl, "https://www.fasigtipton.com/catalogs/2023/1023/155.pdf");
  assert.equal(page.source.company, "Fasig-Tipton");
  assert.equal(page.source.sale, "Kentucky October Yearlings");
  assert.equal(page.confirmationStatus, "confirmed");
  assert.equal(page.result, null);
  assert.equal(pages.data.suggestions.some((row) => row.hipIndexId === hipIndexId && row.status === "confirmed"), true);
  assert.deepEqual(pages.data.dismissed, []);
});

test("dismiss hides a suggestion, includeDismissed restores the list for the owner, and unlink clears a confirmation", async () => {
  const dismissed = await json(`/api/horses/${horseId}/catalog-hips/${otherHipId}/dismiss`, { method: "POST", token: ownerToken });
  assert.equal(dismissed.status, 200, JSON.stringify(dismissed.data));
  assert.equal(dismissed.data.status, "dismissed");

  const hidden = await json(`/api/horses/${horseId}/catalog-pages`);
  assert.equal(hidden.data.suggestions.some((row) => row.hipIndexId === otherHipId), false);
  assert.equal(hidden.data.dismissed.some((row) => row.hipIndexId === otherHipId && row.status === "dismissed"), false);

  const ownerView = await json(`/api/horses/${horseId}/catalog-pages`, { token: ownerToken });
  assert.equal(ownerView.data.suggestions.some((row) => row.hipIndexId === otherHipId), false);
  assert.equal(ownerView.data.dismissed.some((row) => row.hipIndexId === otherHipId && row.status === "dismissed"), true);

  const restoredList = await json(`/api/horses/${horseId}/catalog-pages?includeDismissed=1`, { token: ownerToken });
  assert.equal(restoredList.data.suggestions.some((row) => row.hipIndexId === otherHipId && row.status === "dismissed"), true);

  const acceptFalse = await json("/api/catalog-hips/" + otherHipId + "/confirm", {
    method: "POST",
    token: ownerToken,
    body: { horseId, accept: false },
  });
  assert.equal(acceptFalse.status, 200, JSON.stringify(acceptFalse.data));
  assert.equal(acceptFalse.data.status, "dismissed");

  const unlinked = await json(`/api/horses/${horseId}/catalog-hips/${hipIndexId}/unlink`, { method: "POST", token: ownerToken });
  assert.equal(unlinked.status, 200, JSON.stringify(unlinked.data));
  assert.equal(unlinked.data.status, "suggested");
  const after = await json(`/api/horses/${horseId}/catalog-pages`, { token: ownerToken });
  assert.equal(after.data.pages.length, 0);
  assert.equal(after.data.suggestions.some((row) => row.hipIndexId === hipIndexId && row.status === "suggested"), true);

  const again = await json("/api/catalog-hips/" + hipIndexId + "/confirm", {
    method: "POST",
    token: ownerToken,
    body: { horseId },
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  const deleted = await json(`/api/horses/${horseId}/catalog-hips/${hipIndexId}`, { method: "DELETE", token: ownerToken });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  const cleared = await json(`/api/horses/${horseId}/catalog-pages`);
  assert.equal(cleared.data.pages.length, 0);
});

test("an admin can confirm a racing horse, and a stranger still cannot confirm someone else's community horse", async () => {
  const denied = await json(`/api/horses/${strangerHorseId}/catalog-hips/${hipIndexId}/confirm`, { method: "POST", token: ownerToken });
  assert.equal(denied.status, 403, JSON.stringify(denied.data));
  const staff = await json(`/api/horses/${racingHorseId}/catalog-hips/${hipIndexId}/confirm`, { method: "POST", token: adminToken });
  assert.equal(staff.status, 200, JSON.stringify(staff.data));
  const pages = await json(`/api/horses/${racingHorseId}/catalog-pages`);
  assert.equal(pages.status, 200);
  assert.equal(pages.data.pages.some((page) => page.hip === "155" && page.saleName === "Kentucky October Yearlings"), true);
});
