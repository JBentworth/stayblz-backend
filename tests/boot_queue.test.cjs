const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = "test";
process.env.BOOT_QUEUE = "on";

const { enqueueWarmJob, resetBootQueue, setBootQueuePauseMs, bootQueueBusy } = require("../dist/lib/bootQueue");

test("boot warm-ups run one at a time with a pause between jobs", async () => {
  resetBootQueue();
  setBootQueuePauseMs(20);
  const order = [];
  let inflight = 0;
  let max = 0;
  const job = (name, ms) => async () => {
    inflight += 1;
    max = Math.max(max, inflight);
    order.push(`start:${name}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    order.push(`end:${name}`);
    inflight -= 1;
  };
  enqueueWarmJob("one", job("one", 30));
  enqueueWarmJob("two", job("two", 10));
  enqueueWarmJob("three", job("three", 10));
  const started = Date.now();
  while (bootQueueBusy() && Date.now() - started < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(bootQueueBusy(), false);
  assert.equal(max, 1);
  assert.deepEqual(order, ["start:one", "end:one", "start:two", "end:two", "start:three", "end:three"]);
  resetBootQueue();
});

test("a second enqueue of the same warm-up name is skipped while it is waiting", async () => {
  resetBootQueue();
  setBootQueuePauseMs(0);
  let runs = 0;
  enqueueWarmJob("same", async () => {
    runs += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  enqueueWarmJob("same", async () => {
    runs += 1;
  });
  const started = Date.now();
  while (bootQueueBusy() && Date.now() - started < 2_000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(runs, 1);
  resetBootQueue();
});
