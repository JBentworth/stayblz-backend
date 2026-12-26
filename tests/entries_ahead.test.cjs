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

test("a card keeps race conditions, the wager menu, and the track timezone", () => {
  const html = `<a class="race-header" id="race-1">Santa Anita Race #1, <time datetime="2026-12-26T20:00:00Z">12:00 PM</time></a>
    <div class="race-distance">6F, Dirt, Allowance</div>
    <div class="race-restrictions">Open | 3 Year Olds And Up</div>
    <div class="race-purse">Purse: $18,000</div>
    <p class="race-wager-text">Daily Double / Pick 3 / Exacta / 50 cent Trifecta / Pick 4 / 10 cent Superfecta</p>
    <table><tr>
      <td data-label="Program Number: 1">1</td>
      <td data-label="Post Position">1</td>
      <td data-label="Horse / Sire"><a class="horse-link">Jackson Road</a><span class="small">(96)</span><p>Good Magic</p></td>
      <td data-label="Trainer / Jockey"><p>Miguel Penaloza</p><p>Sebastian Orellana</p></td>
      <td data-label="Scratched?"></td>
      <td data-label="Morning Line Odds"><p>4/1</p></td>
    </tr></table>`;
  const races = ahead.parseEntriesCard(html, "us", "santa-anita");
  assert.equal(races[0].conditions, "Open | 3 Year Olds And Up");
  assert.equal(races[0].sexRestriction, "Open");
  assert.equal(races[0].wagers, "Daily Double / Pick 3 / Exacta / 50 cent Trifecta / Pick 4 / 10 cent Superfecta");
  assert.equal(races[0].timezone, "America/Los_Angeles");
  assert.deepEqual(races[0].runners[0].recentFigures, [96]);
  assert.equal(ahead.parseEntriesCard(html, "us", "turf-paradise")[0].timezone, "America/Phoenix");
  assert.equal(ahead.parseEntriesCard(html, "us", "oaklawn-park")[0].timezone, "America/Chicago");
  assert.equal(ahead.parseEntriesCard(html, "us", "parx-racing")[0].timezone, "America/New_York");
  assert.equal(ahead.parseEntriesCard(html, "us", "sunland-park")[0].timezone, "America/Denver");
});

test("Fillies and Fillies & Mares restrictions infer a female sex", () => {
  const enrich = require("../dist/lib/entriesEnrich");
  assert.equal(enrich.sexFromRaceConditions("Fillies | 2 Year Olds"), "filly");
  assert.equal(enrich.sexFromRaceConditions("Fillies & Mares | 3 Year Olds And Up"), "filly");
  assert.equal(enrich.sexFromRaceConditions("Fillies & Mares | 3 Year Olds And Up", 6), "mare");
  assert.equal(enrich.sexFromRaceConditions("F & M | 3 Year Olds And Up"), "filly");
  assert.equal(enrich.sexFromRaceConditions("Mares | 4 Year Olds And Up"), "mare");
  assert.equal(enrich.sexFromRaceConditions("Open | 3 Year Olds And Up"), null);
  const html = `<a class="race-header" id="race-1">Parx Racing Race #1</a>
    <div class="race-distance">6F, Dirt, $8,000 Claiming</div>
    <div class="race-restrictions">Fillies &amp; Mares | 3 Year Olds And Up</div>
    <table><tr>
      <td data-label="Program Number: 1">1</td>
      <td data-label="Post Position">1</td>
      <td data-label="Horse / Sire"><a class="horse-link">Night Filly</a><p>Good Magic</p></td>
      <td data-label="Trainer / Jockey"><p>Ann Trainer</p><p>Bob Jockey</p></td>
      <td data-label="Scratched?"></td>
      <td data-label="Morning Line Odds"><p>5/1</p></td>
    </tr></table>`;
  const races = ahead.parseEntriesCard(html, "us", "parx-racing");
  assert.equal(races[0].runners[0].sex, "filly");
  assert.equal(races[0].sexRestriction, "Fillies & Mares");
});

test("Turf Archive entries fill weight, Lasix, equipment, pedigree, and jockey and trainer stats", () => {
  const enrich = require("../dist/lib/entriesEnrich");
  const html = `<section id="race-1"><table><tbody><tr>
    <th class="col-horse"><div class="h-name">Jackson Road</div><div class="h-sub">Good Magic — Dark Before Dawn (Ghostzapper)</div>
    <div class="h-kit">115 lb · <abbr title="Lasix">L</abbr> · <abbr title="Equipment change as listed by DRF">Blk-O</abbr> · clm $5K <span class="beyer"><b>71</b> 56 67</span></div></th>
    <td><a href="/jockeys/sebastian-orellana/">Sebastian Orellana</a><span class="line" title="2026: starts, win rate, in the money">229 · 9% · 27% ITM</span></td>
    <td><a href="/trainers/miguel-penaloza/">Miguel Penaloza</a><span class="line" title="2026: starts, win rate, in the money">208 · 19% · 53% ITM</span></td>
  </tr></tbody></table></section>`;
  const rows = enrich.parseTurfArchiveEntries(html);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].weight, "115 lb");
  assert.equal(rows[0].medication, "L");
  assert.equal(rows[0].equipment, "Blk-O");
  assert.equal(rows[0].dam, "Dark Before Dawn");
  assert.equal(rows[0].damSire, "Ghostzapper");
  assert.equal(rows[0].claimingPrice, 5000);
  assert.deepEqual(rows[0].jockeyStats, { starts: 229, winPct: 9, itmPct: 27 });
  assert.deepEqual(rows[0].trainerStats, { starts: 208, winPct: 19, itmPct: 53 });
  assert.deepEqual(rows[0].recentFigures, [71, 56, 67]);
});

test("the background refresh enriches a card and a race read does not fetch Turf Archive", async () => {
  const enrich = require("../dist/lib/entriesEnrich");
  const today = "2026-12-20";
  ahead.setEntriesAheadClock(() => new Date("2026-12-20T18:00:00Z"));
  const urls = [];
  ahead.setEntriesAheadFetch(async (url) => {
    urls.push(String(url));
    const date = String(url).match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!String(url).includes("/parx-racing/")) {
      return new Response(dayPage(date, [{ slug: "parx-racing", name: "Parx Racing" }]), { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(cardPage("Parx Racing"), { status: 200, headers: { "content-type": "text/html" } });
  });
  enrich.setEntriesEnrichFetch(async (url) => {
    urls.push(String(url));
    assert.equal(isEquibase(url), false);
    return new Response(`<section id="race-1"><table><tr>
      <th><div class="h-name">Jackson Road</div><div class="h-sub">Good Magic — Dark Before Dawn (Ghostzapper)</div>
      <div class="h-kit">115 lb · <abbr title="Lasix">L</abbr> · clm $5K <span class="beyer"><b>71</b> 56 67</span></div></th>
      <td><span class="jt-stat" title="2026: 229 starts, 9% wins, 27% ITM">229 9% 27%</span>
      <span class="jt-stat" title="2026: 208 starts, 19% wins, 53% ITM">208 19% 53%</span></td>
    </tr></table></section>`, { status: 200, headers: { "content-type": "text/html" } });
  });
  await ahead.refreshEntriesAhead();
  assert.ok(urls.some((url) => url.startsWith("https://turfarchive.com/tracks/parx-racing/")));
  const before = urls.length;
  const race = await ahead.aheadRace({ date: today, track: "parx-racing", race: 1, raceCode: "gallops", country: "us" });
  assert.equal(urls.length, before);
  assert.equal(race.form.runners[0].weight, "115 lb");
  assert.equal(race.form.runners[0].medication, "L");
  assert.equal(race.form.runners[0].dam, "Dark Before Dawn");
  assert.equal(race.form.runners[0].damSire, "Ghostzapper");
  assert.deepEqual(race.form.runners[0].jockeyStats, { starts: 229, winPct: 9, itmPct: 27 });
  assert.deepEqual(race.form.runners[0].trainerStats, { starts: 208, winPct: 19, itmPct: 53 });
  assert.equal(race.predictions, null);
  enrich.setEntriesEnrichFetch(null);
  ahead.setEntriesAheadClock(null);
  ahead.setEntriesAheadFetch(null);
});

test("GET /api/features reports entriesAhead from the flag", async () => {
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  const on = await (await fetch(origin + "/api/features")).json();
  assert.equal(on.entriesAhead, true);
  process.env.FEATURE_ENTRIES_AHEAD = "off";
  const off = await (await fetch(origin + "/api/features")).json();
  assert.equal(off.entriesAhead, false);
  process.env.FEATURE_ENTRIES_AHEAD = "on";
});

test("FormFav Parx and Horse Racing Nation Parx Racing merge into one meeting", async () => {
  const date = "2026-12-21";
  ahead.setEntriesAheadClock(() => new Date("2026-12-21T18:00:00Z"));
  ahead.setEntriesAheadFetch(async (url) => {
    const text = String(url);
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      return new Response(dayPage(date, [{ slug: "parx-racing", name: "Parx Racing" }]), { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(cardPage("Parx Racing"), { status: 200, headers: { "content-type": "text/html" } });
  });
  await ahead.refreshEntriesAhead();
  const merged = await ahead.mergeEntriesAhead({
    from: date,
    to: date,
    meetings: [
      { date, raceCode: "gallops", slug: "parx", track: "Parx", country: "us", races: [{ number: 1, startTime: `${date}T17:05:00Z` }] },
      { date, raceCode: "gallops", slug: "philadelphia-park", track: "Philadelphia Park", country: "us", races: [{ number: 1 }] },
    ],
  });
  const parx = merged.meetings.filter((meeting) => /parx|philadelphia/i.test(String(meeting.slug) + String(meeting.track)));
  assert.equal(parx.length, 1);
  assert.equal(parx[0].slug, "parx");
  assert.equal(parx[0].track, "Parx Racing");
  assert.equal(ahead.aheadMeetingKey({ date, raceCode: "gallops", slug: "parx" }), ahead.aheadMeetingKey({ date, raceCode: "gallops", slug: "parx-racing", track: "Parx Racing" }));
  ahead.setEntriesAheadClock(null);
});

test("Race 1 stays on a mixed card when Horse Racing Nation has no horse-link", () => {
  const html = `<a class="race-header" id="race-1">Turf Paradise Race #1, <time datetime="2026-12-26T20:00:00Z">1:00 PM</time></a>
    <div class="race-distance">350Y, Dirt, Futurity</div>
    <div class="race-restrictions">Open | 2 Year Olds</div>
    <div class="race-purse">Purse: $86,520</div>
    <table><tr>
      <td data-label="Program Number: 1">1</td>
      <td data-label="Post Position">1</td>
      <td data-label="Horse / Sire"><h4>Standing With Pride </h4><p>A Mere Felix</p></td>
      <td data-label="Trainer / Jockey"><p>Francisco Rodriguez</p><p>Cerapio Figueroa</p></td>
      <td data-label="Scratched?"></td>
      <td data-label="Morning Line Odds"><p></p></td>
    </tr></table>
    <a class="race-header" id="race-2">Turf Paradise Race #2, <time datetime="2026-12-26T20:27:00Z">1:27 PM</time></a>
    <div class="race-distance">5F, Dirt, $4,500 Maiden Claiming</div>
    <table><tr>
      <td data-label="Program Number: 1">1</td>
      <td data-label="Post Position">1</td>
      <td data-label="Horse / Sire"><h4><a class="horse-link" href="/horse/Jazz_Tide">Jazz Tide</a></h4><p>Monterey Jazz</p></td>
      <td data-label="Trainer / Jockey"><p>Candelario Villamar</p><p>Karlo Lopez</p></td>
      <td data-label="Scratched?"></td>
      <td data-label="Morning Line Odds"><p>5/1</p></td>
    </tr></table>`;
  const turf = ahead.parseEntriesCard(html, "us", "turf-paradise");
  assert.deepEqual(turf.map((race) => race.number), [1, 2]);
  assert.equal(turf[0].name, null);
  assert.equal(turf[1].name, null);
  assert.equal(turf[0].runners[0].name, "Standing With Pride");
  assert.equal(turf[0].runners[0].sire, "A Mere Felix");
  assert.equal(turf[0].distance, "350Y");
  assert.equal(turf[0].purse, 86520);
  const sam = ahead.parseEntriesCard(
    html.replace(/Turf Paradise/g, "Sam Houston").replace("Standing With Pride", "RB PROM QUEEN").replace("A Mere Felix", "RB BURN").replace("350Y, Dirt, Futurity", "7F, Dirt, $10,000 Allowance Optional Claiming"),
    "us",
    "sam-houston",
  );
  assert.equal(sam[0].number, 1);
  assert.equal(sam[0].name, null);
  assert.equal(sam[0].runners[0].name, "RB PROM QUEEN");
  assert.equal(sam[1].runners[0].name, "Jazz Tide");
});

test("an empty meeting is dropped and does not hide the card that has races", async () => {
  const date = "2026-12-24";
  ahead.setEntriesAheadClock(() => new Date("2026-12-21T18:00:00Z"));
  ahead.setEntriesAheadFetch(async (url) => {
    const text = String(url);
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      return new Response(dayPage(date, [{ slug: "tampa-bay-downs", name: "Tampa Bay Downs" }, { slug: "parx-racing", name: "Parx Racing" }]), { status: 200, headers: { "content-type": "text/html" } });
    }
    const name = text.includes("tampa") ? "Tampa Bay Downs" : "Parx Racing";
    return new Response(cardPage(name), { status: 200, headers: { "content-type": "text/html" } });
  });
  await ahead.refreshEntriesAhead();
  const merged = await ahead.mergeEntriesAhead({
    from: date,
    to: date,
    meetings: [
      { date, raceCode: "gallops", slug: "tampa-bay-downs", track: "Tampa Bay Downs", country: "us", races: [] },
      { date, raceCode: "gallops", slug: "parx", track: "Parx", country: "us", races: [{ number: 1, runners: 8 }] },
      { date, raceCode: "gallops", slug: "prx", track: "Parx Racing", country: "us", races: [{ number: 1, runners: 0 }] },
      { date, raceCode: "gallops", slug: "gulfstream", track: "Gulfstream", country: "us", races: [{ number: 1, runners: 0 }] },
    ],
  });
  const names = merged.meetings.map((meeting) => meeting.track);
  assert.equal(names.filter((name) => /tampa/i.test(String(name))).length, 1);
  assert.equal(names.filter((name) => /parx/i.test(String(name))).length, 1);
  assert.equal(merged.meetings.find((meeting) => /parx/i.test(String(meeting.track))).slug, "parx");
  assert.equal(merged.meetings.some((meeting) => meeting.slug === "gulfstream"), false);
  assert.equal(ahead.meetingRaceCount({ races: [] }), 0);
  assert.equal(ahead.aheadMeetingKey({ date, raceCode: "gallops", slug: "prx" }), ahead.aheadMeetingKey({ date, raceCode: "gallops", slug: "parx-racing", track: "Parx Racing" }));
  ahead.setEntriesAheadClock(null);
  ahead.setEntriesAheadFetch(null);
});

test("Turf Archive scratches, owner, breeder, and equipment changes land on the runner", () => {
  const enrich = require("../dist/lib/entriesEnrich");
  const html = `<dl><dt>Scratched</dt><dd><details><summary>1 horse</summary><a href="#race-1">R1</a> Late Scratch · </details></dd></dl>
    <section id="race-1"><table><tr>
      <th><div class="h-name">Jackson Road</div><div class="h-owner">Adam Russo</div><div class="h-breeder">Hal Snowden Jr.</div>
      <div class="h-sub">Good Magic — Dark Before Dawn (Ghostzapper)</div>
      <div class="h-kit">115 lb · <abbr title="Lasix">L</abbr> · <abbr title="Equipment change as listed by DRF">Blk-O</abbr></div></th>
    </tr><tr>
      <th><div class="h-name">Late Scratch</div><div class="h-kit">118 lb · <abbr title="Lasix">L</abbr></div></th>
    </tr></table></section>`;
  const rows = enrich.parseTurfArchiveEntries(html);
  const jackson = rows.find((row) => row.name === "Jackson Road");
  assert.equal(jackson.owner, "Adam Russo");
  assert.equal(jackson.breeder, "Hal Snowden Jr.");
  assert.equal(jackson.equipment, "Blk-O");
  assert.match(jackson.changes, /Equipment change/);
  const scratched = rows.find((row) => row.name === "Late Scratch");
  assert.equal(scratched.scratched, true);
  assert.equal(scratched.changes, "Scratched");
});

test("a stored card from the previous parser is fetched again and keeps Race 1", async () => {
  const date = "2026-12-26";
  ahead.setEntriesAheadClock(() => new Date("2026-12-21T18:00:00Z"));
  const urls = [];
  ahead.setEntriesAheadFetch(async (url) => {
    urls.push(String(url));
    const text = String(url);
    const pageDate = text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      const tracks = pageDate === date ? [{ slug: "sam-houston", name: "Sam Houston" }, { slug: "turf-paradise", name: "Turf Paradise" }] : [];
      return new Response(dayPage(pageDate, tracks), { status: 200, headers: { "content-type": "text/html" } });
    }
    const turf = text.includes("turf-paradise");
    const track = turf ? "Turf Paradise" : "Sam Houston";
    const horse = turf ? "Standing With Pride" : "RB PROM QUEEN";
    const post = turf ? "1:00 PM" : "6:57 PM";
    const when = turf ? "2026-12-26T20:00:00Z" : "2026-12-27T00:57:00Z";
    return new Response(
      `<a class="race-header" id="race-1">${track} Race #1, <time datetime="${when}">${post}</time></a>
        <div class="race-distance">${turf ? "350Y, Dirt, Futurity" : "6 1/2F, Dirt, Ratings Handicap"}</div>
        <div class="race-purse">Purse: $14,000</div>
        <table><tr>
          <td data-label="Program Number: 1"><img alt="1" title="1"></td>
          <td data-label="Post Position">1</td>
          <td data-label="Horse / Sire"><h4>${horse} </h4><p>${turf ? "A Mere Felix" : "Golden Grit"}</p></td>
          <td data-label="Trainer / Jockey"><p>Jay Torrez</p><p>Iram Vargas Diego</p></td>
          <td data-label="Scratched?"></td>
          <td data-label="Morning Line Odds"><p>2/1</p></td>
        </tr></table>
        <a class="race-header" id="race-2">${track} Race #2, <time datetime="${when}">${post}</time></a>
        <div class="race-distance">6F, Dirt, Allowance</div>
        <table><tr>
          <td data-label="Program Number: 1">1</td>
          <td data-label="Post Position">1</td>
          <td data-label="Horse / Sire"><h4><a class="horse-link" href="/horse/Next">Next Horse</a></h4><p>Sire</p></td>
          <td data-label="Trainer / Jockey"><p>Ann Trainer</p><p>Bob Jockey</p></td>
          <td data-label="Scratched?"></td>
          <td data-label="Morning Line Odds"><p>5/2</p></td>
        </tr></table>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  });
  ahead.acceptStoredCards([
    {
      race_date: date,
      code: "gallops",
      track_slug: "sam-houston",
      country: "us",
      track_name: "Sam Houston",
      fetched_at: "2026-12-21T18:00:00.000Z",
      races: [{ number: 2, parserVersion: 1, timezone: "America/Chicago", runners: [{ name: "Stale Runner", scratched: false }] }],
    },
    {
      race_date: date,
      code: "gallops",
      track_slug: "turf-paradise",
      country: "us",
      track_name: "Turf Paradise",
      fetched_at: "2026-12-21T18:00:00.000Z",
      races: [{ number: 2, timezone: "America/Phoenix", runners: [{ name: "Stale Turf", scratched: false }] }],
    },
  ]);
  await ahead.refreshEntriesAhead();
  const merged = await ahead.mergeEntriesAhead({ from: date, to: date, meetings: [] });
  const sam = merged.meetings.find((meeting) => meeting.slug === "sam-houston");
  const turf = merged.meetings.find((meeting) => meeting.slug === "turf-paradise");
  assert.deepEqual(sam.races.map((race) => race.number), [1, 2]);
  assert.equal(sam.races[0].name, null);
  assert.equal(sam.timezone, "America/Chicago");
  assert.deepEqual(turf.races.map((race) => race.number), [1, 2]);
  assert.equal(turf.races[0].name, null);
  assert.ok(urls.some((url) => url.endsWith("/sam-houston/2026-12-26")));
  assert.ok(urls.some((url) => url.endsWith("/turf-paradise/2026-12-26")));
  const urlsAfter = [];
  ahead.setEntriesAheadFetch(async (url) => {
    urlsAfter.push(String(url));
    const text = String(url);
    const pageDate = text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      const tracks = pageDate === date ? [{ slug: "sam-houston", name: "Sam Houston" }] : [];
      return new Response(dayPage(pageDate, tracks), { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(cardPage("Sam Houston", { horse: "Should Not Replace" }), { status: 200, headers: { "content-type": "text/html" } });
  });
  ahead.acceptStoredCards([
    {
      race_date: date,
      code: "gallops",
      track_slug: "sam-houston",
      country: "us",
      track_name: "Sam Houston",
      fetched_at: "2026-12-21T18:00:00.000Z",
      races: [{ number: 1, parserVersion: ahead.ENTRIES_PARSER_VERSION, timezone: "America/Chicago", runners: [{ name: "Stored Horse", scratched: false }] }],
    },
  ]);
  await ahead.refreshEntriesAhead();
  const kept = await ahead.mergeEntriesAhead({ from: date, to: date, meetings: [] });
  const stored = kept.meetings.find((meeting) => meeting.slug === "sam-houston");
  assert.equal(stored.races[0].runners, 1);
  assert.equal(urlsAfter.some((url) => url.includes("/sam-houston/")), false);
  ahead.setEntriesAheadClock(null);
});

test("a FormFav outage still lists Horse Racing Nation cards without partial", async () => {
  formFav.setFormFavFetch(async (url) => {
    const u = new URL(String(url));
    const code = u.searchParams.get("race_code");
    if (u.pathname.endsWith("/form/meetings") && code === "gallops") {
      return new Response(JSON.stringify({ detail: "down" }), { status: 503, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ detail: "no" }), { status: 404, headers: { "content-type": "application/json" } });
  });
  const date = new Date().toISOString().slice(0, 10);
  const res = await get("/meetings?from=" + date + "&to=" + date);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.partial, false);
  assert.ok(body.meetings.some((meeting) => meeting.slug === "parx-racing"));
});

test("an entries-ahead race opens with the track timezone", async () => {
  const date = "2026-12-26";
  ahead.setEntriesAheadClock(() => new Date("2026-12-21T18:00:00Z"));
  ahead.setEntriesAheadFetch(async (url) => {
    const text = String(url);
    const pageDate = text.match(/\d{4}-\d{2}-\d{2}/)?.[0];
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      const tracks = pageDate === date ? [{ slug: "sam-houston", name: "Sam Houston" }, { slug: "turf-paradise", name: "Turf Paradise" }] : [];
      return new Response(dayPage(pageDate, tracks), { status: 200, headers: { "content-type": "text/html" } });
    }
    const turf = text.includes("turf-paradise");
    return new Response(cardPage(turf ? "Turf Paradise" : "Sam Houston", { horse: turf ? "Standing With Pride" : "Golden Grit" }), {
      status: 200,
      headers: { "content-type": "text/html" },
    });
  });
  await ahead.refreshEntriesAhead();
  const sam = await get(`/race?date=${date}&track=sam-houston&race=1&race_code=gallops&country=us&timezone=America/Chicago`);
  assert.equal(sam.status, 200);
  const samBody = await sam.json();
  assert.equal(samBody.form.runners[0].name, "Golden Grit");
  assert.equal(samBody.form.raceNumber, 1);
  const turf = await get(`/race?date=${date}&track=turf-paradise&race=1&race_code=gallops&country=us&timezone=America/Phoenix`);
  assert.equal(turf.status, 200);
  assert.equal((await turf.json()).form.runners[0].name, "Standing With Pride");
  const rejected = await get(`/race?date=${date}&track=sam-houston&race=1&timezone=Europe/London`);
  assert.equal(rejected.status, 400);
  ahead.setEntriesAheadClock(null);
});

function gulfstreamCard(date) {
  const race = (number, restrictions, horse) => `<a class="race-header" id="race-${number}">Gulfstream Park Race #${number}, <time datetime="${date}T${number === 1 ? "17:05" : number === 2 ? "17:35" : "18:05"}:00Z">12:00 PM</time></a>
    <div class="race-distance">6F, Dirt, Allowance</div>
    <div class="race-restrictions">${restrictions}</div>
    <div class="race-purse">Purse: $40,000</div>
    <table><tr>
      <td data-label="Program Number: 1">1</td>
      <td data-label="Post Position">1</td>
      <td data-label="Horse / Sire"><a class="horse-link">${horse}</a><p>Good Magic</p></td>
      <td data-label="Trainer / Jockey"><p>Ann Trainer</p><p>Bob Jockey</p></td>
      <td data-label="Scratched?"></td>
      <td data-label="Morning Line Odds"><p>4/1</p></td>
    </tr></table>`;
  return [
    race(1, "Fillies | 3 Year Olds", "Gulfstream Filly"),
    race(2, "Fillies &amp; Mares | 3 Year Olds And Up", "Gulfstream Mare"),
    race(3, "Open | 3 Year Olds And Up", "Gulfstream Open"),
  ].join("");
}

test("mergeEntriesAhead copies Horse Racing Nation conditions onto a FormFav Gulfstream card", async () => {
  const date = "2026-12-26";
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  ahead.setEntriesAheadClock(() => new Date("2026-12-26T18:00:00Z"));
  ahead.setEntriesAheadFetch(async (url) => {
    const text = String(url);
    if (!/entries-results\/[a-z0-9-]+\//.test(text)) {
      return new Response(dayPage(date, [{ slug: "gulfstream-park", name: "Gulfstream Park" }]), { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response(gulfstreamCard(date), { status: 200, headers: { "content-type": "text/html" } });
  });
  await ahead.refreshEntriesAhead();
  const formfav = {
    date,
    raceCode: "gallops",
    slug: "gulfstream-park",
    track: "Gulfstream Park",
    country: "us",
    races: [
      { number: 1, name: "FormFav Allowance", purse: 42000, claimingPrice: 16000, startTime: `${date}T17:10:00Z`, runners: 8 },
      { number: 2, name: "FormFav Claiming", purse: 28000, claimingPrice: 12500, startTime: `${date}T17:40:00Z`, runners: 7 },
      { number: 3, name: "FormFav Maiden", purse: 35000, claimingPrice: null, startTime: `${date}T18:10:00Z`, runners: 9 },
      { number: 4, name: "Unlisted Race", purse: 20000, claimingPrice: null, startTime: `${date}T18:40:00Z`, runners: 6 },
    ],
  };
  const merged = await ahead.mergeEntriesAhead({ from: date, to: date, meetings: [formfav] });
  const gulfstream = merged.meetings.find((meeting) => /gulfstream/i.test(String(meeting.slug) + String(meeting.track)));
  assert.equal(merged.meetings.filter((meeting) => /gulfstream/i.test(String(meeting.slug) + String(meeting.track))).length, 1);
  assert.equal(gulfstream.races[0].name, "FormFav Allowance");
  assert.equal(gulfstream.races[0].purse, 42000);
  assert.equal(gulfstream.races[0].claimingPrice, 16000);
  assert.equal(gulfstream.races[0].startTime, `${date}T17:10:00Z`);
  assert.equal(gulfstream.races[0].conditions, "Fillies | 3 Year Olds");
  assert.equal(gulfstream.races[0].sexRestriction, "Fillies");
  assert.equal(gulfstream.races[1].conditions, "Fillies & Mares | 3 Year Olds And Up");
  assert.equal(gulfstream.races[1].sexRestriction, "Fillies & Mares");
  assert.equal(gulfstream.races[1].name, "FormFav Claiming");
  assert.equal(gulfstream.races[2].conditions, "Open | 3 Year Olds And Up");
  assert.equal(gulfstream.races[2].sexRestriction, "Open");
  assert.equal(gulfstream.races[3].conditions, undefined);
  assert.equal(gulfstream.races[3].sexRestriction ?? null, null);

  process.env.FEATURE_ENTRIES_AHEAD = "off";
  const skipped = await ahead.mergeEntriesAhead({ from: date, to: date, meetings: [formfav] });
  assert.equal(skipped.meetings[0].races[0].conditions, undefined);
  assert.equal(skipped.meetings[0].races[0].sexRestriction, undefined);
  process.env.FEATURE_ENTRIES_AHEAD = "on";
  ahead.setEntriesAheadClock(null);
  ahead.setEntriesAheadFetch(null);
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
