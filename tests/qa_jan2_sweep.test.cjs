// Jan 2 12 AM MT live sweep: SB-122, SB-123, SB-125, SB-126, SB-127, SB-128, SB-064, SB-129, SB-121.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
require("./support/env.cjs");
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "test-only";
process.env.NODE_ENV = "test";

const { listingAge, listingHeightIn, listingKeyword, shownListingLocation, unbornListing } = require("../dist/lib/marketplaceDisplay");
const { chatPreviewText, presentAttachment, presentChatList, presentChatPreview } = require("../dist/lib/chatPresent");
const { dedupeJoinedLabels, uniqueStrings } = require("../dist/lib/labelDedupe");
const { listingFilters } = require("../dist/lib/marketplaceInput");
const { storedDecision, refreshWindowMs } = require("../dist/lib/formFav");
const { trackVenue } = require("../dist/lib/formFavOwnStats");
const { canonicalTrack } = require("../dist/lib/trackNames");
const { statusResponse } = require("../dist/lib/apiStatus");
const { plainText } = require("../dist/lib/chatFormat");

test("SB-122: nominations filters and races stay cached on the route", () => {
  const route = fs.readFileSync("src/routes/nominations.ts", "utf8");
  assert.match(route, /nominations-filters:/);
  assert.match(route, /query\.status = "upcoming"/);
  const sql = fs.readFileSync("migrations/202701090025_qa_jan2_read_indexes.sql", "utf8");
  const down = fs.readFileSync("migrations/202701090025_qa_jan2_read_indexes.down.sql", "utf8");
  assert.match(sql, /nomination_deadlines_race_status_idx/);
  assert.match(down, /drop index if exists public\.nomination_deadlines_race_status_idx/);
  assert.equal(fs.existsSync("db/apply-requests/202701090025_qa_jan2_read_indexes.apply"), true);
});

test("SB-123: community people reads are bounded and time out as one error", () => {
  const route = fs.readFileSync("src/routes/community.ts", "utf8");
  assert.match(route, /PEOPLE_TIMEOUT_MS = 2_500/);
  assert.match(route, /people_timeout/);
  assert.match(route, /community-people:/);
});

test("SB-125: today's picks share one in-flight load", () => {
  const picks = fs.readFileSync("src/lib/claimPicks.ts", "utf8");
  assert.match(picks, /picksLoad/);
  assert.match(picks, /loadScoutRules\(userId\)/);
});

test("SB-126: chat previews drop markdown and missing attachments become null", () => {
  assert.equal(chatPreviewText("**Bolt** looks sharp"), "Bolt looks sharp");
  assert.equal(plainText("**Bolt** looks sharp"), "Bolt looks sharp");
  assert.equal(presentAttachment({ name: "stall.jpg", type: "image/jpeg" }).name, "stall.jpg");
  assert.equal(presentAttachment({ name: "stall.jpg", type: "image/jpeg", path: "" }), null);
  assert.equal(presentAttachment({}), null);
  const preview = presentChatPreview({ lastMessage: "**Hello** barn", messages: [{ body: "Hi", attachment: { path: "" } }] });
  assert.equal(preview.lastMessage, "Hello barn");
  assert.equal(preview.messages[0].attachment, null);
  assert.deepEqual(presentChatList([{ lastMessage: "*Sale* today" }])[0].lastMessage, "Sale today");
});

test("SB-127: marketplace keyword, Californa display, and unborn foal facts", () => {
  assert.equal(shownListingLocation("Californa"), "California");
  assert.equal(shownListingLocation("Night Time, Californa"), "Night Time, California");
  assert.equal(unbornListing({ name: "Foal In Utero" }), true);
  assert.equal(listingAge({ name: "Foal In Utero", age: 1, height_in: 80 }), null);
  assert.equal(listingHeightIn({ name: "Foal In Utero", age: 1, height_in: 80 }), null);
  assert.equal(listingAge({ name: "Night Time", age: 10 }), 10);
  assert.equal(listingKeyword("  Go Marfa  "), "Go Marfa");
  assert.equal(listingFilters({ q: "Marfa" }).q, "Marfa");
  const sql = fs.readFileSync("scripts/marketplace-californa-location.sql", "utf8");
  assert.match(sql, /Californa/);
  assert.equal(fs.existsSync("db/apply-requests/202701090026_marketplace_californa_location.apply"), false);
});

test("SB-128: horse search saved copies refresh, and Gulfstream names share one track", () => {
  process.env.FORMFAV_API_KEY = process.env.FORMFAV_API_KEY || "fk_test_only_decision";
  const now = Date.parse("2027-01-02T08:00:00.000Z");
  const url = "https://api.formfav.com/v1/stats/runner/search?q=flightline";
  assert.equal(refreshWindowMs(url, {}, now), 60 * 60_000);
  const aged = storedDecision(url, { savedAt: "2026-12-31T08:00:00.000Z", body: {} }, now);
  assert.equal(aged.use, false);
  const fresh = storedDecision(url, { savedAt: "2027-01-02T07:30:00.000Z", body: {} }, now);
  assert.equal(fresh.use, true);
  assert.equal(canonicalTrack("Gulfstream")?.key, canonicalTrack("Gulfstream Park")?.key);
  assert.equal(trackVenue("Gulfstream")?.key, trackVenue("Gulfstream Park")?.key);
  assert.equal(trackVenue("Gulfstream")?.venue, "Gulfstream Park");
});

test("SB-064: breedingMethods stay unique and farm owners can open a report", () => {
  assert.deepEqual(uniqueStrings(["live_cover", "live_cover", "cooled"]), ["live_cover", "cooled"]);
  assert.equal(dedupeJoinedLabels("ICSI only; ICSI only"), "ICSI only");
  const route = fs.readFileSync("src/routes/breedingReports.ts", "utf8");
  assert.match(route, /stallion_farms/);
});

test("SB-129: paddock home and nomination detail drop repeated rows", () => {
  const paddock = fs.readFileSync("src/routes/paddock.ts", "utf8");
  assert.match(paddock, /seen\.has\(meeting\.id\)/);
  const nominations = fs.readFileSync("src/lib/nominations.ts", "utf8");
  assert.match(nominations, /dedupePresentedDeadlines/);
  assert.match(nominations, /cleanRaceName\(race\.name, race\.year, track\?\.name\)/);
});

test("SB-121: /status is degraded for five minutes after a restart and when 5xx is high", () => {
  assert.deepEqual(statusResponse("ok", { errorPercent: 5, slowMs: 100 }), { httpStatus: 200, ok: false, status: "degraded" });
  assert.deepEqual(
    statusResponse("ok", { errorPercent: 0, slowMs: 10 }, { restarting: true }),
    { httpStatus: 200, ok: false, status: "degraded" },
  );
  const app = fs.readFileSync("src/app.ts", "utf8");
  assert.match(app, /process\.uptime\(\) < 300/);
});
