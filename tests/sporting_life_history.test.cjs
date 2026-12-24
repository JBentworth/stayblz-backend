// Sporting Life career parsing, horse disambiguation, and public history merge.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const { supabase } = require("../dist/lib/supabase");
const {
  parseHorseProfile,
  parseRaceResult,
  parseRaceLabel,
  disambiguateCandidates,
  lookupSportingLifeHorse,
  namesMatch,
  ensureCareerHistory,
  setSportingLifeFetch,
  sportingLifeResultUrl,
  SPORTING_LIFE_MATCHER_VERSION,
} = require("../dist/lib/sportingLifeHistory");
const { mergeHistoryRows, careerStartToRace, mergeRace } = require("../dist/lib/publicHorseHistory");

const fixture = (name) => fs.readFileSync(path.join(__dirname, "fixtures/sporting-life", name), "utf8");
const profileHtml = fixture("chiringo-profile.html");
const resultHtml = fixture("oaklawn-race-10.html");
const dayHtml = fixture("results-2026-12-18.html");

let database, db, server, origin;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  setSportingLifeFetch(null);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(url) {
  const response = await fetch(origin + url);
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("profile JSON keeps published career fields and leaves missing going null", () => {
  const profile = parseHorseProfile(profileHtml);
  assert.equal(profile.sourceHorseId, "1072842");
  assert.equal(profile.name, "Chiringo");
  assert.equal(profile.sire, "Bolt D'oro");
  assert.equal(profile.dam, "Street Love");
  assert.equal(profile.trainer, "Genaro Garcia");
  assert.equal(profile.starts.length, 4);
  const last = profile.starts.find((row) => row.raceDate === "2026-12-18");
  assert.equal(last.trackName, "Oaklawn Park");
  assert.equal(last.raceNumber, 10);
  assert.equal(last.raceType, "Claiming");
  assert.equal(last.distance, "6f");
  assert.equal(last.condition, "Fast");
  assert.equal(last.finishPosition, 3);
  assert.equal(last.fieldSize, 12);
  assert.equal(last.jockey, "Amir Mendoza");
  assert.equal(last.odds, "13/2");
  assert.equal(last.weight, "122");
  assert.equal(last.rating, 86);
  assert.equal(last.chartUrl, "https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/954695/race-10-claiming");
  const first = profile.starts.find((row) => row.raceDate === "2022-08-07");
  assert.equal(first.rating, null);
  assert.equal(first.raceType, "Maiden Special Weight");
  assert.deepEqual(parseRaceLabel("Race 10 - Claiming"), { raceNumber: 10, raceType: "Claiming" });
});

test("result JSON adds surface, winner time, and post without inventing a beaten margin", () => {
  const extra = parseRaceResult(resultHtml, "Chiringo");
  assert.equal(extra.surface, "DIRT");
  assert.equal(extra.condition, "Fast");
  assert.equal(extra.winnerTime, "1m 9.41s");
  assert.equal(extra.fieldSize, 12);
  assert.equal(extra.postPosition, 6);
  assert.equal(extra.finishPosition, 3);
  assert.equal(extra.horseId, "1072842");
  assert.equal(extra.odds, "13/2");
  assert.equal(parseRaceResult(resultHtml, "No Such Horse").horseId, null);
});

test("apostrophes and punctuation do not block pedigree or trainer name matches", () => {
  assert.equal(namesMatch("Bolt Doro", "Bolt D'oro"), true);
  assert.equal(namesMatch("O'Brien", "OBrien"), true);
  assert.equal(namesMatch("Into Mischief", "Bolt D'oro"), false);
  assert.equal(namesMatch("Bolt", "Bolt D'oro"), false);
  assert.equal(namesMatch("Street Love", "Street Lover"), false);
});

test("disambiguation accepts Stayblz Bolt Doro against Sporting Life Bolt D'oro", () => {
  const chiringo = {
    sourceHorseId: "1072842",
    name: "Chiringo",
    trainer: "Genaro Garcia",
    sire: "Bolt D'oro",
    dam: "Street Love",
    recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
  };
  const hints = {
    name: "Chiringo",
    trainer: "Genaro Garcia",
    sire: "Bolt Doro",
    dam: "Street Love",
    recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
  };
  assert.equal(disambiguateCandidates([chiringo], hints).sourceHorseId, "1072842");
  assert.equal(disambiguateCandidates([{ ...chiringo, sire: "Into Mischief" }], hints), null);
});

test("disambiguation rejects a sire mismatch and refuses two equal candidates", () => {
  const chiringo = {
    sourceHorseId: "1072842",
    name: "Chiringo",
    trainer: "Genaro Garcia",
    sire: "Bolt D'oro",
    dam: "Street Love",
    recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
  };
  const other = {
    sourceHorseId: "1",
    name: "Chiringo",
    trainer: "Someone Else",
    sire: "Into Mischief",
    dam: "Other Dam",
    recentStarts: [{ date: "2024-01-01", track: "Gulfstream", raceNumber: 1 }],
  };
  const hints = {
    name: "Chiringo",
    trainer: "Genaro Garcia",
    sire: "Bolt D'oro",
    dam: "Street Love",
    recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
  };
  assert.equal(disambiguateCandidates([chiringo, other], hints).sourceHorseId, "1072842");
  assert.equal(disambiguateCandidates([other], hints), null);
  assert.equal(
    disambiguateCandidates(
      [
        { ...chiringo, sourceHorseId: "a" },
        { ...chiringo, sourceHorseId: "b" },
      ],
      hints,
    ),
    null,
  );
});

test("lookup uses a known recent start and does not keep a profile whose pedigree disagrees", async () => {
  const pages = {
    "https://www.sportinglife.com/racing/results/2026-12-18": dayHtml,
    [sportingLifeResultUrl("2026-12-18", "Oaklawn Park", 954695, "Race 10 - Claiming")]: resultHtml,
    "https://www.sportinglife.com/racing/profiles/horse/1072842": profileHtml,
  };
  setSportingLifeFetch(async (url) => {
    const html = pages[String(url)];
    if (!html) return new Response("missing", { status: 404 });
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  });
  try {
    const found = await lookupSportingLifeHorse({
      name: "Chiringo",
      sire: "Bolt Doro",
      dam: "Street Love",
      trainer: "Genaro Garcia",
      recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
    });
    assert.equal(found.sourceHorseId, "1072842");
    assert.equal(found.starts.length, 4);
    const wrong = await lookupSportingLifeHorse({
      name: "Chiringo",
      sire: "Into Mischief",
      dam: "Street Love",
      recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
    });
    assert.equal(wrong, null);
  } finally {
    setSportingLifeFetch(null);
  }
});

test("a future entry date is skipped so the last finished start can still match", async () => {
  const pages = {
    "https://www.sportinglife.com/racing/results/2026-12-18": dayHtml,
    [sportingLifeResultUrl("2026-12-18", "Oaklawn Park", 954695, "Race 10 - Claiming")]: resultHtml,
    "https://www.sportinglife.com/racing/profiles/horse/1072842": profileHtml,
  };
  const seen = [];
  setSportingLifeFetch(async (url) => {
    seen.push(String(url));
    const html = pages[String(url)];
    if (!html) return new Response("missing", { status: 404 });
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  });
  try {
    const found = await lookupSportingLifeHorse({
      name: "Chiringo",
      sire: "Bolt Doro",
      dam: "Street Love",
      trainer: "Genaro Garcia",
      recentStarts: [
        { date: "2099-12-26", track: null, raceNumber: null },
        { date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 },
      ],
    });
    assert.equal(found.sourceHorseId, "1072842");
    assert.equal(seen.some((url) => url.includes("2099-12-26")), false);
  } finally {
    setSportingLifeFetch(null);
  }
});

test("a date-only lookup still finds a horse after the first 80 races on the card", async () => {
  const filler = Array.from({ length: 90 }, (_, index) => ({
    race_summary_reference: { id: 800000 + index },
    name: `Race ${index + 1} - Maiden`,
    course_name: "Filler Downs",
    date: "2026-12-18",
  }));
  const day = JSON.parse(dayHtml.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/)[1]);
  day.props.pageProps.meetings = [
    { meeting_summary: { date: "2026-12-18", course: { name: "Filler Downs" } }, races: filler },
    ...day.props.pageProps.meetings,
  ];
  const wideDay = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(day)}</script>`;
  const pages = {
    "https://www.sportinglife.com/racing/results/2026-12-18": wideDay,
    [sportingLifeResultUrl("2026-12-18", "Oaklawn Park", 954695, "Race 10 - Claiming")]: resultHtml,
    "https://www.sportinglife.com/racing/profiles/horse/1072842": profileHtml,
  };
  setSportingLifeFetch(async (url) => {
    const html = pages[String(url)];
    if (!html) return new Response("missing", { status: 404 });
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  });
  try {
    const found = await lookupSportingLifeHorse({
      name: "Chiringo",
      sire: "Bolt Doro",
      dam: "Street Love",
      trainer: "Genaro Garcia",
      recentStarts: [{ date: "2026-12-18", track: null, raceNumber: null }],
    });
    assert.equal(found.sourceHorseId, "1072842");
  } finally {
    setSportingLifeFetch(null);
  }
});

test("merge keeps FormFav purse and Stayblz replay while preserving Sporting Life career fields", () => {
  const stored = {
    date: "2026-12-18",
    track: "Oaklawn Park",
    raceNumber: 10,
    status: "finished",
    finishPosition: 3,
    fieldSize: 12,
    distance: "6f",
    surface: null,
    raceClass: "Claiming",
    jockey: "A Mendoza",
    trainer: "G Garcia",
    purse: 18900,
    claimingPrice: 16000,
    finalTime: null,
    video: { embedUrl: "https://www.youtube-nocookie.com/embed/replayvid01" },
    raceType: "Claiming",
    breed: null,
    condition: null,
    finish: 3,
    odds: null,
    rating: null,
    winnerTime: null,
    chartUrl: null,
    replayUrl: "https://www.youtube-nocookie.com/embed/replayvid01",
    source: "formfav",
    weight: null,
    postPosition: null,
  };
  const career = careerStartToRace(
    {
      horseKey: "gallops|chiringo",
      horseName: "Chiringo",
      source: "sporting_life",
      sourceHorseId: "1072842",
      raceDate: "2026-12-18",
      trackName: "Oaklawn Park",
      trackNorm: "oaklawn-park",
      raceNumber: 10,
      raceType: "Claiming",
      breed: null,
      distance: "6f",
      surface: "DIRT",
      condition: "Fast",
      finishPosition: 3,
      fieldSize: 12,
      jockey: "Amir Mendoza",
      trainer: "Genaro Garcia",
      odds: "13/2",
      weight: "122",
      postPosition: 6,
      rating: 86,
      winnerTime: "1m 9.41s",
      finalTime: null,
      beatenLengths: null,
      chartUrl: "https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/954695/race-10-claiming",
      sourceUrl: "https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/954695/race-10-claiming",
    },
    null,
  );
  const older = careerStartToRace(
    {
      horseKey: "gallops|chiringo",
      horseName: "Chiringo",
      source: "sporting_life",
      sourceHorseId: "1072842",
      raceDate: "2022-08-07",
      trackName: "Saratoga",
      trackNorm: "saratoga",
      raceNumber: 1,
      raceType: "Maiden Special Weight",
      breed: null,
      distance: "5f 110y",
      surface: null,
      condition: "Firm",
      finishPosition: 6,
      fieldSize: 8,
      jockey: "Javier Castellano",
      trainer: "George Weaver",
      odds: "9/2",
      weight: "119",
      postPosition: null,
      rating: null,
      winnerTime: null,
      finalTime: null,
      beatenLengths: null,
      chartUrl: "https://www.sportinglife.com/racing/results/2022-08-07/saratoga/697887/race-1-maiden-special-weight",
      sourceUrl: "https://www.sportinglife.com/racing/results/2022-08-07/saratoga/697887/race-1-maiden-special-weight",
    },
    null,
  );
  const merged = mergeHistoryRows([stored, career, older]);
  assert.equal(merged.length, 2);
  const last = merged.find((row) => row.date === "2026-12-18");
  assert.equal(last.purse, 18900);
  assert.equal(last.claimingPrice, 16000);
  assert.equal(last.jockey, "A Mendoza");
  assert.equal(last.odds, "13/2");
  assert.equal(last.rating, 86);
  assert.equal(last.surface, "DIRT");
  assert.equal(last.winnerTime, "1m 9.41s");
  assert.equal(last.chartUrl.includes("oaklawn-park"), true);
  assert.equal(last.video.embedUrl.includes("replayvid01"), true);
  const debut = merged.find((row) => row.date === "2022-08-07");
  assert.equal(debut.finish, 6);
  assert.equal(debut.rating, null);
  assert.equal(debut.purse, null);
  const joined = mergeRace(stored, career);
  assert.equal(joined.claimingPrice, 16000);
  assert.equal(joined.odds, "13/2");
});

test("a pre-fix not_found sync row retries and stores the Sporting Life career", async () => {
  const pages = {
    "https://www.sportinglife.com/racing/results/2026-12-18": dayHtml,
    [sportingLifeResultUrl("2026-12-18", "Oaklawn Park", 954695, "Race 10 - Claiming")]: resultHtml,
    "https://www.sportinglife.com/racing/profiles/horse/1072842": profileHtml,
  };
  let fetches = 0;
  setSportingLifeFetch(async (url) => {
    fetches += 1;
    const html = pages[String(url)];
    if (!html) return new Response("missing", { status: 404 });
    return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
  });
  try {
    await db.query(
      `insert into horse_career_sync_state (horse_key, source, last_synced_at, status, last_error)
       values ('gallops|chiringo retry', 'sporting_life', now(), 'not_found', 'No Sporting Life profile matched this horse.')`,
    );
    const retried = await ensureCareerHistory({
      horseKey: "gallops|chiringo retry",
      horseName: "Chiringo",
      hints: {
        name: "Chiringo",
        sire: "Bolt Doro",
        dam: "Street Love",
        trainer: "Genaro Garcia",
        recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
      },
      waitMs: 8000,
    });
    assert.equal(retried.starts.length, 4);
    assert.equal(retried.starts[0].sourceHorseId, "1072842");
    const state = (await db.query("select status, source_horse_id, last_error from horse_career_sync_state where horse_key = 'gallops|chiringo retry'")).rows[0];
    assert.equal(state.status, "ok");
    assert.equal(state.source_horse_id, "1072842");
    assert.equal(String(state.last_error).startsWith("matcher:" + SPORTING_LIFE_MATCHER_VERSION), true);

    const fetchesAfterRetry = fetches;
    await db.query(
      `update horse_career_sync_state
       set status = 'not_found', source_horse_id = null, last_synced_at = now(),
           last_error = 'matcher:' || $1 || ': No Sporting Life profile matched this horse.'
       where horse_key = 'gallops|chiringo retry'`,
      [SPORTING_LIFE_MATCHER_VERSION],
    );
    await db.query("delete from horse_career_starts where horse_key = 'gallops|chiringo retry'");
    const cachedMiss = await ensureCareerHistory({
      horseKey: "gallops|chiringo retry",
      horseName: "Chiringo",
      hints: {
        name: "Chiringo",
        sire: "Bolt Doro",
        dam: "Street Love",
        trainer: "Genaro Garcia",
        recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
      },
      waitMs: 200,
    });
    assert.equal(cachedMiss.starts.length, 0);
    assert.equal(fetches, fetchesAfterRetry);
  } finally {
    setSportingLifeFetch(null);
  }
});

test("a slow first career fill returns stored rows within the page budget", async () => {
  setSportingLifeFetch(async () => {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    return new Response("missing", { status: 404 });
  });
  try {
    const started = Date.now();
    const result = await ensureCareerHistory({
      horseKey: "gallops|slow cold horse",
      horseName: "Slow Cold Horse",
      hints: {
        name: "Slow Cold Horse",
        recentStarts: [{ date: "2026-12-18", track: "Oaklawn Park", raceNumber: 10 }],
      },
    });
    assert.equal(Date.now() - started < 2500, true);
    assert.equal(result.starts.length, 0);
    assert.equal(result.refreshing, true);
  } finally {
    setSportingLifeFetch(null);
  }
});

test("history endpoint returns cached career starts and keeps stored FormFav money", async () => {
  await db.query(
    "insert into formfav_horses (horse_key, code, horse_name, last_date) values ('gallops|career cache', 'gallops', 'Career Cache', '2026-12-18')",
  );
  const horse = (await db.query("select id from formfav_horses where horse_key = 'gallops|career cache'")).rows[0];
  const race = (
    await db.query(
      "insert into formfav_races (race_date, code, slug, track, country, race_number, race_name, race_class, distance, field_size, purse_amount, claiming_price) values ('2026-12-18', 'gallops', 'oaklawn', 'Oaklawn Park', 'us', 10, 'Claiming', 'Claiming', '6f', 12, 18900, 16000) returning id",
    )
  ).rows[0];
  await db.query("insert into formfav_starts (race_id, horse_id, position, claiming_price) values ($1, $2, 3, 16000)", [race.id, horse.id]);
  await db.query(
    `insert into horse_career_starts (
      horse_key, horse_name, source, source_horse_id, race_date, track_name, track_norm, race_number, race_type,
      distance, surface, condition, finish_position, field_size, jockey, trainer, odds, weight, post_position,
      rating, winner_time, chart_url, source_url
    ) values
    ('gallops|career cache', 'Career Cache', 'sporting_life', '1072842', '2026-12-18', 'Oaklawn Park', 'oaklawn-park', 10, 'Claiming',
     '6f', 'DIRT', 'Fast', 3, 12, 'Amir Mendoza', 'Genaro Garcia', '13/2', '122', 6, 86, '1m 9.41s',
     'https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/954695/race-10-claiming',
     'https://www.sportinglife.com/racing/results/2026-12-18/oaklawn-park/954695/race-10-claiming'),
    ('gallops|career cache', 'Career Cache', 'sporting_life', '1072842', '2022-08-07', 'Saratoga', 'saratoga', 1, 'Maiden Special Weight',
     '5f 110y', null, 'Firm', 6, 8, 'Javier Castellano', 'George Weaver', '9/2', '119', null, null, null,
     'https://www.sportinglife.com/racing/results/2022-08-07/saratoga/697887/race-1-maiden-special-weight',
     'https://www.sportinglife.com/racing/results/2022-08-07/saratoga/697887/race-1-maiden-special-weight')`,
  );

  const history = await call("/api/public/racing-horses/history?code=gallops&name=Career%20Cache");
  assert.equal(history.status, 200, JSON.stringify(history.data));
  assert.equal(history.data.races.length, 2);
  assert.equal(history.data.historyRefreshing, false);
  const last = history.data.races.find((row) => row.date === "2026-12-18");
  assert.equal(last.purse, 18900);
  assert.equal(last.claimingPrice, 16000);
  assert.equal(last.odds, "13/2");
  assert.equal(last.rating, 86);
  assert.equal(last.surface, "DIRT");
  assert.equal(last.condition, "Fast");
  assert.equal(last.winnerTime, "1m 9.41s");
  assert.equal(last.finish, 3);
  assert.equal(last.raceType, "Claiming");
  assert.equal(last.chartUrl.includes("954695"), true);
  const debut = history.data.races.find((row) => row.date === "2022-08-07");
  assert.equal(debut.finishPosition, 6);
  assert.equal(debut.rating, null);
  assert.equal(debut.winnerTime, null);
  assert.equal(history.data.careerStats.starts, 2);
  assert.equal(history.data.careerStats.shows, 1);
  assert.equal(history.data.careerStats.source, "career_starts");
});
