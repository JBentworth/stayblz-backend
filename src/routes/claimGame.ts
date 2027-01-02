import express, { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { BillingError } from "../lib/billing/errors";
import { visitorAddress } from "../lib/clientAddress";
import {
  ClaimGameUnavailable,
  PAYMENT_REQUIRED_BODY,
  assertUnlocked,
  briefsFromBody,
  canPublishBriefs,
  createWatch,
  deleteBrief,
  deleteWatch,
  filtersFromQuery,
  listReports,
  claimLookupId,
  loadBoard,
  loadEntriesScan,
  loadProfile,
  loadStatus,
  patchBrief,
  patchWatch,
  patchWatchPipeline,
  publicStatus,
  publishScout,
  recordConsent,
  saveProfile,
} from "../lib/claimGame";
import { findValueEntryForMember, importValueReport, patchValueAction } from "../lib/claimGameValue";
import { forgetClaimPicks, listMyTargets, loadClaimPicks, parsePicksWindow, picksLimit } from "../lib/claimPicks";
import { loadPreferences, rulesFromQuery, saveScoutRules } from "../lib/claimGameScoutRules";
import { gatherClaimValues } from "../lib/claimValueGather";
import { forgetUserPrefix, rememberUser } from "../lib/userCache";
import { claimGameTrackTrainersOn } from "../lib/features";
import { loadTrackTrainers } from "../lib/claimGameTrackTrainers";
import { hydrateTargetsPage, loadTargetDetail, persistTargetSnapshot } from "../lib/claimGameTargets";
import { slimTargetItem } from "../lib/claimGameFormat";
import { enrichBoardTrainerMeta, loadTrainerCard, withStayblzTrainerMatches } from "../lib/claimGameTrainerCard";
import { allLimited } from "../lib/limitConcurrency";

const router = Router();
router.use(requireAuth);

const me = (req: AuthenticatedRequest) => req.user;

function statusFor(user: AuthenticatedRequest["user"]) {
  return rememberUser(user.id, `claim-status:${user.role}`, () => loadStatus(user.id, user), 60_000);
}

function fail(error: unknown, res: { status: (code: number) => { json: (body: unknown) => unknown } }) {
  if (error instanceof ClaimGameUnavailable) return !!res.status(503).json({ error: error.message, code: error.code });
  if (error instanceof BillingError && error.code === "PAYMENT_METHOD_REQUIRED") return !!res.status(402).json(PAYMENT_REQUIRED_BODY);
  if (error instanceof BillingError) return !!res.status(error.status).json({ error: error.message, code: error.code, ...error.extra });
  return false;
}

router.get(
  "/status",
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    const started = Date.now();
    const status = await statusFor(user);
    res.set("Cache-Control", "private, no-store");
    res.set("Server-Timing", `claim-status;dur=${Date.now() - started}`);
    res.json(publicStatus(status));
  }),
);

router.post(
  "/consent",
  asyncRoute(async (req, res) => {
    try {
      if (req.body?.accepted !== true) {
        res.status(400).json({ error: "Approve the Stayblz price before continuing.", code: "consent_required" });
        return;
      }
      const user = me(req as AuthenticatedRequest);
      const agent = req.get("user-agent");
      const status = await recordConsent(user.id, visitorAddress(req), agent ? agent.slice(0, 300) : null, user);
      forgetUserPrefix(user.id, "claim-status:");
      res.json(publicStatus(status));
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/preferences",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      const started = Date.now();
      const statusPending = statusFor(user);
      const prefsPending = loadPreferences(user.id).then(
        (body) => ({ ok: true as const, body }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      assertUnlocked(await statusPending);
      const prefs = await prefsPending;
      if (!prefs.ok) throw prefs.error;
      res.set("Server-Timing", `claim-preferences;dur=${Date.now() - started}`);
      res.json(prefs.body);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/scout-rules",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      const started = Date.now();
      const statusPending = statusFor(user);
      const prefsPending = loadPreferences(user.id).then(
        (body) => ({ ok: true as const, body }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      assertUnlocked(await statusPending);
      const prefs = await prefsPending;
      if (!prefs.ok) throw prefs.error;
      res.set("Server-Timing", `claim-scout-rules;dur=${Date.now() - started}`);
      res.json(prefs.body);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.put(
  "/preferences",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await loadStatus(user.id, user));
      const saved = await saveScoutRules(user.id, (req.body ?? {}) as Record<string, unknown>);
      if ("error" in saved) {
        res.status(400).json(saved);
        return;
      }
      forgetClaimPicks(user.id);
      res.json({ rules: saved.rules, defaults: saved.defaults, saved: saved.saved });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/picks",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      const limit = picksLimit(req.query.limit);
      if (limit == null) {
        res.status(400).json({ error: "Limit has to be from 1 to 20.", code: "limit_invalid" });
        return;
      }
      const window = parsePicksWindow(req.query.window);
      if (window == null) {
        res.status(400).json({ error: "Window has to be today, tomorrow, or week.", code: "window_invalid" });
        return;
      }
      const started = Date.now();
      const override = rulesFromQuery(req.query as Record<string, unknown>);
      if (override && "error" in override) {
        res.status(400).json(override);
        return;
      }
      const statusPending = statusFor(user);
      const picksPending = loadClaimPicks(user.id, limit, override, window).then(
        (body) => ({ ok: true as const, body }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      assertUnlocked(await statusPending);
      const picks = await picksPending;
      if (!picks.ok) throw picks.error;
      const body = picks.body;
      const elapsed = Date.now() - started;
      res.setHeader("Server-Timing", `claim-picks;dur=${elapsed}`);
      res.json(body);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/track-trainers",
  asyncRoute(async (req, res) => {
    if (!claimGameTrackTrainersOn()) {
      res.status(404).json({ error: "Route not found.", code: "route_not_found" });
      return;
    }
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await statusFor(user));
      const started = Date.now();
      const batch = typeof req.query.tracks === "string" ? req.query.tracks : "";
      if (batch) {
        const tracks = [...new Set(batch.split(",").map((value) => value.replace(/\s+/g, " ").trim()).filter(Boolean))];
        if (!tracks.length || tracks.length > 20 || tracks.some((track) => track.length < 2 || track.length > 120)) {
          res.status(400).json({ error: "Name the track.", code: "track_required" });
          return;
        }
        const loaded = await allLimited(2, tracks.map((track) => async () => {
          try {
            return await withStayblzTrainerMatches(await loadTrackTrainers(track));
          } catch {
            return { track, matchedTrack: null, website: null, trainers: [], updatedAt: new Date().toISOString(), stale: true, unavailable: true, stayblzActiveCount: 0 };
          }
        }));
        res.set("Server-Timing", `claim-trainers;dur=${Date.now() - started}`);
        res.json({ tracks: loaded });
        return;
      }
      const track = String(req.query.track ?? "").replace(/\s+/g, " ").trim();
      if (track.length < 2 || track.length > 120) {
        res.status(400).json({ error: "Name the track.", code: "track_required" });
        return;
      }
      let body;
      try {
        const loaded = await loadTrackTrainers(track);
        body = await Promise.race([
          withStayblzTrainerMatches(loaded),
          new Promise<typeof loaded & { stale: true }>((resolve) => {
            setTimeout(() => resolve({ ...loaded, stale: true }), process.env.NODE_ENV === "test" ? 2_500 : 3_000);
          }),
        ]);
      } catch {
        body = { track, matchedTrack: null, website: null, trainers: [], updatedAt: new Date().toISOString(), stale: true, unavailable: true, stayblzActiveCount: 0 };
      }
      res.set("Server-Timing", `claim-trainers;dur=${Date.now() - started}`);
      res.json(body);
    } catch (error) {
      if (fail(error, res)) return;
      res.json({
        track: String(req.query.track ?? "").replace(/\s+/g, " ").trim(),
        matchedTrack: null,
        website: null,
        trainers: [],
        updatedAt: new Date().toISOString(),
        stale: true,
        unavailable: true,
        stayblzActiveCount: 0,
      });
    }
  }),
);

const sendBoard = asyncRoute(async (req, res) => {
  try {
    const user = me(req as AuthenticatedRequest);
    const filters = filtersFromQuery(req.query as Record<string, unknown>);
    if ("error" in filters) {
      res.status(400).json(filters);
      return;
    }
    const started = Date.now();
    assertUnlocked(await statusFor(user));
    const loaded = await loadBoard(user.id, filters);
    const body = await Promise.race([
      enrichBoardTrainerMeta(loaded),
      new Promise<typeof loaded>((resolve) => {
        setTimeout(() => resolve(loaded), process.env.NODE_ENV === "test" ? 400 : 400);
      }),
    ]);
    res.set("Server-Timing", `claim-board;dur=${Date.now() - started}`);
    res.json(body);
  } catch (error) {
    if (fail(error, res)) return;
    throw error;
  }
});

router.get(
  "/trainer-card",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await statusFor(user));
      const trainer = String(req.query.trainer ?? "").replace(/\s+/g, " ").trim();
      const track = String(req.query.track ?? "").replace(/\s+/g, " ").trim();
      if (trainer.length < 2 || trainer.length > 160) {
        res.status(400).json({ error: "Name the trainer.", code: "trainer_required" });
        return;
      }
      if (track.length < 2 || track.length > 120) {
        res.status(400).json({ error: "Name the track.", code: "track_required" });
        return;
      }
      const started = Date.now();
      const body = await loadTrainerCard(user.id, trainer, track);
      res.set("Cache-Control", "private, no-store");
      res.setHeader("Server-Timing", `claim-trainer-card;dur=${Date.now() - started}`);
      res.json(body);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get("/board", sendBoard);
router.get("/entries", sendBoard);

router.get(
  "/profile",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await loadStatus(user.id, user));
      res.json({ profile: await loadProfile(user.id) });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.put(
  "/profile",
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await loadStatus(user.id, user));
      const saved = await saveProfile(user.id, (req.body ?? {}) as Record<string, unknown>);
      if ("error" in saved) {
        res.status(400).json(saved);
        return;
      }
      res.json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

const sendTargets = asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      const started = Date.now();
      const statusPending = statusFor(user);
      const includePast = ["1", "true", "yes"].includes(String(req.query.includePast ?? "").trim().toLowerCase());
      const itemsPending = rememberUser(user.id, includePast ? "claim-watch:past" : "claim-watch", () => listMyTargets(user.id, includePast)).then(
        (page) => ({ ok: true as const, page }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      assertUnlocked(await statusPending);
      const loaded = await itemsPending;
      if (!loaded.ok) throw loaded.error;
      const page = await Promise.race([
        hydrateTargetsPage(loaded.page),
        new Promise<typeof loaded.page>((resolve) => {
          setTimeout(() => resolve(loaded.page), process.env.NODE_ENV === "test" ? 800 : 400);
        }),
      ]);
      const slim = (rows: unknown) => (Array.isArray(rows) ? rows.map((row) => slimTargetItem(row as Record<string, unknown>)) : rows);
      const items = slim(page.items);
      res.set("Server-Timing", `claim-watch;dur=${Date.now() - started}`);
      res.json({ ...page, items, targets: items, pastTargets: slim(page.pastTargets), archivedTargets: slim(page.archivedTargets) });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  });

router.get("/watchlist", sendTargets);
router.get("/targets", sendTargets);

router.get(
  ["/watchlist/:id", "/targets/:id"],
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await statusFor(user));
      const { listWatchlist } = await import("../lib/claimGame.js");
      const item = await loadTargetDetail(user.id, String(req.params.id ?? ""), listWatchlist);
      if (!item) {
        res.status(404).json({ error: "That watchlist item is not on your account.", code: "watchlist_not_found" });
        return;
      }
      res.set("Cache-Control", "private, no-store");
      res.json({ item });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  ["/watchlist", "/targets"],
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await loadStatus(user.id, user));
      const saved = await createWatch(user.id, (req.body ?? {}) as Record<string, unknown>);
      if ("code" in saved && saved.code === "historical_race") {
        res.status(409).json(saved);
        return;
      }
      if ("code" in saved && saved.code === "watchlist_not_found") {
        res.status(404).json(saved);
        return;
      }
      if ("error" in saved) {
        const status = saved.code === "watchlist_exists" ? 409 : 400;
        res.status(status).json(saved);
        return;
      }
      forgetUserPrefix(user.id, "claim-watch");
      forgetClaimPicks(user.id);
      if ("item" in saved && saved.item) {
        (saved as { item: Record<string, unknown> }).item = await persistTargetSnapshot(user.id, saved.item as Record<string, unknown>);
      }
      res.status("updated" in saved || "deleted" in saved ? 200 : 201).json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.patch(
  ["/watchlist/:id", "/targets/:id"],
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await loadStatus(user.id, user));
      const saved = await patchWatch(user.id, req.params.id, (req.body ?? {}) as Record<string, unknown>);
      if (!saved) {
        res.status(404).json({ error: "That watchlist item is not on your account.", code: "watchlist_not_found" });
        return;
      }
      if ("code" in saved && saved.code === "historical_race") {
        res.status(409).json(saved);
        return;
      }
      if ("error" in saved) {
        res.status(400).json(saved);
        return;
      }
      forgetUserPrefix(user.id, "claim-watch");
      forgetClaimPicks(user.id);
      if ("item" in saved && saved.item) {
        (saved as { item: Record<string, unknown> }).item = await persistTargetSnapshot(user.id, saved.item as Record<string, unknown>);
      }
      res.json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.delete(
  ["/watchlist/:id", "/targets/:id"],
  asyncRoute(async (req, res) => {
    try {
      const user = me(req as AuthenticatedRequest);
      assertUnlocked(await loadStatus(user.id, user));
      const removed = await deleteWatch(user.id, req.params.id);
      if (!removed) {
        res.status(404).json({ error: "That watchlist item is not on your account.", code: "watchlist_not_found" });
        return;
      }
      forgetUserPrefix(user.id, "claim-watch");
      forgetClaimPicks(user.id);
      res.json({ deleted: true });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/scout-briefs",
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    if (!(await canPublishBriefs(user))) {
      res.status(403).json({ error: "Only a Stayblz admin or a barn owner can publish scout briefs.", code: "scout_brief_forbidden" });
      return;
    }
    try {
      const saved = await publishScout(user.id, req.body);
      if ("error" in saved) {
        const status = saved.code === "historical_race" ? 409 : 400;
        res.status(status).json(saved);
        return;
      }
      res.status(201).json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/reports",
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    if (!(await canPublishBriefs(user))) {
      res.status(403).json({ error: "Only a Stayblz admin or a barn owner can open Claimers Reports.", code: "scout_brief_forbidden" });
      return;
    }
    try {
      res.json({ reports: await listReports(user.id) });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.get(
  "/entries-scan",
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    if (!(await canPublishBriefs(user))) {
      res.status(403).json({ error: "Only a Stayblz admin or a barn owner can scan entries.", code: "scout_brief_forbidden" });
      return;
    }
    const scan = await loadEntriesScan(req.query as Record<string, unknown>);
    if ("error" in scan) {
      res.status(400).json(scan);
      return;
    }
    res.json(scan);
  }),
);

const valueReportJson = express.json({ limit: "16mb" });

router.post(
  "/value-reports",
  (req, res, next) => {
    const user = me(req as AuthenticatedRequest);
    if (user.role !== "admin" && user.role !== "superadmin") {
      res.status(403).json({ error: "Only a Stayblz admin can import a value report.", code: "value_report_forbidden" });
      return;
    }
    next();
  },
  valueReportJson,
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    try {
      const saved = await importValueReport(user.id, req.body);
      if ("error" in saved && saved.error) {
        res.status(400).json(saved);
        return;
      }
      res.status(201).json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.post(
  "/value-gather",
  (req, res, next) => {
    const user = me(req as AuthenticatedRequest);
    if (user.role !== "admin" && user.role !== "superadmin") {
      res.status(403).json({ error: "Only a Stayblz admin can gather claim value.", code: "value_gather_forbidden" });
      return;
    }
    next();
  },
  valueReportJson,
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    try {
      const saved = await gatherClaimValues(user.id, req.body);
      if ("error" in saved && saved.error) {
        const status = saved.code === "gather_off" ? 503 : 400;
        res.status(status).json(saved);
        return;
      }
      res.status(201).json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.patch(
  "/scout-briefs/:id",
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    const id = claimLookupId(req.params.id);
    try {
      const found = await findValueEntryForMember(user.id, id);
      if (!found.missing && found.row) {
        assertUnlocked(await loadStatus(user.id, user));
        const saved = await patchValueAction(user.id, String(found.row.id), (req.body ?? {}) as Record<string, unknown>);
        if (saved && "code" in saved && saved.code === "historical_race") {
          res.status(409).json(saved);
          return;
        }
        if (saved && "error" in saved && saved.error) {
          res.status(400).json(saved);
          return;
        }
        if (saved) {
          forgetUserPrefix(user.id, "claim-watch");
          forgetClaimPicks(user.id);
          res.json(saved);
          return;
        }
      }
      assertUnlocked(await loadStatus(user.id, user));
      const watched = await patchWatchPipeline(user.id, id, (req.body ?? {}) as Record<string, unknown>);
      if (watched && "code" in watched && watched.code === "historical_race") {
        res.status(409).json(watched);
        return;
      }
      if (watched && "error" in watched && watched.error) {
        res.status(400).json(watched);
        return;
      }
      if (watched) {
        forgetUserPrefix(user.id, "claim-watch");
        forgetClaimPicks(user.id);
        res.json(watched);
        return;
      }
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
    if (!isUuid(id)) {
      res.status(404).json({ error: "That scout brief is not on file.", code: "scout_brief_not_found" });
      return;
    }
    if (!(await canPublishBriefs(user))) {
      res.status(403).json({ error: "Only a Stayblz admin or a barn owner can update scout briefs.", code: "scout_brief_forbidden" });
      return;
    }
    try {
      const saved = await patchBrief(id, (req.body ?? {}) as Record<string, unknown>);
      if (!saved) {
        res.status(404).json({ error: "That scout brief is not on file.", code: "scout_brief_not_found" });
        return;
      }
      if ("error" in saved) {
        res.status(400).json(saved);
        return;
      }
      res.json(saved);
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

router.delete(
  "/scout-briefs/:id",
  asyncRoute(async (req, res) => {
    const user = me(req as AuthenticatedRequest);
    if (!(await canPublishBriefs(user))) {
      res.status(403).json({ error: "Only a Stayblz admin or a barn owner can remove scout briefs.", code: "scout_brief_forbidden" });
      return;
    }
    if (!isUuid(req.params.id)) {
      res.status(404).json({ error: "That scout brief is not on file.", code: "scout_brief_not_found" });
      return;
    }
    try {
      const removed = await deleteBrief(req.params.id);
      if (!removed) {
        res.status(404).json({ error: "That scout brief is not on file.", code: "scout_brief_not_found" });
        return;
      }
      res.json({ deleted: true });
    } catch (error) {
      if (fail(error, res)) return;
      throw error;
    }
  }),
);

export default router;
