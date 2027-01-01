// API contract tests: start the Stayblz app locally against the in-memory test
// database and assert the response shapes the website reads most. No production
// writes and no live FormFav/Stripe calls.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("../support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.FEATURE_SMS = "on";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
process.env.FORMFAV_API_KEY = "test-formfav-key";
process.env.RENDER_GIT_COMMIT = "contracttest1";

const { app } = require("../../dist/app");
const auth = require("../../dist/middleware/auth");
const { supabase } = require("../../dist/lib/supabase");
const { setFormFavFetch } = require("../../dist/lib/formFav");

const member = "a1111111-1111-4111-8111-111111111111";
const owner = "b2222222-2222-4222-8222-222222222222";
const DAY = "2099-06-01";
const trackNom = "33333333-3333-4333-8333-333333333333";
const nomRace = "44444444-4444-4444-8444-444444444444";

let database, db, server, origin, token, ownerToken, raceId, horseId, payToken, stableId;

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function assertKeys(body, keys, label) {
  assert.equal(isObject(body), true, `${label} is an object`);
  for (const key of keys) {
    assert.equal(Object.prototype.hasOwnProperty.call(body, key), true, `${label} missing ${key}`);
  }
}

async function call(path, { method, body, user } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + user } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(stableId && user === ownerToken ? { "X-Stayblz-Stable": stableId } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

before(async () => {
  setFormFavFetch(async (url) => {
    const address = String(url);
    if (address.includes("/predictions")) {
      return new Response(
        JSON.stringify({
          confidence: "high",
          modelVersion: "contract",
          predictedAt: "2099-06-01T12:00:00Z",
          predictions: [{ number: 1, name: "Alpha One", winProb: 0.4, placeProb: 0.6, modelRank: 1 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (address.includes("/form")) {
      return new Response(
        JSON.stringify({
          date: DAY,
          track: "Alpha Park",
          raceNumber: 1,
          raceName: "Contract Race",
          runners: [{ number: 1, name: "Alpha One", jockey: "Jo Fixture", trainer: "Tam Fixture" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (address.includes("/results")) {
      return new Response(JSON.stringify({ resultStatus: "interim", runners: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
  });

  database = await installDatabase(supabase);
  db = database.db;

  for (const [id, email, first, last] of [
    [member, "ann@example.test", "Ann", "Archer"],
    [owner, "ben@example.test", "Ben", "Bishop"],
  ]) {
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
  }
  token = auth.createSession({ id: member, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  ownerToken = auth.createSession({ id: owner, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });

  const track = await db.query("insert into racing_tracks(code,name,country) values('ALP','Alpha Park','GB') returning id");
  const day = await db.query(
    "insert into racing_days(track_id,race_date,status,published_at,source) values($1,$2,'published','2026-01-01T00:00:00Z','theracingapi') returning id",
    [track.rows[0].id, DAY],
  );
  const race = await db.query(
    `insert into racing_races(day_id,race_number,post_time,name,race_type,distance_value,distance_unit,surface,purse,currency,status)
     values($1,1,'13:40','Contract Race','handicap',7,'furlongs','turf',5000,'GBP','scheduled') returning id`,
    [day.rows[0].id],
  );
  raceId = race.rows[0].id;
  const horse = await db.query("insert into racing_horses(name,country,sire,dam) values('Alpha One','GB','Fixture Sire','Fixture Dam') returning id");
  horseId = horse.rows[0].id;
  await db.query(
    `insert into racing_runners(race_id,program_number,post_position,horse_id,weight,scratched,scratch_reason,comment)
     values($1,'1',1,$2,130,false,'','')`,
    [raceId, horseId],
  );

  const nomTrackInsert = await db.query(
    "insert into nomination_tracks (id, name, short_name, city, state, timezone) values ($1, 'Los Alamitos', 'LA', 'Cypress', 'CA', 'America/Los_Angeles') returning id",
    [trackNom],
  );
  assert.equal(nomTrackInsert.rows[0].id, trackNom);
  const nomRaceInsert = await db.query(
    `insert into nomination_races (id, name, year, track_id, status, eligibility_breed, age_min, age_max, source_kind, race_date_start, race_date_end)
     values ($1, 'Contract Futurity', 2027, $2, 'published', 'quarter_horse', 2, 2, 'official', '2027-08-01', '2027-08-01') returning id`,
    [nomRace, trackNom],
  );
  assert.equal(nomRaceInsert.rows[0].id, nomRace);
  await db.query(
    `insert into nomination_deadlines (race_id, seq, kind, label, due_on, amount_cents, status, verification, source_kind)
     values ($1, 1, 'original_nomination', 'Original nomination', '2027-06-01', 50000, 'published', 'verified', 'official')`,
    [nomRace],
  );

  server = app.listen(0, "127.0.0.1");
  server.keepAliveTimeout = 120_000;
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;

  const created = await call("/api/workspaces", { method: "POST", body: { name: "Contract Barn" }, user: ownerToken });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stableId = created.data.stable.id;
  const setup = await fetch(origin + "/api/workspace/billing/setup", {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + ownerToken,
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stableId,
    },
    body: JSON.stringify({
      legalName: "Bishop Racing LLC",
      businessType: "company",
      email: "office@bishop.test",
      statementName: "BISHOP RACING",
      invoicePrefix: "BR",
      termsDays: 15,
      acceptTerms: true,
      payoutToken: "btok_ok",
      payoutHolder: "Bishop Racing LLC",
    }),
  });
  assert.equal(setup.status, 200, await setup.text());
  const client = await fetch(origin + "/api/workspace/billing/clients", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ownerToken,
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stableId,
    },
    body: JSON.stringify({ name: "Contract Client", email: "client@example.test" }),
  });
  const clientBody = await client.json();
  assert.equal(client.status, 201, JSON.stringify(clientBody));
  const draft = await fetch(origin + "/api/workspace/billing/invoices", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ownerToken,
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stableId,
    },
    body: JSON.stringify({
      clientId: clientBody.client.id,
      lines: [{ category: "training", description: "Training", quantity: 1, unitCents: 12000 }],
    }),
  });
  const draftBody = await draft.json();
  assert.equal(draft.status, 201, JSON.stringify(draftBody));
  const sent = await fetch(origin + `/api/workspace/billing/invoices/${draftBody.invoice.id}/send`, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + ownerToken,
      "Content-Type": "application/json",
      "X-Stayblz-Stable": stableId,
    },
    body: JSON.stringify({}),
  });
  const sentBody = await sent.json();
  assert.equal(sent.status, 200, JSON.stringify(sentBody));
  payToken = sentBody.invoice.payToken;
});

after(async () => {
  setFormFavFetch(null);
  auth.destroySession(token);
  auth.destroySession(ownerToken);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

test("GET /api/health returns ok and a 12-character version", async () => {
  const got = await call("/api/health");
  assert.equal(got.status, 200);
  assertKeys(got.data, ["ok", "service", "version", "time"], "health");
  assert.equal(got.data.ok, true);
  assert.equal(typeof got.data.version, "string");
  assert.equal(got.data.version.length, 12);
});

test("GET /api/public/racing/meetings returns the races list shape", async () => {
  const got = await call(`/api/public/racing/meetings?date=${DAY}`);
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["date", "meetings", "fetchedAt", "formfav"], "meetings");
  assert.equal(typeof got.data.date, "string");
  assert.equal(Array.isArray(got.data.meetings), true);
  assert.equal(got.data.meetings.length >= 1, true);
  const meeting = got.data.meetings[0];
  assertKeys(meeting, ["id", "date", "track", "races"], "meeting");
  assert.equal(Array.isArray(meeting.races), true);
  assert.equal(typeof meeting.races[0].id, "string");
  assert.equal(typeof meeting.races[0].number, "number");
});

test("GET /api/public/racing/races/:id returns the race detail shape", async () => {
  const got = await call(`/api/public/racing/races/${raceId}`);
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assert.equal(isObject(got.data.race), true);
  assert.equal(typeof got.data.race.id, "string");
  assert.equal(got.data.race.id, raceId);
});

test("GET /api/stayblz-data/formfav/race returns form and predictions", async () => {
  const signedOut = await call(`/api/stayblz-data/formfav/race?date=${DAY}&track=alpha-park&race=1`);
  assert.equal(signedOut.status, 401);
  const today = new Date().toISOString().slice(0, 10);
  const got = await call(`/api/stayblz-data/formfav/race?date=${today}&track=alpha-park&race=1`, { user: token });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["form", "predictions", "results"], "race card");
  assert.equal(isObject(got.data.form), true);
  assert.equal(got.data.predictions === null || isObject(got.data.predictions), true);
  if (got.data.predictions) {
    assert.equal(Array.isArray(got.data.predictions.runners), true);
  }
});

test("GET horse profile and search return public racing shapes", async () => {
  const profile = await call(`/api/public/racing/horses/${horseId}`);
  assert.equal(profile.status, 200, JSON.stringify(profile.data));
  assert.equal(isObject(profile.data), true);
  assert.equal(isObject(profile.data.horse) || typeof profile.data.name === "string" || profile.data.pending === true, true);

  const search = await call("/api/public/racing/search?q=Alpha");
  assert.equal(search.status, 200, JSON.stringify(search.data));
  assertKeys(search.data, ["horses", "people", "tracks"], "search");
  assert.equal(Array.isArray(search.data.horses), true);
  assert.equal(Array.isArray(search.data.people), true);
  assert.equal(Array.isArray(search.data.tracks), true);
});

test("GET /api/public/stallions returns the directory shape", async () => {
  const got = await call("/api/public/stallions");
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["stallions", "total", "page", "more"], "stallions");
  assert.equal(Array.isArray(got.data.stallions), true);
  assert.equal(typeof got.data.total, "number");
  assert.equal(typeof got.data.more, "boolean");
});

test("GET /api/claim-game/picks returns the picks shape for a signed-in member", async () => {
  const signedOut = await call("/api/claim-game/picks");
  assert.equal(signedOut.status, 401);
  const got = await call("/api/claim-game/picks?limit=5", { user: token });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["picks", "count", "window", "generatedAt"], "picks");
  assert.equal(Array.isArray(got.data.picks), true);
  assert.equal(typeof got.data.count, "number");
  assert.equal(typeof got.data.window, "string");
});

test("GET nominations list and detail return race shapes", async () => {
  const signedOut = await call("/api/nominations/races");
  assert.equal(signedOut.status, 401);
  const list = await call("/api/nominations/races?from=2027-01-01&to=2027-12-31&limit=100", { user: token });
  assert.equal(list.status, 200, JSON.stringify(list.data));
  assertKeys(list.data, ["races", "total", "limit", "offset"], "nominations");
  assert.equal(Array.isArray(list.data.races), true);
  assert.equal(typeof list.data.total, "number");
  const listed = list.data.races.find((race) => race.id === nomRace);
  assert.equal(isObject(listed), true, JSON.stringify(list.data));
  assert.equal(typeof listed.id, "string");
  assert.equal(typeof listed.name, "string");
  const detail = await call(`/api/nominations/races/${nomRace}`, { user: token });
  assert.equal(detail.status, 200, JSON.stringify(detail.data));
  assertKeys(detail.data, ["race", "deadlines", "events"], "nomination detail");
  assert.equal(detail.data.race.id, nomRace);
  assert.equal(typeof detail.data.race.name, "string");
  assert.equal(Array.isArray(detail.data.deadlines), true);
});

test("GET /api/my-racing/follows returns followed horses for a signed-in member", async () => {
  const signedOut = await call("/api/my-racing/follows");
  assert.equal(signedOut.status, 401);
  const got = await call("/api/my-racing/follows", { user: token });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["follows"], "follows");
  assert.equal(Array.isArray(got.data.follows), true);
});

test("GET /api/billing/invoices requires auth and returns an invoices array", async () => {
  const signedOut = await call("/api/billing/invoices");
  assert.equal(signedOut.status, 401);
  const got = await call("/api/billing/invoices", { user: token });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["invoices"], "invoices");
  assert.equal(Array.isArray(got.data.invoices), true);
});

test("POST /api/pay/:token/quote returns the card-fee quote shape", async () => {
  const missing = await call("/api/pay/not-a-real-token/quote", { method: "POST", body: { type: "card" } });
  assert.equal(missing.status, 404);
  const got = await call(`/api/pay/${payToken}/quote`, { method: "POST", body: { type: "card", token: "tok_visa" } });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["invoiceCents", "cardFeeCents", "totalCents", "surchargeApplied", "feeTermsVersion"], "quote");
  assert.equal(typeof got.data.invoiceCents, "number");
  assert.equal(typeof got.data.cardFeeCents, "number");
  assert.equal(typeof got.data.totalCents, "number");
  assert.equal(typeof got.data.surchargeApplied, "boolean");
});

test("GET /api/sms/alerts requires auth", async () => {
  const signedOut = await call("/api/sms/alerts");
  assert.equal(signedOut.status, 401);
  const got = await call("/api/sms/alerts", { user: token });
  assert.equal(got.status, 200, JSON.stringify(got.data));
  assertKeys(got.data, ["sms", "alertsOptedIn", "consentText"], "sms alerts");
  assert.equal(got.data.sms, true);
  assert.equal(typeof got.data.alertsOptedIn, "boolean");
  assert.equal(typeof got.data.consentText, "string");
});
