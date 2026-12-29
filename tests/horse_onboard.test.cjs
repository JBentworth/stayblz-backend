// Bulk horse onboarding from owner-provided names, spreadsheets, and papers photos.
// Tests never call live Gemini. Papers parsing uses a fetch stub and must not search the web.
const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
process.env.GEMINI_API_KEY = "test-gemini-key";
process.env.GEMINI_MODEL = "gemini-3.8-flash";
process.env.HORSE_ONBOARD_GEMINI_TIMEOUT_MS = "5000";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const {
  parseHorseNameList,
  parseHorseSpreadsheetText,
  setHorseOnboardFetch,
} = require("../dist/lib/horseOnboard");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";

function jpegBytes() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function storedZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const localFull = Buffer.concat([local, nameBuf, data]);
    locals.push(localFull);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localFull.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, end]);
}

function xlsxWithRows(rows) {
  const strings = [];
  const indexOf = (value) => {
    const found = strings.indexOf(value);
    if (found >= 0) return found;
    strings.push(value);
    return strings.length - 1;
  };
  const sheetRows = rows
    .map((row, r) => {
      const cells = row
        .map((value, c) => {
          const col = String.fromCharCode(65 + c);
          return `<c r="${col}${r + 1}" t="s"><v>${indexOf(String(value))}</v></c>`;
        })
        .join("");
      return `<row r="${r + 1}">${cells}</row>`;
    })
    .join("");
  const shared = strings.map((value) => `<si><t>${value}</t></si>`).join("");
  return storedZip({
    "xl/sharedStrings.xml": `<sst>${shared}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}

describe("horse onboard", { concurrency: 1 }, () => {
  let database;
  let db;
  let server;
  let origin;
  let owner;
  let other;
  let geminiCalls = 0;
  let lastGeminiBody = null;
  const originalFetch = global.fetch;

  before(async () => {
    global.fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.hostname === "127.0.0.1" || target.hostname === "localhost") return originalFetch(url, init);
      if (target.hostname === "generativelanguage.googleapis.com") {
        geminiCalls += 1;
        lastGeminiBody = JSON.parse(String(init.body ?? "{}"));
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        assert.equal(lastGeminiBody.tools, undefined);
        const prompt = String(lastGeminiBody.contents?.[0]?.parts?.[0]?.text ?? "");
        assert.match(prompt, /Do not search the web/);
        assert.match(prompt, /Do not fill a blank from memory/);
        assert.doesNotMatch(prompt, /Equibase|AQHA|Google Search/i);
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        horses: [
                          {
                            name: "Paper Horse",
                            breed: "Quarter Horse",
                            sex: "mare",
                            foaledYear: 2018,
                            color: "Sorrel",
                            sire: "Printed Sire",
                            dam: "Printed Dam",
                            damSire: null,
                            registrationNumber: "12345",
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error("unexpected host " + target.hostname);
    };
    setHorseOnboardFetch(global.fetch);
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4, status='active' where id=$1", [id, email, first, last]);
    }
    await db.query("insert into owner_horses (owner_id, name, breed) values ($1, 'Already Mine', 'Thoroughbred')", [ann]);
    owner = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    global.fetch = originalFetch;
    setHorseOnboardFetch(null);
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.HORSE_ONBOARD_GEMINI_TIMEOUT_MS;
    for (const session of [owner, other]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function post(path, who, body) {
    const response = await fetch(origin + path, {
      method: "POST",
      headers: { ...(who ? { Authorization: "Bearer " + who } : {}), "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  }

  test("a pasted name list needs only names", () => {
    const parsed = parseHorseNameList("Hard to Politic\n\n- Legyndary Dynasty\nHard to Politic");
    assert.deepEqual(
      parsed.drafts.map((row) => row.name),
      ["Hard to Politic", "Legyndary Dynasty", "Hard to Politic"],
    );
    assert.equal(parsed.drafts[0].breed, "");
  });

  test("a spreadsheet keeps printed columns and skips blank names", () => {
    const parsed = parseHorseSpreadsheetText("Horse Name,Sire,Dam,Year\nNotin Missing Here,Kvn Corona,Missmerizing,2022\n,Skip,Me,2020\n");
    assert.equal(parsed.drafts.length, 1);
    assert.equal(parsed.drafts[0].name, "Notin Missing Here");
    assert.equal(parsed.drafts[0].sire, "Kvn Corona");
    assert.equal(parsed.drafts[0].foaledYear, 2022);
    assert.equal(parsed.skipped[0].reason, "No horse name.");
  });

  test("preview flags duplicates in the batch and against existing horses", async () => {
    const preview = await post("/api/horses/onboard/preview", owner, {
      source: "names",
      text: "Already Mine\nNew Horse\nNew Horse",
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.ownershipNote.includes("not proof of ownership"), true);
    assert.equal(preview.data.geminiUsed, false);
    assert.equal(preview.data.horses[0].duplicateOfExisting.name, "Already Mine");
    assert.equal(preview.data.horses[0].canSave, false);
    assert.equal(preview.data.horses[1].canSave, true);
    assert.equal(preview.data.horses[2].duplicateInBatch, true);
    const stranger = await post("/api/horses/onboard/preview", other, { source: "names", text: "Already Mine" });
    assert.equal(stranger.data.horses[0].duplicateOfExisting, null);
  });

  test("preview reads a CSV body and an XLSX upload", async () => {
    const csv = await post("/api/horses/onboard/preview", owner, {
      source: "spreadsheet",
      filename: "horses.csv",
      text: "name,breed\nCsv Horse,Quarter Horse\n",
    });
    assert.equal(csv.status, 200, JSON.stringify(csv.data));
    assert.equal(csv.data.horses[0].name, "Csv Horse");
    assert.equal(csv.data.horses[0].breed, "Quarter Horse");

    const xlsx = await post("/api/horses/onboard/preview", owner, {
      source: "spreadsheet",
      filename: "horses.xlsx",
      bodyBase64: xlsxWithRows([
        ["name", "sire"],
        ["Sheet Horse", "Sheet Sire"],
      ]).toString("base64"),
    });
    assert.equal(xlsx.status, 200, JSON.stringify(xlsx.data));
    assert.equal(xlsx.data.horses[0].name, "Sheet Horse");
    assert.equal(xlsx.data.horses[0].sire, "Sheet Sire");
  });

  test("papers photos are read by Gemini without web search", async () => {
    geminiCalls = 0;
    const preview = await post("/api/horses/onboard/preview", owner, {
      source: "papers",
      images: [{ mimeType: "image/jpeg", dataBase64: jpegBytes().toString("base64") }],
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(geminiCalls, 1);
    assert.equal(preview.data.geminiUsed, true);
    assert.equal(preview.data.horses[0].name, "Paper Horse");
    assert.equal(preview.data.horses[0].sire, "Printed Sire");
    assert.equal(preview.data.horses[0].registrationNumber, "12345");
    assert.equal(lastGeminiBody.tools, undefined);
    assert.ok(lastGeminiBody.contents[0].parts.some((part) => part.inlineData));
  });

  test("save accepts a name alone and skips duplicates unless asked", async () => {
    const saved = await post("/api/horses/onboard/save", owner, {
      horses: [{ name: "Name Only" }, { name: "Already Mine" }, { name: "Name Only" }],
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.saved.length, 1);
    assert.equal(saved.data.saved[0].horse.name, "Name Only");
    assert.equal(saved.data.saved[0].horse.breed, "");
    assert.deepEqual(
      saved.data.skipped.map((row) => row.reason),
      ["duplicate_existing", "duplicate_batch"],
    );
    const { rows } = await db.query("select name, breed, sire from owner_horses where owner_id=$1 and name='Name Only'", [ann]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].breed, "");
    assert.equal(rows[0].sire, "");
  });

  test("preview and save require sign-in", async () => {
    const preview = await post("/api/horses/onboard/preview", null, { source: "names", text: "No Session" });
    assert.equal(preview.status, 401);
    const save = await post("/api/horses/onboard/save", null, { horses: [{ name: "No Session" }] });
    assert.equal(save.status, 401);
  });
});
