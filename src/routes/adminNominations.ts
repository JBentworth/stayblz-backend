import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { nominationsBulkVerifyOn, nominationsOn } from "../lib/features";
import { NominationError, forgetNominationCaches, loadCatalog } from "../lib/nominations";
import { supabase } from "../lib/supabase";
import * as admin from "../lib/nominationAdmin";
import * as bulk from "../lib/nominationBulk";
import * as docs from "../lib/nominationDocuments";
import { isSeedId } from "../lib/nominationStakesSeed";

const isSeedDeadline = (row: Record<string, unknown>) => row.seed === true || isSeedId("deadline", row.id);

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

router.use(requireAuth);
router.use((_req, res, next) => (nominationsOn() ? next() : hidden(res)));
router.use(requireRole("admin"));
// Any admin write can change what members see. Forget the cached race lists once the request ends, even when it
// failed part way (a write may have landed before the error).
router.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") res.once("close", forgetNominationCaches);
  next();
});

const me = (req: Request) => (req as AuthenticatedRequest).user.id;
const bulkHidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

router.get("/drafts", asyncRoute(async (req, res) => {
  if (!nominationsBulkVerifyOn()) return bulkHidden(res);
  try {
    res.json(await bulk.draftCounts(me(req)));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/verify-bulk", asyncRoute(async (req, res) => {
  if (!nominationsBulkVerifyOn()) return bulkHidden(res);
  try {
    res.json(await bulk.verifyBulk(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/unverify-bulk", asyncRoute(async (req, res) => {
  if (!nominationsBulkVerifyOn()) return bulkHidden(res);
  try {
    res.json(await bulk.unverifyBulk(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/verify-batches", asyncRoute(async (_req, res) => {
  if (!nominationsBulkVerifyOn()) return bulkHidden(res);
  try {
    res.json(await bulk.listBatches());
  } catch (err) {
    fail(res, err);
  }
}));

function fail(res: Response, err: unknown) {
  if (err instanceof NominationError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[nominations] database error");
  return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
}

router.get("/races", asyncRoute(async (req, res) => {
  try {
    const catalog = await loadCatalog(true);
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
    const races = catalog.races
      .filter((race) => (!status || race.status === status) && (!q || String(race.name).toLowerCase().includes(q)))
      // Room for every database race (at most 500) and every lead in the seed file, which only staff see.
      .slice(0, 1000)
      .map((race) => ({
        id: race.id,
        name: race.name,
        year: race.year,
        grade: race.grade ?? "",
        trackId: race.track_id ?? "",
        eligibilityBreed: race.eligibility_breed ?? "",
        status: race.status,
        formUrl: race.form_url ?? "",
        sourceUrl: race.source_url ?? "",
        sourceLabel: race.source_label ?? "",
        lastVerifiedOn: race.last_verified_on ?? null,
        // Read-only: a race from the stakes seed file, not a database row. It can't be published or edited here.
        seedOnly: race.seed === true,
        // Columns of a database race shown from the seed file because the row leaves them empty. Not stored.
        seedFilled: Array.isArray(race.seed_filled) ? race.seed_filled : [],
      }));
    res.json({ races });
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await admin.createRace(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.adminRace(req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/races/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.updateRace(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races/:id/publish", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.publishRace(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races/:id/unpublish", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.unpublishRace(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/races/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.deleteRace(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/deadlines", asyncRoute(async (req, res) => {
  try {
    const catalog = await loadCatalog(true);
    const raceId = typeof req.query.raceId === "string" ? req.query.raceId : "";
    const deadlines = catalog.deadlines
      .filter((row) => !raceId || row.race_id === raceId)
      .map((row) => ({
        id: row.id,
        raceId: row.race_id,
        label: row.label,
        kind: row.kind,
        dueOn: row.due_on ?? null,
        amountCents: row.amount_cents ?? null,
        basis: row.deadline_basis,
        status: row.status,
        verification: row.verification,
        formUrl: row.form_url ?? "",
        sourceUrl: row.source_url ?? "",
        sourceLabel: row.source_label ?? "",
        lastVerifiedOn: row.last_verified_on ?? null,
        // Read-only: a deadline from the stakes seed file, not a database row. It can't be verified here. Decided by
        // the deadline itself, because a seed deadline can sit under a database race that has no deadlines of its own.
        seedOnly: isSeedDeadline(row),
        seedFilled: Array.isArray(row.seed_filled) ? row.seed_filled : [],
      }));
    res.json({ deadlines });
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/deadlines", asyncRoute(async (req, res) => {
  try {
    const raceId = typeof req.body?.raceId === "string" ? req.body.raceId : "";
    res.status(201).json(await admin.createDeadline(me(req), raceId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

const raceFile = express.raw({ type: () => true, limit: "21mb" });

router.post("/races/:raceId/documents", raceFile, asyncRoute(async (req, res) => {
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const json = raw.length && raw[0] === 0x7b ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : null;
    res.status(201).json(
      await docs.addRaceDocument(me(req), req.params.raceId, json
        ? {
            title: String(json.title ?? ""),
            kind: String(json.kind ?? ""),
            deadlineId: typeof json.deadlineId === "string" ? json.deadlineId : null,
            fetchFromUrl: typeof json.fetchFromUrl === "string" ? json.fetchFromUrl : undefined,
          }
        : {
            title: String(req.query.title ?? ""),
            kind: String(req.query.kind ?? ""),
            deadlineId: typeof req.query.deadlineId === "string" ? req.query.deadlineId : null,
            body: raw,
          }),
    );
  } catch (err) {
    if (err instanceof SyntaxError) return res.status(400).json({ error: "That file could not be read.", code: "invalid" });
    fail(res, err);
  }
}));

router.delete("/races/:raceId/documents/:documentId", asyncRoute(async (req, res) => {
  try {
    res.json(await docs.deleteRaceDocument(req.params.raceId, req.params.documentId));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/races/:raceId/events", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.listEvents(req.params.raceId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races/:raceId/events", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await admin.createEvent(me(req), req.params.raceId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/races/:raceId/events/:eventId", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.updateEvent(me(req), req.params.raceId, req.params.eventId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/races/:raceId/events/:eventId", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.deleteEvent(me(req), req.params.raceId, req.params.eventId));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races/:raceId/events/:eventId/verify", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.verifyEvent(me(req), req.params.raceId, req.params.eventId, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/races/:id/deadlines", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await admin.createDeadline(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/deadlines/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.updateDeadline(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/deadlines/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.deleteDeadline(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/deadlines/:id/verify", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.verifyDeadline(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/payees", asyncRoute(async (_req, res) => {
  try {
    const { data, error } = await supabase.from("nomination_payees").select("*").limit(200);
    if (error) return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
    res.json({ payees: data ?? [] });
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/payees", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await admin.createPayee(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/payees/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.updatePayee(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/payees/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.deletePayee(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/tracks", asyncRoute(async (_req, res) => {
  try {
    const { data, error } = await supabase.from("nomination_tracks").select("*").limit(200);
    if (error) return res.status(503).json({ error: "Nominations are unavailable.", code: "unavailable" });
    res.json({ tracks: data ?? [] });
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/tracks", asyncRoute(async (req, res) => {
  try {
    res.status(201).json(await admin.createTrack(me(req), req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/tracks/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.updateTrack(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.delete("/tracks/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.deleteTrack(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.post(
  "/import",
  express.text({ type: () => true, limit: "1mb" }),
  asyncRoute(async (req, res) => {
    try {
      const raw = typeof req.body === "string" ? req.body : "";
      let csv = raw;
      let sheetTab = "Calendar Deadlines";
      if (raw.trim().startsWith("{")) {
        const parsed = JSON.parse(raw) as { csv?: string; sheetTab?: string };
        csv = parsed.csv ?? "";
        sheetTab = parsed.sheetTab || sheetTab;
      }
      res.status(201).json(await admin.importCsv(me(req), csv, sheetTab));
    } catch (err) {
      if (err instanceof SyntaxError) return res.status(400).json({ error: "The file could not be read.", code: "invalid" });
      fail(res, err);
    }
  }),
);

router.get("/staging", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.listStaging(typeof req.query.batch === "string" ? req.query.batch : "", typeof req.query.state === "string" ? req.query.state : ""));
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/staging/:id", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.updateStaging(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/staging/:id/verify", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.verifyStaging(me(req), req.params.id, req.body ?? {}));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/staging/:id/promote", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.promoteStaging(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/corrections", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.listCorrections(typeof req.query.status === "string" ? req.query.status : "open"));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/corrections/:id", asyncRoute(async (req, res) => {
  try {
    const status = req.body?.status;
    if (status !== "applied" && status !== "declined") {
      return res.status(400).json({ error: "Status is applied or declined.", code: "invalid" });
    }
    res.json(await admin.decideCorrection(me(req), req.params.id, status === "applied", String(req.body?.reason ?? "")));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/corrections/:id/apply", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.decideCorrection(me(req), req.params.id, true, String(req.body?.reason ?? "")));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/corrections/:id/decline", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.decideCorrection(me(req), req.params.id, false, String(req.body?.reason ?? "")));
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/changes", asyncRoute(async (req, res) => {
  try {
    res.json(await admin.listChanges(typeof req.query.entity === "string" ? req.query.entity : "", typeof req.query.entityId === "string" ? req.query.entityId : ""));
  } catch (err) {
    fail(res, err);
  }
}));

export default router;
