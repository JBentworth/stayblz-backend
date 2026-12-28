const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_BARN_ASSISTANT = "on";

const setup = require("../dist/lib/barnAssistantSetup");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
let database, db, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
});

after(async () => {
  delete process.env.FEATURE_BARN_ASSISTANT;
  await database.close();
});

test("a whiteboard list adds horse names during setup", async () => {
  const next = await setup.continueSetup({
    stableId: stableA,
    userId: ann,
    email: "ann@example.test",
    message: "Whiteboard photo\nGolden Gate\nSeabiscuit",
  });
  assert.match(next.reply, /Golden Gate/);
  assert.equal(next.draft.horses.some((horse) => horse.name === "Golden Gate"), true);
});

test("parseHorseList ignores a billing status question", () => {
  const parsed = setup.parseHorseList("What's our current billing setup status and invoice summary?");
  assert.deepEqual(parsed, []);
  assert.deepEqual(setup.parseHorseList("Tiny Tina\nJes Golden").map((horse) => horse.name), ["Tiny Tina", "Jes Golden"]);
});
