const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const game = require("../dist/lib/claimGame");
const targets = require("../dist/lib/claimGameTargets");
const { formfavShareId } = require("../dist/lib/horseShare");

const ann = "a1111111-1111-4111-8111-111111111111";

let database, db, server, origin, token, today, soon, yesterday;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  today = require("../dist/lib/appTime").utahToday();
  soon = game.addDays(today, 2);
  yesterday = game.addDays(today, -1);
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [ann, "ann@example.test", "Ann", "Archer"]);
  await db.query(
    `insert into billing_methods (account_id, type, provider, provider_ref, brand, last4, exp_month, exp_year, test, status)
     values ($1, 'card', 'test', 'tok_visa', 'visa', '4242', 12, 2030, true, 'active')`,
    [ann],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  const accepted = await call("/api/claim-game/consent", { method: "POST", body: { accepted: true } });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
});

after(async () => {
  auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + who, "Content-Type": "application/json", "User-Agent": "StayblzTest/1" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  const data = type.includes("json") ? await response.json() : null;
  return { status: response.status, data };
}

test("profile URL resolution prefers a stored Stayblz path and otherwise computes /h/", () => {
  assert.equal(targets.stayblzProfilePath("https://stayblz-app.com/h/stored-horse?promptFollow=1"), "/h/stored-horse");
  assert.equal(targets.stayblzProfilePath("/p/shared-post"), "/p/shared-post");
  assert.equal(targets.stayblzProfilePath("https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1"), null);
  const computed = targets.resolveStayblzProfileUrl({
    horseName: "Otago",
    formfavCode: "gallops",
    trainer: "Value Trainer",
  });
  const expected = "/h/" + encodeURIComponent(formfavShareId({ code: "gallops", name: "Otago", trainer: "Value Trainer" }));
  assert.equal(computed, expected);
  assert.equal(
    targets.resolveStayblzProfileUrl({
      stored: "https://stayblz-app.com/h/from-report?promptFollow=1",
      horseName: "Otago",
    }),
    "/h/from-report",
  );
});

test("GET /api/claim-game/targets returns the rich horse snapshot for a newly saved target", async () => {
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Targets card') returning id",
    ["d".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
      report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
      sire, dam, dam_sire, sex, age, trainer, post_time, record_text, earnings_usd, earnings_to_tag,
      sales_history, sale_to_tag, why_value, value_score, own_black_type_confirmed, own_black_type_text, first_dam,
      stayblz_profile_url, formfav_code
    ) values (
      $1, 'value-filly-target', 'Value Filly', '$10k-$24k', 1, 'Los Alamitos', $2, 4, 16000,
      'Real Stallion', 'Real Dam', 'Real Damsire', 'filly', 4, 'Value Trainer', '1:40 PM MT', '11 sts: 3-5-3', 96000, 6,
      '{"sales_pq":"KEESEP 24 $90K","max_sale_price_usd":90000}'::jsonb, 5.6, 'Career earnings 6x the tag.', 88, true, 'At 3: 3rd Mike Lee S',
      '{"dam_name":"Real Dam","dam_black_type_confirmed":true,"dam_black_type_text":"Dam stakes winner"}'::jsonb,
      'https://stayblz-app.com/h/value-filly?promptFollow=1', 'gallops'
    )`,
    [report, soon],
  );

  const saved = await call("/api/claim-game/targets", {
    method: "POST",
    body: {
      horseName: "Value Filly",
      raceDate: soon,
      trackName: "Los Alamitos",
      raceNumber: 4,
      claimingPrice: 16000,
      equibaseUrl: "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=99",
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.item.sire, "Real Stallion");
  assert.equal(saved.data.item.dam, "Real Dam");
  assert.equal(saved.data.item.damSire, "Real Damsire");
  assert.equal(saved.data.item.stayblzProfileUrl, "/h/value-filly");
  assert.equal(saved.data.item.equibaseUrl, "https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=99");

  const listed = await call("/api/claim-game/targets");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  assert.equal(listed.data.items.length, 1);
  assert.deepEqual(listed.data.targets, listed.data.items);
  const row = listed.data.items[0];
  assert.equal(row.horseName, "Value Filly");
  assert.equal(row.claimingPrice, 16000);
  assert.match(String(row.claimingLabel), /16,000/);
  assert.equal(row.sex, "filly");
  assert.equal(row.age, 4);
  assert.equal(row.sire, "Real Stallion");
  assert.equal(row.dam, "Real Dam");
  assert.equal(row.damSire, "Real Damsire");
  assert.match(String(row.pedigree), /Real Stallion/);
  assert.equal(row.record, "11 sts: 3-5-3");
  assert.equal(row.earningsUsd, 96000);
  assert.equal(row.salesHistory.maxSalePriceUsd, 90000);
  assert.match(String(row.salesHistoryText), /KEESEP/);
  assert.equal(row.trainer, "Value Trainer");
  assert.equal(row.postTime, "1:40 PM MT");
  assert.equal(typeof row.pickScore, "number");
  assert.ok(Array.isArray(row.whyPills));
  assert.ok(row.whyPills.length > 0);
  assert.equal(row.ownBlackType, true);
  assert.equal(row.damBlackType, true);
  assert.equal(row.stayblzProfileUrl, "/h/value-filly");
  assert.equal(row.profilePath, "/h/value-filly");
  assert.equal(row.entry.trainer, "Value Trainer");
  assert.equal(row.entry.stayblzProfileUrl, "/h/value-filly");

  const stored = await db.query("select sire, dam, dam_sire, equibase_url from claim_game_watchlist where user_id=$1", [ann]);
  assert.equal(stored.rows[0].sire, "Real Stallion");
  assert.equal(stored.rows[0].dam, "Real Dam");
  assert.equal(stored.rows[0].dam_sire, "Real Damsire");

  const watchlist = await call("/api/claim-game/watchlist");
  assert.equal(watchlist.status, 200);
  assert.equal(watchlist.data.items[0].stayblzProfileUrl, "/h/value-filly");
  assert.equal(watchlist.data.items[0].trainer, "Value Trainer");
});

test("an older saved target such as Otago is hydrated from stored data on read", async () => {
  await db.query("delete from claim_game_watchlist where user_id=$1", [ann]);
  const report = (await db.query(
    "insert into claim_game_value_reports (source_key, title) values ($1, 'Older Otago') returning id",
    ["e".repeat(64)],
  )).rows[0].id;
  await db.query(
    `insert into claim_game_value_entries (
      report_id, entry_key, horse_name, tier, sort_index, track_name, race_date, race_number, claiming_price,
      sire, dam, dam_sire, sex, age, trainer, post_time, record_text, earnings_usd, sales_history,
      own_black_type_confirmed, own_black_type_text, first_dam, stayblz_profile_url, formfav_code
    ) values (
      $1, 'otago-older', 'Otago', 'Under $10k', 1, 'Delta Downs', $2, 6, 8000,
      'Otago Sire', 'Otago Dam', 'Otago Damsire', 'gelding', 6, 'Older Trainer', '3:10 PM MT', '22 sts: 4-3-2', 41000,
      '{"catalog_sales":"OBS APR 22 $18,000","max_sale_price_usd":18000}'::jsonb,
      false, null, '{"dam_name":"Otago Dam","dam_black_type_confirmed":true,"dam_black_type_text":"Dam placed in a stakes"}'::jsonb,
      'https://stayblz-app.com/h/otago-profile?promptFollow=1', 'gallops'
    )`,
    [report, yesterday],
  );
  await db.query(
    `insert into claim_game_watchlist (user_id, horse_key, horse_name, race_date, track_name, race_number, claiming_price)
     values ($1, 'otago-older', 'Otago', $2, 'Delta Downs', 6, 8000)`,
    [ann, yesterday],
  );

  const listed = await call("/api/claim-game/targets");
  assert.equal(listed.status, 200, JSON.stringify(listed.data));
  // Main lists a target whose race date has passed under pastTargets, not items.
  const row = [...listed.data.items, ...(listed.data.pastTargets ?? [])].find((item) => item.horseName === "Otago");
  assert.ok(row, JSON.stringify(listed.data));
  assert.equal(row.sire, "Otago Sire");
  assert.equal(row.dam, "Otago Dam");
  assert.equal(row.damSire, "Otago Damsire");
  assert.equal(row.sex, "gelding");
  assert.equal(row.age, 6);
  assert.equal(row.record, "22 sts: 4-3-2");
  assert.equal(row.earningsUsd, 41000);
  assert.equal(row.trainer, "Older Trainer");
  assert.equal(row.postTime, "3:10 PM MT");
  assert.equal(row.stayblzProfileUrl, "/h/otago-profile");
  assert.equal(row.damBlackType, true);
  assert.match(String(row.salesHistoryText), /OBS APR/);
  assert.equal(typeof row.pickScore, "number");
  assert.ok(row.claimingLabel);
});
