// Admin import can copy a stallion photo into the public stallion-photos bucket, and can replace one already there.
// Fetch and storage are mocked. No image is downloaded and nothing is uploaded to a real bucket.
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "https://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const supabase = require("../dist/lib/supabase").supabase;
const photos = require("../dist/lib/stallionPhotoRehost");

const owner = "11111111-1111-4111-8111-111111111111";
const admin = "44444444-4444-4444-8444-444444444444";
const tokens = new Map();
let server, origin, database, db;
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const uploads = [];
const fetches = [];
let seq = 0;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  supabase.storage = {
    from(bucket) {
      return {
        upload(path, body, options) {
          uploads.push({
            bucket,
            path,
            size: body.length,
            contentType: options?.contentType,
            upsert: options?.upsert,
          });
          return Promise.resolve({ data: { path }, error: null });
        },
      };
    },
  };
  for (const [id, first, last, role] of [
    [owner, "Olive", "Owner", "member"],
    [admin, "Ada", "Admin", "admin"],
  ]) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role, email }));
  }
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  photos.stallionPhotoDeps.fetch = (url, init) => fetch(url, init);
  photos.stallionPhotoDeps.timeoutMs = photos.PHOTO_FETCH_MS;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

beforeEach(() => {
  uploads.length = 0;
  fetches.length = 0;
  photos.stallionPhotoDeps.timeoutMs = photos.PHOTO_FETCH_MS;
  photos.stallionPhotoDeps.fetch = async (url) => {
    fetches.push(url);
    throw new Error("unexpected photo fetch");
  };
});

async function call(user, path, { body, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body ? "POST" : "GET"),
    headers: { ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}), "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

function useFetch(impl) {
  photos.stallionPhotoDeps.fetch = async (url, init) => {
    fetches.push(url);
    return impl(url, init);
  };
}

function imageResponse(bytes = jpeg, type = "image/jpeg") {
  return new Response(bytes, { status: 200, headers: { "content-type": type } });
}

function horse(over = {}) {
  seq += 1;
  return {
    name: `Photo Horse ${seq}`,
    breed: "quarter_horse",
    foaled: 2016,
    registration: `PH-${seq}`,
    farm: `Photo Test Farm ${seq}`,
    location: "Guthrie, Oklahoma",
    region: "US-OK",
    sire: "Jet Deck",
    dam: "Lena",
    photo_credit: "Jane Photographer",
    photo_license_url: "https://creativecommons.org/licenses/by/4.0/",
    photo_page_url: "https://photos.example/pages/horse",
    photo_source: "farm",
    ...over,
  };
}

function post(user, rows, flags = {}) {
  return call(user, "/api/stallions/import", {
    body: { attestPublic: true, source: "Photo roster", sourceUrl: "https://photos.example/roster", rows, ...flags },
  });
}

async function stored(id) {
  const { rows } = await db.query(
    "select photo_url, photo_credit, photo_license_url, photo_page_url, photo_source, claimed, owner_id from stallions where id = $1",
    [id],
  );
  return rows[0];
}

function sha(url) {
  return createHash("sha1").update(url).digest("hex");
}

const hosted = "https://example.supabase.co/storage/v1/object/public/stallion-photos/already.jpg";

test("photo flags stay off unless they are JSON true, and a member cannot import", async () => {
  assert.equal(photos.PHOTO_FETCH_MS, 15000);
  assert.equal(photos.PHOTO_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(photos.PHOTO_CONCURRENCY, 3);
  assert.equal(photos.PHOTO_USER_AGENT, "StayblzStallionImport/1.0");
  const denied = await post(owner, [horse({ photo_url: "https://photos.example/nope.jpg" })], { rehostPhotos: true });
  assert.equal(denied.status, 403);

  const url = "https://photos.example/flags/plain.jpg";
  const imported = await post(admin, [horse({ photo_url: url })], { rehostPhotos: "true", overrideStoredPhotos: 1 });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.created, 1);
  assert.equal(imported.data.rehosted, 0);
  assert.equal(imported.data.failed, 0);
  assert.equal(imported.data.skipped_owner_photo, 0);
  assert.equal(imported.data.kept, 0);
  assert.equal(imported.data.results[0].photo, "set");
  assert.equal(fetches.length, 0);
  assert.equal(uploads.length, 0);
  const row = await stored(imported.data.results[0].stallionId);
  assert.equal(row.photo_url, url);
  assert.equal(row.photo_credit, "Jane Photographer");
});

test("rehostPhotos copies an image into stallion-photos and keeps the credit", async () => {
  const url = "https://photos.example/jets/one.jpg";
  let seen;
  useFetch(async (fetched, init) => {
    seen = init;
    assert.equal(fetched, url);
    return imageResponse();
  });
  const imported = await post(admin, [horse({ photo_url: url, photo_source: "wikimedia" })], { rehostPhotos: true });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.created, 1);
  assert.equal(imported.data.updated, 0);
  assert.equal(imported.data.rehosted, 1);
  assert.equal(imported.data.failed, 0);
  assert.equal(imported.data.kept, 0);
  const result = imported.data.results[0];
  assert.equal(result.photo, "rehosted");
  assert.equal(result.photoReason, undefined);
  const id = result.stallionId;
  const objectPath = `${id}/${sha(url)}.jpg`;
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].bucket, "stallion-photos");
  assert.equal(uploads[0].path, objectPath);
  assert.equal(uploads[0].size, jpeg.length);
  assert.equal(uploads[0].contentType, "image/jpeg");
  assert.equal(uploads[0].upsert, true);
  assert.equal(new Headers(seen.headers).get("user-agent"), photos.PHOTO_USER_AGENT);
  assert.equal(new Headers(seen.headers).get("accept"), "image/*");
  assert.equal(seen.redirect, "follow");
  assert.ok(seen.signal instanceof AbortSignal);
  const row = await stored(id);
  assert.equal(row.photo_url, photos.publicStallionPhotoUrl(objectPath));
  assert.match(row.photo_url, /\/storage\/v1\/object\/public\/stallion-photos\//);
  assert.equal(row.photo_credit, "Jane Photographer");
  assert.equal(row.photo_license_url, "https://creativecommons.org/licenses/by/4.0/");
  assert.equal(row.photo_page_url, "https://photos.example/pages/horse");
  assert.equal(row.photo_source, "wikimedia");
  const page = await call(null, `/api/public/stallions/${id}`);
  assert.equal(page.data.stallion.photo.url, row.photo_url);
  assert.equal(page.data.stallion.photo.credit, "Jane Photographer");
  assert.equal(page.data.stallion.photo.pageUrl, "https://photos.example/pages/horse");
  assert.equal(page.data.stallion.photo.source, "wikimedia");
});

test("a response that is not an image is failed and the photo already stored stays", async () => {
  const url = "https://photos.example/jets/kept-external.jpg";
  const row = horse({ photo_url: url });
  const created = await post(admin, [row]);
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.results[0].stallionId;
  const next = "https://photos.example/jets/not-an-image.html";
  useFetch(async () => new Response("<html></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
  const again = await post(admin, [{ ...row, photo_url: next, photo_credit: "Wrong" }], { rehostPhotos: true });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.updated, 1);
  assert.equal(again.data.failed, 1);
  assert.equal(again.data.rehosted, 0);
  assert.equal(again.data.results[0].photo, "failed");
  assert.equal(again.data.results[0].photoReason, "not an image");
  assert.match(again.data.results[0].message, /not an image/);
  assert.equal(uploads.length, 0);
  const saved = await stored(id);
  assert.equal(saved.photo_url, url);
  assert.equal(saved.photo_credit, "Jane Photographer");
});

test("a photo over 10 MB is failed from the declared length and from the body", async () => {
  useFetch(async () => ({
    ok: true,
    status: 200,
    headers: {
      get(name) {
        const headers = { "content-type": "image/jpeg", "content-length": String(photos.PHOTO_MAX_BYTES + 1) };
        return headers[name.toLowerCase()] ?? null;
      },
    },
    body: new ReadableStream({
      pull(controller) {
        controller.enqueue(jpeg);
        controller.close();
      },
    }),
  }));
  const declared = horse({ photo_url: "https://photos.example/jets/too-big-header.jpg" });
  const byHeader = await post(admin, [declared], { rehostPhotos: true });
  assert.equal(byHeader.status, 200, JSON.stringify(byHeader.data));
  assert.equal(byHeader.data.failed, 1);
  assert.equal(byHeader.data.results[0].photoReason, "too large");
  assert.equal(uploads.length, 0);
  assert.equal((await stored(byHeader.data.results[0].stallionId)).photo_url, "");

  const chunk = Buffer.alloc(64 * 1024, 7);
  const total = photos.PHOTO_MAX_BYTES + chunk.length;
  useFetch(async () => {
    let sent = 0;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (sent >= total) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
          sent += chunk.length;
        },
      }),
      { status: 200, headers: { "content-type": "image/jpeg" } },
    );
  });
  const streamed = await post(admin, [horse({ photo_url: "https://photos.example/jets/too-big-body.jpg" })], { rehostPhotos: true });
  assert.equal(streamed.status, 200, JSON.stringify(streamed.data));
  assert.equal(streamed.data.failed, 1);
  assert.equal(streamed.data.results[0].photoReason, "too large");
  assert.equal(uploads.length, 0);
  assert.equal((await stored(streamed.data.results[0].stallionId)).photo_url, "");
});

test("an owner-uploaded photo is not replaced, even when both flags are on", async () => {
  const url = "https://photos.example/jets/owner-original.jpg";
  const row = horse({ photo_url: url });
  const created = await post(admin, [row]);
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.results[0].stallionId;
  const farm = await db.query("select farm_id from stallions where id = $1", [id]);
  await db.query("update stallion_farms set owner_id = $2, claimed_at = now() where id = $1", [farm.rows[0].farm_id, owner]);
  const fileId = randomUUID();
  await db.query(
    "insert into stallion_files (id, stallion_id, owner_id, kind, storage_key, content_type, size_bytes, width, height) values ($1,$2,$3,'photo',$4,'image/jpeg',1000,800,600)",
    [fileId, id, owner, `stallions/${owner}/${fileId}.jpg`],
  );
  const next = "https://photos.example/jets/owner-replacement.jpg";
  useFetch(async () => imageResponse());
  const again = await post(admin, [{ ...row, photo_url: next, photo_credit: "Someone else" }], {
    rehostPhotos: true,
    overrideStoredPhotos: true,
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.updatedAssigned, 1);
  assert.equal(again.data.skipped_owner_photo, 1);
  assert.equal(again.data.rehosted, 0);
  assert.equal(again.data.failed, 0);
  assert.equal(again.data.results[0].photo, "skipped_owner_photo");
  assert.match(again.data.results[0].message, /uploaded photo was left as it is/);
  assert.equal(fetches.length, 0);
  assert.equal(uploads.length, 0);
  const saved = await stored(id);
  assert.equal(saved.photo_url, url);
  assert.equal(saved.photo_credit, "Jane Photographer");
  assert.equal(saved.owner_id, owner);

  fetches.length = 0;
  const direct = await photos.applyImportPhotos(
    [{ row: 1, stallionId: id, url: next, credit: "Someone else", licenseUrl: "", pageUrl: "", source: "farm", allow: true }],
    { rehostPhotos: true, overrideStoredPhotos: true },
  );
  assert.deepEqual(direct, [{ row: 1, result: "skipped_owner_photo" }]);
  assert.equal(fetches.length, 0);
  assert.equal((await stored(id)).photo_url, url);
});

test("a claimed stallion's photo is left unchanged when override is on", async () => {
  const url = hosted;
  const row = horse({ photo_url: url, photo_credit: "Farm office" });
  const created = await post(admin, [row]);
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.results[0].stallionId;
  await db.query(
    "update stallions set claimed = true, owner_id = $2, owner_name = 'Olive Owner', owner_confirmed_at = now() where id = $1",
    [id, owner],
  );
  useFetch(async () => imageResponse());
  const again = await post(admin, [{ ...row, photo_url: "https://photos.example/jets/claimed-new.jpg", photo_credit: "Someone else" }], {
    rehostPhotos: true,
    overrideStoredPhotos: true,
  });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.skippedClaimed, 1);
  assert.equal(again.data.rehosted, 0);
  assert.equal(again.data.kept, 0);
  assert.equal(again.data.results[0].photo, undefined);
  assert.equal(fetches.length, 0);
  assert.equal(uploads.length, 0);
  const saved = await stored(id);
  assert.equal(saved.photo_url, url);
  assert.equal(saved.photo_credit, "Farm office");
});

test("overrideStoredPhotos replaces a bucket photo with the file's link, and rehost leaves it when override is off", async () => {
  const row = horse({ photo_url: hosted, photo_credit: "First credit" });
  const created = await post(admin, [row]);
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const id = created.data.results[0].stallionId;
  assert.equal((await stored(id)).photo_url, hosted);

  useFetch(async () => imageResponse());
  const kept = await post(admin, [{ ...row, photo_url: "https://photos.example/jets/should-not-download.jpg", photo_credit: "Nope" }], {
    rehostPhotos: true,
  });
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  assert.equal(kept.data.updated, 1);
  assert.equal(kept.data.kept, 1);
  assert.equal(kept.data.rehosted, 0);
  assert.equal(kept.data.results[0].photo, "kept");
  assert.equal(fetches.length, 0);
  assert.equal(uploads.length, 0);
  assert.equal((await stored(id)).photo_url, hosted);
  assert.equal((await stored(id)).photo_credit, "First credit");

  const copied = "https://photos.example/jets/copied-over.jpg";
  useFetch(async (fetched) => {
    assert.equal(fetched, copied);
    return imageResponse(jpeg, "image/png");
  });
  const both = await post(admin, [{ ...row, photo_url: copied, photo_credit: "Third credit", photo_source: "farm" }], {
    rehostPhotos: true,
    overrideStoredPhotos: true,
  });
  assert.equal(both.status, 200, JSON.stringify(both.data));
  assert.equal(both.data.rehosted, 1);
  assert.equal(both.data.kept, 0);
  assert.equal(both.data.failed, 0);
  assert.equal(both.data.results[0].photo, "rehosted");
  const objectPath = `${id}/${sha(copied)}.png`;
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].path, objectPath);
  assert.equal(uploads[0].contentType, "image/png");
  const copiedRow = await stored(id);
  assert.equal(copiedRow.photo_url, photos.publicStallionPhotoUrl(objectPath));
  assert.equal(copiedRow.photo_credit, "Third credit");
  assert.equal(copiedRow.photo_source, "farm");

  const external = "https://photos.example/jets/replacement.jpg";
  const replaced = await post(
    admin,
    [{ ...row, photo_url: external, photo_credit: "Second credit", photo_page_url: "https://photos.example/pages/two", photo_source: "wikimedia" }],
    { overrideStoredPhotos: true },
  );
  assert.equal(replaced.status, 200, JSON.stringify(replaced.data));
  assert.equal(replaced.data.kept, 0);
  assert.equal(replaced.data.rehosted, 0);
  assert.equal(replaced.data.results[0].photo, "set");
  assert.equal(uploads.length, 1);
  const afterLink = await stored(id);
  assert.equal(afterLink.photo_url, external);
  assert.equal(afterLink.photo_credit, "Second credit");
  assert.equal(afterLink.photo_page_url, "https://photos.example/pages/two");
  assert.equal(afterLink.photo_source, "wikimedia");
  assert.equal(afterLink.photo_license_url, "https://creativecommons.org/licenses/by/4.0/");
});

test("rehost downloads three photos at a time", async () => {
  let active = 0;
  let max = 0;
  useFetch(async (_url, init) => {
    assert.equal(new Headers(init.headers).get("user-agent"), photos.PHOTO_USER_AGENT);
    active += 1;
    max = Math.max(max, active);
    await new Promise((resolve) => setTimeout(resolve, 40));
    active -= 1;
    return imageResponse();
  });
  const rows = [1, 2, 3, 4].map((n) => horse({ photo_url: `https://photos.example/jets/batch-${n}.jpg` }));
  const imported = await post(admin, rows, { rehostPhotos: true });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.created, 4);
  assert.equal(imported.data.rehosted, 4);
  assert.equal(imported.data.failed, 0);
  assert.equal(uploads.length, 4);
  assert.equal(max, 3);
});

test("a photo download that exceeds the timeout is failed", async () => {
  photos.stallionPhotoDeps.timeoutMs = 30;
  useFetch((_url, init) => new Promise((_resolve, reject) => {
    const fail = () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      reject(error);
    };
    if (init.signal?.aborted) fail();
    else init.signal.addEventListener("abort", fail, { once: true });
  }));
  const imported = await post(admin, [horse({ photo_url: "https://photos.example/jets/slow.jpg" })], { rehostPhotos: true });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.failed, 1);
  assert.equal(imported.data.rehosted, 0);
  assert.equal(imported.data.results[0].photoReason, "timed out");
  assert.match(imported.data.results[0].message, /timed out/);
  assert.equal(uploads.length, 0);
  assert.equal((await stored(imported.data.results[0].stallionId)).photo_url, "");
});
