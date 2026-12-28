// Quiet hours, daily push cap, bundling, and dedupe keys. Pure functions, no database.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  inQuietHours,
  underPushCap,
  bundleCopy,
  shouldBundle,
  dedupeKey,
  pushEnableLink,
  withClickRef,
} = require("../dist/lib/alertRules");
const { alertTypeOn, alertRulesOn } = require("../dist/lib/alertFlags");
const { inboundKeyword } = require("../dist/lib/alertSms");
const { emailConfigured } = require("../dist/lib/alertEmail");
const { alertSmsConfigured } = require("../dist/lib/alertSms");

test("quiet hours default 9 PM to 7 AM in America/Denver", () => {
  const quiet = { start: 21, end: 7, timeZone: "America/Denver" };
  // 2026-12-22 04:30 UTC = 21:30 previous evening in Denver (MST, UTC-7).
  assert.equal(inQuietHours(Date.parse("2026-12-22T04:30:00Z"), quiet), true);
  // 2026-12-22 15:00 UTC = 08:00 Denver.
  assert.equal(inQuietHours(Date.parse("2026-12-22T15:00:00Z"), quiet), false);
  // 2026-12-22 13:30 UTC = 06:30 Denver, still quiet.
  assert.equal(inQuietHours(Date.parse("2026-12-22T13:30:00Z"), quiet), true);
  // 2026-12-22 14:00 UTC = 07:00 Denver, quiet hours ended.
  assert.equal(inQuietHours(Date.parse("2026-12-22T14:00:00Z"), quiet), false);
});

test("daily push cap stops at the chosen number", () => {
  assert.equal(underPushCap(0, 5), true);
  assert.equal(underPushCap(4, 5), true);
  assert.equal(underPushCap(5, 5), false);
  assert.equal(underPushCap(9, 5), false);
});

test("bundling writes one line for similar follows", () => {
  assert.equal(shouldBundle("follow_got"), true);
  assert.equal(shouldBundle("tv_live"), false);
  const copy = bundleCopy("follow_got", [
    { title: "Ann followed Daybreak", body: "Ann followed Daybreak.", link: "/horses/1", actorName: "Ann", subject: "Daybreak" },
    { title: "Ben followed Daybreak", body: "Ben followed Daybreak.", link: "/horses/1", actorName: "Ben", subject: "Daybreak" },
    { title: "Cat followed Daybreak", body: "Cat followed Daybreak.", link: "/horses/1", actorName: "Cat", subject: "Daybreak" },
  ]);
  assert.equal(copy.title, "3 people followed Daybreak");
  assert.match(copy.body, /Daybreak/);
});

test("dedupe keys stay stable and short", () => {
  assert.equal(dedupeKey(["follow-horse", "abc", "def"]), "follow-horse:abc:def");
  assert.ok(dedupeKey(["x".repeat(200)]).length <= 160);
});

test("push enable link and click ref stay on this site", () => {
  assert.equal(pushEnableLink("welcome:day0"), "/settings/notifications?enable=push&ref=welcome%3Aday0");
  const link = withClickRef("/horses/abc", "11111111-1111-4111-8111-111111111111");
  assert.match(link, /^\/horses\/abc\?ref=alert/);
});

test("alert type flags default on and turn off with off", () => {
  const prev = process.env.ALERT_TV_LIVE;
  delete process.env.ALERT_TV_LIVE;
  assert.equal(alertTypeOn("tv_live"), true);
  process.env.ALERT_TV_LIVE = "off";
  assert.equal(alertTypeOn("tv_live"), false);
  if (prev === undefined) delete process.env.ALERT_TV_LIVE;
  else process.env.ALERT_TV_LIVE = prev;
  assert.equal(alertRulesOn(), false);
});

test("email and SMS adapters stay off without keys, and STOP/HELP are recognized", () => {
  assert.equal(emailConfigured(), false);
  assert.equal(alertSmsConfigured(), false);
  assert.equal(inboundKeyword("STOP"), "stop");
  assert.equal(inboundKeyword("help please"), "help");
  assert.equal(inboundKeyword("hello"), null);
  assert.equal(inboundKeyword("START"), "start");
});
