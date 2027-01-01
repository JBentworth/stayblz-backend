const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_BARN_ASSISTANT = "on";

const assistant = require("../dist/lib/barnAssistant");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
let database, db, stableA;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2)", [ann, "ann@example.test"]);
  await db.query("insert into accounts(id, email, display_name) values ($1, $2, 'Ann Archer') on conflict (id) do nothing", [ann, "ann@example.test"]).catch(() => undefined);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query(
    "insert into member_horses(stable_id, tracking, inventory, created_by) values ($1, '{}', $2, $3)",
    [stableA, { horseName: "Golden Gate" }, ann],
  );
});

after(async () => {
  delete process.env.FEATURE_BARN_ASSISTANT;
  delete process.env.BARN_PHOTO_TEXT;
  await database.close();
});

test("a whiteboard photo adds the horse names Anna reads", async () => {
  process.env.BARN_PHOTO_TEXT = "Golden Gate\nSeabiscuit";
  const turn = await assistant.runAssistantTurn({
    stableId: stableA,
    userId: ann,
    user: { id: ann, role: "admin" },
    message: "Please read this photo.",
    attachments: [{ type: "image", dataUrl: pixel }],
    betaFree: true,
  });
  assert.match(turn.reply, /Golden Gate/);
  assert.match(turn.reply, /Seabiscuit/);
});

test("a vet bill photo waits for confirm before a charge is saved", async () => {
  process.env.BARN_PHOTO_TEXT = "Golden Gate exam $120";
  const turn = await assistant.runAssistantTurn({
    stableId: stableA,
    userId: ann,
    user: { id: ann, role: "admin" },
    message: "Read this vet bill",
    attachments: [{ type: "image", dataUrl: pixel }],
    betaFree: true,
  });
  assert.match(turn.reply, /photo/);
  assert.equal(turn.pendingAction?.kind, "save_pass_through");
  const charges = await db.query("select id from billing_charges where stable_id=$1", [stableA]);
  assert.equal(charges.rows.length, 0);
  const confirmed = await assistant.confirmAssistantAction(stableA, ann, turn.pendingAction.id, { ip: null, userAgent: null });
  assert.ok(confirmed);
  const saved = await db.query("select description, amount_cents from billing_charges where stable_id=$1", [stableA]);
  assert.equal(saved.rows.length, 1);
  assert.equal(Number(saved.rows[0].amount_cents), 12000);
});

test("an unreadable photo does not invent horses or charges", async () => {
  process.env.BARN_PHOTO_TEXT = "";
  const turn = await assistant.runAssistantTurn({
    stableId: stableA,
    userId: ann,
    user: { id: ann, role: "admin" },
    message: "Please read this photo.",
    attachments: [{ type: "image", dataUrl: pixel }],
    betaFree: true,
  });
  assert.match(turn.reply, /couldn't read/);
  assert.equal(turn.pendingAction, null);
});

void auth;
