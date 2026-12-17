const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.FEATURE_NOMINATIONS_CALENDAR = "on";
process.env.FEATURE_NOMINATIONS_HUB = "on";
delete process.env.FEATURE_TRACK_PHOTO_UPLOAD;

const { installDatabase } = require("./support/pgrest.cjs");
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { communityStorage } = require("../dist/lib/communityStorage");
const { trackPhotoUploadOn } = require("../dist/lib/features");

const adminId = "b2222222-2222-4222-8222-222222222222";
const memberId = "c3333333-3333-4333-8333-333333333333";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xd9]);
const gif = Buffer.from("GIF89a", "ascii");

const files = new Map();
const original = {
  upload: communityStorage.upload,
  download: communityStorage.download,
  remove: communityStorage.remove,
};

let server;
let origin;
let adminToken;
let memberToken;

before(async () => {
  communityStorage.upload = async (path, body) => {
    files.set(path, Buffer.from(body));
  };
  communityStorage.download = async (path) => {
    const file = files.get(path);
    if (!file) throw new Error("missing_file");
    return file;
  };
  communityStorage.remove = async (paths) => {
    for (const path of paths) files.delete(path);
  };
  const database = await installDatabase(supabase);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  adminToken = auth.createSession({ id: adminId, username: "admin@example.test", displayName: "Admin", role: "admin", email: "admin@example.test" });
  memberToken = auth.createSession({ id: memberId, username: "member@example.test", displayName: "Member", role: "member", email: "member@example.test" });
  void database;
});

after(() => {
  communityStorage.upload = original.upload;
  communityStorage.download = original.download;
  communityStorage.remove = original.remove;
  auth.destroySession(adminToken);
  auth.destroySession(memberToken);
  delete process.env.FEATURE_TRACK_PHOTO_UPLOAD;
  return new Promise((resolve) => server.close(resolve));
});

async function call(method, path, token, body, headers = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: "Bearer " + token, ...headers },
    body,
  });
  const type = response.headers.get("content-type") || "";
  if (type.startsWith("image/")) {
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()), type };
  }
  return { status: response.status, body: await response.json().catch(() => null) };
}

test("the photo upload flag is on only when the value is exactly on", () => {
  assert.equal(trackPhotoUploadOn(), false);
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "ON";
  assert.equal(trackPhotoUploadOn(), false);
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "true";
  assert.equal(trackPhotoUploadOn(), false);
  delete process.env.FEATURE_TRACK_PHOTO_UPLOAD;
  assert.equal(trackPhotoUploadOn(), false);
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "on";
  assert.equal(trackPhotoUploadOn(), true);
});

test("the upload route stays hidden until the flag is exactly on", async () => {
  delete process.env.FEATURE_TRACK_PHOTO_UPLOAD;
  const hidden = await call("POST", "/api/nominations/tracks/churchill-downs/photo", adminToken, jpeg, { "content-type": "image/jpeg" });
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.code, "route_not_found");
});

test("a member cannot replace a track photo, and a bad file is refused", async () => {
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "on";
  const member = await call("POST", "/api/nominations/tracks/churchill-downs/photo", memberToken, jpeg, { "content-type": "image/jpeg" });
  assert.equal(member.status, 403);
  const gifPost = await call("POST", "/api/nominations/tracks/churchill-downs/photo", adminToken, gif, { "content-type": "image/gif" });
  assert.equal(gifPost.status, 400);
  assert.equal(gifPost.body.code, "bad_image");
  const httpSource = await call("POST", "/api/nominations/tracks/churchill-downs/photo", adminToken, jpeg, {
    "content-type": "image/jpeg",
    "x-photo-source": "http://example.com/photo",
  });
  assert.equal(httpSource.status, 400);
  assert.equal(httpSource.body.code, "bad_source");
});

test("an admin upload replaces the seed photo and removing it restores that photo", async () => {
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "on";
  const before = await call("GET", "/api/nominations/tracks/churchill-downs", adminToken);
  assert.equal(before.status, 200);
  assert.match(before.body.track.photo.url, /^https:\/\//);
  const seedUrl = before.body.track.photo.url;

  const saved = await call("POST", "/api/nominations/tracks/churchill-downs/photo", adminToken, jpeg, {
    "content-type": "image/jpeg",
    "x-photo-credit": encodeURIComponent("Jason Berry"),
    "x-photo-source": "https://www.churchilldowns.com/",
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.photo.credit, "Jason Berry");
  assert.equal(saved.body.photo.creditUrl, "https://www.churchilldowns.com/");
  assert.equal(saved.body.photo.licence, null);

  const detail = await call("GET", "/api/nominations/tracks/churchill-downs", memberToken);
  assert.equal(detail.body.track.photoOverride, true);
  assert.equal(detail.body.track.photo.url, "/api/nominations/tracks/churchill-downs/photo");
  assert.equal(detail.body.track.photo.credit, "Jason Berry");
  const listed = await call("GET", "/api/nominations/tracks?q=churchill", memberToken);
  assert.equal(listed.body.tracks[0].photo.url, "/api/nominations/tracks/churchill-downs/photo");

  const image = await call("GET", "/api/nominations/tracks/churchill-downs/photo", memberToken);
  assert.equal(image.status, 200);
  assert.equal(image.type, "image/jpeg");
  assert.equal(image.bytes[0], 0xff);

  const removed = await call("DELETE", "/api/nominations/tracks/churchill-downs/photo", adminToken);
  assert.equal(removed.status, 200);
  const restored = await call("GET", "/api/nominations/tracks/churchill-downs", memberToken);
  assert.equal(restored.body.track.photo.url, seedUrl);
  assert.notEqual(restored.body.track.photoOverride, true);
  const gone = await call("GET", "/api/nominations/tracks/churchill-downs/photo", memberToken);
  assert.equal(gone.status, 404);
});

test("removing an override with no seed photo leaves the pastel panel", async () => {
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "on";
  const saved = await call("POST", "/api/nominations/tracks/zia-park/photo", adminToken, jpeg, { "content-type": "image/jpeg" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.photo.credit, null);
  const shown = await call("GET", "/api/nominations/tracks/zia-park", memberToken);
  assert.equal(shown.body.track.photo.url, "/api/nominations/tracks/zia-park/photo");
  assert.equal(shown.body.track.photo.credit, null);
  const removed = await call("DELETE", "/api/nominations/tracks/zia-park/photo", adminToken);
  assert.equal(removed.status, 200);
  const plain = await call("GET", "/api/nominations/tracks/zia-park", memberToken);
  assert.equal(plain.body.track.photo, null);
});

test("an image over 10 MB is refused", async () => {
  process.env.FEATURE_TRACK_PHOTO_UPLOAD = "on";
  const huge = Buffer.alloc(10 * 1024 * 1024 + 1, 0);
  huge[0] = 0xff;
  huge[1] = 0xd8;
  huge[2] = 0xff;
  const response = await call("POST", "/api/nominations/tracks/churchill-downs/photo", adminToken, huge, { "content-type": "image/jpeg" });
  assert.equal(response.status, 413);
  assert.equal(response.body.code, "too_large");
});
