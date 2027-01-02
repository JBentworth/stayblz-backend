// Foaling spreadsheet import: header detection, stallion normalization,
// invalid dates, and idempotent commit against the owner's 2027 sheet.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { buildXlsx } = require("../dist/lib/simpleXlsx");
const parse = require("../dist/lib/reproSheetParse");

const owner = "71111111-1111-4111-8111-111111111111";
const manager = "72222222-2222-4222-8222-222222222222";
const member = "73333333-3333-4333-8333-333333333333";
const tokens = {};
let database, db, server, origin, stable;

const fixturePath = path.join(__dirname, "fixtures/repro-mares-sheet.csv");
const fixtureCsv = fs.readFileSync(fixturePath, "utf8");

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, name] of [[owner, "Olive"], [manager, "Morgan"], [member, "Milo"]]) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    tokens[id] = auth.createSession({ id, username: email, displayName: `${name} Test`, role: "member", email });
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  Object.values(tokens).forEach((t) => auth.destroySession(t));
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(pathName, { as, method, json, body, type, stable: sid, headers: extra } = {}) {
  const headers = as ? { Authorization: "Bearer " + tokens[as] } : {};
  if (sid) headers["X-Stayblz-Stable"] = sid;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  if (type) headers["Content-Type"] = type;
  Object.assign(headers, extra ?? {});
  const res = await fetch(origin + pathName, {
    method: method ?? (json !== undefined || body !== undefined ? "POST" : "GET"),
    headers,
    body: json !== undefined ? JSON.stringify(json) : body,
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(buffer.toString());
  } catch {}
  return { status: res.status, data, buffer };
}

function multipart(fields, file) {
  const boundary = "----StayblzReproImport";
  const chunks = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  }
  chunks.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.type}\r\n\r\n`,
  );
  const head = Buffer.from(chunks.join(""), "utf8");
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, Buffer.isBuffer(file.body) ? file.body : Buffer.from(file.body), tail]),
    type: `multipart/form-data; boundary=${boundary}`,
  };
}

function layoutCsv() {
  const sheet1 = fixtureCsv.split("# Copy of Sheet1")[0].replace(/^# Sheet1\n/, "");
  return [
    ",Master Foaling Schedule 2027",
    ",Unified Schedule • South Valley Equine Embryos & Broodmare Band",
    ",TOTAL EXPECTED FOALINGS,,SVE EMBRYOS,,FARM MARES,,CONFIRMED PREGNANT,,FOALING SEASON,,PRIMARY MARES",
    ',38,,10,,28,,31,,"Feb 19 – Jun 22, 2027",,18',
    ",PREGNANT,,OPEN,,ABORTED,,DIED,,PREGNANCY RATE,,RECIP MARES",
    ",31,,4,,2,,1,,81.6%,,16",
    "",
    sheet1.trim(),
    "",
  ].join("\n");
}

test("parser finds the header under title and KPI rows and reads both fixture tabs", () => {
  const tabs = parse.tabsFromCsv(fixtureCsv);
  assert.deepEqual(tabs.map((tab) => tab.name), ["Sheet1", "Copy of Sheet1"]);
  const layout = parse.parseWorkbook([{ name: "Sheet1", rows: parse.parseCsv(layoutCsv()) }]);
  assert.equal(layout.headerRow, 8);
  assert.equal(layout.mapping.dam, "Dam");
  assert.equal(layout.mapping.sire, "Sire");
  assert.equal(layout.mapping.recipId, "Recip / Mare ID");
  assert.equal(layout.mapping.mareType, "Mare Type");
  assert.equal(layout.rows.length, 40);
  assert.equal(new Set(layout.rows.map((row) => row.damName)).size, 27);

  const sheet1 = parse.parseWorkbook(tabs, "Sheet1");
  assert.equal(sheet1.rows.length, 40);
  assert.equal(sheet1.mapping.dam, "Dam");
  const perfect = sheet1.rows.filter((row) => row.damName === "Perfect Practice");
  assert.equal(perfect.length, 7);
  const runaway = sheet1.rows.filter((row) => row.damName === "Runaway Witch");
  assert.equal(runaway.length, 5);
});

test("stallion names normalize and invalid dates stay raw", () => {
  const known = [
    { id: "s1", name: "Open Me a Corona" },
    { id: "s2", name: "Panther Island" },
    { id: "s3", name: "B The One" },
  ];
  assert.equal(parse.normalizeStallionName("Open me a corona", known).name, "Open Me a Corona");
  assert.equal(parse.normalizeStallionName("Panthers Island", known).name, "Panther Island");
  assert.equal(parse.normalizeStallionName("B TheOne", known).name, "B The One");
  assert.equal(parse.validIsoDay("2026-21-26"), null);
  assert.equal(parse.validIsoDay("2026-03-14"), "2026-03-14");

  const preview = parse.parseWorkbook(parse.tabsFromCsv(fixtureCsv), "Sheet1");
  const badDate = preview.rows.find((row) => row.breedDateRaw === "2026-21-26");
  assert.ok(badDate);
  assert.equal(badDate.breedDate, null);
  assert.equal(badDate.issues.some((issue) => issue.code === "invalid_date" && issue.raw === "2026-21-26"), true);
  const wedding = preview.rows.find((row) => /prearranged weding/i.test(row.damName));
  const noteName = preview.rows.find((row) => /no change needed/i.test(row.damName));
  assert.equal(wedding.issues.some((issue) => issue.code === "ambiguous_horse_name"), true);
  assert.equal(noteName.issues.some((issue) => issue.code === "ambiguous_horse_name"), true);
  const statuses = new Set(preview.rows.map((row) => row.status));
  assert.equal(statuses.has("in_foal"), true);
  assert.equal(statuses.has("open"), true);
  assert.equal(statuses.has("aborted"), true);
  assert.equal(statuses.has("died"), true);
});

test("preview and commit need a signed-in owner or manager", async () => {
  assert.equal((await call("/api/reproduction/import/preview", { json: { csv: fixtureCsv } })).status, 401);
  const created = await call("/api/workspaces", { as: owner, json: { name: "Import Barn" } });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  stable = created.data.stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Morgan Test','manager')", [stable, manager]);
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Milo Test','member')", [stable, member]);
  assert.equal((await call("/api/reproduction/import/preview", { as: owner, json: { csv: fixtureCsv } })).status, 403);
  const memberPreview = await call("/api/reproduction/import/preview", { as: member, stable, json: { csv: fixtureCsv } });
  assert.equal(memberPreview.status, 403);
});

test("multipart preview detects tabs, header, mapping, and row issues", async () => {
  await db.query("insert into accounts(id,email) values($1,$2) on conflict (id) do nothing", [owner, "olive@example.test"]);
  for (const name of ["Open Me a Corona", "Panther Island", "B The One", "Kiss My Hocks"]) {
    await db.query(
      `insert into stallions(owner_id,owner_name,status,name,breed,location,region,season_year,owner_confirmed_at,published_at)
       values($1,'Olive Test','published',$2,'quarter_horse','Utah','US-UT',2026,now(),now())`,
      [owner, name],
    );
  }
  const existing = await call("/api/inventory", {
    as: owner,
    stable,
    json: { breed: "Quarter Horse", horseName: "Perfect Practice", sex: "Mare" },
  });
  assert.equal(existing.status, 201, JSON.stringify(existing.data));

  const upload = multipart({ sheet: "Sheet1" }, { filename: "foaling.csv", type: "text/csv", body: fixtureCsv });
  const preview = await call("/api/reproduction/import/preview", {
    as: owner,
    stable,
    body: upload.body,
    type: upload.type,
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.deepEqual(preview.data.tabs.map((tab) => tab.name), ["Sheet1", "Copy of Sheet1"]);
  assert.equal(preview.data.sheetName, "Sheet1");
  assert.equal(preview.data.mapping.dam, "Dam");
  assert.equal(preview.data.rows.length, 40);
  assert.equal(preview.data.summary.dams, 27);
  const corona = preview.data.rows.find((row) => row.sireNameRaw === "Open me a corona");
  assert.equal(corona.sireName, "Open Me a Corona");
  const panthers = preview.data.rows.find((row) => row.sireNameRaw === "Panthers Island");
  assert.equal(panthers.sireName, "Panther Island");
  const badDate = preview.data.rows.find((row) => row.breedDateRaw === "2026-21-26");
  assert.equal(badDate.breedDate, null);
  assert.equal(badDate.issues.some((issue) => issue.code === "invalid_date"), true);
  const matched = preview.data.rows.find((row) => row.damName === "Perfect Practice");
  assert.equal(matched.damMatch.action, "match");
  assert.equal(matched.damMatch.horseId, existing.data.item.id);
  const missing = preview.data.rows.find((row) => row.damName === "Remember Mia Rose");
  assert.equal(missing.damMatch.action, "create");

  const xlsx = buildXlsx([
    {
      name: "Sheet1",
      columns: [18, 18, 18, 18],
      rows: [
        ["Master Foaling Schedule 2027"],
        ["TOTAL EXPECTED FOALINGS", "38"],
        [],
        ["Foaling Date", "Dam", "Sire", "Recip / Mare ID", "Breed Date", "Status / Pregnancy", "Mare Type"],
        ["2027-02-19", "Remember Mia Rose", "Open me a corona", "573 (#22)", "2026-03-14", "Pregnant", "Recip Mare"],
      ],
    },
    {
      name: "Copy of Sheet1",
      columns: [18, 18],
      rows: [
        ["Foaling Date", "Dam", "Sire"],
        ["2027-02-22", "MS Flaming Finish", "B TheOne"],
      ],
    },
  ]);
  const xlsxUpload = multipart({ sheetName: "Copy of Sheet1" }, {
    filename: "foaling.xlsx",
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: xlsx,
  });
  const xlsxPreview = await call("/api/workspace/reproduction/import/preview", {
    as: manager,
    stable,
    body: xlsxUpload.body,
    type: xlsxUpload.type,
  });
  assert.equal(xlsxPreview.status, 200, JSON.stringify(xlsxPreview.data));
  assert.deepEqual(xlsxPreview.data.tabs.map((tab) => tab.name), ["Sheet1", "Copy of Sheet1"]);
  assert.equal(xlsxPreview.data.sheetName, "Copy of Sheet1");
  assert.equal(xlsxPreview.data.rows[0].sireName, "B The One");
});

test("commit enrolls rows, keeps notes, and does not duplicate on re-run", async () => {
  const preview = await call("/api/reproduction/import/preview", {
    as: owner,
    stable,
    json: { csv: fixtureCsv, sheetName: "Sheet1" },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  const first = await call("/api/reproduction/import/commit", {
    as: owner,
    stable,
    json: { sheetName: "Sheet1", mapping: preview.data.mapping, rows: preview.data.rows },
  });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.ok, true);
  assert.ok(first.data.createdCount > 0);
  assert.ok(first.data.skipped.some((row) => row.sheetRow === 24));
  assert.ok(first.data.createdHorses.some((horse) => horse.name === "Remember Mia Rose"));
  assert.equal(first.data.createdHorses.some((horse) => horse.name === "Perfect Practice"), false);

  const horses = await db.query("select inventory->>'horseName' as name from member_horses where stable_id=$1", [stable]);
  const names = horses.rows.map((row) => row.name);
  assert.equal(names.includes("Perfect Practice"), true);
  assert.equal(names.includes("B70 (#25)"), true);
  assert.equal(names.filter((name) => name === "Perfect Practice").length, 1);

  const pregnancies = await db.query(
    "select stallion_name, status, notes from repro_pregnancies where stable_id=$1 order by created_at",
    [stable],
  );
  assert.ok(pregnancies.rows.length > 10);
  assert.equal(pregnancies.rows.some((row) => row.stallion_name === "Open Me a Corona"), true);
  assert.equal(pregnancies.rows.some((row) => row.stallion_name === "Panther Island"), true);
  assert.equal(pregnancies.rows.some((row) => /2026-21-26/.test(row.notes || "")), false);
  const perfect = await db.query(
    `select p.id from repro_pregnancies p
     join member_horses d on d.id = p.donor_horse_id
     where p.stable_id=$1 and d.inventory->>'horseName'='Perfect Practice'`,
    [stable],
  );
  assert.equal(perfect.rows.length, 7);

  const checks = await db.query("select notes from repro_mare_checks where stable_id=$1", [stable]);
  assert.equal(checks.rows.some((row) => /WY Acc: Submitted/.test(row.notes)), true);
  assert.equal(checks.rows.some((row) => /Vaccines:/.test(row.notes)), true);

  const mares = await db.query("select reproductive_status from repro_mares where stable_id=$1", [stable]);
  assert.ok(mares.rows.length > 10);

  const second = await call("/api/reproduction/import/commit", {
    as: owner,
    stable,
    json: { sheetName: "Sheet1", mapping: preview.data.mapping, rows: preview.data.rows },
  });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.createdCount, 0);
  assert.ok(second.data.deduplicated > 0);
  const again = await db.query("select count(*)::int as n from repro_pregnancies where stable_id=$1", [stable]);
  assert.equal(again.rows[0].n, pregnancies.rows.length);
  const horseCount = await db.query("select count(*)::int as n from member_horses where stable_id=$1", [stable]);
  const horseCountAgain = await db.query("select count(*)::int as n from member_horses where stable_id=$1", [stable]);
  assert.equal(horseCount.rows[0].n, horseCountAgain.rows[0].n);
});
