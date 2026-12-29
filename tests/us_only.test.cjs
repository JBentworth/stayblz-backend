"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PGlite } = require("@electric-sql/pglite");
const fs = require("node:fs");
const path = require("node:path");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only-placeholder";
process.env.NODE_ENV = "test";

const tracks = require("../dist/lib/usTracks.js");
const ahead = require("../dist/lib/entriesAhead.js");
const formFav = require("../dist/lib/formFav.js");

test("blank-country US tracks stay, blank-country Canadian tracks do not", () => {
  assert.equal(tracks.isUsTrack({ country: "", code: "BEL", name: "Belmont Park" }), true);
  assert.equal(tracks.isUsTrack({ country: "", code: "PRX", name: "Parx Racing" }), true);
  assert.equal(tracks.isUsTrack({ country: "US", code: "CD", name: "Churchill Downs" }), true);
  assert.equal(tracks.isUsTrack({ country: "", code: "WO", name: "Woodbine" }), false);
  assert.equal(tracks.isUsTrack({ country: "", code: "FE", name: "Fort Erie" }), false);
  assert.equal(tracks.isUsTrack({ country: "GB", code: "ASCO", name: "Ascot" }), false);
  assert.equal(tracks.isUsTrack({ country: "CA", code: "WO", name: "Woodbine" }), false);
  assert.equal(tracks.isUsTrack({ country: "FR", code: "CHAN", name: "Chantilly" }), false);
});

test("FormFav meetings keep US and drop Canada and overseas", () => {
  assert.equal(formFav.COUNTRIES.join(","), "us");
  assert.equal(formFav.isNorthAmerica("us"), true);
  assert.equal(formFav.isNorthAmerica("USA"), true);
  assert.equal(formFav.isNorthAmerica("ca"), false);
  assert.equal(formFav.isNorthAmerica("CAN"), false);
  assert.equal(tracks.isUsFormFavMeeting({ country: "us", slug: "del-mar", track: "Del Mar" }), true);
  assert.equal(tracks.isUsFormFavMeeting({ country: "", slug: "parx-racing", track: "Parx Racing" }), true);
  assert.equal(tracks.isUsFormFavMeeting({ country: "ca", slug: "woodbine", track: "Woodbine" }), false);
  assert.equal(tracks.isUsFormFavMeeting({ country: "", slug: "woodbine", track: "Woodbine" }), false);
  assert.equal(tracks.isUsHorseProfileCountry(null), true);
  assert.equal(tracks.isUsHorseProfileCountry("oh"), true);
  assert.equal(tracks.isUsHorseProfileCountry("ca"), false);
  assert.equal(tracks.isUsHorseProfileCountry("on"), false);
});

test("entries-ahead keeps US tracks and drops Woodbine", () => {
  assert.equal(ahead.aheadCountry("Parx Racing", "parx-racing"), "us");
  assert.equal(ahead.aheadCountry("Woodbine", "woodbine"), null);
  assert.equal(ahead.aheadCountry("Hong Kong - Happy Valley", "hong-kong-happy-valley"), null);
});

test("cleanup SQL keeps blank-country US tracks and owner horses, and removes Canadian and foreign rows", async () => {
  const db = new PGlite();
  await db.exec(`
    create table racing_tracks (
      id uuid primary key,
      code text not null unique,
      name text not null,
      country text not null default ''
    );
    create table racing_days (
      id uuid primary key,
      track_id uuid not null references racing_tracks(id) on delete restrict,
      race_date date not null
    );
    create table racing_races (
      id uuid primary key,
      day_id uuid not null references racing_days(id) on delete cascade
    );
    create table racing_runners (
      id uuid primary key,
      race_id uuid not null references racing_races(id) on delete cascade
    );
    create table racing_workouts (
      id uuid primary key,
      track_id uuid not null references racing_tracks(id) on delete restrict
    );
    create table racing_horse_history (
      id uuid primary key,
      track_code text not null,
      track_name text not null
    );
    create table owner_horses (
      id uuid primary key,
      name text not null,
      formfav_key text
    );
    create table owner_horse_records (
      id uuid primary key,
      horse_id uuid not null references owner_horses(id),
      track text not null,
      race_date date not null
    );
    create table formfav_races (
      id integer generated always as identity primary key,
      country text not null,
      slug text not null,
      track text
    );
    create table formfav_starts (
      race_id integer not null references formfav_races(id) on delete cascade,
      horse_id integer not null
    );
    create table formfav_meetings (
      id bigint generated always as identity primary key,
      country text,
      slug text not null,
      track text
    );
    create table formfav_cards (
      id bigint generated always as identity primary key,
      code text not null,
      race_date date not null,
      slug text not null,
      country text,
      track text
    );
    create table formfav_entries (
      id bigint generated always as identity primary key,
      code text not null,
      race_date date not null,
      slug text not null
    );
    create table formfav_predictions (
      id bigint generated always as identity primary key,
      code text not null,
      race_date date not null,
      slug text not null
    );
    create table formfav_track_bias (
      id bigint generated always as identity primary key,
      track text,
      country text
    );
    create table formfav_horse_profiles (
      horse_key text primary key,
      country text
    );
    create table formfav_archive (
      id bigint generated always as identity primary key,
      country text,
      track text
    );
    create table entries_ahead_cards (
      race_date date not null,
      code text not null,
      track_slug text not null,
      country text not null,
      track_name text not null,
      primary key (race_date, code, track_slug)
    );
    create table results_archive_races (
      race_date date not null,
      track_slug text not null,
      track_code text,
      track_name text not null,
      country text not null,
      code text not null,
      race_number integer not null,
      primary key (race_date, track_slug, code, race_number)
    );
    create role anon;
    create role authenticated;
    create role service_role;
  `);

  await db.exec(`
    insert into racing_tracks (id, code, name, country) values
      ('11111111-1111-1111-1111-111111111111', 'BEL', 'Belmont Park', ''),
      ('22222222-2222-2222-2222-222222222222', 'WO', 'Woodbine', ''),
      ('33333333-3333-3333-3333-333333333333', 'ASCO', 'Ascot', 'GB'),
      ('44444444-4444-4444-4444-444444444444', 'CD', 'Churchill Downs', 'US');
    insert into racing_days (id, track_id, race_date) values
      ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '33333333-3333-3333-3333-333333333333', '2026-12-01');
    insert into racing_races (id, day_id) values
      ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    insert into racing_runners (id, race_id) values
      ('cccccccc-cccc-cccc-cccc-cccccccccccc', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    insert into racing_workouts (id, track_id) values
      ('dddddddd-dddd-dddd-dddd-dddddddddddd', '11111111-1111-1111-1111-111111111111'),
      ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '22222222-2222-2222-2222-222222222222');
    insert into racing_horse_history (id, track_code, track_name) values
      ('ffffffff-ffff-ffff-ffff-ffffffffffff', 'BEL', 'Belmont Park'),
      ('99999999-9999-9999-9999-999999999999', 'WO', 'Woodbine'),
      ('88888888-8888-8888-8888-888888888888', 'LONG', 'Longchamp');
    insert into owner_horses (id, name, formfav_key) values
      ('77777777-7777-7777-7777-777777777777', 'Gambling Cat', null);
    insert into owner_horse_records (id, horse_id, track, race_date) values
      ('66666666-6666-6666-6666-666666666666', '77777777-7777-7777-7777-777777777777', 'Woodbine', '2022-07-16');
    insert into formfav_races (country, slug, track) values ('us', 'del-mar', 'Del Mar'), ('ca', 'woodbine', 'Woodbine');
    insert into formfav_meetings (country, slug, track) values ('us', 'del-mar', 'Del Mar'), ('gb', 'ascot', 'Ascot');
    insert into formfav_cards (code, race_date, slug, country, track) values
      ('gallops', '2026-12-01', 'del-mar', 'us', 'Del Mar'),
      ('gallops', '2026-12-01', 'ascot', 'gb', 'Ascot');
    insert into formfav_entries (code, race_date, slug) values
      ('gallops', '2026-12-01', 'del-mar'),
      ('gallops', '2026-12-01', 'ascot');
    insert into formfav_horse_profiles (horse_key, country) values
      ('gallops|belmont horse', 'us'),
      ('gallops|ohio horse', 'oh'),
      ('gallops|woodbine horse', 'ca');
    insert into entries_ahead_cards (race_date, code, track_slug, country, track_name) values
      ('2026-12-01', 'gallops', 'parx-racing', 'us', 'Parx Racing'),
      ('2026-12-01', 'gallops', 'woodbine', 'ca', 'Woodbine');
    insert into results_archive_races (race_date, track_slug, track_code, track_name, country, code, race_number) values
      ('2026-12-01', 'parx-racing', 'PRX', 'Parx Racing', 'us', 'gallops', 1),
      ('2026-12-01', 'woodbine', 'WO', 'Woodbine', 'ca', 'gallops', 1);
  `);

  const up = fs.readFileSync(path.join(__dirname, "../migrations/202701030009_us_only_racing.sql"), "utf8");
  await db.exec(up);

  const keptTracks = await db.query("select code from racing_tracks order by code");
  assert.deepEqual(keptTracks.rows.map((row) => row.code), ["BEL", "CD"]);
  const workouts = await db.query("select count(*)::int as n from racing_workouts");
  assert.equal(workouts.rows[0].n, 1);
  const history = await db.query("select track_code from racing_horse_history order by track_code");
  assert.deepEqual(history.rows.map((row) => row.track_code), ["BEL"]);
  const owners = await db.query("select name from owner_horses");
  assert.equal(owners.rows[0].name, "Gambling Cat");
  const records = await db.query("select track from owner_horse_records");
  assert.equal(records.rows[0].track, "Woodbine");
  const flags = await db.query("select kind from us_only_cleanup_flags order by kind");
  assert.ok(flags.rows.some((row) => row.kind === "owner_horse_record_non_us_track"));
  const races = await db.query("select country from formfav_races");
  assert.deepEqual(races.rows.map((row) => row.country), ["us"]);
  const profiles = await db.query("select country from formfav_horse_profiles order by country");
  assert.deepEqual(profiles.rows.map((row) => row.country), ["oh", "us"]);

  const down = fs.readFileSync(path.join(__dirname, "../migrations/202701030009_us_only_racing.down.sql"), "utf8");
  await db.exec(down);
  const restored = await db.query("select code from racing_tracks order by code");
  assert.deepEqual(restored.rows.map((row) => row.code), ["ASCO", "BEL", "CD", "WO"]);
  await db.close();
});
