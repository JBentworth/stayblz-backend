// Public share cards for community posts: only what the author opened to the web, share counts,
// and the referral stored when someone signs up from that link. Real SQL (PGlite). Storage is a
// fake bucket. No remote database.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");

process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { identity } = require("../dist/lib/identity");
const { supabase } = require("../dist/lib/supabase");
const { r2Storage } = require("../dist/lib/r2Storage");
r2Storage.isConfigured = () => false;

const ann = "a1111111-1111-4111-8111-111111111111";
const ben = "b2222222-2222-4222-8222-222222222222";
const newbie = "e5555555-5555-4555-8555-555555555555";
const people = { [ann]: ["Ann", "Archer"], [ben]: ["Ben", "Bishop"] };
const SECRET_EMAIL = "secret-author@example.test";
const SECRET_FARM = "secret-farm@example.test";
const SECRET_HORSE = "Hidden Fee Horse";
const SECRET_COMMENT = "PRIVATE-COMMENT-SENTINEL";
const tokens = new Map();
const files = new Map();
let db, database, server, origin;

const seg = (marker, body) => {
  const b = Buffer.from(body, "latin1");
  const h = Buffer.alloc(4);
  h[0] = 0xff;
  h[1] = marker;
  h.writeUInt16BE(b.length + 2, 2);
  return Buffer.concat([h, b]);
};
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  seg(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"),
  seg(0xe1, "Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x01\0\0\0\0\0\0\0GPS-SECRET"),
  seg(0xda, "\x01\x01\0\0\x3f\0"),
  Buffer.from([0x12, 0xff, 0x00, 0x34]),
  Buffer.from([0xff, 0xd9]),
]);

const fakeStorage = {
  from: () => ({
    async upload(path, body, { contentType }) {
      files.set(path, { body: Buffer.from(body), type: contentType });
      return { data: { path }, error: null };
    },
    async download(path) {
      const f = files.get(path);
      if (!f) return { data: null, error: { message: "Object not found" } };
      return { data: new Blob([f.body], { type: f.type }), error: null };
    },
    async remove() {
      return { data: [], error: null };
    },
  }),
};

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    await db.query("insert into auth.users(id, email) values($1, $2)", [id, first.toLowerCase() + "@example.test"]);
    await db.query("update accounts set email = $2, first_name = $3, last_name = $4 where id = $1", [id, id === ann ? SECRET_EMAIL : first.toLowerCase() + "@example.test", first, last]);
    tokens.set(id, auth.createSession({ id, username: first.toLowerCase() + "@example.test", displayName: `${first} ${last}`, role: "member", email: SECRET_EMAIL }));
  }
  Object.defineProperty(supabase, "storage", { configurable: true, value: fakeStorage });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  delete supabase.storage;
  for (const token of tokens.values()) auth.destroySession(token);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
});

async function call(user, path, { body, raw, type, method } = {}) {
  const response = await fetch(origin + path, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": raw ? type : "application/json",
    },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const buf = Buffer.from(await response.arrayBuffer());
  let data = null;
  try {
    data = JSON.parse(buf.toString());
  } catch {
    /* picture */
  }
  return { status: response.status, data, buf, headers: response.headers };
}

const pub = (id) => call(null, `/api/public/posts/${id}`);

async function horse(owner, fields) {
  const r = await call(owner, "/api/community/horses", {
    body: { name: "Bold Ruler", breed: "Thoroughbred", status: "racing", visibility: "members", ...fields },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.horse.id;
}

async function post(owner, fields) {
  const r = await call(owner, "/api/community/posts", { body: { body: "First start this weekend.", ...fields } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.post;
}

async function stallion(owner, name, breed, status) {
  const { rows } = await db.query(
    `insert into stallions (owner_id, owner_name, owner_confirmed_at, status, name, breed, location, region, season_year, fee_cents, published_at)
     values ($1, 'Ann Archer', now(), $2, $3, $4, 'Lexington KY', 'US-KY', 2026, 987654321, case when $2 = 'published' then now() else null end)
     returning id`,
    [owner, status, name, breed],
  );
  return rows[0].id;
}

test("a new members post is shareable, followers maps to members, and the card has only public fields", async () => {
  const openHorse = await horse(ann, { name: "Bold Ruler", breed: "Thoroughbred" });
  const hidden = await horse(ann, { name: SECRET_HORSE, breed: "Thoroughbred", visibility: "private", description: "SECRET-BARN-LOCATION" });
  const followersHorse = await horse(ann, { name: "Inner Circle", breed: "Quarter Horse", visibility: "followers" });
  const otherBreed = await horse(ann, { name: "Painted Lady", breed: "Paint", visibility: "members" });
  const tb = await stallion(ann, "Tapit", "thoroughbred", "published");
  const draft = await stallion(ann, "Draft King", "quarter_horse", "draft");
  const arabian = await stallion(ann, "Desert Wind", "arabian", "published");
  await db.query(
    `insert into stallion_farms (name, name_key, origin, owner_id, email, phone, claimed_at)
     values ('Archer Farm', 'archer farm', 'member', $1, $2, '555-0100', now())`,
    [ann, SECRET_FARM],
  );

  const closed = await post(ann, { visibility: "members" });
  assert.equal(closed.shareable, true);
  assert.equal(closed.visibility, "members");
  assert.equal((await pub(closed.id)).status, 200);
  // An older members post can still be unshared by a direct update. New inserts cannot.
  await db.query("update community_posts set shareable = false where id = $1", [closed.id]);
  assert.equal((await pub(closed.id)).status, 404);
  assert.equal((await call(null, `/api/public/posts/${closed.id}/share`, { body: { network: "facebook" } })).status, 404);

  const mapped = await post(ann, { body: "circle only", visibility: "followers" });
  assert.equal(mapped.visibility, "members");
  assert.equal(mapped.shareable, true);
  assert.equal((await pub(mapped.id)).status, 200);
  await db.query("update community_posts set visibility = 'followers', shareable = false where id = $1", [mapped.id]);
  await assert.rejects(db.query("update community_posts set shareable = true where id = $1", [mapped.id]));

  const upload = await call(ann, "/api/community/uploads?width=800&height=600", { raw: JPEG, type: "image/jpeg" });
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  const shared = await post(ann, {
    shareable: true,
    horseId: openHorse,
    stallionId: tb,
    imageIds: [upload.data.image.id],
  });
  assert.equal(shared.shareable, true);
  const hiddenLink = await post(ann, { body: "Look at this", shareable: true, horseId: hidden });
  await db.query("update community_posts set stallion_id = $2 where id = $1", [hiddenLink.id, draft]);
  const followerLink = await post(ann, { body: "Followers horse", shareable: true, horseId: followersHorse });
  const paintLink = await post(ann, { body: "Other breed", shareable: true, horseId: otherBreed, stallionId: arabian });

  await call(ben, `/api/community/posts/${shared.id}/like`, { body: { on: true } });
  await call(ben, `/api/community/posts/${shared.id}/comments`, { body: { body: SECRET_COMMENT } });

  const seen = await pub(shared.id);
  assert.equal(seen.status, 200);
  const card = seen.data.post;
  assert.deepEqual(Object.keys(card).sort(), ["author", "counts", "created_at", "horse", "id", "images", "stallion", "text"]);
  assert.deepEqual(Object.keys(card.author).sort(), ["avatarUrl", "name", "type"]);
  assert.equal(card.author.name, "Ann Archer");
  assert.equal(card.author.type, "farm");
  assert.equal(card.author.avatarUrl, null);
  assert.equal(card.id, shared.id);
  assert.equal(card.text, "First start this weekend.");
  assert.equal(card.horse.name, "Bold Ruler");
  assert.equal(card.horse.breed, "TB");
  assert.equal(card.stallion.name, "Tapit");
  assert.equal(card.stallion.breed, "TB");
  assert.equal(card.counts.likes, 1);
  assert.equal(card.counts.comments, 1);
  assert.equal(card.counts.shares, 0);
  assert.equal(card.images.length, 1);
  assert.equal(card.images[0].width, 800);
  assert.equal(card.images[0].url, `http://localhost:5173/api/public/posts/${shared.id}/images/${upload.data.image.id}`);
  assert.match(card.created_at, /^\d{4}-\d{2}-\d{2}T/);
  const dumped = JSON.stringify(seen.data);
  for (const secret of [SECRET_EMAIL, SECRET_FARM, SECRET_HORSE, SECRET_COMMENT, "987654321", "SECRET-BARN", "555-0100", "Draft King", ann])
    assert.equal(dumped.includes(secret), false, secret);

  const noHorse = await pub(hiddenLink.id);
  assert.equal(noHorse.status, 200);
  assert.equal(noHorse.data.post.horse, null);
  assert.equal(noHorse.data.post.stallion, null);
  assert.equal(JSON.stringify(noHorse.data).includes(SECRET_HORSE), false);
  assert.equal((await pub(followerLink.id)).data.post.horse, null);
  assert.equal((await pub(paintLink.id)).data.post.horse, null);
  assert.equal((await pub(paintLink.id)).data.post.stallion, null);

  const picture = await call(null, `/api/public/posts/${shared.id}/images/${upload.data.image.id}`);
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal(picture.buf.includes("GPS-SECRET"), false);
  assert.equal((await call(null, `/api/public/posts/${closed.id}/images/${upload.data.image.id}`)).status, 404);
  assert.equal((await call(null, `/api/public/posts/${shared.id}/images/${closed.id}`)).status, 404);

  const version = "d4444444-4444-4444-8444-444444444444";
  const avatarPath = `avatars/${ann}/${version}`;
  files.set(avatarPath, { body: JPEG, type: "image/jpeg" });
  await db.query(
    `insert into account_avatars (account_id, path, content_type, size_bytes, width, height)
     values ($1, $2, 'image/jpeg', $3, 32, 32)`,
    [ann, avatarPath, JPEG.length],
  );
  const withFace = await pub(shared.id);
  assert.equal(withFace.data.post.author.avatarUrl, `http://localhost:5173/api/public/posts/${shared.id}/avatar`);
  const face = await call(null, `/api/public/posts/${shared.id}/avatar`);
  assert.equal(face.status, 200);
  assert.equal(face.buf.includes("GPS-SECRET"), false);
  assert.equal((await call(null, `/api/public/posts/${closed.id}/avatar`)).status, 404);

  await db.query("delete from stallion_farms where owner_id = $1", [ann]);
  await db.query("insert into member_stables (name, owner_id) values ('Archer Stable', $1)", [ann]);
  assert.equal((await pub(shared.id)).data.post.author.type, "stable");
  await db.query("delete from member_stables where owner_id = $1", [ann]);
  assert.equal((await pub(shared.id)).data.post.author.type, "user");
});

test("share taps count only on a public post, and a public audience is public even before the flag", async () => {
  const opened = await post(ann, { body: "Already public", visibility: "public", shareable: false });
  assert.equal(opened.shareable, true);
  assert.equal(opened.visibility, "public");
  await db.query("update community_posts set shareable = false where id = $1", [opened.id]);
  assert.equal((await pub(opened.id)).status, 200);

  const bad = await call(null, `/api/public/posts/${opened.id}/share`, { body: { network: "email" } });
  assert.equal(bad.status, 400);
  assert.equal((await pub(opened.id)).data.post.counts.shares, 0);
  const first = await call(null, `/api/public/posts/${opened.id}/share`, { body: { network: "Instagram" } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, { ok: true, shares: 1 });
  const second = await call(null, `/api/public/posts/${opened.id}/share`, { body: { network: "copy" } });
  assert.equal(second.data.shares, 2);
  assert.equal((await pub(opened.id)).data.post.counts.shares, 2);

  await db.query("update accounts set status = 'suspended' where id = $1", [ann]);
  assert.equal((await pub(opened.id)).status, 404);
  assert.equal((await call(null, `/api/public/posts/${opened.id}/share`, { body: { network: "x" } })).status, 404);
  await db.query("update accounts set status = 'active' where id = $1", [ann]);
  assert.equal((await pub(opened.id)).data.post.counts.shares, 2);
});

test("signup stores a public post or an active member as the referral, and drops a private post", async () => {
  const shared = await post(ann, { body: "Come see this", shareable: true });
  const quiet = await post(ann, { body: "members only", visibility: "members" });
  await db.query("update community_posts set shareable = false where id = $1", [quiet.id]);

  const originalFetch = global.fetch;
  let saved;
  global.fetch = (url, options) =>
    String(url).endsWith("/auth/v1/settings")
      ? Promise.resolve(new Response(JSON.stringify({ mailer_autoconfirm: false }), { status: 200, headers: { "Content-Type": "application/json" } }))
      : originalFetch(url, options);
  const originalClient = identity.client;
  identity.client = () => ({
    auth: {
      signUp: async (input) => {
        saved = input;
        return { data: { user: null, session: null }, error: null };
      },
    },
  });
  const signup = {
    firstName: "New",
    lastName: "Member",
    email: "new-share@example.test",
    password: "TestOnlyPassword123",
    confirmPassword: "TestOnlyPassword123",
    acceptTerms: true,
    ageConfirmed: true,
    termsVersion: "2026-12-03",
  };
  try {
    const fromPost = await call(null, "/api/auth/signup", {
      body: { ...signup, ref: shared.id, utm_source: "facebook", utm_medium: "social", utm_campaign: "post share", email: "from-post@example.test" },
    });
    assert.equal(fromPost.status, 202);
    assert.equal(saved.options.data.referral_ref, shared.id);
    assert.equal(saved.options.data.referral_kind, "post");
    assert.equal(saved.options.data.utm_source, "facebook");
    assert.equal(saved.options.data.utm_medium, "social");
    assert.equal(saved.options.data.utm_campaign, undefined);
    assert.equal(saved.options.data.email, undefined);

    const fromUser = await call(null, "/api/auth/signup", {
      body: { ...signup, email: "from-user@example.test", ref: ann, utm_source: "x", utm_medium: "social", utm_campaign: "profile" },
    });
    assert.equal(fromUser.status, 202);
    assert.equal(saved.options.data.referral_kind, "user");
    assert.equal(saved.options.data.referral_ref, ann);

    const fromQuiet = await call(null, "/api/auth/signup", {
      body: { ...signup, email: "from-quiet@example.test", ref: quiet.id, utm_source: "facebook" },
    });
    assert.equal(fromQuiet.status, 202);
    assert.equal(saved.options.data.referral_ref, undefined);
    assert.equal(saved.options.data.utm_source, "facebook");
  } finally {
    identity.client = originalClient;
    global.fetch = originalFetch;
  }

  await db.query(
    `insert into auth.users (id, email, raw_user_meta_data) values ($1, 'kept@example.test', $2::jsonb)`,
    [newbie, JSON.stringify({ first_name: "New", last_name: "Member", referral_ref: shared.id, referral_kind: "post", utm_source: "facebook", utm_medium: "social", utm_campaign: "post-share" })],
  );
  const kept = (await db.query("select referral_ref, referral_kind, utm_source, utm_medium, utm_campaign, email from accounts where id = $1", [newbie])).rows[0];
  assert.equal(kept.referral_ref, shared.id);
  assert.equal(kept.referral_kind, "post");
  assert.equal(kept.utm_source, "facebook");
  assert.equal(kept.utm_medium, "social");
  assert.equal(kept.utm_campaign, "post-share");
  assert.equal(kept.email, "kept@example.test");

  await db.query("update auth.users set raw_user_meta_data = raw_user_meta_data || $2::jsonb where id = $1", [
    newbie,
    JSON.stringify({ referral_ref: quiet.id, referral_kind: "post", utm_source: "changed" }),
  ]);
  await db.query("select ensure_account($1::uuid)", [newbie]);
  const still = (await db.query("select referral_ref, utm_source from accounts where id = $1", [newbie])).rows[0];
  assert.equal(still.referral_ref, shared.id);
  assert.equal(still.utm_source, "facebook");

  const droppedId = "f6666666-6666-4666-8666-666666666666";
  await db.query(
    `insert into auth.users (id, email, raw_user_meta_data) values ($1, 'dropped@example.test', $2::jsonb)`,
    [droppedId, JSON.stringify({ first_name: "Drop", last_name: "Ped", referral_ref: quiet.id, referral_kind: "post", utm_source: "not a source", utm_campaign: "spring" })],
  );
  const dropped = (await db.query("select referral_ref, referral_kind, utm_source, utm_campaign from accounts where id = $1", [droppedId])).rows[0];
  assert.equal(dropped.referral_ref, null);
  assert.equal(dropped.referral_kind, null);
  assert.equal(dropped.utm_source, "");
  assert.equal(dropped.utm_campaign, "spring");
});
