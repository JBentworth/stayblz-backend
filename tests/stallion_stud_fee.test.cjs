const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseStallionStudFee, feeFromScopedText } = require("../dist/lib/stallionStudFee");

const fixtureDir = path.join(__dirname, "fixtures/stallion-fees");
const fixture = (name) => fs.readFileSync(path.join(fixtureDir, name), "utf8");

test("stud-fee fixtures stay local and do not fetch farm pages", () => {
  const files = fs.readdirSync(fixtureDir).filter((name) => name.endsWith(".html"));
  assert.ok(files.includes("winstar-constitution.html"));
  assert.ok(files.includes("winstar-carousel-only.html"));
  assert.ok(files.includes("ambiguous-dollars.html"));
  for (const name of files) {
    const html = fixture(name);
    assert.equal(html.includes("http://127.0.0.1"), false);
    assert.ok(html.length > 20, name);
  }
});

test("WinStar Constitution fixture contains both the $20,000 carousel fee and his $110,000 fee", () => {
  const html = fixture("winstar-constitution.html");
  assert.match(html, /Fee: \$20,000/);
  assert.match(html, /Fee: \$110,000/);
  assert.ok(html.indexOf("Fee: $20,000") < html.indexOf('<div class="fee">'));
});

test("scoped fee text decodes HTML entities in one pass", () => {
  assert.deepEqual(feeFromScopedText("Fee: $110,000 S&amp;N"), { feeDollars: 110000, privateFee: false });
  assert.deepEqual(feeFromScopedText("Fee:&nbsp;$55,000"), { feeDollars: 55000, privateFee: false });
  assert.deepEqual(feeFromScopedText("Fee: $7,500 S&amp;amp;N"), { feeDollars: 7500, privateFee: false });
});

test("WinStar Constitution uses his own $110,000 fee, not Cogburn's $20,000 carousel fee", () => {
  const parsed = parseStallionStudFee(fixture("winstar-constitution.html"), {
    name: "Constitution",
    sourceUrl: "https://www.winstarfarm.com/horse/constitution/",
  });
  assert.equal(parsed.status, "priced");
  assert.equal(parsed.feeDollars, 110000);
  assert.notEqual(parsed.feeDollars, 20000);
});

test("WinStar Life is Good uses $125,000, not the first carousel fee", () => {
  const parsed = parseStallionStudFee(fixture("winstar-life-is-good.html"), {
    name: "Life is Good",
    sourceUrl: "https://www.winstarfarm.com/horse/life-is-good/",
  });
  assert.equal(parsed.feeDollars, 125000);
});

test("WinStar page with only a related-stallion overlay fails closed to null / Contact farm", () => {
  const parsed = parseStallionStudFee(fixture("winstar-carousel-only.html"), {
    name: "Constitution",
    sourceUrl: "https://www.winstarfarm.com/horse/constitution/",
  });
  assert.equal(parsed.feeDollars, null);
  assert.equal(parsed.status, "unverified");
});

test("WinStar matches a curly apostrophe in the stallion heading", () => {
  const parsed = parseStallionStudFee(fixture("winstar-two-phils.html"), {
    name: "Two Phil's",
    sourceUrl: "https://www.winstarfarm.com/horse/two-phils/",
  });
  assert.equal(parsed.feeDollars, 7500);
});

test("WinStar parser refuses a page whose heading is a different stallion", () => {
  const parsed = parseStallionStudFee(fixture("winstar-constitution.html"), {
    name: "Cogburn",
    sourceUrl: "https://www.winstarfarm.com/horse/constitution/",
  });
  assert.equal(parsed.feeDollars, null);
});

test("Gainesway Tapit is private and never takes the $1,358,333 mare average", () => {
  const parsed = parseStallionStudFee(fixture("gainesway-tapit.html"), {
    name: "Tapit",
    sourceUrl: "https://gainesway.com/stallions/tapit/",
  });
  assert.equal(parsed.feeDollars, null);
  assert.equal(parsed.status, "private");
});

test("Spendthrift Into Mischief reads the stud-fee field", () => {
  const parsed = parseStallionStudFee(fixture("spendthrift-into-mischief.html"), {
    name: "Into Mischief",
    sourceUrl: "https://www.spendthriftfarm.com/stallions/into-mischief/",
  });
  assert.equal(parsed.feeDollars, 250000);
});

test("Spendthrift Temple City is private even when the page has $130,000 sale prices", () => {
  const parsed = parseStallionStudFee(fixture("spendthrift-temple-city.html"), {
    name: "Temple City",
    sourceUrl: "https://www.spendthriftfarm.com/stallions/templecity/",
  });
  assert.equal(parsed.feeDollars, null);
  assert.equal(parsed.status, "private");
});

test("a page with purses and sale prices and no scoped stud-fee field returns null / Contact farm", () => {
  const parsed = parseStallionStudFee(fixture("ambiguous-dollars.html"), {
    name: "Gun Runner",
    sourceUrl: "https://www.threechimneys.com/horse/gun-runner/",
  });
  assert.equal(parsed.feeDollars, null);
  assert.equal(parsed.status, "unverified");
});

test("an unknown farm never guesses from the first dollar amount", () => {
  const parsed = parseStallionStudFee(fixture("unknown-farm-first-dollar.html"), {
    name: "Example Horse",
    sourceUrl: "https://example-farm.test/horse/example/",
  });
  assert.equal(parsed.feeDollars, null);
  assert.equal(parsed.status, "unverified");
});

test("BloodHorse pages are not parsed", () => {
  const parsed = parseStallionStudFee(fixture("bloodhorse-constitution.html"), {
    name: "Constitution",
    sourceUrl: "https://www.bloodhorse.com/stallion-register/stallions/1/constitution",
  });
  assert.equal(parsed.feeDollars, null);
});

test("scoped text with two different dollar amounts is rejected", () => {
  assert.equal(feeFromScopedText("Fee: $20,000 or $110,000"), null);
});

test("Three Chimneys reads the labeled Fee field and ignores purse amounts", () => {
  const parsed = parseStallionStudFee(fixture("three-chimneys-funtastic.html"), {
    name: "Funtastic",
    sourceUrl: "https://www.threechimneys.com/horse/funtastic/",
  });
  assert.equal(parsed.feeDollars, 5000);
});

test("Darley, Lane's End, Airdrie, Future Fortunes, High Point, Hill 'n' Dale, and Clear Creek read only their scoped fee field", () => {
  assert.equal(
    parseStallionStudFee(fixture("darley-codys-wish.html"), {
      name: "Cody's Wish",
      sourceUrl: "https://www.darleyamerica.com/stallions/our-stallions/codys-wish",
    }).feeDollars,
    55000,
  );
  assert.equal(
    parseStallionStudFee(fixture("lanes-end-up-to-the-mark.html"), {
      name: "Up To The Mark",
      sourceUrl: "https://www.lanesend.com/uptothemark",
    }).feeDollars,
    25000,
  );
  assert.equal(
    parseStallionStudFee(fixture("airdrie-mage.html"), {
      name: "Mage",
      sourceUrl: "https://www.airdriestud.com/horse/mage/",
    }).feeDollars,
    15000,
  );
  assert.equal(
    parseStallionStudFee(fixture("future-fortunes-dashin-dynamo.html"), {
      name: "Dashin Dynamo",
      sourceUrl: "https://www.futurefortunesinc.com/stallions/dashin-dynamo/",
    }).feeDollars,
    1750,
  );
  assert.equal(
    parseStallionStudFee(fixture("future-fortunes-aspecial-firewater.html"), {
      name: "Aspecial Firewater",
      sourceUrl: "https://www.futurefortunesinc.com/stallions/aspecial-firewater/",
    }).feeDollars,
    2000,
  );
  assert.equal(
    parseStallionStudFee(fixture("highpoint-vs-code-red.html"), {
      name: "VS Code Red",
      sourceUrl: "https://highpointperformance.com/portfolio-items/vs-code-red/",
    }).feeDollars,
    5000,
  );
  assert.equal(
    parseStallionStudFee(fixture("hillndale-army-mule.html"), {
      name: "Army Mule",
      sourceUrl: "https://www.hillndalefarms.com/army-mule",
    }).feeDollars,
    25000,
  );
  assert.equal(
    parseStallionStudFee(fixture("clearcreek-clearly-now-ambiguous.html"), {
      name: "Clearly Now",
      sourceUrl: "https://www.clearcreekstud.com/clearly-now/",
    }).feeDollars,
    null,
  );
  assert.equal(
    parseStallionStudFee(fixture("clearcreek-clearly-now.html"), {
      name: "Clearly Now",
      sourceUrl: "https://www.clearcreekstud.com/clearly-now/",
    }).feeDollars,
    3500,
  );
});

test("GitHub Actions runs the stallion stud-fee fixture tests on every pull request", () => {
  const checks = fs.readFileSync(path.join(__dirname, "../.github/workflows/checks.yml"), "utf8");
  const dedicated = fs.readFileSync(path.join(__dirname, "../.github/workflows/stallion-stud-fee.yml"), "utf8");
  assert.match(checks, /pull_request:/);
  assert.match(checks, /npm test/);
  assert.match(dedicated, /pull_request:/);
  assert.match(dedicated, /tests\/stallion_stud_fee\.test\.cjs/);
  assert.match(dedicated, /tests\/fixtures\/stallion-fees/);
});
