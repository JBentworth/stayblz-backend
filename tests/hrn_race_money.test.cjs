// Horse Racing Nation fills a null FormFav purse and claiming price. The HTML is the live
// entries header from 2026-12-17 (Gulfstream, Turfway) and 2026-12-12 (Woodbine). A down HRN
// does not fail the FormFav answer. The cache migration is not required for the read.
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FORMFAV_API_KEY = "fk_test_only_hrn_key";

const { supabase } = require("../dist/lib/supabase");
const formFav = require("../dist/lib/formFav");
const hrn = require("../dist/lib/hrnRaceMoney");
const { installDatabase } = require("./support/pgrest.cjs");

const gulf = fs.readFileSync("tests/fixtures/hrn/gulfstream-2026-12-17.html", "utf8");
const woodbine = fs.readFileSync("tests/fixtures/hrn/woodbine-2026-12-12.html", "utf8");
const turfway = fs.readFileSync("tests/fixtures/hrn/turfway-2026-12-17.html", "utf8");
const reply = (status, body) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "text/plain" } });

const byNumber = (races) => Object.fromEntries(races.map((race) => [race.number, race]));

test("HRN headers: Gulfstream claiming and maiden special weight, Woodbine in CAD, starter allowance is not a claim", () => {
  const gp = byNumber(hrn.parseHrnCard(gulf, "us"));
  assert.equal(gp[1].purse, 25000);
  assert.equal(gp[1].purseCurrency, "USD");
  assert.equal(gp[1].purseFormatted, "$25,000");
  assert.equal(gp[1].claimingPrice, 12500);
  assert.equal(gp[1].claimingPriceMin, 12500);
  assert.equal(gp[1].claimingPriceMax, 12500);
  assert.equal(gp[1].distance, "6F, Dirt, $12,500 Maiden Claiming");
  assert.equal(gp[2].claimingPrice, 17500);
  assert.equal(gp[2].purse, 30000);
  assert.equal(gp[4].purse, 57000);
  assert.equal(gp[4].purseFormatted, "$57,000");
  assert.equal(gp[4].claimingPrice, null);
  assert.equal(gp[4].claimingPriceMin, null);
  assert.equal(gp[4].claimingPriceMax, null);

  const wo = byNumber(hrn.parseHrnCard(woodbine, "ca"));
  assert.equal(wo[1].purse, 57000);
  assert.equal(wo[1].purseCurrency, "CAD");
  assert.equal(wo[1].purseFormatted, "CA$57,000");
  assert.equal(wo[1].claimingPrice, 25000);
  assert.equal(wo[3].purse, 125500);
  assert.equal(wo[3].purseCurrency, "CAD");
  assert.equal(wo[3].claimingPrice, null);

  const tp = byNumber(hrn.parseHrnCard(turfway, "us"));
  assert.equal(tp[3].purse, 100000);
  assert.equal(tp[3].claimingPrice, null);
  assert.equal(tp[4].purse, 30800);
  assert.equal(tp[4].claimingPrice, null, "the $8,000 on a starter allowance is not today's claiming price");
  assert.equal(tp[7].purse, 104000);
  assert.equal(tp[7].claimingPrice, 40000);
  assert.equal(tp[7].distance.includes("Fillies"), false);
});

test("track names map to the HRN slug, and an unknown name becomes kebab-case", () => {
  assert.equal(hrn.hrnSlug("Gulfstream Park"), "gulfstream-park");
  assert.equal(hrn.hrnSlug("Woodbine"), "woodbine");
  assert.equal(hrn.hrnSlug("Belmont at the Big A"), "belmont-park");
  assert.equal(hrn.hrnSlug("Aqueduct"), "aqueduct");
  assert.equal(hrn.hrnSlug("Churchill Downs"), "churchill-downs");
  assert.equal(hrn.hrnSlug("Santa Anita Park"), "santa-anita");
  assert.equal(hrn.hrnSlug("Keeneland"), "keeneland");
  assert.equal(hrn.hrnSlug("Saratoga"), "saratoga");
  assert.equal(hrn.hrnSlug("Oaklawn Park"), "oaklawn-park");
  assert.equal(hrn.hrnSlug("Fair Grounds"), "fair-grounds");
  assert.equal(hrn.hrnSlug("Turfway Park"), "turfway-park");
  assert.equal(hrn.hrnSlug("Parx"), "parx-racing");
  assert.equal(hrn.hrnSlug("PRX"), "parx-racing");
  assert.equal(hrn.hrnSlug("Parx Racing"), "parx-racing");
  assert.equal(hrn.hrnSlug("Laurel Park"), "laurel-park");
  assert.equal(hrn.hrnSlug("Charles Town"), "charles-town");
  assert.equal(hrn.hrnSlug("Penn National"), "penn-national");
  assert.equal(hrn.hrnSlug("Delta Downs"), "delta-downs");
  assert.equal(hrn.hrnSlug("Evangeline Downs"), "evangeline-downs");
  assert.equal(hrn.hrnSlug("Remington Park"), "remington-park");
  assert.equal(hrn.hrnSlug("Tampa Bay Downs"), "tampa-bay-downs");
  assert.equal(hrn.hrnSlug("Mahoning Valley Race Course"), "mahoning-valley");
  assert.equal(hrn.hrnSlug("Sunland Park"), "sunland-park");
  assert.equal(hrn.hrnSlug("Los Alamitos"), "los-alamitos");
  assert.equal(hrn.hrnSlug("Golden Gate"), "golden-gate");
  assert.equal(hrn.hrnSlug("Fort Erie"), "fort-erie");
  assert.equal(hrn.hrnSlug("Hastings"), "hastings-park");
  assert.equal(hrn.hrnSlug("Assiniboia Downs"), "assiniboia-downs");
  assert.equal(hrn.hrnSlug("Century Mile"), "century-mile");
  assert.equal(hrn.hrnSlug("Del Mar"), "del-mar");
  assert.equal(hrn.hrnSlug(""), null);
});

function formFavFetch(extraRace) {
  return async (url) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    const date = u.searchParams.get("date");
    if (path === "/v1/form/meetings") {
      const code = u.searchParams.get("race_code");
      const gulfstream = {
        track: "Gulfstream Park",
        slug: "gulfstream",
        country: "us",
        abandoned: false,
        races: [
          {
            raceNumber: 1,
            raceName: "Maiden Claiming",
            distance: "6f",
            raceClass: "MDN",
            startTime: `${date}T17:20:00Z`,
            numberOfRunners: 8,
            ...extraRace,
          },
          { raceNumber: 4, raceName: "Maiden Special Weight", distance: "8.5f", raceClass: "MSW", startTime: `${date}T18:55:00Z`, numberOfRunners: 6 },
        ],
      };
      const meadowlands = {
        track: "Meadowlands",
        slug: "meadowlands",
        country: "us",
        abandoned: false,
        races: [{ raceNumber: 1, raceName: "Pace", distance: "1m", raceClass: "NW1", startTime: `${date}T23:00:00Z`, numberOfRunners: 8 }],
      };
      return reply(200, {
        date,
        raceType: code,
        meetings: code === "harness" ? [meadowlands] : code === "gallops" ? [gulfstream] : [],
      });
    }
    if (path === "/v1/form") {
      return reply(200, {
        date,
        track: "Gulfstream Park",
        raceNumber: Number(u.searchParams.get("race")),
        raceName: "Maiden Claiming",
        distance: "6f",
        runners: [{ number: 1, name: "Grant Me Peace", jockey: "J. Rider", trainer: "T. One", claim: 5 }],
      });
    }
    return reply(404, {});
  };
}

test("meetings and race take the HRN purse only where FormFav left it empty, and a dead HRN stays quiet", async () => {
  let hits = 0;
  formFav.setFormFavFetch(formFavFetch({}));
  hrn.setHrnFetch(async (url) => {
    hits += 1;
    assert.equal(url, "https://entries.horseracingnation.com/entries-results/gulfstream-park/2026-12-17");
    return reply(200, gulf);
  });
  const day = await formFav.meetings({
    from: "2026-12-17",
    to: "2026-12-17",
    raceCodes: ["gallops", "harness"],
    timezones: ["America/New_York"],
    countries: ["us"],
  });
  const gulfstream = day.meetings.find((meeting) => meeting.slug === "gulfstream");
  const mohawk = day.meetings.find((meeting) => meeting.slug === "meadowlands");
  assert.equal(gulfstream.races[0].purse, 25000);
  assert.equal(gulfstream.races[0].purseFormatted, "$25,000");
  assert.equal(gulfstream.races[0].claimingPrice, 12500);
  assert.equal(gulfstream.races[1].purse, 57000);
  assert.equal(gulfstream.races[1].claimingPrice, null);
  assert.equal(mohawk.races[0].purse, null, "a harness race is not given the thoroughbred card");
  assert.equal(hits, 1);
  await formFav.meetings({
    from: "2026-12-17",
    to: "2026-12-17",
    raceCodes: ["gallops", "harness"],
    timezones: ["America/New_York"],
    countries: ["us"],
  });
  assert.equal(hits, 1, "the same card is served from memory");

  const race = await formFav.race({
    date: "2026-12-17",
    track: "gulfstream",
    race: 1,
    raceCode: "gallops",
    country: "us",
    timezone: "America/New_York",
  });
  assert.equal(race.form.purse, 25000);
  assert.equal(race.form.claimingPrice, 12500);
  assert.equal(race.form.runners[0].claim, 5, "the apprentice weight allowance stays");
  assert.equal(race.form.runners[0].claimingPrice, null, "a race-level tag is not copied onto every horse");
  assert.equal(hits, 1);

  formFav.setFormFavFetch(formFavFetch({ prizeMoney: "99999" }));
  hrn.setHrnFetch(async () => reply(200, gulf));
  const kept = await formFav.meetings({
    from: "2026-12-16",
    to: "2026-12-16",
    raceCodes: ["gallops"],
    timezones: ["America/New_York"],
    countries: ["us"],
  });
  const opener = kept.meetings[0].races[0];
  assert.equal(opener.purse, 99999);
  assert.equal(opener.claimingPrice, 12500);

  formFav.setFormFavFetch(formFavFetch({}));
  hrn.setHrnFetch(async () => {
    throw new Error("hrn down");
  });
  const quiet = await formFav.meetings({
    from: "2026-12-15",
    to: "2026-12-15",
    raceCodes: ["gallops"],
    timezones: ["America/New_York"],
    countries: ["us"],
  });
  assert.equal(quiet.meetings[0].races[0].purse, null);
  assert.equal(quiet.meetings[0].races[0].claimingPrice, null);

  hrn.setHrnFetch(async () => reply(302, ""));
  const redirected = await formFav.race({
    date: "2026-12-14",
    track: "gulfstream",
    race: 1,
    raceCode: "gallops",
    country: "us",
    timezone: "America/New_York",
  });
  assert.equal(redirected.form.purse, null);
});

test("a fetched card is stored and a later read does not ask HRN again", async () => {
  process.env.FORMFAV_ARCHIVE = "on";
  const database = await installDatabase(supabase);
  try {
    await database.db.query(
      "insert into formfav_cards (code, race_date, slug, race_number, race_name) values ('gallops', '2026-12-17', 'gulfstream', 1, 'Maiden Claiming'), ('gallops', '2026-12-17', 'gulfstream', 4, 'Maiden Special Weight')",
    );
    let hits = 0;
    formFav.setFormFavFetch(formFavFetch({}));
    hrn.setHrnFetch(async () => {
      hits += 1;
      return reply(200, gulf);
    });
    const day = await formFav.meetings({
      from: "2026-12-17",
      to: "2026-12-17",
      raceCodes: ["gallops"],
      timezones: ["America/New_York"],
      countries: ["us"],
    });
    assert.equal(day.meetings[0].races[0].purse, 25000);
    await hrn.settleHrnPersist();
    const stored = await database.db.query("select country, races from hrn_race_days where track_slug = 'gulfstream-park' and race_date = '2026-12-17'");
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].country, "us");
    assert.equal(stored.rows[0].races.find((race) => race.number === 1).purse, 25000);
    const card = await database.db.query("select race_number, prize_money, claiming from formfav_cards where slug = 'gulfstream' order by race_number");
    assert.deepEqual(
      card.rows.map((row) => [row.race_number, row.prize_money, row.claiming]),
      [
        [1, "25000", "12500"],
        [4, "57000", null],
      ],
    );
    const snap = await database.db.query("select source_endpoint, entity_key from formfav_snapshots where source_endpoint = 'hrn/entries-results'");
    assert.equal(snap.rows[0].entity_key, "gulfstream-park|2026-12-17");
    hrn.clearHrnMemory();
    await formFav.meetings({
      from: "2026-12-17",
      to: "2026-12-17",
      raceCodes: ["gallops"],
      timezones: ["America/New_York"],
      countries: ["us"],
    });
    assert.equal(hits, 1, "the stored day is used after the memory cache is dropped");
  } finally {
    formFav.setFormFavFetch(null);
    hrn.setHrnFetch(null);
    await database.close();
  }
});

after(() => {
  formFav.setFormFavFetch(null);
  hrn.setHrnFetch(null);
});
