import express, { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { forgetAccount } from "../lib/sessionCache";
import { notify, sendNotice } from "../lib/notify";
import { COLORS, KINDS, boardPeople, clean, isManager, logEvent, me, unavailable } from "../lib/teamTasks";

/**
 * Team tasks board settings, mounted inside routes/teamTasks.ts (so requireAuth + requireBoard already ran):
 * - Groups (table team_projects; "Projects" in v2's first pass) and the lists inside them: anyone on the board makes,
 *   renames and orders them; their maker or an admin deletes one (its tasks stay on the board). A group can take one
 *   type only ("Stayblz bugs"): its tasks get that type.
 * - Members (people on the board who aren't admins, user decision 2026-12-10): admins add them by email and remove
 *   them. The switch is the SQL function set_team_tasks_access, which checks again that the caller is an admin.
 */
const router = Router();
const body = express.json({ limit: "8kb" });

export const MAX_GROUPS = 60;
export const MAX_LISTS = 40;

type ProjectRow = {
  id: string; name: string; description: string; color: string; position: number; only_kind: string | null;
  created_by: string | null; created_at: string;
};
type ListRow = { id: string; project_id: string; name: string; position: number; created_by: string | null; created_at: string };
export const PROJECT_COLUMNS = "id,name,description,color,position,only_kind,created_by,created_at";
export const LIST_COLUMNS = "id,project_id,name,position,created_by,created_at";
export const toList = (l: ListRow) => ({ id: l.id, projectId: l.project_id, name: l.name, position: l.position, createdBy: l.created_by });
export const toProject = (p: ProjectRow, lists: ListRow[] = []) => ({
  id: p.id,
  name: p.name,
  description: p.description,
  color: p.color,
  position: p.position,
  onlyKind: p.only_kind,
  createdBy: p.created_by,
  createdAt: p.created_at,
  lists: lists.filter((l) => l.project_id === p.id).sort((a, b) => a.position - b.position || a.name.localeCompare(b.name)).map(toList),
});

/** Every group with its lists, in the team's order. */
export async function loadGroups() {
  const [projects, lists] = await Promise.all([
    supabase.from("team_projects").select(PROJECT_COLUMNS).order("position", { ascending: true }).order("name", { ascending: true }),
    supabase.from("team_lists").select(LIST_COLUMNS).order("position", { ascending: true }),
  ]);
  if (projects.error || lists.error) throw projects.error ?? lists.error;
  return ((projects.data ?? []) as ProjectRow[]).map((p) => toProject(p, (lists.data ?? []) as ListRow[]));
}

function projectInput(raw: Record<string, unknown>, partial: boolean) {
  const out: Record<string, unknown> = {};
  if (!partial || "name" in raw) {
    const name = clean(raw.name, 60);
    if (!name) return { error: "Give the group a name." };
    out.name = name;
  }
  if ("description" in raw) out.description = clean(raw.description, 300);
  if ("color" in raw) {
    if (!(COLORS as readonly string[]).includes(raw.color as string)) return { error: "Pick a colour." };
    out.color = raw.color;
  }
  if ("onlyKind" in raw) {
    if (raw.onlyKind !== null && raw.onlyKind !== "" && !(KINDS as readonly string[]).includes(raw.onlyKind as string))
      return { error: "Pick which type this group takes." };
    out.only_kind = raw.onlyKind || null;
  }
  return { value: out };
}
const duplicate = (error: { code?: string } | null) => error?.code === "23505";
const listOfIds = (raw: unknown, max: number) =>
  Array.isArray(raw) && raw.length > 0 && raw.length <= max && raw.every(isUuid) && new Set(raw).size === raw.length ? (raw as string[]) : null;

/** A group that takes one type: its tasks get that type (history shows it). */
async function matchKind(projectId: string, onlyKind: string | null, actor: string) {
  if (!onlyKind) return;
  const rows: { id: string; kind: string }[] = [];
  // Page by page: Supabase answers at most 1000 rows per request.
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("team_tasks").select("id,kind").eq("project_id", projectId).order("id").range(from, from + 999);
    if (error) throw error;
    rows.push(...((data ?? []) as { id: string; kind: string }[]));
    if ((data ?? []).length < 1000) break;
  }
  for (const t of rows) {
    if (t.kind === onlyKind) continue;
    await supabase.from("team_tasks").update({ kind: onlyKind, updated_at: new Date().toISOString() }).eq("id", t.id);
    await logEvent(t.id, actor, "kind", t.kind, onlyKind);
  }
}

router.post(
  "/projects",
  authLimit("team-project", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    const input = projectInput((req.body ?? {}) as Record<string, unknown>, false);
    if (input.error) return res.status(400).json({ error: input.error });
    const { data: last, error: countError } = await supabase.from("team_projects").select("id,position").order("position", { ascending: false }).limit(MAX_GROUPS);
    if (countError) return unavailable(res);
    const rows = (last ?? []) as { position: number }[];
    if (rows.length >= MAX_GROUPS) return res.status(409).json({ error: `The board can have up to ${MAX_GROUPS} groups.` });
    const position = rows.length ? Math.max(...rows.map((r) => r.position)) + 1 : 0;
    const { data, error } = await supabase.from("team_projects").insert({ ...input.value, position, created_by: me(req) }).select(PROJECT_COLUMNS).single();
    if (duplicate(error)) return res.status(409).json({ error: "There's already a group with that name." });
    if (error || !data) return unavailable(res);
    res.status(201).json({ project: toProject(data as ProjectRow) });
  }),
);

/** The team's order for groups: every group id, first to last. */
router.post(
  "/projects/order",
  authLimit("team-project", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    const ids = listOfIds((req.body ?? {}).ids, MAX_GROUPS);
    if (!ids) return res.status(400).json({ error: "Send the groups in their new order." });
    try {
      for (const [position, id] of ids.entries()) {
        const { error } = await supabase.from("team_projects").update({ position }).eq("id", id);
        if (error) return unavailable(res);
      }
      res.json({ projects: await loadGroups() });
    } catch {
      unavailable(res);
    }
  }),
);

router.patch(
  "/projects/:projectId",
  authLimit("team-project", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.projectId)) return res.status(404).json({ error: "That group no longer exists." });
    const input = projectInput((req.body ?? {}) as Record<string, unknown>, true);
    if (input.error) return res.status(400).json({ error: input.error });
    if (!Object.keys(input.value ?? {}).length) return res.status(400).json({ error: "Nothing to change." });
    try {
      const { data, error } = await supabase
        .from("team_projects")
        .update({ ...input.value, updated_at: new Date().toISOString() })
        .eq("id", req.params.projectId)
        .select(PROJECT_COLUMNS)
        .maybeSingle();
      if (duplicate(error)) return res.status(409).json({ error: "There's already a group with that name." });
      if (error) return unavailable(res);
      if (!data) return res.status(404).json({ error: "That group no longer exists." });
      const row = data as ProjectRow;
      if ("only_kind" in (input.value ?? {})) await matchKind(row.id, row.only_kind, me(req));
      const { data: lists } = await supabase.from("team_lists").select(LIST_COLUMNS).eq("project_id", row.id);
      res.json({ project: toProject(row, (lists ?? []) as ListRow[]) });
    } catch {
      unavailable(res);
    }
  }),
);

router.delete(
  "/projects/:projectId",
  authLimit("team-project", 30, 60_000),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.projectId)) return res.status(404).json({ error: "That group no longer exists." });
    const { data, error } = await supabase.from("team_projects").select("id,created_by").eq("id", req.params.projectId).maybeSingle();
    if (error) return unavailable(res);
    const row = data as { id: string; created_by: string | null } | null;
    if (!row) return res.status(404).json({ error: "That group no longer exists." });
    if (row.created_by !== me(req) && !isManager(req)) return res.status(403).json({ error: "Only the group's maker or an admin can delete it." });
    // Its lists go with it; its tasks stay on the board with no group (on delete set null).
    const { error: gone } = await supabase.from("team_projects").delete().eq("id", row.id);
    if (gone) return unavailable(res);
    res.json({ ok: true });
  }),
);

// ---------- Lists inside a group ----------
router.post(
  "/projects/:projectId/lists",
  authLimit("team-project", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.projectId)) return res.status(404).json({ error: "That group no longer exists." });
    const name = clean((req.body ?? {}).name, 60);
    if (!name) return res.status(400).json({ error: "Give the list a name." });
    try {
      const { data: group } = await supabase.from("team_projects").select("id").eq("id", req.params.projectId).maybeSingle();
      if (!group) return res.status(404).json({ error: "That group no longer exists." });
      const { data: rows, error: countError } = await supabase.from("team_lists").select("id,position").eq("project_id", req.params.projectId).limit(MAX_LISTS);
      if (countError) return unavailable(res);
      const existing = (rows ?? []) as { position: number }[];
      if (existing.length >= MAX_LISTS) return res.status(409).json({ error: `A group can have up to ${MAX_LISTS} lists.` });
      const position = existing.length ? Math.max(...existing.map((r) => r.position)) + 1 : 0;
      const { data, error } = await supabase
        .from("team_lists")
        .insert({ project_id: req.params.projectId, name, position, created_by: me(req) })
        .select(LIST_COLUMNS)
        .single();
      if (duplicate(error)) return res.status(409).json({ error: "This group already has a list with that name." });
      if (error || !data) return unavailable(res);
      res.status(201).json({ list: toList(data as ListRow) });
    } catch {
      unavailable(res);
    }
  }),
);

router.post(
  "/projects/:projectId/lists/order",
  authLimit("team-project", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.projectId)) return res.status(404).json({ error: "That group no longer exists." });
    const ids = listOfIds((req.body ?? {}).ids, MAX_LISTS);
    if (!ids) return res.status(400).json({ error: "Send the lists in their new order." });
    try {
      for (const [position, id] of ids.entries()) {
        // Only lists of this group move.
        const { error } = await supabase.from("team_lists").update({ position }).eq("id", id).eq("project_id", req.params.projectId);
        if (error) return unavailable(res);
      }
      res.json({ projects: await loadGroups() });
    } catch {
      unavailable(res);
    }
  }),
);

router.patch(
  "/lists/:listId",
  authLimit("team-project", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.listId)) return res.status(404).json({ error: "That list no longer exists." });
    const name = clean((req.body ?? {}).name, 60);
    if (!name) return res.status(400).json({ error: "Give the list a name." });
    const { data, error } = await supabase
      .from("team_lists")
      .update({ name, updated_at: new Date().toISOString() })
      .eq("id", req.params.listId)
      .select(LIST_COLUMNS)
      .maybeSingle();
    if (duplicate(error)) return res.status(409).json({ error: "This group already has a list with that name." });
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "That list no longer exists." });
    res.json({ list: toList(data as ListRow) });
  }),
);

router.delete(
  "/lists/:listId",
  authLimit("team-project", 30, 60_000),
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.listId)) return res.status(404).json({ error: "That list no longer exists." });
    const { data, error } = await supabase.from("team_lists").select("id,created_by").eq("id", req.params.listId).maybeSingle();
    if (error) return unavailable(res);
    const row = data as { id: string; created_by: string | null } | null;
    if (!row) return res.status(404).json({ error: "That list no longer exists." });
    if (row.created_by !== me(req) && !isManager(req)) return res.status(403).json({ error: "Only the list's maker or an admin can delete it." });
    // Its tasks stay in the group (list_id → null).
    const { error: gone } = await supabase.from("team_lists").delete().eq("id", row.id);
    if (gone) return unavailable(res);
    res.json({ ok: true });
  }),
);

// ---------- Members ----------
router.get(
  "/members",
  asyncRoute(async (_req, res) => {
    try {
      res.json({ people: await boardPeople() });
    } catch {
      unavailable(res);
    }
  }),
);

router.post(
  "/members",
  authLimit("team-member", 30, 60_000),
  body,
  asyncRoute(async (req, res) => {
    if (!isManager(req)) return res.status(403).json({ error: "Only admins can add people to Team tasks." });
    const email = clean((req.body ?? {}).email, 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "Enter the person's email address." });
    try {
      const { data, error } = await supabase.from("accounts").select("id,status,platform_role,team_tasks").eq("email", email).maybeSingle();
      if (error) return unavailable(res);
      const account = data as { id: string; status: string; platform_role: string; team_tasks?: boolean } | null;
      if (!account || account.status !== "active")
        return res.status(404).json({ error: "No active Stayblz account uses that email. They need to sign up first." });
      if (account.platform_role === "admin" || account.platform_role === "superadmin")
        return res.status(409).json({ error: "Admins are on the board already." });
      if (account.team_tasks === true) return res.status(409).json({ error: "They're on the board already." });
      const { data: done, error: failed } = await supabase.rpc("set_team_tasks_access", { p_account: account.id, p_on: true, p_by: me(req) });
      if (failed || !done) return unavailable(res);
      forgetAccount(account.id);
      notify({ kind: "task", to: [account.id], actor: me(req), title: "{actor} added you to Team tasks", body: "Open Team tasks to see the board.", link: "/tasks" });
      res.status(201).json({ people: await boardPeople() });
    } catch {
      unavailable(res);
    }
  }),
);

router.delete(
  "/members/:accountId",
  authLimit("team-member", 30, 60_000),
  asyncRoute(async (req, res) => {
    if (!isManager(req)) return res.status(403).json({ error: "Only admins can remove people from Team tasks." });
    if (!isUuid(req.params.accountId)) return res.status(404).json({ error: "That person isn't on the board." });
    try {
      const { data: found, error: lookError } = await supabase.from("accounts").select("id,platform_role,team_tasks").eq("id", req.params.accountId).maybeSingle();
      if (lookError) return unavailable(res);
      const person = found as { platform_role: string; team_tasks?: boolean } | null;
      if (person && (person.platform_role === "admin" || person.platform_role === "superadmin"))
        return res.status(409).json({ error: "Admins are always on the board. Change their role in the SQL editor instead." });
      if (!person || person.team_tasks !== true) return res.status(404).json({ error: "That person isn't on the board." });
      // Told first: Team tasks alerts only reach people on the board.
      await sendNotice({ kind: "task", to: [req.params.accountId], actor: me(req), title: "{actor} took you off Team tasks", body: "You no longer have the Team tasks board.", link: "/dashboard" });
      const { data: done, error } = await supabase.rpc("set_team_tasks_access", { p_account: req.params.accountId, p_on: false, p_by: me(req) });
      if (error) return unavailable(res);
      if (!done) return res.status(404).json({ error: "That person isn't on the board." });
      forgetAccount(req.params.accountId);
      res.json({ people: await boardPeople() });
    } catch {
      unavailable(res);
    }
  }),
);

export default router;
