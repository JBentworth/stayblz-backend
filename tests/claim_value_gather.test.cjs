const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const share = require("../dist/lib/horseShare");
const gather = require("../dist/lib/claimValueGather");

const jay = "c3333333-3333-4333-8333-333333333333";
const ann = "a1111111-1111-4111-8111-111111111111";

let database, db, server, origin, admin, member;
let scratched = false;
let blockPedigree = false;
const urls = [];

describe("claim value gather", { concurrency: 1 }, () => {

function page(body) {
  return new Response(body, { status: 200, headers: { "content-type": "text/html" } });
}

function entries() {
  const scratch = scratched ? "SCR" : "";
  return `
    <h2><a class="race-header" href="/race/2">Race #2 <time datetime="2026-12-20T20:00:00Z">1:00 PM</time></a></h2>
    <div>
      <div class="race-distance">6F Dirt $55,000 Claiming</div>
      <div class="race-restrictions"></div>
      <div class="race-purse">Purse: $28,000</div>
    </div>
    <table>
      <tr><th>Pgm</th><th>Horse</th></tr>
      <tr>
        <td data-label="Program Number: 3">3</td>
        <td data-label="Horse"><a class="horse-link" href="/horse/Value_Filly">Value Filly</a><p>Army Mule</p></td>
        <td class="table-entries-scratch-col">${scratch}</td>
        <td data-label="Trainer / Jockey"><p>Jane Trainer</p><p>Joe Jockey</p></td>
      </tr>
      <tr>
        <td data-label="Program Number: 4">4</td>
        <td data-label="Horse"><a class="horse-link" href="/horse/No_Future">No Future</a> Also-eligible<p>Some Sire</p></td>
        <td class="table-entries-scratch-col"></td>
        <td data-label="Trainer / Jockey"><p>Ann Trainer</p><p>Bob Jockey</p></td>
      </tr>
    </table>
    <h2><a class="race-header" href="/race/3">Race #3 <time datetime="2026-12-20T21:00:00Z">2:00 PM</time></a></h2>
    <div><div class="race-distance">870Y $10,000 Claiming</div></div>
    <table><tr><td data-label="Horse"><a class="horse-link" href="/horse/Quarter">Quarter</a></td></tr></table>
    <h2><a class="race-header" href="/race/4">Race #4</a></h2>
    <div><div class="race-distance">6F Dirt Allowance</div></div>
    <table><tr><td data-label="Horse"><a class="horse-link" href="/horse/Allowance">Allowance Horse</a></td></tr></table>
  `;
}

function pedigree(name, sex, year, record, ancestors, black, sale) {
  const rows = [
    "<td>fresh look</td>",
    `<td>${name} (USA) b. ${sex}, ${year}</td>`,
    `<td>${record} ( CLOSE )</td>`,
    ...ancestors.map((item) => `<td>${item} (USA)</td>`),
    black ? `<td>${black}</td>` : "",
    sale ? `<td>${sale}</td>` : "",
    "<td>Family Summary</td>",
  ].filter(Boolean);
  return `<table><tr>${rows.join("</tr><tr>")}</tr></table>`;
}

function horsePage(sex, date) {
  return `<div>Sex: ${sex}</div><table><tr><td>${date}</td><td>GP</td></tr></table>`;
}

function hostName(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function equibaseHost(url) {
  const host = hostName(url);
  return host === "equibase.com" || host.endsWith(".equibase.com");
}

before(async () => {
  gather.setClaimValueFetch(async (url) => {
    const target = String(url);
    urls.push(target);
    const host = hostName(target);
    if (equibaseHost(target)) return new Response("no", { status: 200 });
    if (host === "entries.horseracingnation.com") return page(entries());
    if (host === "www.horseracingnation.com" && target.endsWith("/horse/Value_Filly")) return page(horsePage("Filly", "11/26/26"));
    if (host === "www.horseracingnation.com" && target.endsWith("/horse/No_Future")) return page(horsePage("Gelding", "08/01/26"));
    if (blockPedigree && host === "www.pedigreequery.com") return new Response("Access Denied", { status: 403 });
    if (target.endsWith("/value+filly")) {
      return page(pedigree("VALUE FILLY", "F", 2023, "11 sts: 3-5-3 $246,446", ["ARMY MULE", "PARTY LIKE GRANDMA", "FRIESAN FIRE", "WAR STYLE", "DESERT PARTY"], "At 3: 3rd Mike Lee S.", "KEESEP'24 $9,000"));
    }
    if (target.endsWith("/party+like+grandma")) {
      return page(pedigree("PARTY LIKE GRANDMA", "M", 2014, "15 Starts: 3 - 3 - 5, $272,495", ["DESERT PARTY", "OLD DAM", "A", "B", "C"], "At 2: 1st Seeking the Ante S.", ""));
    }
    if (target.endsWith("/no+future")) {
      return page(pedigree("NO FUTURE", "C", 2021, "4 sts: 0-0-0 $10,000", ["SOME SIRE", "OTHER DAM", "A SIRE", "A DAM", "DAM SIRE"], "", ""));
    }
    if (target.endsWith("/other+dam")) {
      return page(pedigree("OTHER DAM", "M", 2016, "6 Starts: 1 - 0 - 0, $40,000", ["DAM SIRE", "NEXT", "A", "B", "C"], "At 3: 2nd Other Stakes.", ""));
    }
    return new Response("not found", { status: 404 });
  });
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, email, first, last] of [
    [ann, "ann@example.test", "Ann", "Archer"],
    [jay, "jay@example.test", "Jay", "Admin"],
  ]) {
    await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
  }
  member = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  gather.setClaimValueFetch(null);
  for (const session of [member, admin]) auth.destroySession(session);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, who } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { ...(who ? { Authorization: "Bearer " + who } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const type = response.headers.get("content-type") || "";
  return { status: response.status, data: type.includes("json") ? await response.json() : null };
}

test("parsers read Danny's page shapes and never treat Equibase as a source", () => {
  const runners = gather.parseHrnClaimCard(entries());
  assert.deepEqual(runners.map((runner) => runner.horse), ["Value Filly", "No Future"]);
  assert.equal(runners[0].claimingPrice, 55000);
  assert.equal(runners[0].postMt, "Sun Dec 20 1:00 PM MT");
  assert.equal(runners[0].trainer, "Jane Trainer");
  assert.equal(runners[1].alsoEligible, true);
  assert.equal(gather.claimValueSourceAllowed("https://www.equibase.com/profiles/Results.cfm?type=Horse&refno=1"), false);
  assert.equal(gather.claimValueSourceAllowed("https://www.pedigreequery.com/value+filly"), true);
  const parsed = gather.parsePedigreeQuery(pedigree("VALUE FILLY", "F", 2023, "11 sts: 3-5-3 $246,446", ["ARMY MULE", "PARTY LIKE GRANDMA", "FRIESAN FIRE", "WAR STYLE", "DESERT PARTY"], "At 3: 3rd Mike Lee S.", "KEESEP'24 $9,000"));
  assert.equal(parsed.sire, "Army Mule");
  assert.equal(parsed.dam, "Party Like Grandma");
  assert.equal(parsed.damSire, "Desert Party");
  assert.equal(parsed.sexLetter, "F");
  assert.equal(parsed.earningsUsd, 246446);
  assert.equal(parsed.maxSaleUsd, 9000);
  assert.equal(parsed.ownBlackType, "At 3: 3rd Mike Lee S.");
  const gelding = gather.parseHrnHorse(horsePage("Gelding", "08/01/26"));
  assert.equal(gelding.sex, "gelding");
  assert.equal(gelding.lastStartDate, "2026-08-01");
});

test("an admin gather saves public value and a later run reuses static facts", async () => {
  const denied = await call("/api/claim-game/value-gather", { method: "POST", who: member, body: { cards: [{ slug: "delta-downs", date: "2026-12-20" }] } });
  assert.equal(denied.status, 403);
  const saved = await call("/api/claim-game/value-gather", {
    method: "POST",
    who: admin,
    body: { cards: [{ slug: "delta-downs", date: "2026-12-20", track: "Delta Downs" }] },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.equibase, "not requested");
  assert.equal(saved.data.notChecked.includes("vet's list"), true);
  assert.equal(urls.some((url) => equibaseHost(url)), false);
  assert.equal(saved.data.saved, 2);

  const id = share.formfavShareId({ code: "gallops", name: "Value Filly" });
  const profile = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(profile.status, 200);
  assert.equal(profile.data.stored, true);
  assert.equal(profile.data.unavailable, false);
  assert.equal(profile.data.pedigree, "Army Mule × Party Like Grandma (Desert Party)");
  assert.equal(profile.data.nameLine, "Value Filly (Army Mule × Party Like Grandma (Desert Party))");
  assert.equal(profile.data.sex, "filly");
  assert.equal(profile.data.gelding, false);
  assert.equal(profile.data.breedingFutureLabel, "Breeding-future prospect");
  assert.equal(profile.data.age, 3);
  assert.match(profile.data.followPath, /^\/h\/ff_.+\?promptFollow=1$/);
  const start = profile.data.entries[0];
  assert.equal(start.claimingPrice, 55000);
  assert.equal(start.earningsUsd, 246446);
  assert.equal(start.earningsToTag, 4.5);
  assert.equal(start.earningsComparedWithTag, "Career earnings $246,446 (4.5x the $55,000 tag)");
  assert.equal(start.salesHistory.maxSalePriceUsd, 9000);
  assert.equal(start.saleToTag, 0.2);
  assert.equal(start.ownBlackType.text, "At 3: 3rd Mike Lee S.");
  assert.equal(start.firstDamBlackType.text, "At 2: 1st Seeking the Ante S.");
  assert.equal(start.longLayoff, false);
  assert.equal(start.vetsList.status, "Not checked");
  assert.equal(start.scratched, false);

  const geldingId = share.formfavShareId({ code: "gallops", name: "No Future" });
  const gelding = await call("/api/public/horses/" + encodeURIComponent(geldingId) + "/claim-value");
  assert.equal(gelding.data.gelding, true);
  assert.equal(gelding.data.breedingFutureLabel, "GELDING — NO BREEDING FUTURE");
  assert.match(gelding.data.sexLine, /GELDING — NO BREEDING FUTURE/);
  assert.match(gelding.data.sexLine, /PedigreeQuery listed colt\/horse/);
  assert.equal(gelding.data.pedigree, "Some Sire × Other Dam (Dam Sire)");
  assert.equal(gelding.data.entries[0].alsoEligible, true);
  assert.equal(gelding.data.entries[0].longLayoff, true);
  assert.equal(gelding.data.entries[0].vetsList.status, "Not checked");

  const beforeRefresh = urls.length;
  scratched = true;
  blockPedigree = true;
  const again = await call("/api/claim-game/value-gather", {
    method: "POST",
    who: admin,
    body: { cards: [{ slug: "delta-downs", date: "2026-12-20", track: "Delta Downs" }] },
  });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  assert.equal(again.data.reused >= 1, true);
  assert.equal(again.data.blocked.some((url) => hostName(url) === "www.pedigreequery.com"), true);
  assert.equal(urls.slice(beforeRefresh).some((url) => equibaseHost(url)), false);
  const refreshed = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(refreshed.data.pedigree, "Army Mule × Party Like Grandma (Desert Party)");
  assert.equal(refreshed.data.sex, "filly");
  assert.equal(refreshed.data.entries[0].scratched, true);
  assert.equal(refreshed.data.entries[0].earningsUsd, 246446);
  assert.equal(refreshed.data.entries[0].firstDamBlackType.text, "At 2: 1st Seeking the Ante S.");
  const stillGelding = await call("/api/public/horses/" + encodeURIComponent(geldingId) + "/claim-value");
  assert.equal(stillGelding.data.gelding, true);
  assert.equal(stillGelding.data.pedigree, "Some Sire × Other Dam (Dam Sire)");
});

test("saved horse records are stored without fetching, and a vet result in the file stays Not checked", async () => {
  const beforeCount = urls.length;
  gather.setClaimValueFetch(async () => {
    throw new Error("a saved record must not fetch a page");
  });
  const saved = await call("/api/claim-game/value-gather", {
    method: "POST",
    who: admin,
    body: {
      records: [
        {
          identity: { horse: "Cache Mare", age_2026: 4, hrn_url: "https://www.horseracingnation.com/horse/Cache_Mare", equibase_status: "verified" },
          pedigree: { sire: "Into Mischief", dam: "Compelled", dam_sire: "War Front" },
          sex: { value: "mare", sex_line: "Sex: MARE — breeding-future prospect.", breeding_future_category: "breeding_future", is_gelding: false },
          stayblz: { source: "https://api.stayblz-app.com/api/public/racing-horses/share?code=gallops&name=Cache%20Mare" },
          value_evidence: {
            own_black_type: { confirmed: true, text: "At 3: 1st Test S." },
            first_dam: { dam_name: "Compelled", dam_black_type_confirmed: true, dam_black_type_text: "At 2: 1st Juvenile Filly Turf S.", checked: true },
            record_and_earnings: { record: "8 sts: 2-1-0", earnings_usd: 180000 },
            sales_history: { sales_pq: "KEESEP'22 $40,000", max_sale_price_usd: 40000 },
          },
          risk_flags: { vets_list: { checked: true, on_list: true, status_note: "invented" }, layoff: { checked: true, method: "HRN horse profile past performances", last_start_date: "2026-11-01" } },
          entries_snapshot: [{ track: "Gulfstream Park", date: "2026-12-20", race: 5, claiming_price: 75000, tier: "$50k+", trainer: "Mark E. Casse", entries_source: "https://entries.horseracingnation.com/entries-results/gulfstream-park/2026-12-20" }],
        },
      ],
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.fromCache, true);
  assert.equal(saved.data.equibase, "not requested");
  assert.equal(urls.length, beforeCount);
  const id = share.formfavShareId({ code: "gallops", name: "Cache Mare" });
  const profile = await call("/api/public/horses/" + encodeURIComponent(id) + "/claim-value");
  assert.equal(profile.data.stored, true);
  assert.equal(profile.data.pedigree, "Into Mischief × Compelled (War Front)");
  assert.equal(profile.data.sex, "mare");
  assert.equal(profile.data.breedingFutureLabel, "Breeding-future prospect");
  assert.equal(profile.data.entries[0].earningsUsd, 180000);
  assert.equal(profile.data.entries[0].earningsToTag, 2.4);
  assert.equal(profile.data.entries[0].ownBlackType.text, "At 3: 1st Test S.");
  assert.equal(profile.data.entries[0].firstDamBlackType.text, "At 2: 1st Juvenile Filly Turf S.");
  assert.equal(profile.data.entries[0].vetsList.status, "Not checked");
  assert.equal(profile.data.entries[0].vetsList.onList, null);
  assert.equal(profile.data.entries[0].longLayoff, false);
  const row = await supabase.from("claim_game_value_entries").select("equibase_status").eq("horse_name", "Cache Mare").maybeSingle();
  assert.equal(row.data.equibase_status, "not verified");
});
});
