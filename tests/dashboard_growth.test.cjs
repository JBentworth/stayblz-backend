// Dashboard retention, horse-follow prompts, the weekly digest, and public horse share cards.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { discoverySettled, runHorseDiscovery } = require("../dist/lib/horseDiscovery");
const { onboardingHooksSettled } = require("../dist/lib/onboardingFunnel");
const { runOnboardingNudges } = require("../dist/lib/onboardingNudges");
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
  tokens.set("admin", auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "admin", email: "ann@example.test" }));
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
  // Dashboard reads require published_at <= now(). The weekly digest is checked at a frozen
  // Monday clock (2026-12-21T16:00:00Z) and drops a card published after that clock.
  const day = (await db.query("insert into racing_days(track_id,race_date,status,published_at) values($1,'2026-12-22','published',least(now(), '2026-12-20T12:00:00Z'::timestamptz)) returning id", [track])).rows[0].id;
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

test("the weekly facts leave out deadlines of a race taken offline and deadlines nobody verified", async () => {
  const { weekFacts } = require("../dist/lib/dashboardGrowth");
  const when = Date.parse("2026-12-21T16:00:00Z");
  const raceId = (await db.query(
    "insert into nomination_races (name, year, status, source_kind, source_url, last_verified_on) values ('Digest Futurity', 2027, 'published', 'official', 'https://example.com/digest', '2026-12-01') returning id",
  )).rows[0].id;
  await db.query(
    `insert into nomination_deadlines (race_id, kind, label, due_on, status, verification, source_kind, source_url, last_verified_on)
     values ($1, 'sustaining', 'Digest payment', '2026-12-28', 'published', 'verified', 'official', 'https://example.com/digest', '2026-12-01')`,
    [raceId],
  );
  await db.query("insert into horse_nominations (horse_id, race_id, subject, status, created_by) values ($1, $2, 'horse', 'nominated', $3)", [stableHorse, raceId, ann]);
  const listed = async () => (await weekFacts(ann, when)).some((line) => line.includes("Digest payment"));
  try {
    assert.equal(await listed(), true, "a published race with a verified deadline is reported");
    await db.query("update nomination_races set status = 'draft' where id = $1", [raceId]);
    assert.equal(await listed(), false, "taken offline");
    await db.query("update nomination_races set status = 'published' where id = $1", [raceId]);
    assert.equal(await listed(), true);
    await db.query("update nomination_deadlines set status = 'draft', verification = 'unverified' where race_id = $1", [raceId]);
    assert.equal(await listed(), false, "not verified");
  } finally {
    await db.query("delete from horse_nominations where race_id = $1", [raceId]);
    await db.query("delete from nomination_races where id = $1", [raceId]);
  }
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

test("onboarding events update the share step and the funnel counts only what was stored", async () => {
  const anon = await call(null, "/api/dashboard/growth/events", { body: { eventType: "step_viewed", stepKey: "profile" } });
  assert.equal(anon.status, 401);
  const bad = await call(cat, "/api/dashboard/growth/events", { body: { eventType: "Not an event", metadata: { nested: { no: true } } } });
  assert.equal(bad.status, 400);
  const huge = await call(cat, "/api/dashboard/growth/events", { body: { eventType: "step_viewed", completedCount: 21 } });
  assert.equal(huge.status, 400);

  const beforeShare = await call(cat, "/api/dashboard/growth");
  assert.equal(beforeShare.data.checklist.steps.find((step) => step.id === "share_or_invite").completed, false);
  const memberSummary = await call(cat, "/api/dashboard/growth/funnel-summary");
  assert.equal(memberSummary.status, 403);
  const empty = await call("admin", "/api/dashboard/growth/funnel-summary");
  assert.equal(empty.status, 200);
  assert.equal(empty.data.events, 0);
  assert.equal(empty.data.views, 0);
  assert.equal(empty.data.clicks, 0);
  assert.equal(empty.data.completions, 0);
  assert.equal(empty.data.dismissals, 0);
  assert.deepEqual(empty.data.topShareChannels, []);
  for (const step of ["profile", "follow_horse", "enable_alerts", "share_or_invite"]) {
    const row = empty.data.steps.find((item) => item.stepKey === step);
    assert.ok(row, step);
    assert.equal(row.views + row.clicks + row.completions + row.dismissals, 0);
  }

  const viewed = await call(cat, "/api/dashboard/growth/events", {
    body: { eventType: "step_viewed", stepKey: "profile", surface: "getting_started" },
  });
  assert.equal(viewed.status, 200, JSON.stringify(viewed.data));
  assert.equal(viewed.data.saved, true);
  assert.equal(viewed.data.shareCompleted, false);
  const strip = await call(cat, "/api/dashboard/growth/events", {
    body: { event: "onboarding_strip_viewed", stepKey: null, channel: null, surface: "dashboard", completedCount: 0 },
  });
  assert.equal(strip.status, 200, JSON.stringify(strip.data));
  assert.equal(strip.data.saved, true);
  const followedStep = await call(cat, "/api/dashboard/growth/events", {
    body: { event: "onboarding_step_clicked", stepKey: "follow", surface: "dashboard", completedCount: 1 },
  });
  assert.equal(followedStep.status, 200, JSON.stringify(followedStep.data));
  await call(cat, "/api/dashboard/growth/events", { body: { eventType: "step_clicked", stepKey: "follow_horse", channel: "copy" } });
  await call(cat, "/api/dashboard/growth/events", { body: { eventType: "step_dismissed", stepKey: "enable_alerts" } });
  const shared = await call(cat, "/api/dashboard/growth/events", {
    body: { eventType: "onboarding_share_completed", channel: "whatsapp", surface: "dashboard", completedCount: 1 },
  });
  assert.equal(shared.data.saved, true);
  assert.equal(shared.data.shareCompleted, true);
  const again = await call(sam, "/api/dashboard/growth/events", {
    body: { eventType: "step_completed", stepKey: "share_or_invite", channel: "copy" },
  });
  assert.equal(again.data.shareCompleted, true);
  await call(cat, "/api/dashboard/growth/events", {
    body: { eventType: "onboarding_share_completed", channel: "copy", stepKey: "share_or_invite" },
  });

  const growth = await call(cat, "/api/dashboard/growth");
  assert.equal(growth.data.checklist.steps.find((step) => step.id === "share_or_invite").completed, true);
  const samGrowth = await call(sam, "/api/dashboard/growth");
  assert.equal(samGrowth.data.checklist.steps.find((step) => step.id === "share_or_invite").completed, true);

  const summary = await call("admin", "/api/dashboard/growth/funnel-summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.data.events, 8);
  assert.equal(summary.data.views, 2);
  assert.equal(summary.data.clicks, 2);
  assert.equal(summary.data.dismissals, 1);
  assert.equal(summary.data.completions, 3);
  assert.equal(summary.data.steps.find((step) => step.stepKey === "profile").views, 1);
  assert.equal(summary.data.steps.find((step) => step.stepKey === "follow_horse").clicks, 2);
  assert.equal(summary.data.steps.find((step) => step.stepKey === "enable_alerts").dismissals, 1);
  assert.equal(summary.data.steps.find((step) => step.stepKey === "share_or_invite").completions, 3);
  assert.equal(summary.data.steps.find((step) => step.stepKey === "follow_horse").completions, 0);
  assert.deepEqual(summary.data.topShareChannels, [
    { channel: "copy", count: 2 },
    { channel: "whatsapp", count: 1 },
  ]);
  const stored = await db.query("select count(*)::int as n from onboarding_events");
  assert.equal(stored.rows[0].n, summary.data.events);
});

test("opt-in Day 1 and Day 3 nudges respect preferences, caps, and finished or dismissed setup", async () => {
  const stable = (await db.query("insert into member_stables(name, owner_id) values('Client Barn', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into billing_clients(stable_id, name, email) values($1, 'Secret Client', 'client@example.test')", [stable]);

  const opted = await call(sam, "/api/dashboard/growth/events", {
    body: { eventType: "onboarding_alerts_enabled", stepKey: "enable_alerts", surface: "getting_started" },
  });
  assert.equal(opted.data.saved, true);
  const settings = await db.query("select categories from notification_settings where user_id=$1", [sam]);
  assert.equal(settings.rows[0].categories.onboarding_return, "all");
  assert.equal(await runOnboardingNudges(), 0, "not due on the day they opt in");

  await db.query("update growth_automation_state set alerts_opted_in_at = now() - interval '25 hours' where user_id=$1", [sam]);
  assert.equal(await runOnboardingNudges(), 1);
  await notifySettled();
  const [day1] = (await alerts(sam, "onboarding_nudge")).rows;
  assert.ok(day1);
  assert.equal(day1.ref, "onboarding-nudge:day1");
  assert.equal(day1.link, "/dashboard");
  assert.match(day1.body, /Getting Started/);
  assert.equal(day1.body.includes("Secret Client"), false);
  assert.equal(await runOnboardingNudges(), 0, "Day 1 once");
  assert.equal((await alerts(sam, "onboarding_nudge")).rows.length, 1);
  assert.equal((await alerts(ben, "onboarding_nudge")).rows.length, 0, "did not opt in");
  assert.equal((await alerts(ann, "race_entry")).rows.length, 0, "following is not a made-up race alert");

  const followed = await call(sam, "/api/my-racing/follows", { body: { kind: "horse", id: horseB, on: true } });
  assert.equal(followed.status, 200);
  await onboardingHooksSettled();
  await discoverySettled();
  const state = await db.query("select first_horse_followed_at, followed_horse_alerts_armed_at from growth_automation_state where user_id=$1", [sam]);
  assert.ok(state.rows[0].first_horse_followed_at);
  assert.ok(state.rows[0].followed_horse_alerts_armed_at);
  assert.equal((await alerts(sam, "race_entry")).rows.length, 0);
  assert.equal((await alerts(sam, "race_result")).rows.length, 0);

  await call(ben, "/api/dashboard/growth/events", { body: { eventType: "onboarding_alerts_enabled" } });
  await db.query(
    "update notification_settings set categories = categories || '{\"onboarding_return\":\"off\"}'::jsonb where user_id=$1",
    [ben],
  );
  await db.query("update growth_automation_state set alerts_opted_in_at = now() - interval '30 hours' where user_id=$1", [ben]);
  await call(cat, "/api/dashboard/growth/events", { body: { eventType: "onboarding_alerts_enabled" } });
  await db.query("update growth_automation_state set alerts_opted_in_at = now() - interval '30 hours' where user_id=$1", [cat]);
  const dismissed = await call(cat, "/api/dashboard/checklist/dismiss", { body: {} });
  assert.equal(dismissed.data.saved, true);
  await db.query(
    `insert into growth_automation_state (user_id, alerts_opted_in_at)
     values ($1, now() - interval '30 hours')
     on conflict (user_id) do update set alerts_opted_in_at = excluded.alerts_opted_in_at`,
    [eve],
  );
  await db.query(
    `insert into notification_settings (user_id, enabled, categories) values ($1, true, '{"onboarding_return":"all"}'::jsonb)
     on conflict (user_id) do update set categories = notification_settings.categories || excluded.categories`,
    [eve],
  );
  assert.equal(await runOnboardingNudges(), 0);
  assert.equal((await alerts(ben, "onboarding_nudge")).rows.length, 0, "category off");
  assert.equal((await alerts(cat, "onboarding_nudge")).rows.length, 0, "dismissed");
  assert.equal((await alerts(eve, "onboarding_nudge")).rows.length, 0, "suspended");

  await db.query(
    "update growth_automation_state set alerts_opted_in_at = now() - interval '80 hours', day1_nudge_sent_at = now() - interval '30 hours' where user_id=$1",
    [sam],
  );
  assert.equal(await runOnboardingNudges(), 1);
  await notifySettled();
  const samNudges = (await alerts(sam, "onboarding_nudge")).rows;
  assert.equal(samNudges.length, 2);
  assert.ok(samNudges.some((row) => row.ref === "onboarding-nudge:day3"));
  assert.equal(await runOnboardingNudges(), 0, "Day 3 once");

  await db.query("update growth_automation_state set day3_nudge_sent_at = null, onboarding_completed_at = now() where user_id=$1", [sam]);
  assert.equal(await runOnboardingNudges(), 0, "finished setup");
  await call(ann, "/api/dashboard/growth/events", { body: { eventType: "onboarding_alerts_enabled" } });
  await db.query(
    "update growth_automation_state set alerts_opted_in_at = now() - interval '80 hours', day1_nudge_sent_at = now() - interval '2 hours', day3_nudge_sent_at = null where user_id=$1",
    [ann],
  );
  assert.equal(await runOnboardingNudges(), 0, "Day 3 waits a day after Day 1");
  assert.equal((await alerts(ann, "onboarding_nudge")).rows.length, 0);
  const recipients = await db.query("select distinct user_id from chat_alerts where kind='onboarding_nudge'");
  assert.deepEqual(recipients.rows.map((row) => row.user_id), [sam]);
});

test("a missing migration does not 500 the new routes", async () => {
  await db.exec(fs.readFileSync("migrations/202612270004_onboarding_funnel_and_hooks.down.sql", "utf8"));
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
  await onboardingHooksSettled();
  const recorded = await call(ann, "/api/dashboard/growth/events", { body: { eventType: "onboarding_share_completed", channel: "copy" } });
  assert.equal(recorded.status, 200);
  assert.equal(recorded.data.saved, false);
  assert.equal(recorded.data.shareCompleted, false);
  const page = await call(ann, "/api/dashboard/growth/events", {
    body: { event: "onboarding_strip_viewed", stepKey: null, channel: null, surface: "dashboard", completedCount: 0 },
  });
  assert.equal(page.status, 200);
  assert.equal(page.data.saved, false);
  const summary = await call("admin", "/api/dashboard/growth/funnel-summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.data.events, 0);
  assert.equal(summary.data.completions, 0);
  assert.deepEqual(summary.data.topShareChannels, []);
  assert.equal(await runOnboardingNudges(), 0);
});
