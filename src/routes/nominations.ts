import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { remember } from "../lib/freshCache";
import { isDatabaseBusy } from "../lib/dbBusy";
import { dueFields } from "../lib/dueStatus";
import { nominationsHubOn, nominationsOn, stakesUpcomingPastOn, trackPhotoUploadOn } from "../lib/features";
import { hubTrackDetail, listHubTracks, storedMeetings } from "../lib/nominationHub";
import {
  overridePhoto,
  loadPhotoOverrides,
  readTrackPhoto,
  removeTrackPhoto,
  saveTrackPhoto,
  streamTrackPhoto,
  TrackPhotoError,
} from "../lib/trackPhotoOverrides";
import { refreshStatus } from "../lib/nominationHubRefresh";
import { utahToday } from "../lib/appTime";
import { NominationError } from "../lib/nominations";
import * as nominations from "../lib/nominations";
import * as docs from "../lib/nominationDocuments";
import * as reminders from "../lib/nominationReminders";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

router.use(requireAuth);
router.use((_req, res, next) => (nominationsOn() ? next() : hidden(res)));

const me = (req: Request) => (req as AuthenticatedRequest).user;

/** Published race lists are the same for every member. Payment status is not in these answers. */
function sharedList(res: Response) {
  res.set("Cache-Control", "private, max-age=15");
}

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err instanceof TrackPhotoError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nominations] database error");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

const lastSchedule = new Map<string, Record<string, unknown>>();

function scheduleFallback(key: string) {
  const kept = lastSchedule.get(key);
  if (!kept) return null;
  return { ...kept, stale: true, degraded: true };
}

function headerText(value: unknown) {
  const raw = typeof value === "string" ? value : "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function paintTrackPhotos<T extends { id: string }>(rows: T[]) {
  if (!trackPhotoUploadOn() || rows.length === 0) return rows;
  const overrides = await loadPhotoOverrides();
  if (!overrides) return rows;
  return rows.map((row) => {
    const over = overrides.get(row.id);
    if (!over) return row;
    return { ...row, photo: overridePhoto(row.id, over), photoOverride: true };
  });
}

const photoUpload = express.raw({ type: () => true, limit: "10mb" });
const photoFlag = (_req: Request, res: Response, next: express.NextFunction) =>
  nominationsHubOn() && trackPhotoUploadOn() ? next() : hidden(res);

router.get("/regions", asyncRoute(async (_req, res) => {
  try {
    const body = await nominations.listRegions();
    sharedList(res);
    res.json(body);
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/tracks", asyncRoute(async (req, res) => {
  try {
    if (nominationsHubOn()) {
      const q = typeof req.query.q === "string" ? req.query.q : "";
      sharedList(res);
      res.json({ tracks: await paintTrackPhotos(listHubTracks(q, storedMeetings())) });
      return;
    }
    const body = await nominations.listTracks();
    sharedList(res);
    res.json(body);
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/tracks/refresh-status", requireRole("admin"), asyncRoute(async (_req, res) => {
  try {
    res.json(await refreshStatus());
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/tracks/:id/photo", photoFlag, asyncRoute(async (req, res) => {
  try {
    const file = await streamTrackPhoto(req.params.id);
    res.setHeader("Content-Type", file.contentType);
    res.setHeader("Content-Length", String(file.body.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.end(file.body);
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/tracks/:id/photo", photoFlag, requireRole("admin"), photoUpload, asyncRoute(async (req, res) => {
  try {
    const type = typeof req.headers["content-type"] === "string" ? req.headers["content-type"].split(";")[0].trim().toLowerCase() : "";
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const parsed = readTrackPhoto(type, body, headerText(req.headers["x-photo-credit"]), headerText(req.headers["x-photo-source"]));
    const saved = await saveTrackPhoto({
      trackId: req.params.id,
      type: parsed.type,
      body,
      credit: parsed.credit,
      creditUrl: parsed.creditUrl,
      uploadedBy: me(req).id,
    });
    res.json({ ok: true, photo: overridePhoto(req.params.id, saved), photoOverride: true });
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/tracks/:id/photo", photoFlag, requireRole("admin"), asyncRoute(async (req, res) => {
  try {
    await removeTrackPhoto(req.params.id);
    res.json({ ok: true, photoOverride: false });
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/tracks/:id", asyncRoute(async (req, res) => {
  if (!nominationsHubOn()) return hidden(res);
  try {
    const track = hubTrackDetail(req.params.id, await nominations.loadCatalog(false), storedMeetings(), utahToday());
    if (!track) return res.status(404).json({ error: "That track was not found.", code: "not_found" });
    const raceIds = (track.seasons ?? []).flatMap((season) => season.stakes.map((stake) => stake.sourceRaceId || stake.id));
    const marks = await nominations.marksForRaces(me(req).id, raceIds);
    const enriched = stakesUpcomingPastOn()
      ? await nominations.enrichHubSeasons(await nominations.loadCatalog(false), track.seasons ?? [], utahToday())
      : (track.seasons ?? []);
    const seasons = enriched.map((season) => ({
      ...season,
      stakes: season.stakes.map((stake) => ({
        ...stake,
        horses: marks.filter((mark) => mark.raceId === stake.sourceRaceId || mark.raceId === stake.id),
      })),
    }));
    const [painted] = await paintTrackPhotos([{ ...track, seasons }]);
    res.json({ track: painted });
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/filters", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.listFilters(req.query as Record<string, unknown>, me(req).id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races", asyncRoute(async (req, res) => {
  try {
    const viewer = me(req).id;
    const key = `nominations-races:${viewer}:${JSON.stringify(req.query)}`;
    const started = Date.now();
    const body = await remember(key, { ttlMs: 15_000, staleMs: 10 * 60_000, timeoutMs: 8_000, keepLast: true }, () =>
      nominations.listRaces(req.query as Record<string, unknown>, viewer),
    );
    sharedList(res);
    res.set("Server-Timing", `nominations-races;dur=${Date.now() - started}`);
    res.json(body);
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races/:raceId/timeline", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.raceTimeline(req.params.raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races/:raceId/documents", asyncRoute(async (req, res) => {
  try {
    res.json(await docs.listRaceDocuments(req.params.raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races/:raceId", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.raceDetail(req.params.raceId, false));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/upcoming", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.upcoming(me(req).id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/my-schedule", asyncRoute(async (req, res) => {
  try {
    const window = typeof req.query.window === "string" ? req.query.window : "";
    const types = typeof req.query.types === "string" ? req.query.types : "";
    const month = typeof req.query.month === "string" ? req.query.month : "";
    const freshMs = Number(process.env.SCHEDULE_CACHE_FRESH_MS ?? 60_000);
    const staleMs = Number(process.env.SCHEDULE_CACHE_STALE_MS ?? 10 * 60_000);
    const key = `my-schedule:${me(req).id}:${window}:${types}:${month}`;
    // The race list is the one loadCatalog already keeps. This remembers the member's answer on top of that.
    const started = Date.now();
    try {
      const body = await remember(key, { ttlMs: freshMs, staleMs: Math.max(staleMs, 10 * 60_000), timeoutMs: 6_000, keepLast: true }, () =>
        nominations.scheduleFor(me(req).id, null, window, types, month),
      );
      if (body && typeof body === "object") lastSchedule.set(key, body as Record<string, unknown>);
      res.set("Server-Timing", `my-schedule;dur=${Date.now() - started}`);
      res.json(body);
    } catch (err) {
      const kept = scheduleFallback(key);
      if (kept) {
        res.set("Server-Timing", `my-schedule;dur=${Date.now() - started}`);
        res.json(kept);
        return;
      }
      if (isDatabaseBusy(err) || (err instanceof Error && err.name === "FreshTimeout")) {
        res.set("Server-Timing", `my-schedule;dur=${Date.now() - started}`);
        res.json({
          schedule: [],
          items: [],
          nominations: [],
          nominationSummary: { pointedCount: 0, nominatedCount: 0 },
          skipped: { unsetBreed: 0, unsetFoalYear: 0 },
          prompts: [],
          stale: true,
          degraded: true,
        });
        return;
      }
      throw err;
    }
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/reminders", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.getReminders(me(req).id));
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/reminders", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.setReminders(me(req).id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/corrections", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await nominations.suggestCorrection(me(req).id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/suggestions", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.suggestions(me(req).id, req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/schedule", asyncRoute(async (req, res) => {
  try {
    const types = typeof req.query.types === "string" ? req.query.types : "";
    res.json(await nominations.scheduleFor(me(req).id, req.params.horseId, "", types));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/nominations", asyncRoute(async (req, res) => {
  try {
    const viewer = me(req).id;
    const key = `nominations-horse:${viewer}:${req.params.horseId}`;
    const started = Date.now();
    const body = await remember(key, { ttlMs: 15_000, staleMs: 5 * 60_000, timeoutMs: 8_000, keepLast: true }, () =>
      nominations.listHorseNominations(viewer, req.params.horseId),
    );
    res.set("Server-Timing", `nominations-horse;dur=${Date.now() - started}`);
    res.json(body);
  } catch (err) {
    fail(res, err);
  }
}));

const ownerFile = express.raw({ type: () => true, limit: "21mb" });

router.get("/horses/:horseId/nominations/:raceId/documents", asyncRoute(async (req, res) => {
  try {
    res.json(await docs.listOwnerDocuments(me(req).id, req.params.horseId, req.params.raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/nominations/:raceId/documents", ownerFile, asyncRoute(async (req, res) => {
  try {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.status(201).json(
      await docs.addOwnerDocument(me(req).id, req.params.horseId, req.params.raceId, {
        title: String(req.query.title ?? ""),
        kind: String(req.query.kind ?? ""),
        deadlineId: typeof req.query.deadlineId === "string" ? req.query.deadlineId : null,
        body,
      }),
    );
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/horses/:horseId/nominations/:raceId/documents/:documentId", asyncRoute(async (req, res) => {
  try {
    res.json(await docs.deleteOwnerDocument(me(req).id, req.params.horseId, req.params.raceId, req.params.documentId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId/deadlines/:deadlineId/reminders", asyncRoute(async (req, res) => {
  try {
    res.json(await reminders.listExtraReminders(me(req).id, req.params.horseId, req.params.deadlineId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/races/:raceId/season-reminder", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await reminders.addSeasonReminder(me(req).id, req.params.horseId, req.params.raceId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/deadlines/:deadlineId/reminders", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await reminders.addExtraReminder(me(req).id, req.params.horseId, req.params.deadlineId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/horses/:horseId/deadlines/:deadlineId/reminders/:reminderId", asyncRoute(async (req, res) => {
  try {
    res.json(await reminders.deleteExtraReminder(me(req).id, req.params.horseId, req.params.deadlineId, req.params.reminderId));
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/nominations/:raceId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.saveNomination(me(req).id, req.params.horseId, req.params.raceId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/payments/:deadlineId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.savePayment(me(req).id, req.params.horseId, req.params.deadlineId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/horses/:horseId", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.horseBundle(me(req).id, req.params.horseId));
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/races/:raceId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.saveNomination(me(req).id, req.params.horseId, req.params.raceId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.put("/horses/:horseId/deadlines/:deadlineId", asyncRoute(async (req, res) => {
  try {
    const saved = await nominations.savePayment(me(req).id, req.params.horseId, req.params.deadlineId, req.body ?? {});
    res.status("pending" in saved ? 202 : 200).json(saved);
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/changes/:changeId/accept", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.decideChange(me(req).id, req.params.horseId, req.params.changeId, true));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/horses/:horseId/changes/:changeId/decline", asyncRoute(async (req, res) => {
  try {
    res.json(await nominations.decideChange(me(req).id, req.params.horseId, req.params.changeId, false));
  } catch (err) {
    fail(res, err);
  }
}));

export default router;
