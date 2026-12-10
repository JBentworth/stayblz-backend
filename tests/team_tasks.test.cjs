// Team tasks (202612100001_team_tasks.sql + routes/teamTasks.ts, 2026-12-10): the admins' and QA's task board.
// Admins only; create with priority/assignee, edit, move through To do → Doing → To push → Done, comments, screenshots
// (type + signature checked), delete by the maker; alerts only to the people a change is about. Storage is in memory.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { installDatabase } = require("./support/pgrest.cjs");
process.env.SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SECRET_KEY = "test-only";
process.env.NODE_ENV = "test";
process.env.ENABLE_PUBLIC_DEMO = "true";
const { app } = require("../dist/app");
const auth = require("../dist/middleware/auth");
const { supabase } = require("../dist/lib/supabase");
const { notifySettled } = require("../dist/lib/notify");

const ann = "a1111111-1111-4111-8111-111111111111", // admin (reporter / QA)
  ben = "b2222222-2222-4222-8222-222222222222", // admin (developer)
  cat = "c3333333-3333-4333-8333-333333333333"; // customer
const people = { [ann]: ["Ann", "Archer"], [ben]: ["Ben", "Bishop"], [cat]: ["Cat", "Carter"] };
const tokens = new Map();
const stored = new Map();
let db, database, server, origin;

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b60000000049454e44ae426082", "hex");

async function call(user, url, { body, method, raw, type } = {}) {
  const response = await fetch(origin + url, {
    method: method ?? (body || raw ? "POST" : "GET"),
    headers: {
      ...(user ? { Authorization: "Bearer " + tokens.get(user) } : {}),
      "Content-Type": type ?? "application/json",
    },
    ...(raw ? { body: raw } : body ? { body: JSON.stringify(body) } : {}),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  let data = buffer;
  try {
    data = JSON.parse(buffer.toString("utf8"));
  } catch {
    /* binary */
  }
  return { status: response.status, data, headers: response.headers };
}
const alerts = async (id) => (await db.query("select * from chat_alerts where user_id=$1 and kind='task' order by created_at", [id])).rows;

before(async () => {
  database = await installDatabase(supabase);
  db = database.db;
  for (const [id, [first, last]] of Object.entries(people)) {
    const email = first.toLowerCase() + "@example.test";
    await db.query("insert into auth.users(id,email) values($1,$2)", [id, email]);
    await db.query("update accounts set email=$2, first_name=$3, last_name=$4 where id=$1", [id, email, first, last]);
    tokens.set(id, auth.createSession({ id, username: email, displayName: `${first} ${last}`, role: id === cat ? "member" : "admin", email }));
  }
  await db.query("select public.set_platform_role('ann@example.test','admin')");
  await db.query("select public.set_platform_role('ben@example.test','admin')");
  // Supabase Storage in memory (R2 is off in tests).
  supabase.storage.from = () => ({
    upload: async (path, body) => (stored.set(path, Buffer.from(body)), { error: null }),
    download: async (path) =>
      stored.has(path) ? { data: new Blob([stored.get(path)]), error: null } : { data: null, error: new Error("missing") },
    remove: async (paths) => (paths.forEach((p) => stored.delete(p)), { error: null }),
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await database.close?.();
});

test("only admins open the task board; signed out is refused", async () => {
  assert.equal((await call(null, "/api/team-tasks")).status, 401);
  assert.equal((await call(cat, "/api/team-tasks")).status, 403);
  assert.equal((await call(cat, "/api/team-tasks", { body: { title: "Sneaky" } })).status, 403);
  const r = await call(ann, "/api/team-tasks");
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.tasks, []);
  assert.deepEqual(r.data.people.map((p) => p.name), ["Ann Archer", "Ben Bishop"]);
});

test("QA reports a bug for a developer, the team comments, adds a screenshot and moves it to Done", async () => {
  let r = await call(ann, "/api/team-tasks", { body: { title: "  " } });
  assert.equal(r.status, 400);
  r = await call(ann, "/api/team-tasks", { body: { title: "Upload fails", priority: "sometime" } });
  assert.equal(r.status, 400);
  r = await call(ann, "/api/team-tasks", { body: { title: "Give it to a customer", assigneeId: cat } });
  assert.equal(r.status, 400, "tasks only go to admins");

  r = await call(ann, "/api/team-tasks", {
    body: { title: "Group chat: PowerPoint won't upload", details: "Steps: open a group, attach a 12 MB .pptx", priority: "urgent", kind: "bug", area: "Chat", assigneeId: ben, dueOn: "2026-12-12" },
  });
  assert.equal(r.status, 201);
  const task = r.data.task;
  assert.equal(task.status, "todo");
  assert.equal(task.priority, "urgent");
  assert.equal(task.assigneeId, ben);
  assert.equal(task.dueOn, "2026-12-12");
  assert.ok(task.number >= 1);
  await notifySettled();
  const given = await alerts(ben);
  assert.equal(given.length, 1);
  assert.match(given[0].chat_title, /Ann Archer gave you a task/);
  assert.equal(given[0].link, `/tasks?task=${task.id}`);
  assert.equal((await alerts(ann)).length, 0, "never the person who did it");

  // Comment: the reporter hears about it.
  r = await call(ben, `/api/team-tasks/${task.id}/comments`, { body: { body: "Found it: nginx limit. Fix ready." } });
  assert.equal(r.status, 201);
  assert.equal((await call(ben, `/api/team-tasks/${task.id}/comments`, { body: { body: "   " } })).status, 400);

  // Screenshot: picture types only, checked by signature.
  r = await call(ann, `/api/team-tasks/${task.id}/files?name=error.png`, { raw: PNG, type: "image/png" });
  assert.equal(r.status, 201);
  const file = r.data.file;
  assert.equal(file.name, "error.png");
  assert.equal((await call(ann, `/api/team-tasks/${task.id}/files?name=x.png`, { raw: Buffer.from("<script>"), type: "image/png" })).status, 415);
  assert.equal((await call(ann, `/api/team-tasks/${task.id}/files?name=x.pdf`, { raw: Buffer.from("%PDF-1.4"), type: "application/pdf" })).status, 415);
  const pic = await call(ben, `/api/team-tasks/files/${file.id}`);
  assert.equal(pic.status, 200);
  assert.equal(pic.headers.get("content-type"), "image/png");
  assert.equal(pic.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(pic.data), PNG);
  assert.equal((await call(cat, `/api/team-tasks/files/${file.id}`)).status, 403);

  // Status moves; Done stamps a time and tells the reporter.
  r = await call(ben, `/api/team-tasks/${task.id}`, { body: { status: "doing" }, method: "PATCH" });
  assert.equal(r.status, 200);
  r = await call(ben, `/api/team-tasks/${task.id}`, { body: { status: "to_push" }, method: "PATCH" });
  r = await call(ben, `/api/team-tasks/${task.id}`, { body: { status: "done" }, method: "PATCH" });
  assert.equal(r.data.task.status, "done");
  assert.ok(r.data.task.doneAt);
  assert.equal((await call(ben, `/api/team-tasks/${task.id}`, { body: { status: "shipped" }, method: "PATCH" })).status, 400);
  await notifySettled();
  const told = await alerts(ann);
  assert.ok(told.some((a) => /commented/.test(a.chat_title)));
  assert.ok(told.some((a) => /moved a task to Done/.test(a.chat_title)));

  // The full task: comments and pictures with it; the list counts them.
  r = await call(ann, `/api/team-tasks/${task.id}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.comments.length, 1);
  assert.equal(r.data.comments[0].authorId, ben);
  assert.equal(r.data.files.length, 1);
  r = await call(ann, "/api/team-tasks");
  assert.equal(r.data.tasks[0].comments, 1);
  assert.equal(r.data.tasks[0].files, 1);

  // Reopen clears the done time.
  r = await call(ann, `/api/team-tasks/${task.id}`, { body: { status: "todo" }, method: "PATCH" });
  assert.equal(r.data.task.doneAt, null);

  // Only the maker (or a superadmin) deletes; the picture goes with it.
  assert.equal((await call(ben, `/api/team-tasks/${task.id}`, { method: "DELETE" })).status, 403);
  assert.equal((await call(ann, `/api/team-tasks/${task.id}`, { method: "DELETE" })).status, 200);
  assert.equal((await call(ann, `/api/team-tasks/${task.id}`)).status, 404);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stored.size, 0);
  assert.equal((await call(ann, "/api/team-tasks/not-a-uuid")).status, 404);
});
