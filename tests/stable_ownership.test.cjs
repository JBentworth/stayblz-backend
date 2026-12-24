// An owner's two ways out of a stable: delete it permanently, or hand it over to a teammate and leave.
// Real SQL (PGlite with every migration) through the real API; file storage and payments are stand-ins.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BILLING_LINK_PAY_LIMIT = "10000";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { chatStorage } = require("../dist/lib/chatStorage");
const { communityStorage } = require("../dist/lib/communityStorage");
const { billingAlertsSettled } = require("../dist/lib/billing/alerts");

const uuid = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const [olive, mia, gil, eve, sam, zed] = [1, 2, 3, 4, 5, 6].map(uuid);
const people = {
  [olive]: ["Olive", "member"], // owner
  [mia]: ["Mia", "member"], // manager
  [gil]: ["Gil", "member"], // ordinary member
  [eve]: ["Eve", "member"], // client with an account, not on the team
  [sam]: ["Sam", "superadmin"],
  [zed]: ["Zed", "member"], // owns another stable
};
const tokens = new Map();
let db, database, server, origin;
const removed = { photos: [], chat: [] };
const originals = [communityStorage.remove, chatStorage.remove];

before(async () => {
  communityStorage.remove = async (paths) => void removed.photos.push(...paths);
  chatStorage.remove = async (paths) => void removed.chat.push(...paths);
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [name, role]] of Object.entries(people)) {
    const email = name.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name='Test' where id=$1", [id, email, name]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${name} Test`, role, email }));
  }
  await db.query("update billing_settings set bank_settle_minutes = 0, payout_delay_days = 0");
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  [communityStorage.remove, chatStorage.remove] = originals;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, method, team } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": "application/json",
      ...(team ? { "X-Stayblz-Stable": team } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}
const key = () => randomUUID().replace(/-/g, "");
const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
const count = async (table, team) => (await rows(`select count(*)::int n from ${table} where stable_id=$1`, [team]))[0].n;
const ok = (r, status = 200) => (assert.equal(r.status, status, JSON.stringify(r.data)), r.data);

/** A stable of Olive's with a manager (Mia) and a member (Gil). */
async function newStable(name, owner = olive) {
  const team = ok(await call(owner, "/api/workspaces", { body: { name } }), 201).stable.id;
  await db.query("insert into stable_memberships(stable_id,user_id,display_name,role) values($1,$2,'Mia Test','manager'),($1,$3,'Gil Test','member')", [team, mia, gil]);
  return team;
}
async function setupBilling(team, owner = olive) {
  ok(await call(owner, "/api/workspace/billing/setup", {
    team,
    method: "PUT",
    body: { legalName: "Olive Racing LLC", businessType: "company", email: "office@olive.test", statementName: "OLIVE RACING", invoicePrefix: "OR", termsDays: 15, acceptTerms: true, payoutToken: "btok_ok", payoutHolder: "Olive" },
  }));
}
const newClient = async (team, name, email = "") => ok(await call(olive, "/api/workspace/billing/clients", { team, body: { name, email } }), 201).client.id;
async function draft(team, clientId, cents) {
  return ok(await call(olive, "/api/workspace/billing/invoices", { team, body: { clientId, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: cents }] } }), 201).invoice;
}
const sent = async (team, clientId, cents) => ok(await call(olive, `/api/workspace/billing/invoices/${(await draft(team, clientId, cents)).id}/send`, { team, body: {} })).invoice;
const { withFeeAcceptance } = require("./support/feeAccept.cjs");
const payLink = async (invoice) => {
  const body = await withFeeAcceptance((path, options) => call(null, path, options), `/api/pay/${invoice.payToken}/quote`, { type: "card", token: "tok_visa", key: key() });
  return ok(await call(null, `/api/pay/${invoice.payToken}/pay`, { body }));
};
const payOutAll = async (team) => ok(await call(olive, "/api/workspace/billing/payouts", { team, body: { key: key() } }));
const check = async (team) => ok(await call(olive, "/api/workspaces/deletion", { team }));
const remove = (team, name, user = olive) => call(user, "/api/workspaces/delete", { team, body: { name } });
const transfer = (team, memberId, user = olive) => call(user, "/api/workspaces/transfer", { team, body: { memberId } });

test("only the owner can delete or hand over, and deleting needs the stable's exact name", async () => {
  const team = await newStable("Guarded");
  for (const user of [mia, gil, eve, sam]) {
    assert.equal((await call(user, "/api/workspaces/deletion", { team })).status, 403);
    assert.equal((await remove(team, "Guarded", user)).status, 403);
    assert.equal((await transfer(team, gil, user)).status, 403);
  }
  // Straight to the SQL functions: the role header and route checks aren't the only guard.
  for (const [fn, args] of [["delete_member_stable", [mia, team, "Guarded"]], ["transfer_member_stable", [mia, team, gil]], ["stable_delete_check", [mia, team]]])
    await assert.rejects(db.query(`select public.${fn}(${args.map((_, i) => "$" + (i + 1))})`, args), /not_stable_owner/);
  for (const name of ["", "guarded", "Guarded stable", undefined, 7]) {
    const r = await call(olive, "/api/workspaces/delete", { team, body: { name } });
    assert.equal(r.status, 400, String(name));
    assert.equal(r.data.code, "name_mismatch");
  }
  assert.equal(await count("stable_memberships", team), 3, "nothing was removed");
  ok(await remove(team, "  Guarded "));
});

test("deleting removes everything in the stable, its files, and nothing from another stable", async () => {
  const team = await newStable("Doomed");
  const other = await newStable("Other", zed);
  const ids = {};
  for (const [t, label] of [[team, "doomed"], [other, "other"]]) {
    const horse = (await rows("insert into member_horses(stable_id,inventory,tracking,created_by) values($1,$2,'{}',$3) returning id", [t, { horseName: label, photo: { path: `stable-horses/${label}`, type: "image/png", version: randomUUID() } }, olive]))[0].id;
    await db.query("insert into member_posts(stable_id,author_id,author,role,body) values($1,$2,'Gil','member','hello')", [t, gil]);
    const virtual = (await rows("insert into virtual_horses(stable_id,added_by,source,name) values($1,$2,'manual',$3) returning id", [t, gil, label]))[0].id;
    const chat = (await rows("insert into member_conversations(stable_id,title,member_ids,created_by,photo) values($1,'Barn',$2,$3,$4) returning id", [t, [mia, gil], gil, `group-photos/team/${label}`]))[0].id;
    for (const file of [label, "shared"])
      await db.query("insert into member_messages(conversation_id,sender_id,sender,body,client_id,attachment) values($1,$2,'Gil','file',$3,$4)", [chat, gil, randomUUID(), { path: `team/${file}` }]);
    await db.query("insert into chat_settings(user_id,kind,conversation_id,muted) values($1,'team',$2,true)", [gil, chat]);
    await db.query("insert into chat_alerts(user_id,kind,chat_kind,conversation_id,stable_id,actor_name) values($1,'message','team',$2,$3,'Gil')", [mia, chat, t]);
    await db.query("insert into chat_scheduled_notes(account_id,slot,send_at,chat_kind,chat_id,stable_id) values($1,$2,'09:00','team',$3,$4)", [gil, t === team ? 1 : 2, chat, t]);
    await db.query("insert into stable_invitations(stable_id,email,role,token_hash,invited_by) values($1,'new@example.test','member',$2,$3)", [t, randomUUID(), mia]);
    ids[label] = { horse, virtual, chat };
  }
  const meeting = (await rows("insert into paddock_meetings(code,title,host_id,stable_id) values('hzpk-rwta','Team call',$1,$2) returning id", [gil, team]))[0].id;

  const before = await check(team);
  assert.deepEqual(
    [before.name, before.members, before.horses, before.virtualHorses, before.posts, before.chats, before.unpaidInvoices, before.blocked],
    ["Doomed", 3, 1, 1, 1, 1, 0, null],
  );
  removed.photos.length = removed.chat.length = 0;
  ok(await remove(team, "Doomed"));

  for (const table of ["stable_memberships", "stable_invitations", "member_horses", "member_posts", "member_conversations", "virtual_horses", "chat_alerts", "chat_scheduled_notes"]) {
    assert.equal(await count(table, team), 0, table);
    assert.ok((await count(table, other)) > 0, "the other stable keeps its " + table);
  }
  assert.equal((await rows("select 1 from member_stables where id=$1", [team])).length, 0);
  assert.equal((await rows("select 1 from member_messages where conversation_id=$1", [ids.doomed.chat])).length, 0);
  assert.equal((await rows("select 1 from chat_settings where conversation_id=$1", [ids.doomed.chat])).length, 0);
  assert.equal((await rows("select chat_id from chat_scheduled_notes where account_id=$1 and slot=1", [gil]))[0].chat_id, null, "the person's note stays, without a chat");
  assert.equal((await rows("select stable_id from paddock_meetings where id=$1", [meeting]))[0].stable_id, null, "the host keeps the meeting");
  assert.deepEqual(removed.photos, ["stable-horses/doomed"]);
  assert.deepEqual([...removed.chat].sort(), ["group-photos/team/doomed", "team/doomed"], "a file also used in another chat stays");

  for (const user of [olive, mia, gil]) {
    assert.equal((await call(user, "/api/inventory", { team })).status, 403);
    assert.ok(!(await call(user, "/api/workspaces")).data.stables.some((s) => s.id === team));
  }
  assert.equal((await remove(team, "Doomed")).status, 403, "a second click finds no stable");
  ok(await remove(other, "Other", zed));
});

test("Barn office: unpaid bills are closed and their links stop; receipts stay with the stable's name", async () => {
  const team = await newStable("Olive Racing");
  await setupBilling(team);
  const client = await newClient(team, "Eve Test", "eve@example.test");
  const paid = await sent(team, client, 10000);
  await payLink(paid);
  const unpaid = await sent(team, client, 20000);
  const part = await sent(team, client, 30000);
  ok(await call(olive, `/api/workspace/billing/invoices/${part.id}/payments`, { team, body: { channel: "offline", offlineKind: "cash", amountCents: 5000, key: key() } }));
  const unsent = await draft(team, client, 400);
  await payOutAll(team);
  assert.equal((await check(team)).unpaidInvoices, 2);
  const ledger = await count("billing_ledger", team);
  ok(await remove(team, "Olive Racing"));
  await billingAlertsSettled();

  const status = Object.fromEntries((await rows("select id,status,pay_token,auto_collect from billing_invoices where stable_id=$1", [team])).map((i) => [i.id, i]));
  assert.equal(status[paid.id].status, "paid");
  assert.equal(status[unpaid.id].status, "void");
  assert.equal(status[part.id].status, "uncollectible");
  assert.equal(status[unsent.id], undefined, "drafts are deleted");
  for (const i of [unpaid, part]) {
    assert.equal(status[i.id].pay_token, null);
    assert.equal((await call(null, `/api/pay/${i.payToken}`)).status, 404);
    assert.notEqual((await call(null, `/api/pay/${i.payToken}/pay`, { body: { type: "card", token: "tok_visa", key: key() } })).status, 200);
  }
  for (const table of ["billing_merchants", "billing_clients", "billing_charges", "billing_horse_owners", "billing_autopay"]) assert.equal(await count(table, team), 0, table);
  assert.equal(await count("billing_ledger", team), ledger, "the ledger is untouched");
  assert.equal((await rows("select 1 from billing_events where stable_id=$1 and event='stable.deleted' and actor_id=$2", [team, olive])).length, 1);

  const receipt = ok(await call(eve, `/api/billing/invoices/${paid.id}`)).invoice;
  assert.equal(receipt.stableName, "Olive Racing");
  assert.deepEqual(receipt.from, { name: "Olive Racing LLC", email: "office@olive.test", phone: "" });
  assert.equal(ok(await call(null, `/api/pay/${paid.payToken}`)).invoice.from.name, "Olive Racing LLC", "the paid link still opens as a receipt");
  const admin = ok(await call(sam, "/api/admin/billing/payments")).payments.find((p) => p.stableId === team);
  assert.equal(admin.stableName, "Olive Racing");
});

test("deleting waits for money: payments, refunds and payouts in progress, and a balance; under $1.00 doesn't count", async () => {
  const team = await newStable("Money");
  await setupBilling(team);
  const client = await newClient(team, "Joe");
  const invoice = await sent(team, client, 10000);
  const blockedBy = async (code) => {
    const c = await check(team);
    assert.equal(c.blocked, code);
    assert.ok(c.blockedReason);
    const r = await remove(team, "Money");
    assert.equal(r.status, 409);
    assert.equal(r.data.code, code);
    assert.equal(await count("stable_memberships", team), 3, "nothing was removed");
  };
  await payLink(invoice);
  await blockedBy("balance_not_zero");
  await db.query("update billing_payments set status='processing' where invoice_id=$1", [invoice.id]);
  await blockedBy("payment_in_progress");
  await db.query("update billing_payments set status='succeeded' where invoice_id=$1", [invoice.id]);
  const payment = (await rows("select id from billing_payments where invoice_id=$1", [invoice.id]))[0].id;
  await db.query("insert into billing_refunds(payment_id,invoice_id,stable_id,amount_cents,reason,status,idempotency_key) values($1,$2,$3,100,'other','pending',$4)", [payment, invoice.id, team, key()]);
  await blockedBy("refund_in_progress");
  await db.query("update billing_refunds set status='failed' where stable_id=$1", [team]);
  await payOutAll(team);
  await db.query("update billing_payouts set status='pending' where stable_id=$1", [team]);
  await blockedBy("payout_in_progress");
  const handover = await transfer(team, mia);
  assert.equal(handover.status, 409, "handing over waits for a payout to the old bank too");
  assert.equal(handover.data.code, "payout_in_progress");
  await db.query("update billing_payouts set status='paid' where stable_id=$1", [team]);
  const adjust = (cents) => db.query("insert into billing_ledger(holder,stable_id,entry,amount_cents) values('stable',$1,'adjustment',$2)", [team, cents]);
  await adjust(-1);
  await blockedBy("balance_not_zero");
  await adjust(101);
  await blockedBy("balance_not_zero");
  await adjust(-1);
  assert.equal((await check(team)).balanceCents, 99);
  ok(await remove(team, "Money"));
});

test("handing over: the teammate becomes the owner, the old owner is out, and their bank and invitations go", async () => {
  const team = await newStable("Handover");
  await setupBilling(team);
  await db.query("insert into member_horses(stable_id,inventory,tracking,created_by) values($1,'{\"horseName\":\"Stays\"}','{}',$2)", [team, olive]);
  for (const by of [olive, mia]) ok(await call(by, "/api/workspaces/invitations", { team, body: { email: `by-${by[0]}@example.test` } }), 201);
  for (const bad of [olive, eve, "nope", undefined]) {
    const r = await transfer(team, bad);
    assert.equal(r.status, 400, String(bad));
    assert.equal(r.data.code, "invalid_new_owner");
  }
  await db.query("update accounts set status='suspended' where id=$1", [gil]);
  assert.equal((await transfer(team, gil)).data.code, "invalid_new_owner", "not to a suspended account");
  await db.query("update accounts set status='active' where id=$1", [gil]);

  const done = ok(await transfer(team, gil));
  assert.equal(done.ownerName, "Gil Test");
  assert.equal((await rows("select owner_id from member_stables where id=$1", [team]))[0].owner_id, gil);
  assert.deepEqual(
    (await rows("select user_id,role from stable_memberships where stable_id=$1 order by user_id", [team])).map((m) => [m.user_id, m.role]),
    [[mia, "manager"], [gil, "owner"]],
  );
  assert.equal((await call(olive, "/api/inventory", { team })).status, 403, "the old owner is out");
  assert.equal((await transfer(team, mia)).status, 403);
  assert.equal(ok(await call(gil, "/api/inventory", { team })).items.length, 1, "the horses stay");
  assert.deepEqual((await rows("select email from stable_invitations where stable_id=$1", [team])).map((i) => i.email), ["by-2@example.test"]);
  const merchant = (await rows("select payout,payout_ref,legal_name from billing_merchants where stable_id=$1", [team]))[0];
  assert.deepEqual([merchant.payout, merchant.payout_ref, merchant.legal_name], [{}, null, "Olive Racing LLC"]);
  // The new owner never inherits the old owner's processor account (identity + bank): payments and payouts wait
  // until they finish the processor's setup themselves (trigger billing_owner_changed, 202612030001).
  const account = (await rows("select account_ref,charges_enabled,payouts_enabled,status from billing_merchants where stable_id=$1", [team]))[0];
  assert.deepEqual(account, { account_ref: null, charges_enabled: false, payouts_enabled: false, status: "pending" });
  const payout = await call(gil, "/api/workspace/billing/payouts", { team, body: { key: key() } });
  assert.equal(payout.data.code, "payouts_not_enabled");
  ok(await remove(team, "Handover", gil));
});

test("nobody can be handed an eleventh stable", async () => {
  const team = await newStable("Eleventh");
  for (let i = 0; i < 10; i++) ok(await call(mia, "/api/workspaces", { body: { name: "Mia " + i } }), 201);
  const r = await transfer(team, mia);
  assert.equal(r.status, 409);
  assert.equal(r.data.code, "stable_limit");
  assert.equal((await rows("select owner_id from member_stables where id=$1", [team]))[0].owner_id, olive);
});

test("managers and members leave on their own; their records stay; an owner can't leave this way", async () => {
  const team = await newStable("Leavers");
  const other = await newStable("Stayers", zed);
  const leave = (user, t = team) => call(user, "/api/workspaces/leave", { team: t, body: {} });
  for (const t of [team, other])
    for (const [by, who] of [[mia, "mia"], [olive, "olive"]])
      await db.query("insert into stable_invitations(stable_id,email,role,token_hash,invited_by) values($1,$2,'member',$3,$4)", [t, `by-${who}@example.test`, randomUUID(), by]);
  await db.query("insert into stable_invitations(stable_id,email,role,token_hash,invited_by,accepted_at) values($1,'used@example.test','member',$2,$3,now())", [team, randomUUID(), mia]);
  await db.query("insert into member_horses(stable_id,inventory,tracking,created_by) values($1,'{\"horseName\":\"Mia added\"}','{}',$2)", [team, mia]);
  ok(await call(gil, "/api/feed", { team, body: { body: "Gil was here" } }), 201);

  const owner = await leave(olive);
  assert.equal(owner.status, 409);
  assert.equal(owner.data.code, "owner_must_hand_over");
  for (const user of [eve, sam]) assert.equal((await leave(user)).status, 403);
  assert.equal(await count("stable_memberships", team), 3, "nobody left");

  ok(await leave(gil));
  assert.equal((await call(gil, "/api/inventory", { team })).status, 403);
  assert.equal((await leave(gil)).status, 403, "a second click finds no membership");
  ok(await leave(mia));
  assert.deepEqual((await rows("select user_id,role from stable_memberships where stable_id=$1", [team])).map((m) => [m.user_id, m.role]), [[olive, "owner"]]);
  assert.equal(ok(await call(olive, "/api/inventory", { team })).items[0].horseName, "Mia added");
  assert.equal(ok(await call(olive, "/api/feed", { team })).posts[0].body, "Gil was here");
  assert.deepEqual((await rows("select email from stable_invitations where stable_id=$1 order by email", [team])).map((i) => i.email), ["by-olive@example.test", "used@example.test"], "only Mia's open invitation goes");
  assert.equal(await count("stable_memberships", other), 3, "other stables are untouched");
  assert.equal(await count("stable_invitations", other), 2);

  const { token } = ok(await call(olive, "/api/workspaces/invitations", { team, body: { email: "gil@example.test" } }), 201);
  ok(await call(gil, "/api/workspaces/accept-invitation", { body: { token } }));
  assert.equal((await call(gil, "/api/inventory", { team })).status, 200, "they can be invited back");
});

test("browser roles can't read deleted stables or run these functions", async () => {
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`set role ${role}`);
    try {
      await assert.rejects(db.query("select * from public.deleted_stables"), /permission denied/);
      await assert.rejects(db.query("select public.delete_member_stable($1,$2,'x')", [olive, olive]), /permission denied/);
      await assert.rejects(db.query("select public.transfer_member_stable($1,$2,$3)", [olive, olive, mia]), /permission denied/);
      await assert.rejects(db.query("select public.stable_delete_check($1,$2)", [olive, olive]), /permission denied/);
    } finally {
      await db.exec("reset role");
    }
  }
});
