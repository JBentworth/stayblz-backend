import express, { Router } from "express";
import {
  requireAuth,
  requireRole,
  type AuthenticatedRequest,
} from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { AccountError, accountStore } from "../lib/accounts";
import {
  ACCOUNT_LIST_LIMIT,
  ACCOUNT_SEARCH_MAX,
  canManageAccount,
  forgetDeletedAccountRow,
  listAdminAccounts,
  loadAdminAccount,
  prepareAccountDelete,
  toAdminAccount,
} from "../lib/adminAccounts";
import { forgetAccount } from "../lib/sessionCache";
import { UpdateError, announceUpdate, updateInput, updateStore } from "../lib/updates";
import { dropUpdatesFeedCache } from "./updates";
import { listFormFavArchive } from "../lib/formFavArchive";
import { dropAdminReadCache, rememberAdminRead } from "../lib/adminReadCache";

const router = Router();
// Update posts can be long; read them only once the admin check has passed.
const postBody = express.json({ limit: "96kb" });
router.use(requireAuth);

// Admins and superadmins: directory metadata only. Private conversations still
// require participation; no platform role bypasses them.
router.get(
  "/stables",
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    const started = Date.now();
    try {
      const stables = await rememberAdminRead("stables", async () => {
        const { data, error } = await supabase
          .from("member_stables")
          .select("id,name,created_at")
          .order("created_at", { ascending: false })
          .limit(200);
        if (error) throw error;
        return data ?? [];
      });
      res.set("Server-Timing", `admin-stables;dur=${Date.now() - started}`);
      res.json({ stables });
    } catch {
      res.status(503).json({ error: "The stable directory is unavailable." });
    }
  }),
);

// Updates (release notes, announcements, news): admins and superadmins write them.
const updateFailure = (error: unknown) => {
  const code = error instanceof UpdateError ? error.code : "unavailable";
  return {
    status: code === "not_allowed" ? 403 : code === "unknown_update" ? 404 : code === "slug_taken" ? 409 : 503,
    error:
      code === "not_allowed"
        ? "Only admins can manage Updates."
        : code === "unknown_update"
          ? "That post no longer exists."
          : code === "slug_taken"
            ? "Another post already uses that web address. Change it and try again."
            : "The post could not be saved. Try again.",
  };
};

router.get(
  "/updates",
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    try {
      res.json({ updates: await updateStore.adminList() });
    } catch {
      res.status(503).json({ error: "Updates are unavailable right now." });
    }
  }),
);

router.post(
  "/updates",
  authLimit("admin-updates", 60, 60_000),
  requireRole("admin"),
  postBody,
  asyncRoute(async (req, res) => {
    const parsed = updateInput(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    try {
      const saved = await updateStore.save((req as AuthenticatedRequest).user.id, null, parsed.value);
      dropUpdatesFeedCache();
      res.status(201).json({ update: saved });
      announceUpdate(saved);
    } catch (error) {
      const failure = updateFailure(error);
      res.status(failure.status).json({ error: failure.error });
    }
  }),
);

router.put(
  "/updates/:id",
  authLimit("admin-updates", 60, 60_000),
  requireRole("admin"),
  postBody,
  asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    if (!isUuid(id)) return res.status(404).json({ error: "That post no longer exists." });
    const parsed = updateInput(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    try {
      const saved = await updateStore.save((req as AuthenticatedRequest).user.id, id, parsed.value);
      dropUpdatesFeedCache();
      res.json({ update: saved });
      announceUpdate(saved);
    } catch (error) {
      const failure = updateFailure(error);
      res.status(failure.status).json({ error: failure.error });
    }
  }),
);

router.delete(
  "/updates/:id",
  authLimit("admin-updates", 60, 60_000),
  requireRole("admin"),
  postBody,
  asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    if (!isUuid(id)) return res.status(404).json({ error: "That post no longer exists." });
    try {
      await updateStore.remove((req as AuthenticatedRequest).user.id, id);
      dropUpdatesFeedCache();
      res.json({ deleted: true });
    } catch (error) {
      const failure = updateFailure(error);
      res.status(failure.status).json({ error: failure.error.replace("saved", "deleted") });
    }
  }),
);

const accountGuardMessage =
  "You cannot change your own account, a superadmin account, or another admin account.";

async function mfaByAccount() {
  try {
    const listed = await supabase.auth.admin.listUsers({ page: 1, perPage: 1000 });
    if (listed.error) return null;
    return new Map(
      listed.data.users.map((user) => [
        user.id,
        (user.factors ?? []).some(
          (factor) => factor.factor_type === "totp" && factor.status === "verified",
        ),
      ]),
    );
  } catch {
    return null;
  }
}

async function cachedMfaByAccount() {
  const entries = await rememberAdminRead("mfa", async () => {
    const mfa = await mfaByAccount();
    return mfa ? [...mfa.entries()] : null;
  });
  return entries ? new Map(entries) : null;
}

// Admins and superadmins: search, suspend, restore, and delete member accounts.
router.get(
  "/accounts",
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const q = queryText(req.query.q, ACCOUNT_SEARCH_MAX);
    if (q === null) return res.status(400).json({ error: "That search is not valid." });
    try {
      const started = Date.now();
      const body = await rememberAdminRead(`accounts:${q ?? ""}`, async () => {
        const [rows, mfa] = await Promise.all([listAdminAccounts(q, ACCOUNT_LIST_LIMIT), cachedMfaByAccount()]);
        return {
          accounts: rows.map((row) => toAdminAccount(row, mfa ? (mfa.get(row.id) ?? false) : null)),
        };
      });
      res.set("Server-Timing", `admin-accounts;dur=${Date.now() - started}`);
      res.json(body);
    } catch {
      res.status(503).json({ error: "Accounts are unavailable." });
    }
  }),
);

router.post(
  "/accounts/:id/status",
  authLimit("admin-status", 30, 60_000),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const actor = (req as AuthenticatedRequest).user;
    const subject = String(req.params.id);
    const { status, reason } = req.body ?? {};
    if (
      !isUuid(subject) ||
      !["active", "suspended"].includes(status) ||
      (reason !== undefined && (typeof reason !== "string" || reason.length > 300))
    ) {
      res.status(400).json({ error: "Choose active or suspended, with a short reason." });
      return;
    }
    let account;
    try {
      const target = await loadAdminAccount(subject);
      if (!target) {
        res.status(404).json({ error: "That account was not found." });
        return;
      }
      if (!canManageAccount(actor, target)) {
        res.status(403).json({ error: accountGuardMessage });
        return;
      }
      account = await accountStore.setStatus(actor.id, subject, status, reason ?? "");
      // A suspension applies on that person's very next request (lib/sessionCache.ts).
      forgetAccount(subject);
      dropAdminReadCache("accounts");
      dropAdminReadCache("mfa");
    } catch (error) {
      const code = error instanceof AccountError ? error.code : "unavailable";
      res
        .status(code === "not_allowed" ? 403 : code === "unknown_account" ? 404 : 503)
        .json({
          error:
            code === "not_allowed"
              ? accountGuardMessage
              : code === "unknown_account"
                ? "That account was not found."
                : "The account could not be updated. Try again.",
        });
      return;
    }
    // Also lock or unlock sign-in at the provider so no new session can start.
    let signInLocked: boolean | null = null;
    try {
      const result = await supabase.auth.admin.updateUserById(subject, {
        ban_duration: status === "suspended" ? "876000h" : "none",
      });
      signInLocked = result.error ? null : status === "suspended";
    } catch {
      signInLocked = null;
    }
    res.json({
      account: { id: account.id, status: account.status, statusReason: account.status_reason },
      providerUpdated: signInLocked !== null,
    });
  }),
);

router.delete(
  "/accounts/:id",
  authLimit("admin-delete", 30, 60_000),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const actor = (req as AuthenticatedRequest).user;
    const subject = String(req.params.id);
    const reason = req.body?.reason;
    if (!isUuid(subject) || (reason !== undefined && (typeof reason !== "string" || reason.length > 300))) {
      res.status(400).json({ error: "That account could not be deleted." });
      return;
    }
    try {
      const target = await loadAdminAccount(subject);
      if (!target) {
        res.status(404).json({ error: "That account was not found." });
        return;
      }
      if (!canManageAccount(actor, target)) {
        res.status(403).json({ error: accountGuardMessage });
        return;
      }
      const snapshot = {
        id: target.id,
        email: target.email,
        name: `${target.first_name} ${target.last_name}`.trim(),
      };
      await prepareAccountDelete(actor.id, subject);
      const removed = await supabase.auth.admin.deleteUser(subject);
      if (removed.error) {
        res.status(503).json({ error: "The account could not be deleted. Try again." });
        return;
      }
      await forgetDeletedAccountRow(subject);
      forgetAccount(subject);
      dropAdminReadCache("accounts");
      dropAdminReadCache("mfa");
      await accountStore.record("account.deleted", subject, actor.id, {
        email: snapshot.email,
        name: snapshot.name,
        reason: typeof reason === "string" ? reason.trim() : "",
      });
      res.json({ ok: true, deleted: true, account: snapshot });
    } catch (error) {
      const code = error instanceof AccountError ? error.code : "unavailable";
      res
        .status(code === "not_allowed" ? 403 : code === "unknown_account" ? 404 : 503)
        .json({
          error:
            code === "not_allowed"
              ? accountGuardMessage
              : code === "unknown_account"
                ? "That account was not found."
                : "The account could not be deleted. Try again.",
        });
    }
  }),
);

// Superadmin only from here on.

const DAY = /^\d{4}-\d{2}-\d{2}$/;
function calendarDay(value: string) {
  const at = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === value;
}
/** One query string, or undefined when absent. A repeated value is rejected. */
function queryText(value: unknown, max: number) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > max || /[\u0000-\u001f]/.test(value)) return null;
  return value;
}
function wholeNumber(value: string | null | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (value === null || !/^\d{1,5}$/.test(value)) return Number.NaN;
  return Number(value);
}

/**
 * Private FormFav archive (service role only). Superadmin lookup: exact endpoint, exact entity key,
 * race-date range, newest first. This does not call FormFav.
 */
router.get(
  "/formfav-archive",
  requireRole("superadmin"),
  asyncRoute(async (req, res) => {
    const endpoint = queryText(req.query.endpoint, 200);
    const entityKey = queryText(req.query.entity_key, 300);
    const from = queryText(req.query.from, 10);
    const to = queryText(req.query.to, 10);
    const limit = wholeNumber(queryText(req.query.limit, 3), 20);
    const offset = wholeNumber(queryText(req.query.offset, 5), 0);
    if (
      endpoint === null ||
      (endpoint !== undefined && !/^\/[\p{L}\p{M}0-9 ._~'&(),/-]{1,180}$/u.test(endpoint)) ||
      entityKey === null ||
      from === null ||
      (from !== undefined && (!DAY.test(from) || !calendarDay(from))) ||
      to === null ||
      (to !== undefined && (!DAY.test(to) || !calendarDay(to))) ||
      (from && to && from > to) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 10_000
    ) {
      return res.status(400).json({ error: "Invalid archive lookup." });
    }
    try {
      res.json(
        await listFormFavArchive({
          endpoint,
          entityKey,
          from,
          to,
          limit,
          offset,
        }),
      );
    } catch {
      res.status(503).json({ error: "The FormFav archive isn't available." });
    }
  }),
);

router.get(
  "/events",
  requireRole("superadmin"),
  asyncRoute(async (_req, res) => {
    const { data, error } = await supabase
      .from("account_events")
      .select("id,account_id,actor_id,event,detail,created_at")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error)
      return res.status(503).json({ error: "Account activity is unavailable." });
    res.json({
      events: (data ?? []).map((row) => ({
        id: String(row.id),
        accountId: row.account_id,
        actorId: row.actor_id,
        event: row.event,
        detail: row.detail,
        createdAt: row.created_at,
      })),
    });
  }),
);

router.post(
  "/horse-public-backfill",
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    const { backfillOwnerHorses } = await import("../lib/horsePublicBackfill.js");
    res.json(await backfillOwnerHorses(50));
  }),
);

router.post(
  "/generated-catalog-backfill",
  requireRole("admin"),
  asyncRoute(async (_req, res) => {
    const { backfillGeneratedCatalogPages } = await import("../lib/generatedCatalog/jobs.js");
    res.json(await backfillGeneratedCatalogPages(50));
  }),
);

router.post(
  "/keeneland-catalog-load",
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const { loadKeenelandCatalogs } = await import("../lib/auction/keenelandCatalogLoader.js");
    const code = typeof req.body?.saleCode === "string" ? req.body.saleCode : undefined;
    res.json(await loadKeenelandCatalogs(code ? [code] : undefined));
  }),
);

export default router;
