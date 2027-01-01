const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const jay = "c3333333-3333-4333-8333-333333333333";

// Stayblz AI usage is counted for the current America/Denver billing month.
// Keep each seed on its original offset when that still falls in this month.
// Just after the month boundary, park the row a fraction of the way through
// the new month so the rows stay in range and keep their relative order.
const BILLING_MONTH_START = "(date_trunc('month', now() AT TIME ZONE 'America/Denver') AT TIME ZONE 'America/Denver')";
function monthSafeAgo(ago, slot) {
  return `greatest(now() - interval '${ago}', ${BILLING_MONTH_START} + ((now() - ${BILLING_MONTH_START}) * ${slot}))`;
}

describe("Stayblz AI usage breakdown and outcomes", { concurrency: 1 }, () => {
  let database, db, server, origin, member, other, admin;

  before(async () => {
    database = await installDatabase(supabase);
    db = database.db;
    for (const [id, email, first, last] of [
      [ann, "ann@example.test", "Ann", "Archer"],
      [ben, "ben@example.test", "Ben", "Bishop"],
      [jay, "jay@example.test", "Jay", "Admin"],
    ]) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    }
    const stable = (await db.query("insert into member_stables (name, owner_id) values ('Ann Barn', $1) returning id", [ann])).rows[0].id;
    await db.query("insert into stable_memberships (stable_id, user_id, display_name, role) values ($1, $2, 'Ann', 'owner')", [stable, ann]);
    await db.query(
      `insert into stayblz_ai_usage_logs (user_id, feature, credits_used, overage_cents, input_tokens, output_tokens, model, status, created_at)
       values
         ($1, 'invoice_draft', 1, 0, 1, 1, 'grok-3-mini', 'succeeded', ${monthSafeAgo("2 hours", 0.2)}),
         ($1, 'invoice_draft', 1, 0, 1, 1, 'grok-3-mini', 'succeeded', ${monthSafeAgo("1 hours", 0.5)}),
         ($1, 'barn_copilot', 1, 0, 1, 1, 'grok-3-mini', 'succeeded', ${monthSafeAgo("3 hours", 0.1)}),
         ($2, 'stallion_match', 1, 0, 1, 1, 'grok-3-mini', 'succeeded', ${monthSafeAgo("90 minutes", 0.3)}),
         ($2, 'listing_writer', 1, 0, 1, 1, 'grok-3-mini', 'succeeded', ${monthSafeAgo("80 minutes", 0.4)})`,
      [ann, ben],
    );
    await db.query(
      `insert into billing_invoices (issuer, stable_id, kind, status, total_cents, amount_paid_cents, bill_to, created_by, created_at)
       values ('stable', $1, 'stable', 'draft', 9500, 0, '{"name":"Ada"}', $2, ${monthSafeAgo("30 minutes", 0.7)})`,
      [stable, ann],
    );
    await db.query(
      `insert into marketplace_listings (seller_id, seller_name, name, price, breed, discipline, horse_type, gender, color, age, height_in, location, created_at)
       values ($1, 'Ben Bishop', 'Listed Colt', 5000, 'Thoroughbred', 'Racing', 'Colt', 'Colt', 'Bay', 3, 64, 'Kentucky', ${monthSafeAgo("20 minutes", 0.8)})`,
      [ben],
    );
    member = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
    other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
    admin = auth.createSession({ id: jay, username: "jay@example.test", displayName: "Jay Admin", role: "admin", email: "jay@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    for (const session of [member, other, admin]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, who) {
    const response = await fetch(origin + path, {
      headers: { Authorization: "Bearer " + who, "User-Agent": "StayblzTest/1" },
    });
    const data = await response.json();
    return { status: response.status, data };
  }

  test("status usage includes the per-feature breakdown the /ai meter reads", async () => {
    const status = await call("/api/ai/status", member);
    assert.equal(status.status, 200, JSON.stringify(status.data));
    assert.equal(status.data.creditsUsed, 3);
    assert.ok(Array.isArray(status.data.byFeature));
    assert.ok(Array.isArray(status.data.usage.byFeature));
    const drafts = status.data.usage.byFeature.find((row) => row.feature === "invoice_draft");
    const copilot = status.data.usage.byFeature.find((row) => row.feature === "barn_copilot");
    assert.equal(drafts.runs, 2);
    assert.equal(copilot.runs, 1);
    assert.equal(status.data.usage.byFeature.some((row) => row.feature === "stallion_match"), false);
  });

  test("a member sees only their own outcomes, and an admin sees platform aggregates without other members' ids", async () => {
    const mine = await call("/api/ai/usage", member);
    assert.equal(mine.status, 200, JSON.stringify(mine.data));
    assert.equal(mine.data.platform, undefined);
    assert.equal(mine.data.outcomes.storedNoteOrPrompt, false);
    const invoice = mine.data.outcomes.features.find((row) => row.feature === "invoice_draft");
    assert.equal(invoice.runs, 2);
    assert.equal(invoice.accounts, 1);
    assert.equal(invoice.repeatAccounts, 1);
    assert.equal(invoice.followedByInvoice, 2);
    const listing = mine.data.outcomes.features.find((row) => row.feature === "listing_writer");
    assert.equal(listing.runs, 0);
    assert.equal(JSON.stringify(mine.data).includes(ben), false);
    assert.equal(JSON.stringify(mine.data).includes("Ada"), false);

    const theirs = await call("/api/ai/usage", other);
    assert.equal(theirs.data.platform, undefined);
    assert.equal(theirs.data.creditsUsed, 2);
    const theirListing = theirs.data.outcomes.features.find((row) => row.feature === "listing_writer");
    assert.equal(theirListing.followedByListing, 1);

    const staff = await call("/api/ai/usage", admin);
    assert.equal(staff.status, 200, JSON.stringify(staff.data));
    assert.ok(staff.data.platform.accounts >= 2);
    assert.ok(staff.data.platform.byFeature.some((row) => row.feature === "invoice_draft" && row.runs === 2));
    const platformInvoice = staff.data.platform.outcomes.features.find((row) => row.feature === "invoice_draft");
    assert.equal(platformInvoice.followedByInvoice, 2);
    const platformListing = staff.data.platform.outcomes.features.find((row) => row.feature === "listing_writer");
    assert.equal(platformListing.followedByListing, 1);
    const dumped = JSON.stringify(staff.data.platform);
    assert.equal(dumped.includes(ann), false);
    assert.equal(dumped.includes(ben), false);
    assert.equal(dumped.includes("SECRET"), false);
  });
});
