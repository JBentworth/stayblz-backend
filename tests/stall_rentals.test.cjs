const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_STALL_RENTALS = "";

const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { utahToday } = require("../dist/lib/appTime");
const rentals = require("../dist/lib/stallRentals");

const jason = "a1111111-1111-4111-8111-111111111111";
const canales = "b2222222-2222-4222-8222-222222222222";
const other = "c3333333-3333-4333-8333-333333333333";
const both = "d4444444-4444-4444-8444-444444444444";

describe("stall rentals", { concurrency: 1 }, () => {
  let database, db, server, origin, landlord, renter, stranger, dual;

  before(async () => {
    database = await installDatabase(supabase);
    db = database.db;
    const people = [
      [jason, "jason@example.test", "Jason", "Berry"],
      [canales, "canales@example.test", "Canales", "Racing"],
      [other, "other@example.test", "Other", "Member"],
      [both, "both@example.test", "Both", "Sides"],
    ];
    for (const [id, email, first, last] of people) {
      await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
      await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    }
    landlord = auth.createSession({ id: jason, username: "jason@example.test", displayName: "Jason Berry", role: "member", email: "jason@example.test" });
    renter = auth.createSession({ id: canales, username: "canales@example.test", displayName: "Canales Racing", role: "member", email: "canales@example.test" });
    stranger = auth.createSession({ id: other, username: "other@example.test", displayName: "Other Member", role: "admin", email: "other@example.test" });
    dual = auth.createSession({ id: both, username: "both@example.test", displayName: "Both Sides", role: "member", email: "both@example.test" });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
  });

  after(async () => {
    process.env.FEATURE_STALL_RENTALS = "";
    for (const session of [landlord, renter, stranger, dual]) auth.destroySession(session);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (database) await database.close();
  });

  async function call(path, { method = "GET", body, who = landlord, signedIn = true } = {}) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        ...(signedIn ? { Authorization: "Bearer " + who } : {}),
        "Content-Type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => null);
    return { status: response.status, data };
  }

  function monthsAgo(count) {
    const today = utahToday();
    const [year, month] = today.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1 - count, 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-01`;
  }

  test("monthsDue charges each overlapping month through today or the end date", () => {
    assert.deepEqual(rentals.monthsDue("2026-10-15", null, "2026-12-21"), ["2026-10-01", "2026-11-01", "2026-12-01"]);
    assert.deepEqual(rentals.monthsDue("2026-10-15", "2026-11-10", "2026-12-21"), ["2026-10-01", "2026-11-01"]);
    assert.deepEqual(rentals.monthsDue("2027-01-01", null, "2026-12-21"), []);
  });

  test("stays off until FEATURE_STALL_RENTALS is exactly on", async () => {
    process.env.FEATURE_STALL_RENTALS = "";
    assert.equal((await call("/api/stall-rentals", { signedIn: false })).status, 401);
    assert.equal((await call("/api/stall-rentals")).status, 404);
    process.env.FEATURE_STALL_RENTALS = "ON";
    assert.equal((await call("/api/stall-rentals")).status, 404);
    const flagsOff = await (await fetch(origin + "/api/features")).json();
    assert.equal(flagsOff.stallRentals, false);
    process.env.FEATURE_STALL_RENTALS = "on";
    const flagsOn = await (await fetch(origin + "/api/features")).json();
    assert.equal(flagsOn.stallRentals, true);
    assert.equal((await call("/api/stall-rentals")).status, 200);
  });

  test("a landlord records a rental, both sides share charges and payments, and outsiders cannot see it", async () => {
    process.env.FEATURE_STALL_RENTALS = "on";
    const startOn = monthsAgo(2);
    const created = await call("/api/stall-rentals", {
      method: "POST",
      body: {
        renterEmail: "canales@example.test",
        stallCount: 2,
        pricePerStall: 150,
        startOn,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.data.rental.role, "landlord");
    assert.equal(created.data.rental.renterName, "Canales Racing");
    assert.equal(created.data.rental.stallCount, 2);
    assert.equal(created.data.rental.priceCentsPerStall, 15000);
    assert.equal(created.data.rental.monthlyAmountCents, 30000);
    assert.equal(created.data.charges.length, 3);
    assert.equal(created.data.charges.every((charge) => charge.amountCents === 30000), true);
    assert.equal(created.data.totals.chargedCents, 90000);
    assert.equal(created.data.totals.balanceCents, 90000);

    const rentalId = created.data.rental.id;
    const renterView = await call("/api/stall-rentals/" + rentalId, { who: renter });
    assert.equal(renterView.status, 200);
    assert.equal(renterView.data.rental.role, "renter");
    assert.equal(renterView.data.totals.balanceCents, 90000);

    const hidden = await call("/api/stall-rentals/" + rentalId, { who: stranger });
    assert.equal(hidden.status, 404);
    const strangerList = await call("/api/stall-rentals", { who: stranger });
    assert.equal(strangerList.status, 200);
    assert.equal(strangerList.data.rentals.length, 0);

    const paid = await call("/api/stall-rentals/" + rentalId + "/payments", {
      method: "POST",
      who: renter,
      body: { amount: 300, method: "check", note: "October stall rent", paidOn: startOn },
    });
    assert.equal(paid.status, 201);
    assert.equal(paid.data.payments[0].recordedBy, canales);
    assert.equal(paid.data.payments[0].direction, "renter_to_landlord");
    assert.equal(paid.data.totals.paidCents, 30000);
    assert.equal(paid.data.totals.balanceCents, 60000);

    const landlordSees = await call("/api/stall-rentals/" + rentalId);
    assert.equal(landlordSees.data.payments.length, 1);
    assert.equal(landlordSees.data.totals.paidCents, 30000);

    const returned = await call("/api/stall-rentals/" + rentalId + "/payments", {
      method: "POST",
      body: { amountCents: 5000, direction: "landlord_to_renter", method: "cash", note: "Returned overpayment" },
    });
    assert.equal(returned.status, 201);
    assert.equal(returned.data.totals.returnedCents, 5000);
    assert.equal(returned.data.totals.balanceCents, 65000);

    const renterSeesReturn = await call("/api/stall-rentals/" + rentalId, { who: renter });
    assert.equal(renterSeesReturn.data.payments.length, 2);

    const renterPatch = await call("/api/stall-rentals/" + rentalId, {
      method: "PATCH",
      who: renter,
      body: { stallCount: 9 },
    });
    assert.equal(renterPatch.status, 403);

    const invoices = await db.query("select count(*)::int as n from billing_invoices");
    const payments = await db.query("select count(*)::int as n from billing_payments");
    assert.equal(invoices.rows[0].n, 0);
    assert.equal(payments.rows[0].n, 0);
  });

  test("price is set per rental, a named renter can be linked later, and one member can be both landlord and renter", async () => {
    process.env.FEATURE_STALL_RENTALS = "on";
    const named = await call("/api/stall-rentals", {
      method: "POST",
      body: {
        renterName: "Visiting barn",
        stallCount: 1,
        priceCentsPerStall: 20000,
        startOn: utahToday(),
      },
    });
    assert.equal(named.status, 201);
    assert.equal(named.data.rental.renterLinked, false);
    assert.equal(named.data.rental.priceCentsPerStall, 20000);
    assert.equal(named.data.charges.length, 1);
    assert.equal(named.data.totals.chargedCents, 20000);

    const beforeLink = await call("/api/stall-rentals/" + named.data.rental.id, { who: renter });
    assert.equal(beforeLink.status, 404);

    const linked = await call("/api/stall-rentals/" + named.data.rental.id + "/link", {
      method: "POST",
      body: { renterUserId: canales },
    });
    assert.equal(linked.status, 200);
    assert.equal(linked.data.rental.renterLinked, true);
    assert.equal(linked.data.rental.renterUserId, canales);

    const afterLink = await call("/api/stall-rentals/" + named.data.rental.id, { who: renter });
    assert.equal(afterLink.status, 200);
    assert.equal(afterLink.data.rental.role, "renter");

    const asLandlord = await call("/api/stall-rentals", {
      method: "POST",
      who: dual,
      body: { renterName: "Guest string", stallCount: 3, pricePerStall: 175, startOn: utahToday() },
    });
    assert.equal(asLandlord.status, 201);
    const asRenter = await call("/api/stall-rentals", {
      method: "POST",
      body: { renterUserId: both, stallCount: 1, pricePerStall: 125, startOn: utahToday() },
    });
    assert.equal(asRenter.status, 201);

    const dualList = await call("/api/stall-rentals", { who: dual });
    assert.equal(dualList.data.asLandlord.length, 1);
    assert.equal(dualList.data.asRenter.length, 1);
    assert.equal(dualList.data.asLandlord[0].priceCentsPerStall, 17500);
    assert.equal(dualList.data.asRenter[0].priceCentsPerStall, 12500);

    const lookup = await call("/api/stall-rentals/lookup?email=canales@example.test");
    assert.equal(lookup.status, 200);
    assert.equal(lookup.data.id, canales);
    assert.equal(lookup.data.displayName, "Canales Racing");
  });
});
