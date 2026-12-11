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
const { runTaskReminders } = require("../dist/lib/teamTaskReminders");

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
  assert.equal(r.status, 400, "tasks only go to people on the board");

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
  assert.equal((await call(ann, `/api/team-tasks/${task.id}/files?name=x.mp4`, { raw: Buffer.from("<script>alert(1)</script>"), type: "video/mp4" })).status, 415);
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

test("v2: an admin adds QA to the board by email; members work tasks but can't manage members", async () => {
  // Cat is a customer: no board until an admin adds her.
  assert.equal((await call(cat, "/api/team-tasks")).status, 403);
  assert.equal((await call(cat, "/api/team-tasks/members", { body: { email: "cat@example.test" } })).status, 403);
  let r = await call(ann, "/api/team-tasks/members", { body: { email: "nobody@example.test" } });
  assert.equal(r.status, 404);
  r = await call(ann, "/api/team-tasks/members", { body: { email: "ben@example.test" } });
  assert.equal(r.status, 409, "admins are on the board already");
  r = await call(ann, "/api/team-tasks/members", { body: { email: "CAT@example.test" } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.data.people.map((p) => [p.name, p.role]), [["Ann Archer", "admin"], ["Ben Bishop", "admin"], ["Cat Carter", "member"]]);
  const event = await db.query("select event, actor_id from account_events where account_id=$1 order by id desc limit 1", [cat]);
  assert.deepEqual(event.rows[0], { event: "team_tasks.added", actor_id: ann });
  await notifySettled();
  assert.ok((await alerts(cat)).some((a) => /added you to Team tasks/.test(a.chat_title)), "a member (not an admin) gets Team tasks alerts");
  // The SQL switch checks the caller itself, whatever the API does.
  await assert.rejects(db.query("select public.set_team_tasks_access($1, true, $1)", [cat]), /not_allowed/);

  r = await call(cat, "/api/team-tasks");
  assert.equal(r.status, 200);
  assert.equal(r.data.canManage, false);
  assert.equal((await call(cat, `/api/team-tasks/members/${ben}`, { method: "DELETE" })).status, 403);

  // Projects: anyone on the board makes one; names are unique.
  r = await call(cat, "/api/team-tasks/projects", { body: { name: "Stayblz Chat", color: "violet" } });
  assert.equal(r.status, 201);
  const project = r.data.project;
  assert.equal((await call(ann, "/api/team-tasks/projects", { body: { name: "stayblz chat" } })).status, 409);
  assert.equal((await call(ann, "/api/team-tasks/projects", { body: { name: "X", color: "neon" } })).status, 400);

  // A task for two people, with a project, dates, a checklist.
  r = await call(cat, "/api/team-tasks", {
    body: {
      title: "Voice clip won't play on iPhone",
      kind: "bug",
      projectId: project.id,
      assigneeIds: [ann, ben],
      startOn: "2026-12-11",
      dueOn: "2026-12-10",
    },
  });
  assert.equal(r.status, 400, "start after due is refused");
  r = await call(cat, "/api/team-tasks", {
    body: {
      title: "Voice clip won't play on iPhone",
      kind: "bug",
      projectId: project.id,
      assigneeIds: [ann, ben],
      startOn: "2026-12-11",
      dueOn: "2026-12-15",
      checklist: [{ text: "Plays on iPhone" }, { text: "Plays on Android" }, { text: "  " }],
    },
  });
  assert.equal(r.status, 201);
  const task = r.data.task;
  assert.deepEqual(task.assigneeIds, [ann, ben]);
  assert.equal(task.projectId, project.id);
  assert.equal(task.checks.total, 2);
  assert.equal((await call(cat, "/api/team-tasks", { body: { title: "Too many", assigneeIds: [ann, ann, "x"] } })).status, 400);

  // New activity: Ben (given the task) sees it as new until he opens it.
  let list = await call(ben, "/api/team-tasks");
  assert.equal(list.data.tasks.find((t) => t.id === task.id).unseen, true);
  r = await call(ben, `/api/team-tasks/${task.id}`);
  assert.equal(r.data.events[0].kind, "created");
  list = await call(ben, "/api/team-tasks");
  assert.equal(list.data.tasks.find((t) => t.id === task.id).unseen, false);
  assert.equal((await call(cat, "/api/team-tasks")).data.tasks.find((t) => t.id === task.id).unseen, false, "your own task isn't new to you");

  // Comment with an @mention + a screen recording on the comment; the mentioned person gets a mention, not a comment alert.
  r = await call(ben, `/api/team-tasks/${task.id}/comments`, { body: { body: "@Cat Carter can you record it?", mentions: [cat, "nope"] } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.data.comment.mentions, [cat]);
  const comment = r.data.comment;
  assert.equal((await call(ben, `/api/team-tasks/${task.id}/comments`, { body: { body: "card 4242 4242 4242 4242" } })).status, 422);
  r = await call(cat, `/api/team-tasks/${task.id}/comments`, { body: { body: "", withFiles: true } });
  assert.equal(r.status, 201);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(40, 7)]);
  r = await call(cat, `/api/team-tasks/${task.id}/files?name=rec.mp4&comment=${r.data.comment.id}`, { raw: mp4, type: "video/mp4" });
  assert.equal(r.status, 201);
  assert.ok(r.data.file.commentId);
  const video = r.data.file;
  assert.equal((await call(ben, `/api/team-tasks/${task.id}/files?name=rec.mp4&comment=${comment.id}`, { raw: mp4, type: "video/mp4" })).status, 201, "your own comment");
  assert.equal((await call(cat, `/api/team-tasks/${task.id}/files?name=rec.mp4&comment=${comment.id}`, { raw: mp4, type: "video/mp4" })).status, 404, "not someone else's comment");
  // Videos answer byte ranges (iPhone) and are sent as downloads, never shown as a page.
  const part = await fetch(origin + `/api/team-tasks/files/${video.id}`, { headers: { Authorization: "Bearer " + tokens.get(ann), Range: "bytes=0-3" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 0-3/${mp4.length}`);
  assert.match(part.headers.get("content-disposition"), /^attachment/);
  assert.equal((await call(ann, `/api/team-tasks/${task.id}/files?name=doc.pdf`, { raw: Buffer.from("%PDF-1.7 test"), type: "application/pdf" })).status, 201);
  await notifySettled();
  const catAlerts = await alerts(cat);
  assert.ok(catAlerts.some((a) => /mentioned you/.test(a.chat_title)));
  assert.ok(!catAlerts.some((a) => /Ben Bishop commented/.test(a.chat_title)), "a mention replaces the comment alert");
  r = await call(cat, "/api/team-tasks/mentions");
  assert.equal(r.data.mentions[0].task.id, task.id);

  // Edit + delete: only your own comments.
  assert.equal((await call(cat, `/api/team-tasks/comments/${comment.id}`, { body: { body: "hijack" }, method: "PATCH" })).status, 403);
  r = await call(ben, `/api/team-tasks/comments/${comment.id}`, { body: { body: "@Cat Carter please record it", mentions: [cat] }, method: "PATCH" });
  assert.ok(r.data.comment.editedAt);
  assert.equal((await call(cat, `/api/team-tasks/comments/${comment.id}`, { method: "DELETE" })).status, 403);

  // People change + QA check: history lines, the new person is told, the reporter hears "ready for your QA check".
  r = await call(ann, `/api/team-tasks/${task.id}`, { body: { assigneeIds: [ben], status: "check", checklist: [{ id: task.checklist[0].id, text: "Plays on iPhone", done: true }] }, method: "PATCH" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.task.assigneeIds, [ben]);
  assert.deepEqual(r.data.task.checks, { done: 1, total: 1 });
  await notifySettled();
  assert.ok((await alerts(cat)).some((a) => /ready for your QA check/.test(a.chat_title)));
  r = await call(cat, `/api/team-tasks/${task.id}`);
  assert.deepEqual(r.data.events.map((e) => e.kind).sort(), ["created", "people", "status"]);
  assert.equal(r.data.files.length, 3);

  // Due reminders (Utah time): the day before, once.
  await db.query("update team_tasks set due_on='2026-12-16', status='doing' where id=$1", [task.id]);
  const noonUtah = Date.parse("2026-12-15T19:00:00Z");
  assert.equal(await runTaskReminders(noonUtah), 1);
  assert.equal(await runTaskReminders(noonUtah), 0, "never twice");
  assert.equal(await runTaskReminders(Date.parse("2026-12-15T13:00:00Z")), 0, "not before 8 AM Utah");
  await notifySettled();
  assert.ok((await alerts(ben)).some((a) => /due tomorrow/.test(a.chat_title)));

  // Deleting the project keeps its tasks (no project); removing Cat takes her off the board.
  assert.equal((await call(ben, `/api/team-tasks/projects/${project.id}`, { method: "DELETE" })).status, 200, "admins may delete");
  assert.equal((await call(ann, `/api/team-tasks/${task.id}`)).data.task.projectId, null);
  r = await call(ann, `/api/team-tasks/members/${cat}`, { method: "DELETE" });
  assert.equal(r.status, 200);
  assert.equal(r.data.people.some((p) => p.id === cat), false);
  assert.equal((await call(cat, "/api/team-tasks")).status, 403);
});

test("v2 groups: lists inside a group, the team's order, a bugs-only group, duplicate, and reminders that skip finished work", async () => {
  // Groups in the team's own order.
  let r = await call(ann, "/api/team-tasks/projects", { body: { name: "Stayblz bugs", color: "rose", onlyKind: "bug" } });
  assert.equal(r.status, 201);
  const bugs = r.data.project;
  assert.equal(bugs.onlyKind, "bug");
  assert.deepEqual(bugs.lists, []);
  r = await call(ann, "/api/team-tasks/projects", { body: { name: "Paddock", color: "blue" } });
  const paddock = r.data.project;
  assert.ok(paddock.position > bugs.position, "new groups go last");
  assert.equal((await call(ann, "/api/team-tasks/projects", { body: { name: "Odd", onlyKind: "everything" } })).status, 400);
  r = await call(ann, "/api/team-tasks/projects/order", { body: { ids: [paddock.id, bugs.id] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.projects.map((p) => p.name).slice(0, 2), ["Paddock", "Stayblz bugs"]);
  assert.equal((await call(ann, "/api/team-tasks/projects/order", { body: { ids: [paddock.id, paddock.id] } })).status, 400);

  // Lists inside a group.
  r = await call(ann, `/api/team-tasks/projects/${bugs.id}/lists`, { body: { name: "Log in" } });
  assert.equal(r.status, 201);
  const login = r.data.list;
  const chat = (await call(ben, `/api/team-tasks/projects/${bugs.id}/lists`, { body: { name: "Chat" } })).data.list;
  assert.equal((await call(ann, `/api/team-tasks/projects/${bugs.id}/lists`, { body: { name: "log in" } })).status, 409);
  const calls = (await call(ann, `/api/team-tasks/projects/${paddock.id}/lists`, { body: { name: "Calls" } })).data.list;
  r = await call(ann, `/api/team-tasks/projects/${bugs.id}/lists/order`, { body: { ids: [chat.id, login.id] } });
  assert.deepEqual(r.data.projects.find((p) => p.id === bugs.id).lists.map((l) => l.name), ["Chat", "Log in"]);
  r = await call(ann, `/api/team-tasks/lists/${login.id}`, { body: { name: "Log in + sign up" }, method: "PATCH" });
  assert.equal(r.data.list.name, "Log in + sign up");

  // A bugs-only group: new tasks there are bugs, a list must belong to the group, the type can't be changed inside it.
  r = await call(ann, "/api/team-tasks", { body: { title: "Password box turns green", kind: "feature", projectId: bugs.id, listId: calls.id } });
  assert.equal(r.status, 400, "a list from another group is refused");
  r = await call(ann, "/api/team-tasks", {
    body: { title: "Password box turns green", kind: "feature", projectId: bugs.id, listId: login.id, assigneeIds: [ben], dueOn: "2026-12-20", checklist: [{ text: "Light", done: true }] },
  });
  assert.equal(r.status, 201);
  const task = r.data.task;
  assert.equal(task.kind, "bug", "the group's type wins");
  assert.equal(task.listId, login.id);
  assert.equal((await call(ann, `/api/team-tasks/${task.id}`, { body: { kind: "feature" }, method: "PATCH" })).status, 400);

  // Moving to another group drops a list that isn't there; history keeps the group/list moves.
  r = await call(ann, `/api/team-tasks/${task.id}`, { body: { projectId: paddock.id }, method: "PATCH" });
  assert.equal(r.data.task.projectId, paddock.id);
  assert.equal(r.data.task.listId, null);
  r = await call(ann, `/api/team-tasks/${task.id}`, { body: { listId: calls.id, kind: "feature" }, method: "PATCH" });
  assert.equal(r.data.task.listId, calls.id);
  assert.equal(r.data.task.kind, "feature");
  // Moving a feature into the bugs-only group makes it a bug.
  r = await call(ann, `/api/team-tasks/${task.id}`, { body: { projectId: bugs.id, listId: chat.id }, method: "PATCH" });
  assert.equal(r.data.task.kind, "bug");
  const kinds = (await call(ann, `/api/team-tasks/${task.id}`)).data.events.map((e) => e.kind);
  for (const kind of ["project", "list", "kind"]) assert.ok(kinds.includes(kind), kind);

  // Turning on "only bugs" for a group changes its tasks' type too.
  const featureTask = (await call(ann, "/api/team-tasks", { body: { title: "Ring sound", kind: "feature", projectId: paddock.id } })).data.task;
  r = await call(ann, `/api/team-tasks/projects/${paddock.id}`, { body: { onlyKind: "bug" }, method: "PATCH" });
  assert.equal(r.data.project.onlyKind, "bug");
  assert.equal((await call(ann, `/api/team-tasks/${featureTask.id}`)).data.task.kind, "bug");

  // Duplicate: same group, list and people, checklist unticked, back to To do.
  await call(ann, `/api/team-tasks/${task.id}`, { body: { status: "check" }, method: "PATCH" });
  r = await call(ben, `/api/team-tasks/${task.id}/duplicate`, { method: "POST" });
  assert.equal(r.status, 201);
  const copy = r.data.task;
  assert.equal(copy.title, "Password box turns green (copy)");
  assert.equal(copy.status, "todo");
  assert.equal(copy.listId, chat.id);
  assert.deepEqual(copy.assigneeIds, [ben]);
  assert.deepEqual(copy.checks, { done: 0, total: 1 });
  assert.equal(copy.createdBy, ben);

  // Deleting a list keeps its tasks in the group; only its maker or an admin may.
  assert.equal((await call(ann, `/api/team-tasks/lists/${chat.id}`, { method: "DELETE" })).status, 200);
  r = await call(ann, `/api/team-tasks/${copy.id}`);
  assert.equal(r.data.task.listId, null);
  assert.equal(r.data.task.projectId, bugs.id);

  // Reminders: 3 days ahead too, and hundreds of finished overdue tasks never crowd out an open one.
  await db.query(
    "insert into team_tasks (title, status, kind, priority, created_by, due_on) select 'old '||g, 'done', 'bug', 'normal', $1, date '2026-01-01' from generate_series(1, 520) g",
    [ann],
  );
  await db.query("update team_tasks set due_on='2026-12-18', status='doing', reminders_sent='{}' where id=$1", [copy.id]);
  await db.query("update team_tasks set status='done' where id <> $1 and status <> 'done'", [copy.id]);
  const noonUtah = Date.parse("2026-12-15T19:00:00Z");
  assert.equal(await runTaskReminders(noonUtah), 1);
  await notifySettled();
  assert.ok((await alerts(ben)).some((a) => /due in 3 days/.test(a.chat_title)));
});

test("v2 review fixes: file limits follow storage, alerts for people taken off, files-only comments wait for a file, members can't be added twice", async () => {
  // Without R2 (as in tests) the Supabase bucket keeps files to 4 MB: the board says so and uploads are held to it.
  let r = await call(ann, "/api/team-tasks");
  assert.deepEqual(r.data.fileLimits, { pictureMB: 4, videoMB: 4, pdfMB: 4 });
  const task = (await call(ann, "/api/team-tasks", { body: { title: "Limits", assigneeIds: [ben] } })).data.task;
  const big = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(5 * 1024 * 1024, 1)]);
  r = await call(ann, `/api/team-tasks/${task.id}/files?name=big.mp4`, { raw: big, type: "video/mp4" });
  assert.equal(r.status, 413);
  assert.match(r.data.error, /4 MB/);

  // Taken off a task: told.
  await call(ann, `/api/team-tasks/${task.id}`, { body: { assigneeIds: [] }, method: "PATCH" });
  await notifySettled();
  assert.ok((await alerts(ben)).some((a) => /took you off a task/.test(a.chat_title)));

  // A comment with only files: no alert until its first file is saved, then one "added files".
  const before = (await alerts(ann)).length;
  r = await call(ben, `/api/team-tasks/${task.id}/comments`, { body: { body: "", withFiles: true } });
  await notifySettled();
  assert.equal((await alerts(ann)).length, before, "nothing yet: no file");
  await call(ben, `/api/team-tasks/${task.id}/files?name=a.png&comment=${r.data.comment.id}`, { raw: PNG, type: "image/png" });
  await call(ben, `/api/team-tasks/${task.id}/files?name=b.png&comment=${r.data.comment.id}`, { raw: PNG, type: "image/png" });
  await notifySettled();
  const added = (await alerts(ann)).slice(before).filter((a) => /added files to a task/.test(a.chat_title));
  assert.equal(added.length, 1, "once, for the first file");
  assert.equal(added[0].body, "#" + task.number + " Limits");

  // Members: adding someone twice is refused (no second alert); admins can't be "removed"; a removed member is told.
  r = await call(ann, "/api/team-tasks/members", { body: { email: "cat@example.test" } });
  assert.equal(r.status, 201);
  assert.equal((await call(ann, "/api/team-tasks/members", { body: { email: "cat@example.test" } })).status, 409);
  assert.equal((await call(ann, `/api/team-tasks/members/${ben}`, { method: "DELETE" })).status, 409);
  assert.equal((await call(ann, `/api/team-tasks/members/${cat}`, { method: "DELETE" })).status, 200);
  assert.ok((await alerts(cat)).some((a) => /took you off Team tasks/.test(a.chat_title)), "told before the board closed");
  assert.equal((await call(cat, "/api/team-tasks")).status, 403);
});
