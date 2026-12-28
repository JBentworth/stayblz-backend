import express, { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { mediaStore, supabaseFiles } from "../lib/mediaStore";
import { r2Storage, StorageError } from "../lib/r2Storage";
import { notify } from "../lib/notify";
import { chatVideoTranscodeOn, mp4FileName, playPath, queueVideoTranscode, withPlayCopies } from "../lib/chatVideoTranscode";
import { writeFile } from "node:fs/promises";
import { hasCardNumber, CARD_IN_TEXT } from "../lib/sensitiveText";
import {
  KINDS,
  MAX_PEOPLE,
  PRIORITIES,
  STATUSES,
  STATUS_WORD,
  boardPeople,
  checklistInput,
  clean,
  dayOnly,
  isDay,
  logEvent,
  markSeen,
  me,
  requireBoard,
  touch,
  unavailable,
  rememberTeamTaskRead,
  dropTeamTaskReads,
  type CheckItem,
} from "../lib/teamTasks";
import boardRoutes, { loadGroups } from "./teamTaskBoard";

/**
 * Team tasks: the team's own task board (v1 2026-12-10, v2 2026-12-11 — groups with lists, several people, start/due dates
 * with reminders, Later + QA check steps, checklist, @mentions, files on comments incl. screen recordings and PDFs,
 * history, "new activity" marks). Admins and board members only: requireBoard on every route.
 * Alerts (kind "task", category "Team tasks") go only to the people a change is about.
 */

const router = Router();
const body = express.json({ limit: "48kb" });
router.use(requireAuth, requireBoard);
router.use((req, _res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") dropTeamTaskReads();
  next();
});
router.use(boardRoutes);

export { STATUSES, PRIORITIES, KINDS };

// ---------- Files ----------
const MB = 1024 * 1024;
const FILES: Record<string, { ext: string; max: number; magic: (b: Buffer) => boolean }> = {
  "image/png": { ext: "png", max: 10 * MB, magic: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  "image/jpeg": { ext: "jpg", max: 10 * MB, magic: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  "image/webp": { ext: "webp", max: 10 * MB, magic: (b) => b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP" },
  "image/gif": { ext: "gif", max: 10 * MB, magic: (b) => b.length > 6 && b.toString("ascii", 0, 4) === "GIF8" },
  // Screen recordings (QA): MP4 / MOV ("ftyp" box) and WebM (EBML header).
  "video/mp4": { ext: "mp4", max: 50 * MB, magic: (b) => b.length > 12 && b.toString("ascii", 4, 8) === "ftyp" },
  "video/quicktime": { ext: "mov", max: 50 * MB, magic: (b) => b.length > 12 && b.toString("ascii", 4, 8) === "ftyp" },
  "video/webm": { ext: "webm", max: 50 * MB, magic: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  "application/pdf": { ext: "pdf", max: 10 * MB, magic: (b) => b.length > 5 && b.toString("ascii", 0, 5) === "%PDF-" },
};
const MAX_FILE = 50 * MB;
// R2 (stayblz/tasks/…) when set up, else the private chat-files bucket under tasks/ — which refuses files over 4 MB
// (202611120001_chat_v2.sql), so without R2 every file is held to that.
const SUPABASE_MAX = 4 * MB;
const supabaseStore = supabaseFiles("chat-files", { cacheControl: "private, max-age=86400" });
const files = mediaStore("tasks", supabaseStore);
const r2On = () => r2Storage.isConfigured("private");
/** The biggest file of this type the server can keep right now. */
const maxFor = (type: string) => Math.min(FILES[type]?.max ?? 0, r2On() ? MAX_FILE : SUPABASE_MAX);
/** For the website: what it may send, in MB (it checks before uploading; the server checks again). */
export const taskFileLimits = () => ({ pictureMB: maxFor("image/png") / MB, videoMB: maxFor("video/mp4") / MB, pdfMB: maxFor("application/pdf") / MB });
const tooBig = (type: string) => {
  const mb = maxFor(type) / MB;
  return type.startsWith("video/") ? `Screen recordings can be up to ${mb} MB.` : `Pictures and PDFs can be up to ${mb} MB.`;
};

/** A stored file as a stream: from R2 only the bytes asked for (videos seek), else the small Supabase copy. */
async function openFile(path: string, range?: string): Promise<{ stream: Readable; size: number | null; partial: boolean; contentRange: string | null } | { body: Buffer }> {
  if (r2On()) {
    try {
      const file = await r2Storage.open("private", `tasks/${path}`, { range });
      return { stream: file.stream, size: file.size, partial: file.partial, contentRange: file.contentRange };
    } catch (error) {
      if (!(error instanceof StorageError) || error.code !== "not_found") throw error;
    }
  }
  return { body: await supabaseStore.download(path) };
}

async function loadTaskActivityCounts(): Promise<{ comments: Map<string, number>; files: Map<string, number> }> {
  const comments = new Map<string, number>();
  const files = new Map<string, number>();
  const rpc = await supabase.rpc("team_task_board_counts");
  if (!rpc.error && rpc.data && typeof rpc.data === "object") {
    const payload = rpc.data as { comments?: Record<string, number>; files?: Record<string, number> };
    for (const [id, n] of Object.entries(payload.comments ?? {})) comments.set(id, Number(n) || 0);
    for (const [id, n] of Object.entries(payload.files ?? {})) files.set(id, Number(n) || 0);
    return { comments, files };
  }
  const [commentRows, fileRows] = await Promise.all([
    allRows<{ task_id: string }>((a, b) => supabase.from("team_task_comments").select("task_id,id").order("id").range(a, b)),
    allRows<{ task_id: string }>((a, b) => supabase.from("team_task_files").select("task_id,id").order("id").range(a, b)),
  ]);
  for (const row of commentRows) comments.set(row.task_id, (comments.get(row.task_id) ?? 0) + 1);
  for (const row of fileRows) files.set(row.task_id, (files.get(row.task_id) ?? 0) + 1);
  return { comments, files };
}

/** Every row of a read, page by page: Supabase answers at most 1000 rows per request (max_rows). */
async function allRows<T>(page: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>, cap = 50_000): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw error;
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

// ---------- Rows ----------
const TASK_COLUMNS =
  "id,number,title,details,status,priority,kind,area,project_id,list_id,created_by,start_on,due_on,checklist,created_at,updated_at,done_at,reminders_sent";
type TaskRow = {
  id: string; number: number; title: string; details: string; status: string; priority: string; kind: string; area: string;
  project_id: string | null; list_id: string | null; created_by: string | null; start_on: string | null; due_on: string | null; checklist: CheckItem[] | null;
  created_at: string; updated_at: string; done_at: string | null; reminders_sent?: string[];
};
type Extra = { assigneeIds: string[]; comments?: number; files?: number; unseen?: boolean };

const toTask = (row: TaskRow, extra: Extra) => {
  const checklist = Array.isArray(row.checklist) ? row.checklist : [];
  return {
    id: row.id,
    number: row.number,
    title: row.title,
    details: row.details,
    status: row.status,
    priority: row.priority,
    kind: row.kind,
    area: row.area,
    projectId: row.project_id,
    listId: row.list_id ?? null,
    assigneeIds: extra.assigneeIds,
    // v1 tabs still open read one person.
    assigneeId: extra.assigneeIds[0] ?? null,
    createdBy: row.created_by,
    startOn: dayOnly(row.start_on),
    dueOn: dayOnly(row.due_on),
    checklist,
    checks: { done: checklist.filter((c) => c.done).length, total: checklist.length },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: row.done_at,
    ...(extra.comments !== undefined ? { comments: extra.comments } : {}),
    ...(extra.files !== undefined ? { files: extra.files } : {}),
    ...(extra.unseen !== undefined ? { unseen: extra.unseen } : {}),
  };
};
const toComment = (c: { id: string; author_id: string | null; body: string; mentions?: string[] | null; edited_at?: string | null; created_at: string }) => ({
  id: c.id,
  authorId: c.author_id,
  body: c.body,
  mentions: c.mentions ?? [],
  editedAt: c.edited_at ?? null,
  createdAt: c.created_at,
});
type FileRow = { id: string; uploaded_by: string | null; comment_id?: string | null; name: string; content_type: string; size_bytes: number; created_at: string };
const toFile = (f: FileRow) => ({
  id: f.id,
  uploadedBy: f.uploaded_by,
  commentId: f.comment_id ?? null,
  name: f.name,
  type: f.content_type,
  size: f.size_bytes,
  createdAt: f.created_at,
});

async function loadTask(id: string): Promise<TaskRow | null> {
  const { data, error } = await supabase.from("team_tasks").select(TASK_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  return (data as TaskRow | null) ?? null;
}
async function assigneesOf(taskId: string): Promise<string[]> {
  const { data, error } = await supabase.from("team_task_assignees").select("account_id,added_at").eq("task_id", taskId).order("added_at", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as { account_id: string }[]).map((r) => r.account_id);
}
const KIND_WORDS: Record<string, string> = { bug: "bugs", feature: "features", design: "design tasks", question: "questions", chore: "chores" };

/**
 * Where a task goes: its group must exist, its list must belong to that group (moving to another group drops a
 * list that isn't there), and a group that takes one type gives the task that type. Fills `value` in place.
 */
async function place(value: Record<string, unknown>, before: TaskRow | null): Promise<string | null> {
  const projectId = ("project_id" in value ? value.project_id : before?.project_id ?? null) as string | null;
  const listId = ("list_id" in value ? value.list_id : before?.list_id ?? null) as string | null;
  let onlyKind: string | null = null;
  if (projectId) {
    const { data, error } = await supabase.from("team_projects").select("id,only_kind").eq("id", projectId).maybeSingle();
    if (error) throw error;
    if (!data) return "That group no longer exists.";
    onlyKind = (data as { only_kind: string | null }).only_kind;
  }
  if (listId) {
    const { data, error } = await supabase.from("team_lists").select("id,project_id").eq("id", listId).maybeSingle();
    if (error) throw error;
    const list = data as { project_id: string } | null;
    if (!list || list.project_id !== projectId) {
      if ("list_id" in value) return list ? "That list belongs to another group." : "That list no longer exists.";
      value.list_id = null;
    }
  }
  if (onlyKind) {
    const moving = "project_id" in value && value.project_id !== before?.project_id;
    if (before && !moving && "kind" in value && value.kind !== onlyKind) return `This group only takes ${KIND_WORDS[onlyKind] ?? onlyKind}.`;
    if ((value.kind ?? before?.kind) !== onlyKind) value.kind = onlyKind;
  }
  return null;
}

/** Validated fields for create/edit. `partial` = only what was sent. People are returned apart (own table). */
function taskInput(raw: Record<string, unknown>, partial: boolean):
  | { ok: true; value: Record<string, unknown>; people?: string[] }
  | { ok: false; error: string } {
  const out: Record<string, unknown> = {};
  if (!partial || "title" in raw) {
    const title = clean(raw.title, 160);
    if (!title) return { ok: false, error: "Give the task a short title." };
    out.title = title;
  }
  if ("details" in raw) out.details = clean(raw.details, 8000);
  if ("area" in raw) out.area = clean(raw.area, 60);
  for (const [key, list, word] of [
    ["status", STATUSES, "Pick a step."],
    ["priority", PRIORITIES, "Pick a priority."],
    ["kind", KINDS, "Pick a type."],
  ] as const) {
    if (!(key in raw)) continue;
    if (!(list as readonly string[]).includes(raw[key] as string)) return { ok: false, error: word };
    out[key] = raw[key];
  }
  if ("projectId" in raw) {
    if (raw.projectId !== null && raw.projectId !== "" && !isUuid(raw.projectId)) return { ok: false, error: "Pick a group." };
    out.project_id = raw.projectId || null;
  }
  if ("listId" in raw) {
    if (raw.listId !== null && raw.listId !== "" && !isUuid(raw.listId)) return { ok: false, error: "Pick a list." };
    out.list_id = raw.listId || null;
  }
  for (const [key, column, word] of [["startOn", "start_on", "Pick a real start date."], ["dueOn", "due_on", "Pick a real due date."]] as const) {
    if (!(key in raw)) continue;
    if (raw[key] !== null && raw[key] !== "" && !isDay(raw[key])) return { ok: false, error: word };
    out[column] = raw[key] || null;
  }
  if (out.start_on && out.due_on && String(out.start_on) > String(out.due_on))
    return { ok: false, error: "The start date is after the due date." };
  if ("checklist" in raw) {
    const list = checklistInput(raw.checklist);
    if (!list) return { ok: false, error: "A checklist can have up to 40 lines." };
    out.checklist = list;
  }
  let people: string[] | undefined;
  // v2 sends assigneeIds; v1 tabs send one assigneeId.
  if ("assigneeIds" in raw || "assigneeId" in raw) {
    const list = "assigneeIds" in raw ? raw.assigneeIds : raw.assigneeId === null ? [] : [raw.assigneeId];
    if (!Array.isArray(list) || list.length > MAX_PEOPLE || !list.every(isUuid))
      return { ok: false, error: `Pick up to ${MAX_PEOPLE} people.` };
    people = [...new Set(list as string[])];
  }
  return { ok: true, value: out, people };
}

const taskLink = (task: { id: string }) => `/tasks?task=${task.id}`;
const label = (task: { number: number; title: string }) => `#${task.number} ${task.title}`;
const words = (list: string[], names: Map<string, string>) => list.map((id) => names.get(id) ?? "someone").join(", ");

/** Sets a task's people to `next`; returns who was added (for alerts). */
async function setPeople(taskId: string, before: string[], next: string[]): Promise<string[]> {
  const added = next.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !next.includes(id));
  if (removed.length) {
    const { error } = await supabase.from("team_task_assignees").delete().eq("task_id", taskId).in("account_id", removed);
    if (error) throw error;
  }
  for (const id of added) {
    const { error } = await supabase.from("team_task_assignees").upsert({ task_id: taskId, account_id: id }, { onConflict: "task_id,account_id", ignoreDuplicates: true });
    if (error) throw error;
  }
  return added;
}

// ---------- The board ----------
router.get(
  "/",
  asyncRoute(async (req, res) => {
    const mine = me(req);
    try {
      const body = await rememberTeamTaskRead(mine, async () => {
        const [taskRows, assigneeRows, countRows, seenRows, people, projects] = await Promise.all([
          allRows<TaskRow>((a, b) => supabase.from("team_tasks").select(TASK_COLUMNS).order("updated_at", { ascending: false }).order("id").range(a, b), 5000),
          allRows<{ task_id: string; account_id: string }>((a, b) =>
            supabase.from("team_task_assignees").select("task_id,account_id,added_at").order("added_at", { ascending: true }).order("task_id").order("account_id").range(a, b),
          ),
          loadTaskActivityCounts(),
          allRows<{ task_id: string; seen_at: string }>((a, b) => supabase.from("team_task_seen").select("task_id,seen_at").eq("account_id", mine).order("task_id").range(a, b)),
          boardPeople(),
          loadGroups(),
        ]);
        const who = new Map<string, string[]>();
        for (const r of assigneeRows)
          who.set(r.task_id, [...(who.get(r.task_id) ?? []), r.account_id]);
        const seenAt = new Map(seenRows.map((r) => [r.task_id, Date.parse(r.seen_at)]));
        return {
          tasks: taskRows.map((t) => {
            const ids = who.get(t.id) ?? [];
            // "New activity" only on tasks you're part of: you reported it or it's yours.
            const involved = t.created_by === mine || ids.includes(mine);
            const last = seenAt.get(t.id);
            const unseen = involved && (last === undefined ? t.created_by !== mine : Date.parse(t.updated_at) > last + 1000);
            return toTask(t, {
              assigneeIds: ids,
              comments: countRows.comments.get(t.id) ?? 0,
              files: countRows.files.get(t.id) ?? 0,
              unseen,
            });
          }),
          people,
          projects,
          fileLimits: taskFileLimits(),
          canManage: (req as AuthenticatedRequest).user.role === "admin" || (req as AuthenticatedRequest).user.role === "superadmin",
        };
      });
      res.json(body);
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
      const actor = me(req);
      const people = input.people ?? [];
      if (people.length) {
        const board = await boardPeople();
        if (!people.every((id) => board.some((p) => p.id === id))) return res.status(400).json({ error: "Tasks can only be given to people on the board." });
      }
      const misplaced = await place(input.value, null);
      if (misplaced) return res.status(400).json({ error: misplaced });
      const row = { ...input.value, created_by: actor, ...(input.value.status === "done" ? { done_at: new Date().toISOString() } : {}) };
      const { data, error } = await supabase.from("team_tasks").insert(row).select(TASK_COLUMNS).single();
      if (error || !data) return unavailable(res);
      const task = data as TaskRow;
      await setPeople(task.id, [], people);
      await markSeen(task.id, actor);
      await logEvent(task.id, actor, "created");
      if (people.length)
        notify({ kind: "task", to: people, actor, title: "{actor} gave you a task", body: label(task), link: taskLink(task) });
      res.status(201).json({ task: toTask(task, { assigneeIds: people, comments: 0, files: 0, unseen: false }) });
    } catch {
      unavailable(res);
    }
  }),
);

/** Comments that @mention you, newest first (the "Mentions" view). */
router.get(
  "/mentions",
  asyncRoute(async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("team_task_comments")
        .select("id,task_id,author_id,body,mentions,edited_at,created_at")
        .contains("mentions", [me(req)])
        .order("created_at", { ascending: false })
        .limit(60);
      if (error) return unavailable(res);
      const rows = (data ?? []) as (Parameters<typeof toComment>[0] & { task_id: string })[];
      const ids = [...new Set(rows.map((r) => r.task_id))];
      const tasks = ids.length ? await supabase.from("team_tasks").select("id,number,title,status").in("id", ids) : { data: [], error: null };
      if (tasks.error) return unavailable(res);
      const byId = new Map(((tasks.data ?? []) as { id: string; number: number; title: string; status: string }[]).map((t) => [t.id, t]));
      res.json({
        mentions: rows
          .filter((r) => byId.has(r.task_id))
          .map((r) => ({ ...toComment(r), task: { id: r.task_id, number: byId.get(r.task_id)!.number, title: byId.get(r.task_id)!.title, status: byId.get(r.task_id)!.status } })),
      });
    } catch {
      unavailable(res);
    }
  }),
);

router.get(
  "/:id",
  asyncRoute(async (req, res, next) => {
    if (!isUuid(req.params.id)) return next();
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const [assignees, comments, pictures, events] = await Promise.all([
        assigneesOf(task.id),
        supabase.from("team_task_comments").select("id,author_id,body,mentions,edited_at,created_at").eq("task_id", task.id).order("created_at", { ascending: true }),
        supabase.from("team_task_files").select("id,uploaded_by,comment_id,name,content_type,size_bytes,created_at").eq("task_id", task.id).order("created_at", { ascending: true }),
        supabase.from("team_task_events").select("id,actor_id,kind,from_value,to_value,created_at").eq("task_id", task.id).order("created_at", { ascending: true }).limit(300),
      ]);
      if (comments.error || pictures.error || events.error) return unavailable(res);
      await markSeen(task.id, me(req));
      res.json({
        task: toTask(task, { assigneeIds: assignees, comments: comments.data?.length ?? 0, files: pictures.data?.length ?? 0, unseen: false }),
        comments: (comments.data ?? []).map(toComment),
        files: ((pictures.data ?? []) as FileRow[]).map(toFile),
        events: ((events.data ?? []) as { id: number; actor_id: string | null; kind: string; from_value: string; to_value: string; created_at: string }[]).map((e) => ({
          id: String(e.id),
          actorId: e.actor_id,
          kind: e.kind,
          from: e.from_value,
          to: e.to_value,
          createdAt: e.created_at,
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
    if (!Object.keys(input.value).length && !input.people) return res.status(400).json({ error: "Nothing to change." });
    try {
      const before = await loadTask(req.params.id);
      if (!before) return res.status(404).json({ error: "That task no longer exists." });
      const actor = me(req);
      const beforePeople = await assigneesOf(before.id);
      const board = input.people ? await boardPeople() : [];
      if (input.people && !input.people.every((id) => board.some((p) => p.id === id) || beforePeople.includes(id)))
        return res.status(400).json({ error: "Tasks can only be given to people on the board." });
      const misplaced = await place(input.value, before);
      if (misplaced) return res.status(400).json({ error: misplaced });
      const start = "start_on" in input.value ? input.value.start_on : dayOnly(before.start_on);
      const due = "due_on" in input.value ? input.value.due_on : dayOnly(before.due_on);
      if (start && due && String(start) > String(due)) return res.status(400).json({ error: "The start date is after the due date." });

      const change: Record<string, unknown> = { ...input.value, updated_at: new Date().toISOString() };
      if ("status" in input.value && input.value.status !== before.status)
        change.done_at = input.value.status === "done" ? new Date().toISOString() : null;
      // A new due date earns its reminders again.
      if ("due_on" in input.value && input.value.due_on !== dayOnly(before.due_on)) change.reminders_sent = [];
      const { data, error } = await supabase.from("team_tasks").update(change).eq("id", before.id).select(TASK_COLUMNS).single();
      if (error || !data) return unavailable(res);
      const task = data as TaskRow;
      const people = input.people ?? beforePeople;
      const added = input.people ? await setPeople(task.id, beforePeople, input.people) : [];
      await markSeen(task.id, actor);

      // History
      const names = new Map(board.map((p) => [p.id, p.name]));
      if (task.status !== before.status) await logEvent(task.id, actor, "status", before.status, task.status);
      if (task.priority !== before.priority) await logEvent(task.id, actor, "priority", before.priority, task.priority);
      if (task.title !== before.title) await logEvent(task.id, actor, "title", before.title, task.title);
      if (dayOnly(task.due_on) !== dayOnly(before.due_on)) await logEvent(task.id, actor, "due", dayOnly(before.due_on) ?? "", dayOnly(task.due_on) ?? "");
      if (task.project_id !== before.project_id) await logEvent(task.id, actor, "project", before.project_id ?? "", task.project_id ?? "");
      if ((task.list_id ?? null) !== (before.list_id ?? null)) await logEvent(task.id, actor, "list", before.list_id ?? "", task.list_id ?? "");
      if (task.kind !== before.kind) await logEvent(task.id, actor, "kind", before.kind, task.kind);
      if (input.people && (added.length || beforePeople.some((id) => !people.includes(id))))
        await logEvent(task.id, actor, "people", words(beforePeople, names), words(people, names));

      // Alerts: only the people it's about.
      if (added.length) notify({ kind: "task", to: added, actor, title: "{actor} gave you a task", body: label(task), link: taskLink(task) });
      const takenOff = input.people ? beforePeople.filter((id) => !people.includes(id)) : [];
      if (takenOff.length) notify({ kind: "task", to: takenOff, actor, title: "{actor} took you off a task", body: label(task), link: taskLink(task) });
      if (task.status !== before.status) {
        const ready = task.status === "check";
        notify({
          kind: "task",
          to: ready ? [task.created_by] : [task.created_by, ...people.filter((id) => !added.includes(id))],
          actor,
          title: ready ? "{actor} says a task is ready for your QA check" : `{actor} moved a task to ${STATUS_WORD[task.status]}`,
          body: label(task),
          link: taskLink(task),
        });
      }
      res.json({ task: toTask(task, { assigneeIds: people }) });
    } catch {
      unavailable(res);
    }
  }),
);

/** A copy of a task: same group, list, people, dates and checklist (all unticked), starting at To do. */
router.post(
  "/:id/duplicate",
  authLimit("team-task-create", 60, 60_000),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    try {
      const source = await loadTask(req.params.id);
      if (!source) return res.status(404).json({ error: "That task no longer exists." });
      const actor = me(req);
      const board = await boardPeople();
      const people = (await assigneesOf(source.id)).filter((id) => board.some((p) => p.id === id));
      const value: Record<string, unknown> = {
        title: `${source.title.slice(0, 153)} (copy)`,
        details: source.details,
        status: source.status === "later" ? "later" : "todo",
        priority: source.priority,
        kind: source.kind,
        area: source.area,
        project_id: source.project_id,
        list_id: source.list_id,
        start_on: dayOnly(source.start_on),
        due_on: dayOnly(source.due_on),
        checklist: (Array.isArray(source.checklist) ? source.checklist : []).map((c) => ({ ...c, done: false })),
        created_by: actor,
      };
      const misplaced = await place(value, null);
      if (misplaced) return res.status(400).json({ error: misplaced });
      const { data, error } = await supabase.from("team_tasks").insert(value).select(TASK_COLUMNS).single();
      if (error || !data) return unavailable(res);
      const task = data as TaskRow;
      await setPeople(task.id, [], people);
      await markSeen(task.id, actor);
      await logEvent(task.id, actor, "created");
      if (people.length) notify({ kind: "task", to: people, actor, title: "{actor} gave you a task", body: label(task), link: taskLink(task) });
      res.status(201).json({ task: toTask(task, { assigneeIds: people, comments: 0, files: 0, unseen: false }) });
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
      if (paths.length) files.remove(withPlayCopies(paths)).catch(() => undefined);
      res.json({ ok: true });
    } catch {
      unavailable(res);
    }
  }),
);

// ---------- Comments ----------
/** Mentions from the browser, kept only when they're on the board. */
async function boardMentions(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const ids = [...new Set(raw.filter(isUuid) as string[])].slice(0, 20);
  if (!ids.length) return [];
  const board = await boardPeople();
  return ids.filter((id) => board.some((p) => p.id === id));
}

router.post(
  "/:id/comments",
  authLimit("team-task-comment", 120, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    const raw = (req.body ?? {}) as { body?: unknown; mentions?: unknown; withFiles?: unknown };
    const text = clean(raw.body, 4000);
    if (!text && raw.withFiles !== true) return res.status(400).json({ error: "Write a comment first." });
    if (hasCardNumber(text)) return res.status(422).json(CARD_IN_TEXT);
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const actor = me(req);
      const mentions = (await boardMentions(raw.mentions)).filter((id) => id !== actor);
      const { data, error } = await supabase
        .from("team_task_comments")
        .insert({ task_id: task.id, author_id: actor, body: text, mentions })
        .select("id,author_id,body,mentions,edited_at,created_at")
        .single();
      if (error || !data) return unavailable(res);
      await touch(task.id, actor);
      // A comment that is only files is announced when its first file arrives (POST /:id/files).
      if (text) {
        const people = await assigneesOf(task.id);
        const short = text.slice(0, 200);
        if (mentions.length)
          notify({ kind: "task", to: mentions, actor, title: "{actor} mentioned you", body: `${label(task)}: ${short}`, link: taskLink(task) });
        notify({
          kind: "task",
          to: [task.created_by, ...people].filter((id) => id && !mentions.includes(id)),
          actor,
          title: "{actor} commented on a task",
          body: `${label(task)}: ${short}`,
          link: taskLink(task),
        });
      }
      res.status(201).json({ comment: toComment(data as Parameters<typeof toComment>[0]) });
    } catch {
      unavailable(res);
    }
  }),
);

async function ownComment(req: Request, res: Response) {
  if (!isUuid(req.params.commentId)) {
    res.status(404).json({ error: "That comment no longer exists." });
    return null;
  }
  const { data, error } = await supabase
    .from("team_task_comments")
    .select("id,task_id,author_id,body,mentions,edited_at,created_at")
    .eq("id", req.params.commentId)
    .maybeSingle();
  if (error) {
    unavailable(res);
    return null;
  }
  const row = data as (Parameters<typeof toComment>[0] & { task_id: string }) | null;
  if (!row) {
    res.status(404).json({ error: "That comment no longer exists." });
    return null;
  }
  return row;
}

router.patch(
  "/comments/:commentId",
  authLimit("team-task-comment", 120, 60_000),
  body,
  asyncRoute(async (req, res) => {
    const text = clean((req.body ?? {}).body, 4000);
    if (!text) return res.status(400).json({ error: "Write a comment first." });
    if (hasCardNumber(text)) return res.status(422).json(CARD_IN_TEXT);
    try {
      const row = await ownComment(req, res);
      if (!row) return;
      if (row.author_id !== me(req)) return res.status(403).json({ error: "You can only edit your own comments." });
      const before = row.mentions ?? [];
      const mentions = (await boardMentions((req.body ?? {}).mentions)).filter((id) => id !== me(req));
      const { data, error } = await supabase
        .from("team_task_comments")
        .update({ body: text, mentions, edited_at: new Date().toISOString() })
        .eq("id", row.id)
        .select("id,author_id,body,mentions,edited_at,created_at")
        .single();
      if (error || !data) return unavailable(res);
      const added = mentions.filter((id) => !before.includes(id));
      if (added.length) {
        const task = await loadTask(row.task_id);
        if (task) notify({ kind: "task", to: added, actor: me(req), title: "{actor} mentioned you", body: `${label(task)}: ${text.slice(0, 200)}`, link: taskLink(task) });
      }
      res.json({ comment: toComment(data as Parameters<typeof toComment>[0]) });
    } catch {
      unavailable(res);
    }
  }),
);

router.delete(
  "/comments/:commentId",
  authLimit("team-task-comment", 120, 60_000),
  asyncRoute(async (req, res) => {
    try {
      const row = await ownComment(req, res);
      if (!row) return;
      const user = (req as AuthenticatedRequest).user;
      if (row.author_id !== user.id && user.role !== "superadmin") return res.status(403).json({ error: "You can only delete your own comments." });
      const { data: pics } = await supabase.from("team_task_files").select("storage_path").eq("comment_id", row.id);
      const { error } = await supabase.from("team_task_comments").delete().eq("id", row.id);
      if (error) return unavailable(res);
      const paths = (pics ?? []).map((p: { storage_path: string }) => p.storage_path);
      if (paths.length) files.remove(withPlayCopies(paths)).catch(() => undefined);
      res.json({ ok: true });
    } catch {
      unavailable(res);
    }
  }),
);

// ---------- Files ----------
router.post(
  "/:id/files",
  authLimit("team-task-file", 60, 60_000),
  (req, res, next) => {
    // Refuse a too-big upload before reading it.
    if (Number(req.headers["content-length"] ?? 0) > (r2On() ? MAX_FILE : SUPABASE_MAX)) {
      const { videoMB, pictureMB } = taskFileLimits();
      return void res.status(413).json({ error: videoMB === pictureMB ? `Files can be up to ${videoMB} MB.` : `Files can be up to ${videoMB} MB (screen recordings) or ${pictureMB} MB (pictures, PDFs).` });
    }
    next();
  },
  express.raw({ type: () => true, limit: MAX_FILE }),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That task no longer exists." });
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const kind = FILES[type];
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!kind || !kind.magic(data)) return res.status(415).json({ error: "Add pictures (PNG, JPG, WebP, GIF), screen recordings (MP4, MOV, WebM) or PDFs." });
    if (data.length > maxFor(type)) return res.status(413).json({ error: tooBig(type) });
    const name = clean(typeof req.query.name === "string" ? req.query.name : "", 200).replace(/[\\/<>:"|?*\u0000-\u001f]/g, "_") || `file.${kind.ext}`;
    const commentId = typeof req.query.comment === "string" && req.query.comment ? req.query.comment : null;
    if (commentId && !isUuid(commentId)) return res.status(404).json({ error: "That comment no longer exists." });
    try {
      const task = await loadTask(req.params.id);
      if (!task) return res.status(404).json({ error: "That task no longer exists." });
      const actor = me(req);
      let filesOnly = false;
      if (commentId) {
        const { data: c } = await supabase.from("team_task_comments").select("task_id,author_id,body,mentions").eq("id", commentId).maybeSingle();
        const row = c as { task_id: string; author_id: string; body: string; mentions: string[] | null } | null;
        if (!row || row.task_id !== task.id || row.author_id !== actor) return res.status(404).json({ error: "That comment no longer exists." });
        if (!row.body) {
          const { data: earlier } = await supabase.from("team_task_files").select("id").eq("comment_id", commentId).limit(1);
          filesOnly = !(earlier ?? []).length;
        }
      }
      const id = randomUUID();
      const path = `tasks/${task.id}/${id}.${kind.ext}`;
      try {
        await files.upload(path, data, type);
      } catch {
        return res.status(503).json({ error: "The file couldn't be saved. Try a smaller one or try again." });
      }
      const { data: row, error } = await supabase
        .from("team_task_files")
        .insert({ id, task_id: task.id, comment_id: commentId, uploaded_by: actor, storage_path: path, name, content_type: type, size_bytes: data.length })
        .select("id,uploaded_by,comment_id,name,content_type,size_bytes,created_at")
        .single();
      if (error || !row) {
        files.remove(withPlayCopies([path])).catch(() => undefined);
        return unavailable(res);
      }
      await touch(task.id, actor);
      if (filesOnly) {
        // The first file of a comment with no words: now there's something to tell people about.
        const people = await assigneesOf(task.id);
        notify({
          kind: "task",
          to: [task.created_by, ...people].filter((id): id is string => !!id),
          actor,
          title: "{actor} added files to a task",
          body: label(task),
          link: taskLink(task),
        });
      }
      res.status(201).json({ file: toFile(row as FileRow) });
      if (type.startsWith("video/")) {
        queueVideoTranscode({
          label: `task ${row.id}`,
          load: (dest) => writeFile(dest, data),
          save: (body) => files.upload(playPath(path), body, "video/mp4"),
        });
      }
    } catch {
      unavailable(res);
    }
  }),
);

router.delete(
  "/files/:fileId",
  authLimit("team-task-file", 60, 60_000),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.fileId)) return res.status(404).json({ error: "That file no longer exists." });
    try {
      const { data, error } = await supabase.from("team_task_files").select("id,task_id,uploaded_by,storage_path").eq("id", req.params.fileId).maybeSingle();
      if (error) return unavailable(res);
      const row = data as { id: string; task_id: string; uploaded_by: string | null; storage_path: string } | null;
      if (!row) return res.status(404).json({ error: "That file no longer exists." });
      const user = (req as AuthenticatedRequest).user;
      if (row.uploaded_by !== user.id && user.role !== "superadmin") return res.status(403).json({ error: "You can only remove files you added." });
      const { error: gone } = await supabase.from("team_task_files").delete().eq("id", row.id);
      if (gone) return unavailable(res);
      files.remove(withPlayCopies([row.storage_path])).catch(() => undefined);
      res.json({ ok: true });
    } catch {
      unavailable(res);
    }
  }),
);

/** Pictures show in the page; everything else is sent as a download (videos still play in a <video>). */
router.get(
  "/files/:fileId",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.fileId)) return res.status(404).json({ error: "That file no longer exists." });
    try {
      const { data, error } = await supabase.from("team_task_files").select("storage_path,content_type,name").eq("id", req.params.fileId).maybeSingle();
      if (error) return unavailable(res);
      if (!data) return res.status(404).json({ error: "That file no longer exists." });
      const row = data as { storage_path: string; content_type: string; name: string };
      let type = FILES[row.content_type] ? row.content_type : "application/octet-stream";
      let servedName = row.name;
      const asked = String(req.headers.range ?? "");
      const byteRange = /^bytes=\d*-\d*$/.test(asked) && asked !== "bytes=-" ? asked : undefined;
      let opened: Awaited<ReturnType<typeof openFile>>;
      try {
        if (type.startsWith("video/") && chatVideoTranscodeOn()) {
          try {
            opened = await openFile(playPath(row.storage_path), byteRange);
            type = "video/mp4";
            servedName = mp4FileName(row.name);
          } catch (playError) {
            if (playError instanceof StorageError && playError.message === "range_not_satisfiable") throw playError;
            opened = await openFile(row.storage_path, byteRange);
          }
        } else {
          opened = await openFile(row.storage_path, byteRange);
        }
      } catch (error) {
        if (error instanceof StorageError && error.message === "range_not_satisfiable") {
          res.setHeader("Content-Range", "bytes */*");
          return res.status(416).end();
        }
        return res.status(404).json({ error: "That file no longer exists." });
      }
      res.setHeader("Content-Type", type);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader(
        "Content-Disposition",
        `${type.startsWith("image/") ? "inline" : "attachment"}; filename="${(type === "video/mp4" ? mp4FileName(servedName) : servedName).replace(/[^\x20-\x7e]|"/g, "_")}"; filename*=UTF-8''${encodeURIComponent(type === "video/mp4" ? mp4FileName(servedName) : servedName)}`,
      );
      if ("stream" in opened) {
        // R2: only the bytes asked for, straight through (never the whole video in memory).
        const file = opened;
        res.status(file.partial ? 206 : 200);
        if (file.size !== null) res.setHeader("Content-Length", String(file.size));
        if (file.partial && file.contentRange) res.setHeader("Content-Range", file.contentRange);
        res.on("close", () => file.stream.destroy());
        file.stream.on("error", () => res.destroy());
        return void file.stream.pipe(res);
      }
      // Supabase copies are small (4 MB at most): phones (iPhone Safari) still need byte ranges to play video.
      const bytes = opened.body;
      const range = /^bytes=(\d*)-(\d*)$/.exec(asked);
      if (range && (range[1] || range[2])) {
        const size = bytes.length;
        let start = range[1] ? Number(range[1]) : size - Number(range[2]);
        let end = range[1] && range[2] ? Number(range[2]) : size - 1;
        start = Math.max(0, start);
        end = Math.min(size - 1, end);
        if (start > end || start >= size) {
          res.setHeader("Content-Range", `bytes */${size}`);
          return res.status(416).end();
        }
        res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
        return res.send(bytes.subarray(start, end + 1));
      }
      res.send(bytes);
    } catch {
      res.status(404).json({ error: "That file no longer exists." });
    }
  }),
);

export default router;
