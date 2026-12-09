import express, { Router, type Response } from "express";
import { randomUUID } from "node:crypto";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { mediaStore, supabaseFiles } from "../lib/mediaStore";
import { notify } from "../lib/notify";

/**
 * Team tasks (2026-12-10): the admins' and QA's task board. Admins and superadmins only — every route checks the role
 * (QA testers are given the admin role by the owner). Tasks, comments and screenshots live in team_task* tables
 * (migration 202612100001_team_tasks.sql). Alerts (kind "task", staff-only) go to the people a change is about:
 * the assignee when a task is given to them, the reporter + assignee on comments and status changes.
 */

const router = Router();
const body = express.json({ limit: "24kb" });
router.use(requireAuth, requireRole("admin"));

export const STATUSES = ["todo", "doing", "to_push", "done"] as const;
export const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export const KINDS = ["bug", "feature", "design", "question", "chore"] as const;
const STATUS_WORD: Record<string, string> = { todo: "To do", doing: "Doing", to_push: "To push", done: "Done" };
const MAX_IMAGE = 10 * 1024 * 1024;
const IMAGES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  "image/png": { ext: "png", magic: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  "image/jpeg": { ext: "jpg", magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/webp": { ext: "webp", magic: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
  "image/gif": { ext: "gif", magic: (b) => b.length > 6 && b.toString("ascii", 0, 4) === "GIF8" },
};
// Screenshots: R2 (stayblz/tasks/…) when set up, else the private chat-files bucket under tasks/.
const files = mediaStore("tasks", supabaseFiles("chat-files", { cacheControl: "private, max-age=86400" }));

const TASK_COLUMNS = "id,number,title,details,status,priority,kind,area,assignee_id,created_by,due_on,created_at,updated_at,done_at";
type TaskRow = {
  id: string; number: number; title: string; details: string; status: string; priority: string; kind: string; area: string;
  assignee_id: string | null; created_by: string | null; due_on: string | null; created_at: string; updated_at: string; done_at: string | null;
};
const me = (req: express.Request) => (req as AuthenticatedRequest).user.id;
const unavailable = (res: Response) => res.status(503).json({ error: "Tasks are unavailable right now. Try again." });

/** A date column as "YYYY-MM-DD" (PostgREST sends text; some drivers send a Date). */
const dayOnly = (value: unknown) =>
  value == null ? null : (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);

const toTask = (row: TaskRow, counts?: { comments: number; files: number }) => ({
  id: row.id,
  number: row.number,
  title: row.title,
  details: row.details,
  status: row.status,
  priority: row.priority,
  kind: row.kind,
  area: row.area,
  assigneeId: row.assignee_id,
  createdBy: row.created_by,
  dueOn: dayOnly(row.due_on),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  doneAt: row.done_at,
  ...(counts ?? {}),
});

const clean = (value: unknown, max: number) => (typeof value === "string" ? value.replace(/\r\n/g, "\n").trim().slice(0, max) : "");
const isDay = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));

/** Staff who can be given a task: active admins and superadmins. */
async function staff() {
  const { data, error } = await supabase
    .from("accounts")
    .select("id,first_name,last_name,email,platform_role,status")
    .in("platform_role", ["admin", "superadmin"]);
  if (error) throw error;
  return (data ?? [])
    .filter((a: { status: string }) => a.status === "active")
    .map((a: { id: string; first_name: string; last_name: string; email: string }) => ({
      id: a.id,
      name: `${a.first_name} ${a.last_name}`.trim() || a.email.split("@")[0],
    }))
    .sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
}

async function loadTask(id: string): Promise<TaskRow | null> {
  const { data, error } = await supabase.from("team_tasks").select(TASK_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  return (data as TaskRow | null) ?? null;
}

/** Validated fields for create/edit. `partial` = only what was sent. */
function taskInput(raw: Record<string, unknown>, partial: boolean): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const out: Record<string, unknown> = {};
  if (!partial || "title" in raw) {
    const title = clean(raw.title, 160);
    if (!title) return { ok: false, error: "Give the task a short title." };
    out.title = title;
  }
  if ("details" in raw) out.details = clean(raw.details, 8000);
  if ("area" in raw) out.area = clean(raw.area, 60);
  if ("status" in raw) {
    if (!STATUSES.includes(raw.status as never)) return { ok: false, error: "Pick a status." };
    out.status = raw.status;
  }
  if ("priority" in raw) {
    if (!PRIORITIES.includes(raw.priority as never)) return { ok: false, error: "Pick a priority." };
    out.priority = raw.priority;
  }
  if ("kind" in raw) {
    if (!KINDS.includes(raw.kind as never)) return { ok: false, error: "Pick a type." };
    out.kind = raw.kind;
  }
  if ("assigneeId" in raw) {
    if (raw.assigneeId !== null && !isUuid(raw.assigneeId)) return { ok: false, error: "Pick who it's for." };
    out.assignee_id = raw.assigneeId;
  }
  if ("dueOn" in raw) {
    if (raw.dueOn !== null && raw.dueOn !== "" && !isDay(raw.dueOn)) return { ok: false, error: "Pick a real due date." };
    out.due_on = raw.dueOn || null;
  }
  return { ok: true, value: out };
}

const taskLink = (task: { id: string }) => `/tasks?task=${task.id}`;
const label = (task: { number: number; title: string }) => `#${task.number} ${task.title}`;

router.get(
  "/",
  asyncRoute(async (_req, res) => {
    try {
      const [{ data, error }, comments, pictures, people] = await Promise.all([
        supabase.from("team_tasks").select(TASK_COLUMNS).order("updated_at", { ascending: false }).limit(1000),
        supabase.from("team_task_comments").select("task_id").limit(20000),
        supabase.from("team_task_files").select("task_id").limit(20000),
        staff(),
      ]);
      if (error || comments.error || pictures.error) return unavailable(res);
      const count = (rows: { task_id: string }[] | null) => {
        const map = new Map<string, number>();
        for (const r of rows ?? []) map.set(r.task_id, (map.get(r.task_id) ?? 0) + 1);
        return map;
      };
      const c = count(comments.data as { task_id: string }[]);
      const f = count(pictures.data as { task_id: string }[]);
      res.json({
        tasks: ((data ?? []) as TaskRow[]).map((t) => toTask(t, { comments: c.get(t.id) ?? 0, files: f.get(t.id) ?? 0 })),
        people,
      });
    } catch {
      unavailable(res);
    }
  }),
);

router.post(
  "/",
  authLimit("team-task-create", 60, 60_000),
  body,
  asyncRoute(async (req, res) => {
    const input = taskInput((req.body ?? {}) as Record<string, unknown>, false);
    if (!input.ok) return res.status(400).json({ error: input.error });
    try {
      if (input.value.assignee_id && !(await staff()).some((p) => p.id === input.value.assignee_id))
        return res.status(400).json({ error: "Tasks can only be given to admins." });
      const row = { ...input.value, created_by: me(req), ...(input.value.status === "done" ? { done_at: new Date().toISOString() } : {}) };
      const { data, error } = await supabase.from("team_tasks").insert(row).select(TASK_COLUMNS).single();
      if (error || !data) return unavailable(res);
      const task = data as TaskRow;
      if (task.assignee_id)
        notify({ kind: "task", to: [task.assignee_id], actor: me(req), title: "{actor} gave you a task", body: label(task), link: taskLink(task) });
      res.status(201).json({ task: toTask(task, { comments: 0, files: 0 }) });
    } catch {
      unavailable(res);
    }
  }),
);

router.get(
  "/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const [comments, pictures] = await Promise.all([
        supabase.from("team_task_comments").select("id,author_id,body,created_at").eq("task_id", task.id).order("created_at", { ascending: true }),
        supabase.from("team_task_files").select("id,uploaded_by,name,content_type,size_bytes,created_at").eq("task_id", task.id).order("created_at", { ascending: true }),
      ]);
      if (comments.error || pictures.error) return unavailable(res);
      res.json({
        task: toTask(task, { comments: comments.data?.length ?? 0, files: pictures.data?.length ?? 0 }),
        comments: (comments.data ?? []).map((c: { id: string; author_id: string | null; body: string; created_at: string }) => ({
          id: c.id, authorId: c.author_id, body: c.body, createdAt: c.created_at,
        })),
        files: (pictures.data ?? []).map((f: { id: string; uploaded_by: string | null; name: string; content_type: string; size_bytes: number; created_at: string }) => ({
          id: f.id, uploadedBy: f.uploaded_by, name: f.name, type: f.content_type, size: f.size_bytes, createdAt: f.created_at,
        })),
      });
    } catch {
      unavailable(res);
    }
  }),
);

router.patch(
  "/:id",
  authLimit("team-task-edit", 240, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    const input = taskInput((req.body ?? {}) as Record<string, unknown>, true);
    if (!input.ok) return res.status(400).json({ error: input.error });
    if (!Object.keys(input.value).length) return res.status(400).json({ error: "Nothing to change." });
    try {
      const before = await loadTask(req.params.id);
      if (!before) return res.status(404).json({ error: "That task no longer exists." });
      if (input.value.assignee_id && !(await staff()).some((p) => p.id === input.value.assignee_id))
        return res.status(400).json({ error: "Tasks can only be given to admins." });
      const change: Record<string, unknown> = { ...input.value, updated_at: new Date().toISOString() };
      if ("status" in input.value && input.value.status !== before.status)
        change.done_at = input.value.status === "done" ? new Date().toISOString() : null;
      const { data, error } = await supabase.from("team_tasks").update(change).eq("id", before.id).select(TASK_COLUMNS).single();
      if (error || !data) return unavailable(res);
      const task = data as TaskRow;
      const actor = me(req);
      if (task.assignee_id && task.assignee_id !== before.assignee_id)
        notify({ kind: "task", to: [task.assignee_id], actor, title: "{actor} gave you a task", body: label(task), link: taskLink(task) });
      if (task.status !== before.status)
        notify({
          kind: "task",
          to: [task.created_by, task.assignee_id],
          actor,
          title: `{actor} moved a task to ${STATUS_WORD[task.status]}`,
          body: label(task),
          link: taskLink(task),
        });
      res.json({ task: toTask(task) });
    } catch {
      unavailable(res);
    }
  }),
);

router.delete(
  "/:id",
  authLimit("team-task-edit", 240, 60_000),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const user = (req as AuthenticatedRequest).user;
      if (task.created_by !== user.id && user.role !== "superadmin")
        return res.status(403).json({ error: "Only the person who made a task can delete it." });
      const { data: pics } = await supabase.from("team_task_files").select("storage_path").eq("task_id", task.id);
      const { error } = await supabase.from("team_tasks").delete().eq("id", task.id);
      if (error) return unavailable(res);
      const paths = (pics ?? []).map((p: { storage_path: string }) => p.storage_path);
      if (paths.length) files.remove(paths).catch(() => undefined);
      res.json({ ok: true });
    } catch {
      unavailable(res);
    }
  }),
);

router.post(
  "/:id/comments",
  authLimit("team-task-comment", 120, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    const text = clean((req.body ?? {}).body, 4000);
    if (!text) return res.status(400).json({ error: "Write a comment first." });
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const { data, error } = await supabase
        .from("team_task_comments")
        .insert({ task_id: task.id, author_id: me(req), body: text })
        .select("id,author_id,body,created_at")
        .single();
      if (error || !data) return unavailable(res);
      await supabase.from("team_tasks").update({ updated_at: new Date().toISOString() }).eq("id", task.id);
      notify({
        kind: "task",
        to: [task.created_by, task.assignee_id],
        actor: me(req),
        title: "{actor} commented on a task",
        body: `${label(task)}: ${text}`.slice(0, 300),
        link: taskLink(task),
      });
      const c = data as { id: string; author_id: string; body: string; created_at: string };
      res.status(201).json({ comment: { id: c.id, authorId: c.author_id, body: c.body, createdAt: c.created_at } });
    } catch {
      unavailable(res);
    }
  }),
);

router.post(
  "/:id/files",
  authLimit("team-task-file", 60, 60_000),
  express.raw({ type: () => true, limit: MAX_IMAGE }),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const image = IMAGES[type];
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!image || !image.magic(data)) return res.status(415).json({ error: "Add PNG, JPG, WebP or GIF pictures." });
    if (data.length > MAX_IMAGE) return res.status(413).json({ error: "Pictures can be up to 10 MB." });
    const name = clean(typeof req.query.name === "string" ? req.query.name : "", 200).replace(/[\\/<>:"|?*\u0000-\u001f]/g, "_") || `screenshot.${image.ext}`;
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const id = randomUUID();
      const path = `tasks/${task.id}/${id}.${image.ext}`;
      try {
        await files.upload(path, data, type);
      } catch {
        return res.status(503).json({ error: "The picture couldn't be saved. Try a smaller one or try again." });
      }
      const { data: row, error } = await supabase
        .from("team_task_files")
        .insert({ id, task_id: task.id, uploaded_by: me(req), storage_path: path, name, content_type: type, size_bytes: data.length })
        .select("id,uploaded_by,name,content_type,size_bytes,created_at")
        .single();
      if (error || !row) {
        files.remove([path]).catch(() => undefined);
        return unavailable(res);
      }
      await supabase.from("team_tasks").update({ updated_at: new Date().toISOString() }).eq("id", task.id);
      const f = row as { id: string; uploaded_by: string; name: string; content_type: string; size_bytes: number; created_at: string };
      res.status(201).json({ file: { id: f.id, uploadedBy: f.uploaded_by, name: f.name, type: f.content_type, size: f.size_bytes, createdAt: f.created_at } });
    } catch {
      unavailable(res);
    }
  }),
);

router.get(
  "/files/:fileId",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.fileId)) return res.status(404).json({ error: "That picture no longer exists." });
    try {
      const { data, error } = await supabase
        .from("team_task_files")
        .select("storage_path,content_type,name")
        .eq("id", req.params.fileId)
        .maybeSingle();
      if (error) return unavailable(res);
      if (!data) return res.status(404).json({ error: "That picture no longer exists." });
      const row = data as { storage_path: string; content_type: string; name: string };
      const bytes = await files.download(row.storage_path);
      res.setHeader("Content-Type", IMAGES[row.content_type] ? row.content_type : "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(row.name)}`);
      res.send(bytes);
    } catch {
      res.status(404).json({ error: "That picture no longer exists." });
    }
  }),
);

export default router;
