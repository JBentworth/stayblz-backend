import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { stakesSyncOn } from "../lib/features";
import { StakesSyncError, listProposals, listSources, reviewProposal, reviewTrack, runStakesSync, saveSource } from "../lib/stakesSync";

const router = Router();
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function tokenOk(req: Request) {
  const expected = (process.env.STAKES_SYNC_TOKEN ?? "").trim();
  const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  return expected.length > 0 && header === `Bearer ${expected}`;
}

router.use((req, res, next) => {
  if (req.method === "POST" && req.path === "/run" && tokenOk(req)) return next();
  requireAuth(req, res, next);
});
router.use((_req, res, next) => (stakesSyncOn() ? next() : hidden(res)));

function adminOrToken(req: Request, res: Response, next: () => void) {
  if (tokenOk(req)) return next();
  requireRole("admin")(req, res, next);
}

function fail(res: Response, err: unknown) {
  if (err instanceof StakesSyncError) return res.status(err.status).json({ error: err.message, code: err.code });
  console.error("[stakes-sync] error");
  return res.status(503).json({ error: "Stakes sync is unavailable.", code: "unavailable" });
}

const reviewer = (req: Request) => (req as AuthenticatedRequest).user?.id || "job";

router.post("/run", (req, res, next) => adminOrToken(req, res, next), asyncRoute(async (req, res) => {
  try {
    const onlyId = typeof req.body?.sourceId === "string" ? req.body.sourceId : undefined;
    res.json(await runStakesSync(undefined, onlyId));
  } catch (err) {
    fail(res, err);
  }
}));

router.use(requireAuth, requireRole("admin"));

router.get("/sources", asyncRoute(async (_req, res) => {
  try {
    res.json({ sources: await listSources() });
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/sources", asyncRoute(async (req, res) => {
  try {
    const body = req.body ?? {};
    res.status(201).json({ source: await saveSource({ trackSlug: String(body.trackSlug ?? ""), url: String(body.url ?? ""), sourceType: String(body.sourceType ?? ""), title: String(body.title ?? ""), active: body.active !== false }) });
  } catch (err) {
    fail(res, err);
  }
}));

router.patch("/sources/:id", asyncRoute(async (req, res) => {
  try {
    const body = req.body ?? {};
    res.json({
      source: await saveSource({
        id: req.params.id,
        trackSlug: String(body.trackSlug ?? ""),
        url: String(body.url ?? ""),
        sourceType: String(body.sourceType ?? ""),
        title: String(body.title ?? ""),
        active: body.active !== false,
      }),
    });
  } catch (err) {
    fail(res, err);
  }
}));

router.get("/proposals", asyncRoute(async (req, res) => {
  try {
    const status = req.query.status === "approved" || req.query.status === "rejected" ? req.query.status : "pending";
    res.json({ proposals: await listProposals(status) });
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/proposals/approve", asyncRoute(async (req, res) => {
  try {
    const trackSlug = String(req.body?.trackSlug ?? "");
    if (!trackSlug) return res.status(400).json({ error: "Name the track to approve.", code: "bad_track" });
    res.json(await reviewTrack(trackSlug, reviewer(req)));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/proposals/:id/approve", asyncRoute(async (req, res) => {
  try {
    res.json(await reviewProposal(req.params.id, "approved", reviewer(req)));
  } catch (err) {
    fail(res, err);
  }
}));

router.post("/proposals/:id/reject", asyncRoute(async (req, res) => {
  try {
    res.json(await reviewProposal(req.params.id, "rejected", reviewer(req)));
  } catch (err) {
    fail(res, err);
  }
}));

export default router;
