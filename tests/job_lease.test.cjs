const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const lease = require("../dist/lib/jobLease");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "stayblz-job-lease-"));
}

function worker(dir, ttlMs, holdMs) {
  const script = `
    const lease = require(${JSON.stringify(path.join(__dirname, "../dist/lib/jobLease.js"))});
    const dir = process.argv[1];
    const ttlMs = Number(process.argv[2]);
    const holdMs = Number(process.argv[3]);
    const started = Date.now();
    let held = null;
    const tick = () => {
      if (!held) {
        held = lease.tryAcquireJobLease({ dir, ttlMs, color: "test", holder: "worker-" + process.pid });
        if (held) process.stdout.write("held " + process.pid + "\\n");
      } else if (!lease.heartbeatJobLease(held.token, { dir, ttlMs })) {
        held = null;
        process.stdout.write("lost " + process.pid + "\\n");
      }
      if (Date.now() - started >= holdMs) {
        if (held) lease.releaseJobLease(held.token, { dir });
        process.exit(0);
      }
    };
    tick();
    setInterval(tick, 50);
  `;
  return spawn(process.execPath, ["-e", script, dir, String(ttlMs), String(holdMs)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collect(child) {
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  return () => out;
}

test("exactly one process holds the job lease", async () => {
  const dir = tempDir();
  const a = worker(dir, 1000, 900);
  const b = worker(dir, 1000, 900);
  let holderPid = null;
  const sampler = setInterval(() => {
    const live = [a.pid, b.pid].filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (live.length < 2) return;
    const held = lease.jobLeaseHolder({ dir, ttlMs: 1000 });
    if (!held) return;
    if (holderPid == null) holderPid = held.pid;
    assert.equal(held.pid, holderPid);
  }, 20);
  const codes = await Promise.all([
    new Promise((resolve) => a.on("exit", resolve)),
    new Promise((resolve) => b.on("exit", resolve)),
  ]);
  clearInterval(sampler);
  assert.deepEqual(codes, [0, 0]);
  assert.ok(holderPid, "one process should have held the lease while both were alive");
});

test("handover lets the waiting process take the lease after release", async () => {
  const dir = tempDir();
  const first = lease.tryAcquireJobLease({ dir, ttlMs: 2000, pid: process.pid, holder: "first" });
  assert.ok(first);
  assert.equal(lease.tryAcquireJobLease({ dir, ttlMs: 2000, pid: process.pid + 1, holder: "second" }), null);
  assert.equal(lease.releaseJobLease(first.token, { dir, pid: process.pid }), true);
  const second = lease.tryAcquireJobLease({ dir, ttlMs: 2000, pid: process.pid, holder: "second" });
  assert.ok(second);
  assert.equal(second.holder, "second");
  assert.equal(lease.releaseJobLease(second.token, { dir, pid: process.pid }), true);
});

test("crash recovery takes the lease after the heartbeat expires", async () => {
  const dir = tempDir();
  const child = worker(dir, 300, 5000);
  const read = collect(child);
  const started = Date.now();
  while (!read().includes("held ") && Date.now() - started < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.match(read(), /held /);
  child.kill("SIGKILL");
  await new Promise((resolve) => child.on("exit", resolve));
  const died = Date.now();
  let taken = null;
  while (!taken && Date.now() - died < 2000) {
    taken = lease.tryAcquireJobLease({ dir, ttlMs: 300, pid: process.pid, holder: "recovery" });
    if (!taken) await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(taken, "expired lease should be recoverable");
  assert.equal(taken.holder, "recovery");
  assert.equal(lease.releaseJobLease(taken.token, { dir, pid: process.pid }), true);
});
