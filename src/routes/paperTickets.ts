/**
 * Paper-ticket coaching. Hidden unless FEATURE_PAPER_TICKET_COACH is exactly on.
 * Simulated tickets only. Missing migration -> 503 schema_pending.
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { paperTicketCoachOn } from "../lib/features";
import {
  PaperTicketError,
  ACK_TEXT,
  DISCLAIMER,
  analyzeRace,
  benchmarksFor,
  coachRace,
  createTicket,
  gradeOpenTickets,
  listTickets,
  loadRaceSnapshot,
  requireAck,
  saveAck,
  schemaPendingBody,
  statsFor,
  statusFor,
} from "../lib/paperTicketCoach";
import { ACK_VERSION } from "../lib/paperTicketMath";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function fail(res: Response, error: unknown) {
  if (error instanceof PaperTicketError) {
    const own: PaperTicketError = error;
    res.status(own.status).json({ error: own.message, code: own.code });
    return;
  }
  res.status(503).json({ error: "Paper-ticket coaching is busy. Try again in a moment.", code: "paper_tickets_unavailable" });
}

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => (paperTicketCoachOn() ? next() : hidden(res)));

const analyzeLimit = authLimit("paper-ticket-analyze", 20, 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const coachLimit = authLimit("paper-ticket-coach", 8, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const writeLimit = authLimit("paper-ticket-write", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);

router.get("/status", asyncRoute(async (req, res) => {
  try {
    res.json(await statusFor(me(req).id));
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/ack", asyncRoute(async (_req, res) => {
  res.json({ ackVersion: ACK_VERSION, ackText: ACK_TEXT, disclaimer: DISCLAIMER });
}));

router.post("/ack", writeLimit, asyncRoute(async (req, res) => {
  try {
    res.json(await saveAck(me(req).id, (req.body ?? {}).ackVersion ?? (req.body ?? {}).version));
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/race", analyzeLimit, asyncRoute(async (req, res) => {
  try {
    await requireAck(me(req).id);
    res.json(await loadRaceSnapshot(req.query as Record<string, unknown>, null));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/analyze", analyzeLimit, asyncRoute(async (req, res) => {
  try {
    res.json(await analyzeRace(me(req).id, (req.body ?? {}) as Record<string, unknown>));
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/coach", coachLimit, asyncRoute(async (req, res) => {
  try {
    res.json(await coachRace(me(req).id, (req.body ?? {}) as Record<string, unknown>));
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/", asyncRoute(async (req, res) => {
  try {
    await requireAck(me(req).id);
    res.json({ tickets: await listTickets(me(req).id), paperOnly: true, disclaimer: DISCLAIMER });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/", writeLimit, asyncRoute(async (req, res) => {
  try {
    res.status(201).json({ ticket: await createTicket(me(req).id, (req.body ?? {}) as Record<string, unknown>) });
  } catch (error) {
    fail(res, error);
  }
}));

router.post("/grade", writeLimit, asyncRoute(async (req, res) => {
  try {
    await requireAck(me(req).id);
    res.json({ graded: await gradeOpenTickets(40) });
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/stats", asyncRoute(async (req, res) => {
  try {
    await requireAck(me(req).id);
    res.json(await statsFor(me(req).id));
  } catch (error) {
    fail(res, error);
  }
}));

router.get("/benchmarks", asyncRoute(async (req, res) => {
  try {
    await requireAck(me(req).id);
    const user = me(req);
    const admin = user.role === "admin" || user.role === "superadmin" || user.platformRole === "admin" || user.platformRole === "superadmin";
    res.json(await benchmarksFor(user.id, admin));
  } catch (error) {
    fail(res, error);
  }
}));

export default router;
export { schemaPendingBody };
