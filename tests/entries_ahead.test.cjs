const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_key_never_in_responses";
process.env.FEATURE_ENTRIES_AHEAD = "on";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const formFav = require("../dist/lib/formFav");
const ahead = require("../dist/lib/entriesAhead");
const features = require("../dist/lib/features");

const DAY_MS = 86_400_000;
const shift = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
function isEquibase(url) {
  const host = new URL(String(url)).hostname.toLowerCase();
  return host === "equibase.com" || host.endsWith(".equibase.com");
}

function dayPage(date, tracks) {
  const rows = tracks
    .map(
      (track) => `<tr>
        <td><time class="race-time" datetime="${date}T17:00:00Z">12:00 PM</time></td>
        <td><a href="/entries-results/${track.slug}/${date}">${track.name}</a></td>
      </tr>`,
    )
    .join("");
  return `<h2>Tracks</h2><table><tbody>${rows}</tbody></table><h2>Biggest Field Sizes</h2>`;
}

function cardPage(track, opts = {}) {
  const horse = opts.horse ?? "Jackson Road";
  const empty = opts.empty
    ? `<a class="race-header" id="race-1">${track} Race #1</a><div class="race-distance">6F, Dirt, Allowance</div>`
    : "";
  const filled = opts.empty
    ? ""
    : `<a class="race-header" id="race-1">${track} Race #1, <time datetime="2026-12-21T17:05:00Z">12:05 PM</time></a>
      <div class="race-distance">6 1/2F, Dirt, $5,000 Claiming</div>
      <div class="race-purse">Purse: $18,000</div>
      <table>
        <tr>
          <td data-label="Program Number: 1"><img alt="1"></td>
          <td data-label="Post Position">1</td>
          <td data-label="Horse / Sire"><a class="horse-link" href="/horse/Jackson_Road_1">${horse}</a><p>Good Magic</p></td>
          <td data-label="Trainer / Jockey"><p>Miguel Penaloza</p><p>Sebastian Orellana</p></td>
          <td data-label="Scratched?" class="table-entries-scratch-col"></td>
          <td data-label="Morning Line Odds"><p>4/1</p></td>
        </tr>
        <tr>
          <td data-label="Program Number: 2">2</td>
          <td data-label="Post Position">2</td>
          <td data-label="Horse / Sire"><a class="horse-link">Scratched One</a><p>Some Sire</p> Also-eligible</td>
          <td data-label="Trainer / Jockey"><p>Ann Trainer</p><p>Bob Jockey</p></td>
          <td data-label="Scratched?">SCR</td>
          <td data-label="Morning Line Odds"><p>8/1</p></td>
        </tr>
      </table>`;
  return `${empty}${filled}`;
}

test("the flag is on only for the exact value on", () => {
  for (const value of ["", "ON", "true", "1", "off"]) {
    process.env.FEATURE_ENTRIES_AHEAD = value;
    assert.equal(features.entriesAheadOn(), false, value);
  }
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  assert.equal(features.entriesAheadOn(), true);
  assert.equal(features.featureFlags().entriesAhead, true);
});

test("a day index keeps North American tracks and drops a foreign meeting", () => {
  const html = dayPage("2026-12-23", [
    { slug: "hong-kong-happy-valley", name: "Hong Kong - Happy Valley" },
    { slug: "parx-racing", name: "Parx Racing" },
    { slug: "woodbine", name: "Woodbine" },
  ]);
  assert.deepEqual(ahead.parseEntriesDay(html, "2026-12-23").map((track) => [track.slug, track.country]), [
    ["parx-racing", "us"],
    ["woodbine", "ca"],
  ]);
});

test("a card keeps the horse, trainer, jockey, sire, morning line, purse, and claim", () => {
  const races = ahead.parseEntriesCard(cardPage("Parx Racing"), "us");
  assert.equal(races.length, 1);
  assert.equal(races[0].distance, "6 1/2F");
  assert.equal(races[0].surface, "Dirt");
  assert.equal(races[0].raceClass, "$5,000 Claiming");
  assert.equal(races[0].purse, 18000);
  assert.equal(races[0].claimingPrice, 5000);
  assert.equal(races[0].runnerCount, 1);
  assert.equal(races[0].runners[0].name, "Jackson Road");
  assert.equal(races[0].runners[0].trainer, "Miguel Penaloza");
  assert.equal(races[0].runners[0].jockey, "Sebastian Orellana");
  assert.equal(races[0].runners[0].sire, "Good Magic");
  assert.equal(races[0].runners[0].morningLine, "4/1");
  assert.equal(races[0].runners[1].scratched, true);
  assert.equal(races[0].runners[1].badges[0].label, "Also eligible");
  assert.equal(ahead.parseEntriesCard(cardPage("Empty", { empty: true }), "us").length, 0);
});

test("the scan walks past empty days, stops after seven empty days, and does not refetch a fresh card", async () => {
  const today = "2026-12-20";
  ahead.setEntriesAheadClock(() => new Date("2026-12-20T18:00:00Z"));
  const urls = [];
  const extra = new Map();
  ahead.setEntriesAheadFetch(async (url) => {
    urls.push(url);
    assert.equal(isEquibase(url), false);
    const date = url.match(/\d{4}-\d{2}-\d{2}/)[0];
    const slug = url.match(/entries-results\/([a-z0-9-]+)\/\d{4}/);
    if (!slug) {
      const tracks = [];
      if (date === today) tracks.push({ slug: "parx-racing", name: "Parx Racing" });
      if (date === "2026-12-30") {
        tracks.push({ slug: "fair-grounds", name: "Fair Grounds" });
        if (extra.has(date)) tracks.push({ slug: "sam-houston", name: "Sam Houston" });
      }
      return new Response(dayPage(date, tracks), { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(cardPage(slug[1] === "fair-grounds" ? "Fair Grounds" : "Parx Racing"), {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  });
  const first = await ahead.refreshEntriesAhead();
  assert.equal(first.furthestDate, "2026-12-30");
  assert.equal(first.indexFetches, 18);
  assert.equal(first.cardFetches, 2);
  assert.ok(urls.every((url) => url.startsWith("https://entries.horseracingnation.com/")));
  const afterFirst = urls.length;
  const second = await ahead.refreshEntriesAhead();
  assert.equal(second.indexFetches, 0);
  assert.equal(second.cardFetches, 0);
  assert.equal(urls.length, afterFirst);

  extra.set("2026-12-30", true);
  ahead.setEntriesAheadClock(() => new Date("2026-12-20T18:46:00Z"));
  urls.length = 0;
  const third = await ahead.refreshEntriesAhead();
  assert.ok(third.indexFetches > 0);
  assert.ok(urls.some((url) => url.endsWith("/parx-racing/2026-12-20")));
  assert.ok(urls.some((url) => url.endsWith("/sam-houston/2026-12-30")));
  assert.equal(urls.some((url) => url.endsWith("/fair-grounds/2026-12-30")), false);
  ahead.setEntriesAheadClock(null);
  ahead.setEntriesAheadFetch(null);
  process.env.FEATURE_ENTRIES_AHEAD = "on";
});

let server;
let origin;
let token;
const hrnUrls = [];

before(async () => {
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  token = auth.createSession(auth.mockUser);
});

after(() => {
  formFav.setFormFavFetch(null);
  ahead.setEntriesAheadFetch(null);
  auth.destroySession(token);
  delete process.env.FEATURE_ENTRIES_AHEAD;
  return new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  hrnUrls.length = 0;
  ahead.setEntriesAheadClock(null);
  ahead.setEntriesAheadFetch(async (url) => {
    hrnUrls.push(String(url));
    if (isEquibase(url)) throw new Error("equibase was requested");
    const text = String(url);
    const date = text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!date) return new Response("no", { status: 404 });
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      return new Response(
        dayPage(date, [
          { slug: "hong-kong-happy-valley", name: "Hong Kong - Happy Valley" },
          { slug: "parx-racing", name: "Parx Racing" },
          { slug: "delta-downs", name: "Delta Downs" },
          { slug: "mahoning-valley", name: "Mahoning Valley" },
          { slug: "empty-downs", name: "Empty Downs" },
        ]),
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (text.includes("/empty-downs/")) return new Response(cardPage("Empty Downs", { empty: true }), { status: 200 });
    const name = text.includes("delta-downs") ? "Delta Downs" : text.includes("mahoning") ? "Mahoning Valley" : "Parx Racing";
    const horse = text.includes("delta-downs") ? "Delta Runner" : "Parx Runner";
    return new Response(cardPage(name, { horse }), { status: 200, headers: { "content-type": "text/html" } });
  });
  formFav.setFormFavFetch(async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/form/meetings")) {
      const date = u.searchParams.get("date");
      return new Response(
        JSON.stringify({
          date,
          raceType: u.searchParams.get("race_code"),
          meetings:
            u.searchParams.get("race_code") === "gallops"
              ? [
                  {
                    track: "Mahoning Valley",
                    slug: "mahoning-valley",
                    country: "us",
                    abandoned: false,
                    races: [
                      {
                        raceNumber: 1,
                        raceName: "Mahoning Opener",
                        distance: "1200m",
                        raceClass: "CLM",
                        abandoned: false,
                        startTime: `${date}T17:15:00Z`,
                        timezone: "America/New_York",
                        numberOfRunners: 8,
                      },
                    ],
                  },
                ]
              : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (u.pathname.endsWith("/form") && u.searchParams.get("track") === "mahoning-valley") {
      return new Response(
        JSON.stringify({
          date: u.searchParams.get("date"),
          track: "Mahoning Valley",
          raceNumber: 1,
          raceName: "Mahoning Opener",
          distance: "1200m",
          numberOfRunners: 1,
          runners: [{ number: 1, name: "FormFav Horse", jockey: "Form Jockey", trainer: "Form Trainer", scratched: false }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ detail: "no" }), { status: 404, headers: { "content-type": "application/json" } });
  });
});

const get = (path) => fetch(origin + "/api/stayblz-data/formfav" + path, { headers: { Authorization: "Bearer " + token } });

test("a near day keeps FormFav's meeting and adds the tracks it did not list", async () => {
  const date = new Date().toISOString().slice(0, 10);
  const body = await (await get("/meetings?from=" + date + "&to=" + date)).json();
  const gallops = body.meetings.filter((meeting) => meeting.raceCode === "gallops");
  const slugs = gallops.map((meeting) => meeting.slug).sort();
  assert.deepEqual(slugs, ["delta-downs", "mahoning-valley", "parx-racing"]);
  const mahoning = gallops.find((meeting) => meeting.slug === "mahoning-valley");
  assert.equal(mahoning.races[0].name, "Mahoning Opener");
  const parx = gallops.find((meeting) => meeting.slug === "parx-racing");
  assert.equal(parx.races[0].runners, 1);
  assert.equal(parx.races[0].purse, 18000);
  assert.ok(parx.races[0].runners !== 0);
  assert.equal(hrnUrls.some((url) => url.includes("hong-kong")), false);
  assert.equal(hrnUrls.some((url) => url.includes("empty-downs")), true);
  assert.equal(hrnUrls.some((url) => isEquibase(url)), false);
  assert.equal(body.meetings.some((meeting) => meeting.raceCode === "harness" && meeting.slug !== "mahoning-valley"), false);
});

test("opening the added race returns the published runners, and FormFav's own race stays", async () => {
  const date = new Date().toISOString().slice(0, 10);
  const parx = await (await get(`/race?date=${date}&track=parx-racing&race=1&race_code=gallops&country=us`)).json();
  assert.equal(parx.form.runners[0].name, "Parx Runner");
  assert.equal(parx.form.runners[0].trainer, "Miguel Penaloza");
  assert.equal(parx.form.runners[0].jockey, "Sebastian Orellana");
  assert.equal(parx.form.runners[0].morningLine, "4/1");
  assert.equal(parx.predictions, null);
  assert.equal(parx.results, null);
  const mahoning = await (await get(`/race?date=${date}&track=mahoning-valley&race=1&race_code=gallops&country=us`)).json();
  assert.equal(mahoning.form.runners[0].name, "FormFav Horse");
  assert.equal(mahoning.form.raceName, "Mahoning Opener");
});

test("a past day is not filled from the entries host", async () => {
  const past = shift(new Date().toISOString().slice(0, 10), -3);
  hrnUrls.length = 0;
  const listed = await (await get("/meetings?from=" + past + "&to=" + past)).json();
  assert.deepEqual(listed.meetings.map((meeting) => meeting.slug), ["mahoning-valley"]);
  assert.equal(hrnUrls.length, 0);
  const race = await get(`/race?date=${past}&track=parx-racing&race=1&race_code=gallops&country=us`);
  assert.equal(race.status, 404);
  assert.equal(hrnUrls.length, 0);
});

test("with the flag on, a date 20 days ahead is accepted and FormFav is not asked for it", async () => {
  const far = shift(new Date().toISOString().slice(0, 10), 20);
  const body = await (await get("/meetings?from=" + far + "&to=" + far)).json();
  assert.ok(Array.isArray(body.meetings));
  assert.ok(body.meetings.some((meeting) => meeting.slug === "parx-racing"));
});

test("the flag off leaves the FormFav list unchanged", async () => {
  process.env.FEATURE_ENTRIES_AHEAD = "true";
  hrnUrls.length = 0;
  const date = new Date().toISOString().slice(0, 10);
  const body = await (await get("/meetings?from=" + date + "&to=" + date)).json();
  assert.deepEqual(body.meetings.map((meeting) => meeting.slug), ["mahoning-valley"]);
  assert.equal(hrnUrls.length, 0);
  const harness = await get(`/race?date=${date}&track=parx-racing&race=1&race_code=harness&country=us`);
  assert.equal(harness.status, 404);
});
