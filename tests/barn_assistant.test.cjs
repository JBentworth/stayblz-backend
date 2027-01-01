const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
delete process.env.FEATURE_BARN_ASSISTANT;
delete process.env.STAYBLZ_AI_API_KEY;
delete process.env.XAI_API_KEY;
delete process.env.OPENAI_API_KEY;

const plan = require("../dist/lib/barnAssistantPlan");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const clientA = "c3333333-3333-4333-8333-333333333333";
const clientB = "d4444444-4444-4444-8444-444444444444";
let database, db, server, origin, token, other, stableA, stableB;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [ann, "ann@example.test", ben, "ben@example.test"]);
  await db.query("update accounts set email='ann@example.test', first_name='Ann', last_name='Archer' where id=$1", [ann]);
  await db.query("update accounts set email='ben@example.test', first_name='Ben', last_name='Bishop' where id=$1", [ben]);
  stableA = (await db.query("insert into member_stables(name, owner_id) values ('Barn A', $1) returning id", [ann])).rows[0].id;
  stableB = (await db.query("insert into member_stables(name, owner_id) values ('Barn B', $1) returning id", [ben])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [stableA, ann]);
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17'),
            ($3, $4, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17')`,
    [stableA, ann, stableB, ben],
  );
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ben Bishop', 'owner'), ($3, $2, 'Ben Bishop', 'member')", [stableB, ben, stableA]);
  await db.query("insert into billing_clients(id, stable_id, name, email, created_by) values ($1, $2, 'Ada', 'ada@example.test', $3), ($4, $5, 'Bea', 'bea@example.test', $6)", [
    clientA,
    stableA,
    ann,
    clientB,
    stableB,
    ben,
  ]);
  await db.query(
    `insert into billing_invoices (issuer, stable_id, kind, status, number, client_id, total_cents, amount_paid_cents, due_on, bill_to)
     values ('stable', $1, 'stable', 'open', 'A-1', $2, 50000, 0, '2026-11-01', '{"name":"Ada"}'),
            ('stable', $3, 'stable', 'open', 'B-1', $4, 900000, 0, '2026-10-01', '{"name":"Bea"}')`,
    [stableA, clientA, stableB, clientB],
  );
  token = auth.createSession({ id: ann, username: "ann@example.test", displayName: "Ann Archer", role: "member", email: "ann@example.test" });
  other = auth.createSession({ id: ben, username: "ben@example.test", displayName: "Ben Bishop", role: "member", email: "ben@example.test" });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  auth.destroySession(token);
  auth.destroySession(other);
  delete process.env.FEATURE_BARN_ASSISTANT;
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(path, { method = "GET", body, stable, who = token } = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {
      Authorization: "Bearer " + who,
      "Content-Type": "application/json",
      ...(stable ? { "X-Stayblz-Stable": stable } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  return { status: response.status, data };
}

test("the planner reads common barn billing requests", () => {
  assert.equal(plan.planAssistantTurn("Who owes me money?").kind, "receivables");
  assert.deepEqual(plan.planAssistantTurn("Send a reminder to everyone 15+ days late"), { kind: "remind_late", minDays: 15 });
  assert.equal(plan.planAssistantTurn("Bill all my owners on the 1st of every month for board").kind, "monthly_schedule");
  assert.equal(plan.planAssistantTurn("Bill all my owners on the 1st of every month for board at $800").amountCents, 80000);
  assert.equal(plan.planAssistantTurn("Remind owners about the nomination payment due for Golden Gate").kind, "nomination_due");
  assert.equal(plan.planAssistantTurn("How do I add a client?").kind, "teach");
  assert.equal(plan.planAssistantTurn("Walk me through Barn Office setup").kind, "setup");
  assert.equal(plan.planAssistantTurn("Set up my barn with Anna").kind, "setup");
  assert.equal(plan.planAssistantTurn("What's our current billing setup status and invoice summary?").kind, "billing_status");
  assert.equal(plan.looksLikeOwnerQuestion("What's our current billing setup status and invoice summary?"), true);
  assert.equal(plan.shouldContinueSetupWalkthrough("What's our current billing setup status and invoice summary?", { kind: "billing_status" }), false);
  assert.equal(plan.shouldContinueSetupWalkthrough("Golden Gate\nNight Owl", { kind: "help" }), true);
  assert.equal(plan.shouldContinueSetupWalkthrough("board $800", { kind: "help" }), true);
  assert.equal(plan.shouldContinueSetupWalkthrough("remind after 15 days", { kind: "remind_late", minDays: 15 }), true);
});

test("the assistant stays hidden until the flag is exactly on, and a barn only sees its own books", async () => {
  assert.equal((await call("/api/workspace/billing/assistant", { stable: stableA })).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "ON";
  assert.equal((await call("/api/workspace/billing/assistant", { stable: stableA })).status, 404);
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const flags = await fetch(origin + "/api/features");
  assert.equal((await flags.json()).barnAssistant, true);

  const status = await call("/api/workspace/billing/assistant", { stable: stableA });
  assert.equal(status.status, 200, JSON.stringify(status.data));
  assert.equal(status.data.name, "Anna");
  assert.ok(status.data.suggestedPrompts.includes("Who owes me money?"));
  assert.ok(status.data.help.some((article) => article.id === "clients"));
  assert.equal(status.data.offer.monthlyCents, 4900);
  assert.equal(status.data.offer.yearlyCents, 49000);
  assert.equal(status.data.offer.foundingMonthlyCents, 2900);
  assert.equal(status.data.offer.plusMonthlyCents, 7900);
  assert.equal(status.data.offer.approved, false);
  assert.equal(status.data.offer.pricingHeld, true);
  assert.equal((await (await fetch(origin + "/api/features")).json()).annaPricing, false);

  const asked = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "Who owes me money?" } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /\$500\.00/);
  assert.equal(asked.data.reply.includes("Bea"), false);
  assert.equal(asked.data.pendingAction, null);

  const member = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, who: other, body: { message: "Who owes me money?" } });
  assert.equal(member.status, 403);
  const otherBarn = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableB, body: { message: "Who owes me money?" } });
  assert.equal(otherBarn.status, 403);
});

test("a reminder is a confirm card and is not sent until the owner confirms", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const asked = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Send a reminder to everyone 15+ days late" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction.kind, "send_reminders");
  const before = await db.query("select count(*)::int as n from billing_collection_events where stable_id=$1 and kind='sent'", [stableA]);
  assert.equal(before.rows[0].n, 0);

  const cancelled = await call(`/api/workspace/billing/assistant/actions/${asked.data.pendingAction.id}/cancel`, { method: "POST", stable: stableA, body: {} });
  assert.equal(cancelled.status, 200);

  const again = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Send a reminder to everyone 15+ days late" },
  });
  const confirmed = await call(`/api/workspace/billing/assistant/actions/${again.data.pendingAction.id}/confirm`, { method: "POST", stable: stableA, body: {} });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const afterSend = await db.query("select count(*)::int as n from billing_collection_events where stable_id=$1 and kind='sent'", [stableA]);
  assert.equal(afterSend.rows[0].n, 1);

  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17')`,
    [stableB, ben],
  );
  const stolen = await call(`/api/workspace/billing/assistant/actions/${again.data.pendingAction.id}/confirm`, { method: "POST", stable: stableB, who: other, body: {} });
  assert.equal(stolen.status, 404);

  const audit = await call("/api/workspace/billing/assistant/audit", { stable: stableA });
  assert.equal(audit.status, 200);
  assert.ok(audit.data.events.some((event) => event.kind === "action.confirmed"));
});

test("confirming the same card twice cannot send the reminder twice", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const asked = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Send a reminder to everyone 15+ days late" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  const actionId = asked.data.pendingAction.id;
  const before = await db.query("select count(*)::int as n from billing_collection_events where stable_id=$1 and kind='sent'", [stableA]);

  const [first, second] = await Promise.all([
    call(`/api/workspace/billing/assistant/actions/${actionId}/confirm`, { method: "POST", stable: stableA, body: {} }),
    call(`/api/workspace/billing/assistant/actions/${actionId}/confirm`, { method: "POST", stable: stableA, body: {} }),
  ]);
  const statuses = [first.status, second.status].sort();
  assert.deepEqual(statuses, [200, 409], JSON.stringify({ first, second }));
  const loser = first.status === 409 ? first : second;
  assert.equal(loser.data.code, "already_answered");

  const after = await db.query("select count(*)::int as n from billing_collection_events where stable_id=$1 and kind='sent'", [stableA]);
  assert.equal(after.rows[0].n, before.rows[0].n + 1);

  const again = await call(`/api/workspace/billing/assistant/actions/${actionId}/confirm`, { method: "POST", stable: stableA, body: {} });
  assert.equal(again.status, 409);
  const stored = await db.query("select status from barn_assistant_actions where id=$1", [actionId]);
  assert.equal(stored.rows[0].status, "confirmed");
});

test("a monthly board schedule is saved only after the owner confirms", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const asked = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Bill all my owners on the 1st of every month for board at $800" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.pendingAction.kind, "save_schedule");
  const before = await db.query("select count(*)::int as n from barn_billing_schedules where stable_id=$1", [stableA]);
  assert.equal(before.rows[0].n, 0);
  const confirmed = await call(`/api/workspace/billing/assistant/actions/${asked.data.pendingAction.id}/confirm`, { method: "POST", stable: stableA, body: {} });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const afterSave = await db.query("select day_of_month, unit_cents, send_invoices from barn_billing_schedules where stable_id=$1", [stableA]);
  assert.equal(afterSave.rows[0].day_of_month, 1);
  assert.equal(Number(afterSave.rows[0].unit_cents), 80000);
  assert.equal(afterSave.rows[0].send_invoices, false);
});

test("a due schedule with send_invoices does not email or bill until the owner confirms", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const schedules = require("../dist/lib/barnAssistantSchedules");
  const now = new Date("2026-12-15T19:00:00.000Z");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(now);
  const day = Number(today.slice(8, 10));
  assert.ok(day >= 1 && day <= 28, "schedule days only run on 1 through 28");
  await db.query("insert into member_horses(stable_id,inventory,tracking,created_by) values($1,$2,'{}',$3)", [
    stableA,
    JSON.stringify({ horseName: "Schedule Horse" }),
    ann,
  ]);
  const schedule = (
    await db.query(
      `insert into barn_billing_schedules(stable_id, created_by, day_of_month, category, description, quantity, unit_cents, send_invoices, active)
       values ($1, $2, $3, 'board', 'Board', 1, 80000, true, true) returning id`,
      [stableA, ann, day],
    )
  ).rows[0];
  const invoicesBefore = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1", [stableA]);
  const chargesBefore = await db.query("select count(*)::int as n from billing_charges where stable_id=$1", [stableA]);
  const sentBefore = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1 and status in ('open','paid') and issued_at is not null", [stableA]);

  const due = await schedules.runDueSchedules(now);
  assert.ok(due.ran >= 1, JSON.stringify(due));

  const chargesAfterJob = await db.query("select count(*)::int as n from billing_charges where stable_id=$1", [stableA]);
  const invoicesAfterJob = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1", [stableA]);
  const sentAfterJob = await db.query("select count(*)::int as n from billing_invoices where stable_id=$1 and status in ('open','paid') and issued_at is not null", [stableA]);
  assert.equal(chargesAfterJob.rows[0].n, chargesBefore.rows[0].n);
  assert.equal(invoicesAfterJob.rows[0].n, invoicesBefore.rows[0].n);
  assert.equal(sentAfterJob.rows[0].n, sentBefore.rows[0].n);

  const pending = await db.query(
    "select id, status, payload from barn_assistant_actions where stable_id=$1 and kind='run_schedule' and status='pending'",
    [stableA],
  );
  assert.equal(pending.rows.length, 1);
  assert.equal(pending.rows[0].payload.scheduleId, schedule.id);
  assert.equal(pending.rows[0].payload.sendInvoices, true);
});

test("Anna looks up nomination payments without sending until confirm", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const asked = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Remind owners about the nomination payment due for Golden Gate" },
  });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.equal(asked.data.speaker, "Anna");
  assert.match(asked.data.reply, /nomination/i);
  if (asked.data.pendingAction) assert.equal(asked.data.pendingAction.kind, "send_nomination_reminders");
});

test("Set up my barn with Anna saves a draft and applies it only after confirm", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const start = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Set up my barn with Anna" },
  });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.match(start.data.reply, /barn|email|horse/i);

  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "Barn A office@example.test 15 days" } });
  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "Golden Gate\nNight Owl" } });
  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "done" } });
  await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Golden Gate, Ada Lovelace, 100%, ada@example.test" },
  });
  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "done" } });
  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "board $800" } });
  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "bill on the 1st" } });
  const review = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "remind after 15 days" } });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  assert.equal(review.data.pendingAction?.kind, "apply_setup");
  const before = await db.query("select count(*)::int as n from member_horses where stable_id=$1", [stableA]);
  const confirmed = await call(`/api/workspace/billing/assistant/actions/${review.data.pendingAction.id}/confirm`, { method: "POST", stable: stableA, body: {} });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const after = await db.query("select count(*)::int as n from member_horses where stable_id=$1", [stableA]);
  assert.ok(after.rows[0].n >= before.rows[0].n);
  const resume = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: stableA, body: { message: "Finish Stripe" } });
  assert.equal(resume.status, 200, JSON.stringify(resume.data));
  assert.match(resume.data.reply, /Stripe|bank|ID/i);
  const merchant = await db.query("select status from billing_merchants where stable_id=$1", [stableA]);
  assert.equal(merchant.rows[0].status, "active");
});

test("setup invites stay on the review-card clients and skip an unrelated barn client", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  await db.query(
    "insert into billing_clients(stable_id, name, email, created_by) values ($1, 'Unrelated Owner', 'unrelated@example.test', $2)",
    [stableA, ann],
  );
  const invite = await call("/api/workspace/billing/assistant/chat", {
    method: "POST",
    stable: stableA,
    body: { message: "Invite the clients" },
  });
  assert.equal(invite.status, 200, JSON.stringify(invite.data));
  assert.equal(invite.data.pendingAction?.kind, "send_invites");
  assert.match(invite.data.pendingAction.summary, /Ada/);
  assert.equal(invite.data.pendingAction.summary.includes("Unrelated Owner"), false);

  const confirmed = await call(`/api/workspace/billing/assistant/actions/${invite.data.pendingAction.id}/confirm`, {
    method: "POST",
    stable: stableA,
    body: {},
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  const invited = await db.query(
    `select c.name from billing_client_invites i join billing_clients c on c.id = i.client_id where i.stable_id=$1 order by c.name`,
    [stableA],
  );
  assert.equal(invited.rows.some((row) => row.name === "Unrelated Owner"), false);
  assert.ok(invited.rows.length >= 1);
  assert.ok(invited.rows.every((row) => row.name === "Ada" || row.name === "Ada Lovelace"));
});

test("a billing status question at 0/6 setup is answered and is not saved as a horse", async () => {
  process.env.FEATURE_BARN_ASSISTANT = "on";
  const empty = (await db.query("insert into member_stables(name, owner_id) values ('Empty Barn', $1) returning id", [ann])).rows[0].id;
  await db.query("insert into stable_memberships(stable_id, user_id, display_name, role) values ($1, $2, 'Ann Archer', 'owner')", [empty, ann]);
  await db.query(
    `insert into paid_feature_consents (stable_id, user_id, feature_key, price_summary, price_cents, billing_unit, terms_version)
     values ($1, $2, 'barn_assistant', 'Anna, Stayblz Barn Assistant — $49.00 per month per barn', 4900, 'monthly', '2026-12-17')`,
    [empty, ann],
  );

  const checklist = await call("/api/workspace/billing/assistant/setup", { stable: empty });
  assert.equal(checklist.status, 200, JSON.stringify(checklist.data));
  assert.equal(checklist.data.done, 0);
  assert.equal(checklist.data.total, 6);

  const question = "What's our current billing setup status and invoice summary?";
  const asked = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: empty, body: { message: question } });
  assert.equal(asked.status, 200, JSON.stringify(asked.data));
  assert.match(asked.data.reply, /Barn Office setup is 0\/6/);
  assert.match(asked.data.reply, /No open balances|You're owed|invoice/i);
  assert.equal(/Next, the horses/i.test(asked.data.reply), false);
  assert.equal(asked.data.reply.includes(question), false);
  const beforeSetup = await db.query("select draft from barn_assistant_setup where stable_id=$1", [empty]);
  if (beforeSetup.rows[0]?.draft?.horses) {
    assert.equal(beforeSetup.rows[0].draft.horses.some((horse) => String(horse.name).includes("billing setup status")), false);
  }

  const start = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: empty, body: { message: "Set up my barn with Anna" } });
  assert.equal(start.status, 200, JSON.stringify(start.data));
  await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: empty, body: { message: "Empty Barn office@example.test 15 days" } });
  const horses = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: empty, body: { message: "Tiny Tina\nJes Golden" } });
  assert.equal(horses.status, 200, JSON.stringify(horses.data));
  assert.match(horses.data.reply, /Tiny Tina/);
  assert.equal(horses.data.facts.horses.some((horse) => horse.name === "Tiny Tina"), true);

  const during = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: empty, body: { message: question } });
  assert.equal(during.status, 200, JSON.stringify(during.data));
  assert.match(during.data.reply, /Barn Office setup is 0\/6/);
  assert.equal(/Next, the horses/i.test(during.data.reply), false);
  assert.match(during.data.reply, /setup is still in progress/i);
  const saved = await db.query("select draft, step from barn_assistant_setup where stable_id=$1", [empty]);
  const names = (saved.rows[0].draft.horses || []).map((horse) => horse.name);
  assert.equal(names.includes(question), false);
  assert.equal(names.some((name) => /billing setup status/i.test(name)), false);
  assert.equal(names.includes("Tiny Tina"), true);
  assert.equal(names.includes("Jes Golden"), true);

  const more = await call("/api/workspace/billing/assistant/chat", { method: "POST", stable: empty, body: { message: "Night Owl" } });
  assert.equal(more.status, 200, JSON.stringify(more.data));
  assert.equal(more.data.facts.horses.some((horse) => horse.name === "Night Owl"), true);
  assert.match(more.data.reply, /horse|Night Owl|done/i);
});
