const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.BARN_WATCH_TOKEN_SECRET = "barn-watch-test-secret";

const { installDatabase } = require("./support/pgrest.cjs");
const { supabase } = require("../dist/lib/supabase");
const barnWatch = require("../dist/lib/barnWatch");
const barnWatchCache = require("../dist/lib/barnWatchCache");
const barnWatchIngest = require("../dist/lib/barnWatchIngest");

const barnId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let database;
let upstream;
let origin;
let snapshotHits = 0;

function camera(id, snapshotPath) {
  return {
    id,
    name: id,
    barnId,
    subUrl: `${origin}/playlist.m3u8`,
    mainUrl: null,
    snapshotUrl: `${origin}${snapshotPath}`,
    upstreamHlsUrl: `${origin}/playlist.m3u8`,
    upstreamHeaders: {},
    isTest: false,
    hasMain: false,
    hasSnapshot: true,
  };
}

function jpeg(bytes) {
  const body = Buffer.alloc(bytes, 7);
  body[0] = 0xff;
  body[1] = 0xd8;
  return body;
}

before(async () => {
  database = await installDatabase(supabase);
  upstream = http.createServer((req, res) => {
    snapshotHits += 1;
    const size = req.url && req.url.includes("big") ? 2_000 : 800;
    res.writeHead(200, { "content-type": "image/jpeg" });
    res.end(jpeg(size));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${upstream.address().port}`;
});

after(async () => {
  if (upstream) await new Promise((resolve) => upstream.close(resolve));
  if (database) await database.close();
});

test("expired barn watch cache entries are deleted, not just ignored", async () => {
  barnWatchCache.resetBarnWatchCache();
  snapshotHits = 0;
  const first = await barnWatchCache.cachedSnapshot(barnId, camera("stall-a", "/snap-a.jpg"));
  assert.equal(first.status, 200);
  assert.equal(barnWatchCache.barnWatchCacheSize(), 1);
  assert.ok(barnWatchCache.barnWatchCacheBytes() >= 800);
  await new Promise((resolve) => setTimeout(resolve, barnWatchCache.BARN_WATCH_SNAPSHOT_TTL_MS + 50));
  barnWatchCache.sweepBarnWatchCache();
  assert.equal(barnWatchCache.barnWatchCacheSize(), 0);
  assert.equal(barnWatchCache.barnWatchCacheBytes(), 0);
  const second = await barnWatchCache.cachedSnapshot(barnId, camera("stall-a", "/snap-a.jpg"));
  assert.equal(second.status, 200);
  assert.equal(snapshotHits, 2);
});

test("the barn watch cache evicts oldest entries when the byte cap is exceeded", async () => {
  const previous = process.env.BARN_WATCH_CACHE_MAX_BYTES;
  process.env.BARN_WATCH_CACHE_MAX_BYTES = "2500";
  barnWatchCache.resetBarnWatchCache();
  try {
    await barnWatchCache.cachedSnapshot(barnId, camera("stall-old", "/big-old.jpg"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await barnWatchCache.cachedSnapshot(barnId, camera("stall-new", "/big-new.jpg"));
    assert.ok(barnWatchCache.barnWatchCacheBytes() <= 2500, `cache held ${barnWatchCache.barnWatchCacheBytes()} bytes`);
    assert.equal(barnWatchCache.barnWatchCacheSize(), 1);
    const kept = await barnWatchCache.cachedSnapshot(barnId, camera("stall-new", "/big-new.jpg"));
    assert.equal(kept.status, 200);
    snapshotHits = 0;
    await barnWatchCache.cachedSnapshot(barnId, camera("stall-old", "/big-old.jpg"));
    assert.equal(snapshotHits, 1, "the oldest snapshot should have been evicted");
  } finally {
    if (previous === undefined) delete process.env.BARN_WATCH_CACHE_MAX_BYTES;
    else process.env.BARN_WATCH_CACHE_MAX_BYTES = previous;
    barnWatchCache.resetBarnWatchCache();
  }
});

test("event snapshots drop with the 500-event list and stay under the count and byte caps", async () => {
  const previousMax = process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX;
  const previousBytes = process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX_BYTES;
  barnWatch.forgetBarnWatchEventRuntime();
  barnWatchIngest.resetBarnWatchIngest();
  process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX = "3";
  process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX_BYTES = "2500";
  try {
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      const stored = barnWatchIngest.storeDeviceEvent({
        barnId,
        cameraId: "stall-a",
        ts: new Date(Date.UTC(2027, 0, 1, 0, 0, i)).toISOString(),
        type: "restless",
        severity: "warning",
        details: null,
        snapshotJpeg: jpeg(800),
        snapshotUrl: null,
        clientEventId: `snap-${i}`,
      });
      ids.push(stored.event.id);
    }
    assert.ok(barnWatchIngest.barnWatchSnapshotStoreSize() <= 3);
    assert.ok(barnWatchIngest.barnWatchSnapshotStoreBytes() <= 2500);
    assert.equal(barnWatchIngest.snapshotForEvent(ids[0]), null);
    assert.ok(barnWatchIngest.snapshotForEvent(ids[4]));

    process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX = "500";
    process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX_BYTES = String(16 * 1024 * 1024);
    barnWatch.forgetBarnWatchEventRuntime();
    barnWatchIngest.resetBarnWatchIngest();
    let firstId = "";
    for (let i = 0; i < 501; i += 1) {
      const stored = barnWatchIngest.storeDeviceEvent({
        barnId,
        cameraId: "stall-a",
        ts: new Date(Date.UTC(2027, 0, 2, 0, 0, 0, i)).toISOString(),
        type: "up_down",
        severity: "warning",
        details: null,
        snapshotJpeg: jpeg(32),
        snapshotUrl: null,
        clientEventId: `cap-${i}`,
      });
      if (i === 0) firstId = stored.event.id;
    }
    assert.equal(barnWatch.barnWatchEvents().length, 500);
    assert.equal(barnWatchIngest.snapshotForEvent(firstId), null);
    assert.ok(barnWatchIngest.barnWatchSnapshotStoreSize() <= 500);
  } finally {
    if (previousMax === undefined) delete process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX;
    else process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX = previousMax;
    if (previousBytes === undefined) delete process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX_BYTES;
    else process.env.BARN_WATCH_EVENT_SNAPSHOT_MAX_BYTES = previousBytes;
    barnWatch.forgetBarnWatchEventRuntime();
    barnWatchIngest.resetBarnWatchIngest();
  }
});
