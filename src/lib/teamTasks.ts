import type { NextFunction, Request, Response } from "express";
import { supabase } from "./supabase";
import { roleRank } from "./accounts";
import type { AuthenticatedRequest } from "../middleware/auth";
import { dropFreshPrefix, remember } from "./freshCache";

const BOARD_READ = { ttlMs: 15_000, staleMs: 60_000, timeoutMs: 8_000 };

export function teamTaskReadKey(userId: string) {
  return `team-tasks:board:${userId}`;
}

export function rememberTeamTaskRead<T>(userId: string, load: () => Promise<T>): Promise<T> {
  return remember(teamTaskReadKey(userId), BOARD_READ, load);
}

export function dropTeamTaskReads() {
  dropFreshPrefix("team-tasks:");
}

/**
 * Team tasks: shared rules for routes/teamTasks.ts, routes/teamTaskBoard.ts and lib/teamTaskReminders.ts.
 * Who is on the board: active admins and superadmins, plus accounts an admin added (accounts.team_tasks,
 * migration 202612110001). Every route checks it on the server; the website only hides the link.
 */

export const STATUSES = ["later", "todo", "doing", "to_push", "check", "done"] as const;
export const PRIORITIES = ["urgent", "high", "normal", "low"] as const;
export const KINDS = ["bug", "feature", "design", "question", "chore"] as const;
export const COLORS = ["emerald", "blue", "violet", "amber", "rose", "teal", "slate"] as const;
export const STATUS_WORD: Record<string, string> = {
  later: "Later",
  todo: "To do",
  doing: "Doing",
  to_push: "To push",
  check: "QA check",
  done: "Done",
};
export const MAX_PEOPLE = 8;
export const MAX_CHECKS = 40;

export const me = (req: Request) => (req as AuthenticatedRequest).user.id;
export const isManager = (req: Request) => roleRank((req as AuthenticatedRequest).user.role) >= roleRank("admin");
export const unavailable = (res: Response) => res.status(503).json({ error: "Tasks are unavailable right now. Try again." });

export const clean = (value: unknown, max: number) =>
  typeof value === "string" ? value.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max) : "";
export const isDay = (value: unknown) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
/** A date column as "YYYY-MM-DD" (PostgREST sends text; some drivers send a Date). */
export const dayOnly = (value: unknown) =>
  value == null ? null : (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);

export interface BoardPerson {
  id: string;
  name: string;
  /** "admin" = can add/remove members; "member" = added to the board. */
  role: "admin" | "member";
}

/** Everyone on the board right now: active admins/superadmins and active members, by name. */
export async function boardPeople(): Promise<BoardPerson[]> {
  type Row = { id: string; first_name: string; last_name: string; email: string; platform_role: string; status: string; team_tasks?: boolean };
  const [staff, members] = await Promise.all([
    supabase.from("accounts").select("id,first_name,last_name,email,platform_role,status,team_tasks").in("platform_role", ["admin", "superadmin"]),
    supabase.from("accounts").select("id,first_name,last_name,email,platform_role,status,team_tasks").eq("team_tasks", true),
  ]);
  if (staff.error || members.error) throw staff.error ?? members.error;
  const seen = new Map<string, BoardPerson>();
  for (const a of [...((staff.data ?? []) as Row[]), ...((members.data ?? []) as Row[])]) {
    if (a.status !== "active" || seen.has(a.id)) continue;
    seen.set(a.id, {
      id: a.id,
      name: `${a.first_name} ${a.last_name}`.trim() || a.email.split("@")[0],
      role: a.platform_role === "admin" || a.platform_role === "superadmin" ? "admin" : "member",
    });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Route guard, after requireAuth: admins (acting as admin) or board members only. */
export async function requireBoard(req: Request, res: Response, next: NextFunction) {
  const request = req as AuthenticatedRequest;
  if (isManager(req)) return next();
  // An admin using "View as: Customer" is off the board like the rest of the admin tools.
  if (request.user.platformRole && request.user.platformRole !== "member" && request.user.role === "member")
    return void res.status(403).json({ error: "Switch back to your admin view to open Team tasks." });
  let member = request.account?.team_tasks === true;
  if (!request.account) {
    const { data } = await supabase.from("accounts").select("team_tasks,status").eq("id", request.user.id).maybeSingle();
    member = (data as { team_tasks?: boolean; status?: string } | null)?.team_tasks === true && (data as { status?: string }).status === "active";
  }
  if (!member) return void res.status(403).json({ error: "Team tasks is for the Stayblz team. Ask an admin to add you." });
  next();
}

/** Something happened on a task: newer updated_at (others see "new activity"), and the doer has seen it. */
export async function touch(taskId: string, actor: string) {
  const now = new Date().toISOString();
  await supabase.from("team_tasks").update({ updated_at: now }).eq("id", taskId);
  await markSeen(taskId, actor, now);
}
export async function markSeen(taskId: string, account: string, at = new Date().toISOString()) {
  await supabase.from("team_task_seen").upsert({ task_id: taskId, account_id: account, seen_at: at }, { onConflict: "task_id,account_id" });
}

/** One line in a task's history. Never blocks the change it describes. */
export async function logEvent(taskId: string, actor: string, kind: string, from = "", to = "") {
  await supabase
    .from("team_task_events")
    .insert({ task_id: taskId, actor_id: actor, kind, from_value: from.slice(0, 200), to_value: to.slice(0, 200) })
    .then(() => undefined, () => undefined);
}

export type CheckItem = { id: string; text: string; done: boolean };
/** A checklist from the browser: ≤40 items of ≤200 characters, ids kept when sent, else made here. */
export function checklistInput(raw: unknown): CheckItem[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_CHECKS) return null;
  const out: CheckItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const text = clean((item as { text?: unknown }).text, 200);
    if (!text) continue;
    const id = String((item as { id?: unknown }).id ?? "");
    out.push({
      id: /^[a-z0-9]{6,24}$/i.test(id) ? id : Math.random().toString(36).slice(2, 12),
      text,
      done: (item as { done?: unknown }).done === true,
    });
  }
  return out;
}
