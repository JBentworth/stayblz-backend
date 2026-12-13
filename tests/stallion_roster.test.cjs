const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  parseRosterCsv, planRoster, hostAllowed, robotsAllow, readHtmlRoster, coverage, photoCredit, sourceCredit, crawlDecision,
} = require("../dist/lib/stallionRoster");

const csv = [
  "farm,farm_url,stallion,sire,dam,year,color,fee,state,breed,source_url,photo_url,photo_ok,photo_embed_url,verified",
  "Lazy E,https://lazye.example,Dash To,Easy Jet,Lena,2018,sorrel,5000,OK,QH,https://lazye.example/dash,,yes,https://www.facebook.com/plugins/post.php?href=1,yes",
  "Lazy E,https://lazye.example,Paint Horse,Sire,Dam,2019,bay,1000,OK,Paint,https://lazye.example/paint,,no,,yes",
].join("\n");

test("the verified CSV keeps race stallions and credits the farm", () => {
  const parsed = parseRosterCsv(csv);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.rows[0].name, "Dash To");
  assert.equal(parsed.rows[0].breed, "quarter_horse");
  assert.equal(sourceCredit(parsed.rows[0].farm), "Source: Lazy E");
  assert.equal(photoCredit("Lazy E"), "Photo: Lazy E");
  assert.equal(hostAllowed("https://www.facebook.com/lazye"), false);
  assert.equal(hostAllowed("https://www.aqha.com/search"), false);
  assert.equal(hostAllowed("https://lazye.example/roster"), true);
  assert.equal(robotsAllow("User-agent: *\nDisallow: /roster\n", 200, "/roster"), false);
  assert.equal(robotsAllow(null, 404, "/roster"), true);
  assert.equal(crawlDecision({ enabled: true, terms_ok: true, adapter: "manual", roster_url: "" }), "manual");
  assert.equal(crawlDecision({ enabled: true, terms_ok: true, adapter: "html", roster_url: "https://www.equibase.com/x" }), "blocked");
});

test("a claimed stallion is left alone and a missing one is not deleted", () => {
  const incoming = parseRosterCsv(csv).rows;
  const plan = planRoster([
    { id: "claimed", name: "Dash To", sire: "Easy Jet", year: "2018", claimed: true, source: "Lazy E", fee: "1", location: "TX", season: "2026" },
    { id: "gone", name: "Old Horse", sire: "Sire", year: "2010", claimed: false, source: "Lazy E", fee: "1", location: "OK", season: "2026" },
  ], incoming, "Lazy E");
  assert.equal(plan.added.length, 0);
  assert.equal(plan.unchanged, 1);
  assert.deepEqual(plan.notListed, [{ id: "gone", name: "Old Horse" }]);
  const fresh = planRoster([], incoming, "Lazy E");
  assert.equal(fresh.added.length, 1);
  assert.equal(coverage(101, 202), 50);
  const html = '<li class="horse"><h2>Dash To</h2><span class="fee">$5,000</span></li>';
  assert.deepEqual(readHtmlRoster(html, { item: "li", name: "h2", fee: "fee" })[0].name, "Dash To");
});
