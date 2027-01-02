const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.BOOT_QUEUE = "on";
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";

const picks = require("../dist/lib/claimPicks");
const enrich = require("../dist/lib/claimPickEnrich");
const { enqueueWarmJob, resetBootQueue, setBootQueuePauseMs, bootQueueBusy, activeWarmJob, setActiveWarmJobForTest } = require("../dist/lib/bootQueue");
const { startEventLoopLagMonitorForTest, resetEventLoopLagMonitor, lastEventLoopLagWarning } = require("../dist/lib/eventLoopLag");

function claimer(index, today) {
  return {
    horseKey: "horse-" + index,
    horseName: "Warm Filly " + index,
    sire: "Warm Sire",
    dam: "Warm Dam",
    damSire: "Warm Dam Sire",
    sex: "filly",
    age: 4,
    trackName: "Delta Downs",
    trackSlug: "delta-downs",
    raceNumber: 3,
    raceDate: today,
    postTime: "1:40 PM MT",
    claimingPrice: 20000,
    purse: 80000,
    raceConditions: "$20,000 Claiming",
    isOptionalClaiming: false,
    optionalClaimingNote: null,
    reEntered: false,
    reEnteredNote: null,
    notChecked: ["sales", "vet"],
    watchlistItem: null,
    claimingLabel: "CLAIM FOR $20,000",
    summaryNotes: null,
    crossNotes: null,
    scoutAgentName: null,
    scoutBriefId: null,
    reportId: null,
    reviewStatus: null,
    equibaseUrl: null,
    source: "formfav",
    id: "horse-" + index,
    pedigree: null,
    postTimeLocal: "3:40 PM",
    optionalClaimNote: null,
    salesChecked: false,
    vetChecked: false,
    status: null,
    managerNotes: null,
    blackTypeNotes: null,
    sireBookNotes: null,
    riskNotes: null,
    trainer: "Test Trainer",
    jockey: "Test Jockey",
    stayblzProfileUrl: null,
    formfavCode: "gallops",
    valueEntryId: null,
    publishedBriefId: null,
    scoutBrief: null,
    value: null,
    ownBlackType: false,
    damBlackType: false,
  };
}

async function ticksDuring(work) {
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 15);
  const started = Date.now();
  await work();
  const elapsed = Date.now() - started;
  clearInterval(timer);
  return { ticks, elapsed };
}

test("Claim Game picks scoring over a large pool yields so a timer can fire", async () => {
  const today = "2026-12-26";
  const board = Array.from({ length: 1800 }, (_, index) => claimer(index, today));
  const sync = picks.selectClaimPicks(board, [], today, 20);
  const { ticks, elapsed } = await ticksDuring(() => picks.selectClaimPicksAsync(board, [], today, 20));
  const asyncPicks = await picks.selectClaimPicksAsync(board, [], today, 20);
  assert.equal(asyncPicks.poolSize, sync.poolSize);
  assert.equal(asyncPicks.picks.length, sync.picks.length);
  assert.equal(ticks >= 1, true, "event loop stayed blocked for " + elapsed + "ms with " + ticks + " timer ticks");
});

test("local pick-card scoring yields across a large Claim Game board", async () => {
  const board = Array.from({ length: 1800 }, (_, index) => claimer(index, "2026-12-26"));
  const { ticks, elapsed } = await ticksDuring(() => enrich.attachLocalPickCards(board));
  assert.equal(board.every((entry) => entry.pickCard && typeof entry.pickCard.stayblzScore === "number"), true);
  assert.equal(ticks >= 1, true, "pick-card scoring blocked the event loop for " + elapsed + "ms");
});

test("lightweight boot warm-ups run before the Claim Game board rebuild", async () => {
  resetBootQueue();
  setBootQueuePauseMs(0);
  const order = [];
  enqueueWarmJob("claim-board", async () => {
    order.push("claim-board");
    assert.equal(activeWarmJob(), "claim-board");
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  enqueueWarmJob("catalog-start", async () => {
    order.push("catalog-start");
  });
  enqueueWarmJob("racing-overview-start", async () => {
    order.push("racing-overview-start");
  });
  const started = Date.now();
  while (bootQueueBusy() && Date.now() - started < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(order, ["catalog-start", "racing-overview-start", "claim-board"]);
  resetBootQueue();
});

test("event-loop lag monitor logs the active boot warm-up job", async () => {
  resetEventLoopLagMonitor();
  try {
    assert.equal(startEventLoopLagMonitorForTest(), true);
    setActiveWarmJobForTest("claim-board");
    await new Promise((resolve) => setTimeout(resolve, 80));
    const end = Date.now() + 700;
    while (Date.now() < end) {
      // Hold the thread so the lag monitor can see a stall.
    }
    const started = Date.now();
    while (Date.now() - started < 2_000 && !lastEventLoopLagWarning()) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const warning = lastEventLoopLagWarning();
    assert.match(warning, /\[boot\] event-loop lag \d+ms/);
    assert.match(warning, /live=\d+/);
    assert.match(warning, /job=claim-board/);
  } finally {
    setActiveWarmJobForTest(null);
    resetEventLoopLagMonitor();
  }
});
