// Dashboard retention, horse-follow prompts, the weekly digest, and public horse share cards.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { discoverySettled, runHorseDiscovery } = require("../dist/lib/horseDiscovery");
const { formfavShareId } = require("../dist/lib/horseShare");
const { isoWeekRef, runWeeklyDigest } = require("../dist/lib/weeklyDigest");
const { notifySettled } = require("../dist/lib/notify");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const cat = "c3333333-3333-4333-8333-333333333333";
const dan = "d4444444-4444-4444-8444-444444444444";
const eve = "e5555555-5555-4555-8555-555555555555";
const sam = "f6666666-6666-4666-8666-666666666666";
const people = {
  [ann]: ["Ann", "Archer"],
  [ben]: ["Ben", "Bishop"],
  [cat]: ["Cat", "Carter"],
  [dan]: ["Dan", "Dale"],
  [eve]: ["Eve", "Ember"],
  [sam]: ["Sam", "Shaw"],
};
const tokens = new Map();
let db, database, server, origin, horseA, horseB, horseC, raceId, stableHorse, virtualId;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: "member", email }));
  }
  await db.query("update accounts set status='suspended' where id=$1", [eve]);
  await db.query(
    "insert into notification_settings (user_id, enabled, categories) values ($1, true, '{\"horse_discovery\":\"off\"}'::jsonb)",
    [cat],
  );
  await db.query(
    "insert into notification_settings (user_id, enabled, categories) values ($1, true, '{\"weekly_racing_digest\":\"all\"}'::jsonb)",
    [ben],
  );
  const track = (await db.query("insert into racing_tracks(code,name,country) values('SA','Santa Anita','US') returning id")).rows[0].id;
  const day = (await db.query("insert into racing_days(track_id,race_date,status,published_at) values($1,'2026-12-22','published',now()) returning id", [track])).rows[0].id;
  raceId = (await db.query("insert into racing_races(day_id,race_number,name,status,race_type) values($1,4,'Santa Anita Stakes','scheduled','stakes') returning id", [day])).rows[0].id;
  horseA = (await db.query("insert into racing_horses(name,sire,dam,dam_sire,sex,foaled_year,color,breed) values('Data Runner','Into Mischief','Fast Lady','Storm Cat','colt',2022,'bay','thoroughbred') returning id")).rows[0].id;
  horseB = (await db.query("insert into racing_horses(name,country) values('Second Horse','US') returning id")).rows[0].id;
  horseC = (await db.query("insert into racing_horses(name,country) values('Third Horse','US') returning id")).rows[0].id;
  await db.query("insert into racing_runners(race_id,horse_id,program_number) values($1,$2,'1'),($1,$3,'2'),($1,$4,'3')", [raceId, horseA, horseB, horseC]);
  await db.query("insert into racing_follows(user_id,kind,horse_id) values($1,'horse',$2)", [dan, horseA]);
  stableHorse = (await db.query(
    "insert into owner_horses(owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,visibility) values($1,'Bold Ruler','Thoroughbred','stallion',2020,'bay','Nasrullah','Miss Disco','Discovery','breeding','members') returning id",
    [ann],
  )).rows[0].id;
  await db.query(
    "insert into owner_horses(owner_id,name,visibility,description,location) values($1,'Hidden Horse','private','SECRET CARE','SECRET BARN')",
    [ann],
  );
  virtualId = (await db.query(
    `insert into virtual_horses(user_id,added_by,source,name,breed,trainer,formfav_name,formfav_code,formfav_key,formfav_linked_at,notes)
     values($1,$1,'formfav','Sea Biscuit','Thoroughbred','Tom Smith','Sea Biscuit','gallops','gallops|sea biscuit',now(),'SECRET NOTE') returning id`,
    [ann],
  )).rows[0].id;
  await db.query(
    "insert into virtual_horse_entries(virtual_horse_id,kind,entry_date,track,finish,formfav_ref,notes) values($1,'race','2026-12-01','Santa Anita',1,gen_random_uuid(),'PRIVATE LOG')",
    [virtualId],
  );
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  for (const token of tokens.values()) auth.destroySession(token);
  if (server) await new Promise((resolve) => server.close(resolve));
  if (database) await database.close();
});

async function call(user, url, { body, method } = {}) {
  const response = await fetch(origin + url, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, text };
}

const alerts = (id, kind) => db.query("select * from chat_alerts where user_id=$1 and kind=$2 order by created_at", [id, kind]);

test("following a horse prompts other members once, and never the actor, a follower, or someone who turned it off", async () => {
  const followed = await call(ann, "/api/my-racing/follows", { body: { kind: "horse", id: horseA, on: true } });
  assert.equal(followed.status, 200, JSON.stringify(followed.data));
  await discoverySettled();
  assert.equal((await alerts(ann, "horse_discovery")).rows.length, 0);
  assert.equal((await alerts(dan, "horse_discovery")).rows.length, 0, "already following");
  assert.equal((await alerts(cat, "horse_discovery")).rows.length, 0, "category off");
  assert.equal((await alerts(eve, "horse_discovery")).rows.length, 0, "suspended");
  const [saved] = (await alerts(ben, "horse_discovery")).rows;
  assert.ok(saved, "an opted-in member is prompted");
  assert.equal(saved.ref, `horse-discovery:${horseA}`);
  assert.equal(saved.link, `/racing/horses/${horseA}?promptFollow=1`);
  assert.match(saved.body, /Want to follow this horse/);
  assert.equal((await alerts(sam, "horse_discovery")).rows.length, 1);

  const again = await call(ann, "/api/my-racing/follows", { body: { kind: "horse", id: horseB, on: true } });
  assert.equal(again.status, 200);
  await discoverySettled();
  assert.equal((await alerts(ben, "horse_discovery")).rows.length, 1, "24-hour cap");

  await db.query("update horse_discovery_receipts set sent_at = now() - interval '2 days'");
  const third = await call(ann, "/api/my-racing/follows", { body: { kind: "horse", id: horseC, on: true } });
  assert.equal(third.status, 200);
  await discoverySettled();
  const bens = (await alerts(ben, "horse_discovery")).rows;
  assert.equal(bens.length, 2);
  assert.ok(bens.some((row) => row.ref === `horse-discovery:${horseC}`));

  await call(ann, "/api/my-racing/follows", { body: { kind: "horse", id: horseA, on: false } });
  await call(ann, "/api/my-racing/follows", { body: { kind: "horse", id: horseA, on: true } });
  await discoverySettled();
  assert.equal((await alerts(ben, "horse_discovery")).rows.filter((row) => row.ref === `horse-discovery:${horseA}`).length, 1, "same horse once");
});

test("adding a horse to Virtual Stable prompts with that horse's page", async () => {
  await db.query("delete from horse_discovery_receipts");
  await db.query("delete from chat_alerts where kind='horse_discovery'");
  const prompted = await runHorseDiscovery({
    actor: dan,
    verb: "added",
    name: "Sea Biscuit",
    formfavKey: "gallops|sea biscuit",
    formfavName: "Sea Biscuit",
    formfavCode: "gallops",
  });
  assert.ok(prompted >= 1);
  const [saved] = (await alerts(ben, "horse_discovery")).rows;
  assert.ok(saved);
  assert.equal(saved.link, "/formfav/horse?name=Sea%20Biscuit&code=gallops&promptFollow=1");
  assert.match(saved.body, /Virtual Stable/);
  assert.equal((await alerts(ann, "horse_discovery")).rows.length, 0, "already tracks that race-data horse");

  await db.query("delete from horse_discovery_receipts");
  await db.query("delete from chat_alerts where kind='horse_discovery'");
  const added = await call(dan, "/api/my-racing/virtual", { body: { source: "racing", racingHorseId: horseB } });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  await discoverySettled();
  const [routed] = (await alerts(ben, "horse_discovery")).rows;
  assert.ok(routed);
  assert.match(routed.body, /Virtual Stable/);
  assert.equal(routed.link, `/racing/horses/${horseB}?promptFollow=1`);
  assert.equal((await alerts(ann, "horse_discovery")).rows.length, 0, "already follows that racing horse");
});

test("dashboard growth uses real follows, visits, checklist state, and referrals", async () => {
  const anon = await call(null, "/api/dashboard/growth");
  assert.equal(anon.status, 401);

  await db.query("update member_dashboard set last_seen_at = now() - interval '2 days' where user_id=$1", [dan]);
  await db.query(
    "insert into member_dashboard (user_id, last_seen_at) values ($1, now() - interval '2 days') on conflict (user_id) do update set last_seen_at = excluded.last_seen_at",
    [dan],
  );
  const growth = await call(dan, "/api/dashboard/growth");
  assert.equal(growth.status, 200);
  assert.ok(growth.data.sinceLastVisit.lastSeenAt);
  const entry = growth.data.sinceLastVisit.items.find((item) => item.horseId === horseA && item.kind === "entry");
  assert.ok(entry, JSON.stringify(growth.data.sinceLastVisit));
  assert.equal(entry.href, `/racing/races/${raceId}`);
  assert.match(entry.summary, /Data Runner/);
  assert.match(entry.summary, /Santa Anita/);
  assert.equal(growth.data.sinceLastVisit.newEntriesCount, growth.data.sinceLastVisit.items.filter((item) => item.kind === "entry").length);
  assert.equal(growth.data.referral.code, dan);
  assert.equal(
    growth.data.referral.inviteUrl,
    `https://stayblz-app.com/?ref=${dan}&utm_source=invite&utm_medium=referral&utm_campaign=member_invite`,
  );
  assert.equal(growth.data.referral.joinedCount, 0);
  const follow = growth.data.checklist.steps.find((step) => step.id === "follow_horse");
  assert.equal(follow.completed, true);
  assert.equal(growth.data.checklist.steps.find((step) => step.id === "profile").completed, false);

  const visit = await call(dan, "/api/dashboard/visit", { body: {} });
  assert.equal(visit.status, 200);
  assert.equal(visit.data.saved, true);
  const after = await call(dan, "/api/dashboard/growth");
  assert.equal(after.data.sinceLastVisit.items.length, 0);

  await db.query("update accounts set country='US', racing_role='owner' where id=$1", [dan]);
  await db.query("insert into notification_settings (user_id, enabled) values ($1, true)", [dan]);
  await db.query("update accounts set referral_ref=$1, referral_kind='user' where id=$2", [dan, sam]);
  const later = await call(dan, "/api/dashboard/growth");
  assert.equal(later.data.checklist.steps.find((step) => step.id === "profile").completed, true);
  assert.equal(later.data.checklist.steps.find((step) => step.id === "enable_alerts").completed, true);
  assert.equal(later.data.referral.joinedCount, 1);
  assert.equal(later.data.referral.recentSignupsCount, 1);
  assert.equal(later.data.checklist.steps.find((step) => step.id === "share_or_invite").completed, true);

  const dismissed = await call(dan, "/api/dashboard/checklist/dismiss", { body: {} });
  assert.equal(dismissed.data.saved, true);
  const hidden = await call(dan, "/api/dashboard/growth");
  assert.equal(hidden.data.checklist.dismissed, true);
});

test("the weekly digest sends real entries once per ISO week and skips people who left it off", async () => {
  await db.query("insert into racing_follows(user_id,kind,horse_id) values($1,'horse',$2)", [ben, horseA]);
  const early = Date.parse("2026-12-21T14:00:00Z");
  assert.equal(await runWeeklyDigest(early), 0);
  const when = Date.parse("2026-12-21T16:00:00Z");
  const sent = await runWeeklyDigest(when);
  await notifySettled();
  assert.equal(sent, 1);
  const [row] = (await alerts(ben, "weekly_racing_digest")).rows;
  assert.ok(row);
  assert.equal(row.ref, isoWeekRef(when));
  assert.match(row.body, /Data Runner/);
  assert.match(row.body, /Santa Anita/);
  assert.equal((await alerts(ann, "weekly_racing_digest")).rows.length, 0);
  assert.equal(await runWeeklyDigest(when), 0);
  assert.equal((await alerts(ben, "weekly_racing_digest")).rows.length, 1);
});

test("public horse cards cover stable horses and race-data horses, and count a share", async () => {
  const hidden = await call(null, `/api/public/horses/${(await db.query("select id from owner_horses where name='Hidden Horse'")).rows[0].id}/share`);
  assert.equal(hidden.status, 404);
  assert.equal(JSON.stringify(hidden.data).includes("SECRET"), false);

  const stable = await call(null, `/api/public/horses/${stableHorse}/share?ref=${ann}`);
  assert.equal(stable.status, 200);
  assert.equal(stable.data.name, "Bold Ruler");
  assert.equal(stable.data.source, "stable");
  assert.equal(stable.data.status, "Breeding");
  assert.equal(stable.data.sire, "Nasrullah");
  assert.equal(stable.data.damSire, "Discovery");
  assert.equal(stable.data.foalYear, 2020);
  assert.equal(stable.data.trainer, null);
  assert.equal(stable.data.photoUrl, null);
  assert.equal(stable.data.sharedBy.name, "Ann Archer");
  assert.match(stable.data.shareUrl, new RegExp(`^https://stayblz-app.com/h/${stableHorse}\\?`));
  assert.match(stable.data.shareUrl, /utm_medium=referral/);
  assert.match(stable.data.shareUrl, /utm_campaign=horse_share/);
  assert.ok(stable.data.shareUrl.includes(`ref=${ann}`));
  assert.equal(stable.data.profilePath, `/community/horses/${stableHorse}?promptFollow=1`);
  assert.equal(JSON.stringify(stable.data).includes("SECRET"), false);

  const racing = await call(null, `/api/public/horses/${horseA}/share`);
  assert.equal(racing.status, 200);
  assert.equal(racing.data.source, "racing");
  assert.equal(racing.data.name, "Data Runner");
  assert.equal(racing.data.status, "Racing");
  assert.equal(racing.data.photoUrl, null);
  assert.equal(racing.data.damSire, "Storm Cat");

  const race = await call(null, `/api/public/horses/${encodeURIComponent("gallops|sea biscuit")}/share`);
  assert.equal(race.status, 200, JSON.stringify(race.data));
  assert.equal(race.data.source, "race_data");
  assert.equal(race.data.name, "Sea Biscuit");
  assert.equal(race.data.trainer, "Tom Smith");
  assert.equal(race.data.photoUrl, null);
  assert.equal(race.data.starts, 1);
  assert.equal(race.data.wins, 1);
  assert.equal(race.data.top3, 1);
  assert.equal(race.data.earnings, null);
  assert.equal(JSON.stringify(race.data).includes("SECRET"), false);
  assert.equal(JSON.stringify(race.data).includes("PRIVATE"), false);

  const ff = formfavShareId({ code: "gallops", name: "Sea Biscuit", trainer: "Tom Smith", starts: 9, wins: 4, places: 5, log: 9 });
  const byFf = await call(null, `/api/public/horses/${encodeURIComponent(ff)}/share?ref=${ann}`);
  assert.equal(byFf.status, 200, JSON.stringify(byFf.data));
  assert.equal(byFf.data.name, "Sea Biscuit");
  assert.equal(byFf.data.source, "race_data");
  assert.equal(byFf.data.trainer, "Tom Smith");
  assert.equal(byFf.data.starts, 1, "stored race log wins over the numbers in the link");
  assert.equal(byFf.data.places, 1);
  assert.equal(byFf.data.logCount, 1);
  assert.equal(byFf.data.photoUrl, null);
  assert.match(byFf.data.shareUrl, /^https:\/\/stayblz-app\.com\/h\/ff_/);
  assert.match(byFf.data.profilePath, /^\/h\/ff_/);
  const ffCard = await call(null, `/api/public/horses/${encodeURIComponent(ff)}/card`);
  assert.equal(ffCard.status, 200);
  assert.match(ffCard.text, /property="og:title"/);
  assert.match(ffCard.text, /Sea Biscuit/);
  assert.match(ffCard.text, /summary_large_image/);

  const byName = await call(null, "/api/public/racing-horses/share?code=gallops&name=Sea%20Biscuit");
  assert.equal(byName.status, 200, JSON.stringify(byName.data));
  assert.equal(byName.data.name, "Sea Biscuit");
  assert.equal(byName.data.code, "gallops");
  assert.equal(byName.data.trainer, "Tom Smith");
  assert.equal(byName.data.photoUrl, null);

  const looseId = formfavShareId({ code: "harness", name: "Nobody Special", starts: 2, wins: 1, places: 1, log: 2 });
  const loose = await call(null, `/api/public/horses/${encodeURIComponent(looseId)}/share`);
  assert.equal(loose.status, 200);
  assert.equal(loose.data.name, "Nobody Special");
  assert.equal(loose.data.starts, 2);
  assert.equal(loose.data.places, 1);
  assert.equal(loose.data.photoUrl, null);
  assert.equal(loose.data.earnings, null);

  const manualId = "mn_" + Buffer.from(JSON.stringify({ name: "Hand Typed", breed: "Quarter Horse", trainer: "Pat", sire: "Sire", dam: "Dam" })).toString("base64url");
  const manual = await call(null, `/api/public/horses/${manualId}/share`);
  assert.equal(manual.status, 200);
  assert.equal(manual.data.name, "Hand Typed");
  assert.equal(manual.data.trainer, "Pat");
  assert.equal(manual.data.sire, "Sire");
  assert.equal(JSON.stringify(manual.data).includes("SECRET"), false);

  const byId = await call(null, `/api/public/horses/${virtualId}/share`);
  assert.equal(byId.status, 200);
  assert.equal(byId.data.source, "race_data");
  assert.equal(byId.data.trainer, "Tom Smith");
  assert.equal(byId.data.photoUrl, null);

  const card = await call(null, `/api/public/horses/${virtualId}/card`);
  assert.equal(card.status, 200);
  assert.match(card.text, /og:title/);
  assert.match(card.text, /twitter:card" content="summary_large_image"/);
  assert.match(card.text, /Sea Biscuit/);
  assert.match(card.text, /brand\.png/);
  assert.equal(card.text.includes("SECRET"), false);
  assert.equal(card.text.includes("PRIVATE"), false);

  const pretty = await call(null, `/h/${virtualId}`);
  assert.equal(pretty.status, 200);
  assert.match(pretty.text, /og:description/);

  const brand = await fetch(origin + "/api/public/brand.png");
  assert.equal(brand.status, 200);
  assert.equal(brand.headers.get("content-type"), "image/png");
  const bytes = Buffer.from(await brand.arrayBuffer());
  assert.equal(bytes[0], 137);
  assert.equal(bytes.toString("ascii", 1, 4), "PNG");

  const bad = await call(null, `/api/public/horses/${virtualId}/share`, { body: { network: "email" } });
  assert.equal(bad.status, 400);
  const share = await call(ann, `/api/public/horses/${virtualId}/share`, { body: { network: "copy" } });
  assert.equal(share.status, 200);
  assert.equal(share.data.saved, true);
  assert.equal(share.data.shares, 1);
  const growth = await call(ann, "/api/dashboard/growth");
  assert.equal(growth.data.checklist.steps.find((step) => step.id === "share_or_invite").completed, true);
});

test("a missing migration does not 500 the new routes", async () => {
  await db.query("drop function if exists public.horse_discovery_claim(uuid, text, uuid, uuid, uuid, text, integer)");
  await db.query("drop table if exists public.member_dashboard");
  await db.query("drop table if exists public.horse_shares");
  const growth = await call(ann, "/api/dashboard/growth");
  assert.equal(growth.status, 200);
  assert.equal(growth.data.sinceLastVisit.items.length, 0);
  assert.equal(growth.data.sinceLastVisit.lastSeenAt, null);
  assert.equal(growth.data.checklist.dismissed, false);
  const visit = await call(ann, "/api/dashboard/visit", { body: {} });
  assert.equal(visit.status, 200);
  assert.equal(visit.data.saved, false);
  const share = await call(ann, `/api/public/horses/${horseA}/share`, { body: { network: "copy" } });
  assert.equal(share.status, 200);
  assert.equal(share.data.saved, false);
  assert.equal(share.data.shares, 0);
  const followed = await call(ben, "/api/my-racing/follows", { body: { kind: "horse", id: horseB, on: true } });
  assert.equal(followed.status, 200);
  await discoverySettled();
});
