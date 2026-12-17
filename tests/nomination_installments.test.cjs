const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  buildTimeline,
  claimOnce,
  installmentKey,
  installmentTitle,
  reminderHits,
  reminderKey,
  stayblzDeadlineIds,
  upcomingInstallments,
} = require("../dist/lib/nominationInstallments");

const race = "44444444-4444-4444-8444-444444444444";
const nomination = "88888888-8888-4888-8888-888888888888";
const sustaining = "99999999-9999-4999-8999-999999999999";
const entry = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function row(id, kind, seq, dueOn, amountCents, condition = "always") {
  return { id, raceId: race, kind, seq, label: kind, dueOn, amountCents, condition };
}

const schedule = [
  row(nomination, "original_nomination", 1, "2026-11-01", 50000),
  row(sustaining, "sustaining", 2, "2026-12-15", 25000),
  row(entry, "entry_fee", 3, "2027-01-10", 10000),
  row("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "late_payment", 4, "2026-12-20", 9000),
];

test("installment status is due, paid via Stayblz, paid by you, missed, or not eligible", () => {
  const today = "2026-12-01";
  const open = buildTimeline(schedule, [], today);
  assert.deepEqual(open.map((item) => item.status), ["missed", "not_eligible", "not_eligible"]);
  assert.equal(open.find((item) => item.kind === "late_payment"), undefined);
  assert.equal(open[0].amountCents, 50000);
  assert.equal(open[0].key, installmentKey("original_nomination", 1));

  const stayblz = buildTimeline(schedule, [{ deadlineId: nomination, source: "stayblz" }], today);
  assert.equal(stayblz[0].status, "paid_stayblz");
  assert.equal(stayblz[1].status, "due");
  assert.equal(stayblz[2].status, "due");

  const manual = buildTimeline(schedule, [{ deadlineId: sustaining, source: "manual", paymentId: "pay-1" }], today);
  assert.equal(manual[0].status, "missed");
  assert.equal(manual[1].status, "paid_manual");
  assert.equal(manual[1].paymentId, "pay-1");
  assert.equal(manual[2].status, "not_eligible");

  const unknown = buildTimeline([row(entry, "entry_fee", 1, null, null)], [], today);
  assert.equal(unknown[0].dueOn, null);
  assert.equal(unknown[0].amountCents, null);
  assert.equal(unknown[0].status, "due");
});

test("a Stayblz mailing counts only when one installment has that amount", () => {
  const ids = stayblzDeadlineIds({
    payments: [{ deadlineId: nomination, status: "paid" }],
    mailings: [{ raceId: race, nominationCents: 25000, status: "mailed" }],
    installments: [
      { id: nomination, raceId: race, amountCents: 50000 },
      { id: sustaining, raceId: race, amountCents: 25000 },
      { id: entry, raceId: race, amountCents: 25000 },
    ],
  });
  assert.equal(ids.has(nomination), true);
  assert.equal(ids.has(sustaining), false);
  const unique = stayblzDeadlineIds({
    payments: [],
    mailings: [{ raceId: race, nominationCents: 10000, status: "delivered" }],
    installments: [
      { id: sustaining, raceId: race, amountCents: 25000 },
      { id: entry, raceId: race, amountCents: 10000 },
    ],
  });
  assert.deepEqual([...unique], [entry]);
});

test("reminders are 14, 7, and 2 days before a due installment, once each", () => {
  const items = buildTimeline(
    [row(sustaining, "sustaining", 1, "2026-12-29", 25000)],
    [],
    "2026-12-15",
  );
  assert.deepEqual(reminderHits(items, "2026-12-15"), [{ deadlineId: sustaining, step: "d14", offset: 14 }]);
  assert.deepEqual(reminderHits(items, "2026-12-22"), [{ deadlineId: sustaining, step: "d7", offset: 7 }]);
  assert.deepEqual(reminderHits(items, "2026-12-27"), [{ deadlineId: sustaining, step: "d2", offset: 2 }]);
  const missed = buildTimeline([row(sustaining, "sustaining", 1, "2026-12-01", 25000)], [], "2026-12-15");
  assert.deepEqual(reminderHits(missed, "2026-12-15"), []);
  const paid = buildTimeline(
    [row(sustaining, "sustaining", 1, "2026-12-29", 25000)],
    [{ deadlineId: sustaining, source: "manual" }],
    "2026-12-15",
  );
  assert.deepEqual(reminderHits(paid, "2026-12-15"), []);
  const dropped = buildTimeline(schedule, [], "2026-12-20");
  assert.equal(dropped.find((item) => item.id === entry).status, "not_eligible");
  assert.deepEqual(reminderHits(dropped, "2026-12-27"), []);
  assert.equal(installmentTitle("original_nomination", 1), "Nomination");
  assert.equal(installmentTitle("sustaining", 2), "Sustaining #2");
  assert.equal(installmentTitle("entry_fee", 1), "Entry");
  assert.equal(installmentTitle("supplement", 1), "Supplement");
  assert.deepEqual(reminderHits(items, "2026-11-29", () => [30]), [{ deadlineId: sustaining, step: "d30", offset: 30 }]);
  assert.deepEqual(reminderHits(items, "2026-12-15", () => []), []);

  const seen = new Set();
  const key = reminderKey("owner", "horse", sustaining, "d14");
  assert.equal(claimOnce(seen, key), true);
  assert.equal(claimOnce(seen, key), false);
  assert.equal(seen.size, 1);

  const window = upcomingInstallments(items, "2026-12-15", 30);
  assert.equal(window.payments.length, 1);
  assert.equal(window.totalCents, 25000);
  assert.equal(window.hiddenAmounts, 0);
});
