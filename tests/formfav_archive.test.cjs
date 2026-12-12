// Private FormFav archive: every successful response is stored once, and only a superadmin can read it.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "false";
process.env.FORMFAV_ARCHIVE = "on";
const KEY = "fk_test_only_archive_key";
process.env.FORMFAV_API_KEY = KEY;

const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const { identity } = require("../dist/lib/identity");
const formFav = require("../dist/lib/formFav");
const archive = require("../dist/lib/formFavArchive");
const { installDatabase } = require("./support/pgrest.cjs");

const customer = "11111111-1111-4111-8111-111111111111";
const admin = "22222222-2222-4222-8222-222222222222";
const superadmin = "33333333-3333-4333-8333-333333333333";
const providerUsers = new Map();
let database, db, server, origin, calls, liveFrom;
const originals = {};

const token = (id) => "h." + Buffer.from(JSON.stringify({ sub: id, aal: "aal1" })).toString("base64url") + ".s";
const subject = (value) => JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString()).sub;
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function call(id, path) {
  const response = await fetch(origin + path, {
    headers: id ? { Cookie: "stayblz_access=" + token(id) } : {},
  });
  const text = await response.text();
  assert.equal(text.includes(KEY), false, "the FormFav key never reaches the browser");
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

async function rows() {
  await archive.settleFormFavArchive();
  const { rows: stored } = await db.query(
    "select endpoint, request_params, response, status_code, entity_type, entity_key, race_date::text as race_date, track, country, sha256 from formfav_archive order by id",
  );
  return stored;
}

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  liveFrom = supabase.from.bind(supabase);
  const people = [
    [customer, "customer@example.test", { first_name: "Casey", last_name: "Buyer", country: "US", racing_role: "fan" }],
    [admin, "admin@example.test", { first_name: "Ada", last_name: "Admin", country: "US", racing_role: "owner" }],
    [superadmin, "owner@example.test", { first_name: "Sam", last_name: "Super", country: "US", racing_role: "owner" }],
  ];
  for (const [id, email, meta] of people) {
    await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,$2,$3)", [id, email, JSON.stringify(meta)]);
    providerUsers.set(id, {
      id,
      email,
      email_confirmed_at: "2026-11-01T00:00:00Z",
      app_metadata: {},
      user_metadata: meta,
      factors: [],
    });
  }
  await db.query("select public.set_platform_role('admin@example.test','admin')");
  await db.query("select public.set_platform_role('owner@example.test','superadmin')");
  originals.user = identity.user;
  identity.user = async (value) => {
    const user = providerUsers.get(subject(value));
    return user ? { data: { user }, error: null } : { data: { user: null }, error: { status: 401 } };
  };
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  formFav.setFormFavFetch(null);
  identity.user = originals.user;
  supabase.from = liveFrom;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(async () => {
  calls = [];
  archive.resetFormFavArchive();
  supabase.from = (table) => liveFrom(table);
  await db.query("delete from formfav_archive");
  formFav.setFormFavFetch(async (url, init) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://api.formfav.com");
    const key = new Headers(init?.headers).get("X-API-Key");
    assert.equal(key, KEY);
    calls.push(u.pathname + u.search);
    const path = decodeURIComponent(u.pathname);
    if (path.endsWith("/missing")) return reply(404, { detail: "Not Found" });
    if (path.endsWith("/down")) throw new Error("formfav down");
    return reply(200, {
      date: u.searchParams.get("date"),
      track: "Del Mar",
      extra: "kept-in-archive",
      secretLooking: "not-the-key",
      runners: [{ name: "Bel Air Kid" }],
    });
  });
});

const cardWhere = {
  date: "2026-12-01",
  track: "del-mar",
  race: 1,
  raceCode: "gallops",
  country: "us",
  timezone: "America/New_York",
};

test("a successful FormFav response is archived raw, and a repeat is the same row", async () => {
  const shaped = await formFav.raceCard(cardWhere);
  assert.equal(shaped.extra, undefined, "the member-facing shape stays trimmed");
  assert.equal(shaped.runners[0].name, "Bel Air Kid");
  const again = await formFav.raceCard(cardWhere);
  assert.equal(again.runners.length, 1);
  assert.equal(calls.length, 1, "a cached answer does not call FormFav again");
  formFav.setFormFavFetch(async (url, init) => {
    calls.push(new URL(url).pathname);
    assert.equal(new Headers(init?.headers).get("X-API-Key"), KEY);
    return reply(200, { date: "2026-12-01", track: "Del Mar", extra: "kept-in-archive", secretLooking: "not-the-key", runners: [{ name: "Bel Air Kid" }] });
  });
  await formFav.raceCard(cardWhere);
  const stored = await rows();
  assert.equal(calls.length, 2, "after the cache is cleared the same race is fetched once more");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].endpoint, "/form");
  assert.equal(stored[0].status_code, 200);
  assert.equal(stored[0].entity_type, "form");
  assert.equal(stored[0].entity_key, "2026-12-01|del-mar|1|gallops|us");
  assert.equal(stored[0].race_date, "2026-12-01");
  assert.equal(stored[0].track, "del-mar");
  assert.equal(stored[0].country, "us");
  assert.equal(stored[0].response.extra, "kept-in-archive");
  assert.equal(JSON.stringify(stored).includes(KEY), false);
  assert.match(stored[0].sha256, /^[0-9a-f]{64}$/);
});

test("a changed body is a new row; a 404 and a failed archive are not", async () => {
  const meeting = { date: "2026-12-02", track: "woodbine", country: "ca", race_code: "harness", timezone: "America/New_York" };
  await formFav.fetchJson("/results/meeting", meeting);
  formFav.setFormFavFetch(async (url) => {
    const path = decodeURIComponent(new URL(url).pathname);
    if (path.endsWith("/missing")) return reply(404, { detail: "Not Found" });
    return reply(200, { revised: true, placings: [{ name: "Bel Air Kid" }] });
  });
  await formFav.fetchJson("/results/meeting", meeting);
  await assert.rejects(() => formFav.fetchJson("/missing", { date: "2026-12-02" }), (error) => error.status === 404);
  let stored = await rows();
  assert.equal(stored.length, 2);
  assert.equal(stored[0].entity_type, "meeting_results");
  assert.equal(stored[0].entity_key, "2026-12-02|woodbine|harness|ca");
  assert.equal(stored[1].response.revised, true);
  assert.notEqual(stored[0].sha256, stored[1].sha256);

  supabase.from = () => {
    throw new Error("db down " + KEY);
  };
  const logs = [];
  const original = console.error;
  console.error = (...args) => logs.push(args.map(String).join(" "));
  try {
    const body = await formFav.fetchJson("/stats/runner/400001", { window: 365 });
    assert.equal(body.revised, true);
    await archive.settleFormFavArchive();
  } finally {
    console.error = original;
    supabase.from = (table) => liveFrom(table);
  }
  assert.equal((await rows()).length, 2, "a failed save adds no row and does not fail the read");
  assert.ok(logs.some((line) => line.includes("[formfav-archive]")));
  assert.equal(logs.some((line) => line.includes(KEY)), false, "archive logs do not include the key");
});

test("meetings, people and track bias get lookup fields from the request", async () => {
  await formFav.fetchJson("/form/meetings", { date: "2026-12-03", race_code: "gallops", timezone: "America/Los_Angeles" });
  await formFav.fetchJson("/stats/jockey/" + encodeURIComponent("James McDonald"), { race_code: "gallops", window: 365 });
  await formFav.fetchJson("/stats/track-bias/" + encodeURIComponent("del-mar"), { country: "us", race_code: "gallops" });
  const stored = await rows();
  assert.deepEqual(
    stored.map((row) => [row.endpoint, row.entity_type, row.entity_key, row.race_date, row.track, row.country]),
    [
      ["/form/meetings", "meetings", "2026-12-03|gallops|America/Los_Angeles", "2026-12-03", null, null],
      ["/stats/jockey/James McDonald", "jockey", "James McDonald", null, null, null],
      ["/stats/track-bias/del-mar", "track_bias", "del-mar", null, "del-mar", "us"],
    ],
  );
});

test("browser roles have no grants, and only a superadmin can read the archive", async () => {
  const grants = await db.query(
    "select grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and table_name='formfav_archive' and grantee in ('anon','authenticated','PUBLIC')",
  );
  assert.deepEqual(grants.rows, []);
  const rls = await db.query("select relrowsecurity from pg_class where relname='formfav_archive'");
  assert.equal(rls.rows[0].relrowsecurity, true);
  const sequence = await db.query(
    "select has_sequence_privilege('anon', 'formfav_archive_id_seq', 'usage') as anon, has_sequence_privilege('authenticated', 'formfav_archive_id_seq', 'usage') as auth",
  );
  assert.deepEqual(sequence.rows[0], { anon: false, auth: false });

  await formFav.fetchJson("/form", { date: "2026-12-01", track: "del-mar", race: 1, race_code: "gallops", country: "us" });
  await formFav.fetchJson("/form", { date: "2026-12-10", track: "woodbine", race: 2, race_code: "harness", country: "ca" });
  await archive.settleFormFavArchive();

  assert.equal((await call(null, "/api/admin/formfav-archive")).status, 401);
  assert.equal((await call(customer, "/api/admin/formfav-archive")).status, 403);
  assert.equal((await call(admin, "/api/admin/formfav-archive")).status, 403);
  assert.equal((await call(null, "/api/stayblz-data/formfav/race?date=2026-12-01&track=del-mar&race=1")).status, 401);

  const page = await call(superadmin, "/api/admin/formfav-archive?limit=1");
  assert.equal(page.status, 200);
  assert.equal(page.data.records.length, 1);
  assert.equal(page.data.hasMore, true);
  assert.equal(page.data.limit, 1);
  assert.equal(page.data.records[0].raceDate, "2026-12-10");
  assert.equal(page.data.records[0].requestParams.track, "woodbine");
  const older = await call(superadmin, "/api/admin/formfav-archive?from=2026-12-01&to=2026-12-05&entity_key=2026-12-01|del-mar|1|gallops|us");
  assert.equal(older.status, 200);
  assert.equal(older.data.records.length, 1);
  assert.equal(older.data.records[0].endpoint, "/form");
  assert.equal(older.data.records[0].country, "us");
  assert.equal((await call(superadmin, "/api/admin/formfav-archive?endpoint=/form/meetings")).data.records.length, 0);
  assert.equal((await call(superadmin, "/api/admin/formfav-archive?from=2026-13-01")).status, 400);
  assert.equal((await call(superadmin, "/api/admin/formfav-archive?limit=0")).status, 400);
  assert.equal((await call(superadmin, "/api/admin/formfav-archive?endpoint=form")).status, 400);

  const viewed = await fetch(origin + "/api/auth/view-as", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: "stayblz_access=" + token(superadmin) },
    body: JSON.stringify({ role: "admin" }),
  });
  assert.equal(viewed.status, 200);
  assert.equal((await call(superadmin, "/api/admin/formfav-archive")).status, 403);
  const back = await fetch(origin + "/api/auth/view-as", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: "stayblz_access=" + token(superadmin) },
    body: JSON.stringify({ role: "superadmin" }),
  });
  assert.equal(back.status, 200);
  assert.equal((await call(superadmin, "/api/admin/formfav-archive")).status, 200);
});
