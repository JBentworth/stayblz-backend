// Paper-ticket coaching API: flag, acknowledgment, missing prices, tickets, grading, Racing Fan.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.FORMFAV_SAVED = "on";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { paperTicketCoachOn, featureFlags } = require("../dist/lib/features");
const { gradeOpenTickets } = require("../dist/lib/paperTicketCoach");

const fan = "91111111-1111-4111-8111-111111111111";
const owner = "92222222-2222-4222-8222-222222222222";
const tokens = {};
let database, db, server, origin, raceId;
const raceDay = "2026-12-20";

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[fan, "Fay"], [owner, "Owen"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query(
      "insert into public.accounts(id,email,first_name,last_name,country,racing_role) values($1,$2,$3,'Test','US',$4) on conflict (id) do update set first_name = excluded.first_name, country = 'US', racing_role = excluded.racing_role",
      [id, email, name, id === fan ? "racing_fan" : "owner"],
    );
    tokens[id] = auth.createSession({ id, username: email, displayName: name + " Test", role: "member", email });
  }
  const track = (await db.query("insert into racing_tracks (code, name, country, breed) values ('GP', 'Gulfstream Park', 'US', 'thoroughbred') returning id")).rows[0].id;
  const day = (await db.query(
    `insert into racing_days (track_id, race_date, status, published_at) values ($1, '${raceDay}', 'published', now()) returning id`,
    [track],
  )).rows[0].id;
  raceId = (await db.query(
    "insert into racing_races (day_id, race_number, name, surface, distance_value, distance_unit, purse, status) values ($1, 1, 'Allowance', 'dirt', 6, 'furlongs', 25000, 'scheduled') returning id",
    [day],
  )).rows[0].id;
  const horses = [];
  for (const name of ["Overlay Horse", "Favorite Horse", "Long Horse", "Fourth Horse", "Fifth Horse"]) {
    horses.push((await db.query("insert into racing_horses (name, sex, foaled_year) values ($1, 'horse', 2021) returning id", [name])).rows[0].id);
  }
  const jockey = (await db.query("insert into racing_people (name, kind) values ('Ann Rider', 'jockey') returning id")).rows[0].id;
  const trainer = (await db.query("insert into racing_people (name, kind) values ('Ann Trainer', 'trainer') returning id")).rows[0].id;
  const lines = ["5-1", "1-1", "8-1", "10-1", "12-1"];
  for (let i = 0; i < horses.length; i += 1) {
    await db.query(
      "insert into racing_runners (race_id, horse_id, program_number, post_position, jockey_id, trainer_id, morning_line) values ($1, $2, $3, $4, $5, $6, $7)",
      [raceId, horses[i], String(i + 1), i + 1, jockey, trainer, lines[i]],
    );
  }
  await db.query(
    `insert into formfav_predictions (code, race_date, slug, race_number, model_version, runners)
     values ('gallops', $1, 'gulfstreampark', 1, 'stayblz-test', $2::jsonb)`,
    [raceDay, JSON.stringify([
      { number: 1, name: "Overlay Horse", winProb: 0.32, placeProb: 0.55 },
      { number: 2, name: "Favorite Horse", winProb: 0.28, placeProb: 0.5 },
      { number: 3, name: "Long Horse", winProb: 0.16, placeProb: 0.35 },
      { number: 4, name: "Fourth Horse", winProb: 0.14, placeProb: 0.3 },
      { number: 5, name: "Fifth Horse", winProb: 0.1, placeProb: 0.22 },
    ])],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((token) => auth.destroySession(token));
  delete process.env.FEATURE_PAPER_TICKET_COACH;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { as, method, json } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(origin + path, { method: method ?? (json !== undefined ? "POST" : "GET"), headers, body: json !== undefined ? JSON.stringify(json) : undefined });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test("the paper-ticket flag stays off unless it is exactly on", () => {
  delete process.env.FEATURE_PAPER_TICKET_COACH;
  assert.equal(paperTicketCoachOn(), false);
  process.env.FEATURE_PAPER_TICKET_COACH = "ON";
  assert.equal(paperTicketCoachOn(), false);
  process.env.FEATURE_PAPER_TICKET_COACH = "on";
  assert.equal(paperTicketCoachOn(), true);
  assert.equal(featureFlags().paperTicketCoach, true);
});

test("paper-ticket routes stay hidden while the flag is off, and health stays up", async () => {
  delete process.env.FEATURE_PAPER_TICKET_COACH;
  const health = await fetch(origin + "/api/health");
  assert.equal(health.status, 200);
  const hidden = await call("/api/paper-tickets/status", { as: fan });
  assert.equal(hidden.status, 404);
  const anon = await call("/api/paper-tickets/status");
  assert.equal(anon.status, 401);
});

test("acknowledgment is required, missing prices stay missing, and a paper ticket can be logged", async () => {
  process.env.FEATURE_PAPER_TICKET_COACH = "on";
  const blocked = await call("/api/paper-tickets/analyze", {
    as: fan,
    json: { date: raceDay, track: "Gulfstream Park", race: 1, country: "us", betType: "win" },
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, "ack_required");

  const ack = await call("/api/paper-tickets/ack", { as: fan, json: { ackVersion: "paper-ticket-ack-2027-01-04" } });
  assert.equal(ack.status, 200, JSON.stringify(ack.data));

  const analyzed = await call("/api/paper-tickets/analyze", {
    as: fan,
    json: { date: raceDay, track: "Gulfstream Park", race: 1, country: "us", betType: "win", selections: ["1"] },
  });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.data));
  assert.equal(analyzed.data.paperOnly, true);
  assert.match(analyzed.data.disclaimer, /not financial, investment, or gambling advice/);
  const overlay = analyzed.data.math.runners.find((row) => row.program === "1");
  assert.equal(overlay.winProb, 0.32);
  assert.equal(overlay.morningLine, "5-1");
  assert.equal(overlay.toteOdds, null);
  assert.ok(analyzed.data.notes.some((note) => /Tote odds are not on file/.test(note)));

  const missingCombo = await call("/api/paper-tickets/analyze", {
    as: fan,
    json: { date: raceDay, track: "Gulfstream Park", race: 1, country: "us", betType: "exacta", selections: ["1", "2"] },
  });
  assert.equal(missingCombo.status, 200, JSON.stringify(missingCombo.data));
  assert.equal(missingCombo.data.decimalOdds, null);
  assert.equal(missingCombo.data.ev, null);
  assert.equal(missingCombo.data.kelly.stakeCents, null);

  const coached = await call("/api/paper-tickets/coach", {
    as: fan,
    json: { date: raceDay, track: "Gulfstream Park", race: 1, country: "us", betType: "win", selections: ["1"] },
  });
  assert.equal(coached.status, 200, JSON.stringify(coached.data));
  assert.equal(coached.data.coaching.usedAi, false);
  assert.ok(coached.data.coaching.suggestionId);

  const created = await call("/api/paper-tickets", {
    as: fan,
    json: {
      betType: "win",
      stakeCents: 2000,
      date: raceDay,
      track: "Gulfstream Park",
      race: 1,
      selections: ["1"],
      odds: "5-1",
      suggestionId: coached.data.coaching.suggestionId,
      probabilities: { probability: 0.32 },
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.ticket.status, "open");

  await db.query("update racing_races set status = 'official' where id = $1", [raceId]);
  await db.query("update racing_runners set finish_position = post_position where race_id = $1", [raceId]);
  const graded = await gradeOpenTickets(10);
  assert.ok(graded >= 1);
  const stats = await call("/api/paper-tickets/stats", { as: fan });
  assert.equal(stats.status, 200, JSON.stringify(stats.data));
  assert.equal(stats.data.gradedTickets, 1);
  assert.equal(stats.data.hitRate, 100);
  const benchmarks = await call("/api/paper-tickets/benchmarks", { as: fan });
  assert.equal(benchmarks.status, 200);
  assert.ok(benchmarks.data.suggestions >= 1);
});

test("Racing Fan is a first-class persona with no barn or horse setup", async () => {
  const listed = await call("/api/onboarding/personas", { as: fan });
  assert.equal(listed.status, 200);
  const racingFan = listed.data.personas.find((row) => row.id === "racing_fan");
  assert.equal(racingFan.needsBarn, false);
  assert.equal(racingFan.needsHorseSetup, false);
  assert.equal(racingFan.ownsHorses, false);

  const saved = await call("/api/onboarding/persona", { as: owner, method: "PUT", json: { persona: "racing_fan" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal(saved.data.persona, "racing_fan");
  assert.equal(saved.data.needsHorseSetup, false);

  const growth = await call("/api/dashboard/growth", { as: fan });
  assert.equal(growth.status, 200, JSON.stringify(growth.data));
  assert.equal(growth.data.checklist.steps.some((step) => step.id === "follow_horse"), false);
  assert.equal(growth.data.checklist.totalCount, 3);
});
