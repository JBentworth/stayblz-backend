// Dashboard reads must keep answering while the FormFav A–Z index rebuilds.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_index_loop_key";
process.env.FORMFAV_SAVED = "off";
process.env.ENABLE_PUBLIC_DEMO = "true";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const index = require("../dist/lib/formFavIndex");

const NOW = () => new Date("2026-12-25T18:00:00Z");
const TODAY = "2026-12-25";
const GALLOPS = Array.from({ length: 10 }, (_, i) => ({ track: "Gallops " + i, slug: "gallops-" + i, country: i % 4 === 0 ? "ca" : "us" }));
const HARNESS = Array.from({ length: 6 }, (_, i) => ({ track: "Harness " + i, slug: "harness-" + i, country: i % 3 === 0 ? "ca" : "us" }));

const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
function fakeFormFav(url) {
  const u = new URL(url);
  const p = Object.fromEntries(u.searchParams);
  if (u.pathname === "/v1/form/meetings") {
    const meetings = p.race_code === "harness" ? HARNESS : GALLOPS;
    return reply({
      date: p.date,
      raceType: p.race_code,
      meetings: meetings.map((m) => ({
        ...m,
        abandoned: false,
        races: Array.from({ length: 8 }, (_, r) => ({ raceNumber: r + 1, raceName: "Race " + (r + 1), raceClass: "Claiming" })),
      })),
    });
  }
  if (u.pathname === "/v1/results/meeting") {
    const past = p.date < TODAY;
    return reply({
      date: p.date,
      track: p.track,
      races: Array.from({ length: 8 }, (_, r) => ({
        raceNumber: r + 1,
        raceName: "Race " + (r + 1),
        raceClass: "Claiming",
        startTime: p.date + "T20:00:00Z",
        resultStatus: past ? "final" : "pending",
        abandoned: false,
        placings: Array.from({ length: 8 }, (_, h) => ({
          name: "Loop Horse " + ((r * 8 + h) % 80),
          jockey: "Jockey " + (h % 12),
          trainer: "Trainer " + (h % 10),
          number: h + 1,
          position: past ? h + 1 : null,
          scratched: false,
        })),
      })),
    });
  }
  return new Response(JSON.stringify({ detail: "nope" }), { status: 404 });
}

let server, origin, token;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});
after(() => {
  formFav.setFormFavFetch(null);
  index.setIndexStore(undefined);
  index.resetIndex();
  auth.destroySession(token);
  return new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  formFav.setFormFavFetch(async (url) => fakeFormFav(url));
  index.setIndexStore(null);
  index.resetIndex(NOW);
});

async function ticksDuring(work) {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 20);
  const started = Date.now();
  await work();
  clearInterval(timer);
  return { ticks, elapsed: Date.now() - started };
}

test("a race-day index poll leaves the event loop free for other work", async () => {
  await index.refreshIndex();
  const { ticks, elapsed } = await ticksDuring(() => index.refreshRaceDay());
  assert.ok(elapsed > 40, "race-day poll finished too quickly to measure the loop");
  assert.ok(ticks >= 2, "race-day poll blocked the event loop for " + elapsed + "ms with " + ticks + " ticks");
});

test("dashboard overview answers immediately while the first index build is still running", async () => {
  const started = Date.now();
  const response = await fetch(origin + "/api/stayblz-data/formfav/overview", {
    headers: { Authorization: "Bearer " + token },
  });
  const elapsed = Date.now() - started;
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.building, true);
  assert.ok(elapsed < 500, "cold overview waited " + elapsed + "ms");
  assert.match(String(response.headers.get("server-timing") || ""), /formfav-overview;dur=\d+/);
  await index.indexSettled();
  const ready = await fetch(origin + "/api/stayblz-data/formfav/overview", {
    headers: { Authorization: "Bearer " + token },
  });
  const readyBody = await ready.json();
  assert.equal(ready.status, 200);
  assert.equal(readyBody.building, false);
  assert.ok(Array.isArray(readyBody.upcoming));
});
