/**
 * Horse past races and searchable results, with official YouTube references.
 * Public reads, same as /api/public/racing-horses/history.
 *   GET /api/public/racing-horses/past-races?code=&name=&id=&limit=&offset=
 *   GET /api/public/racing-horses/race?track=&date=&race=&code=
 *   GET /api/public/racing-horses/races/:raceId
 *   GET /api/search/past-races?q=&horse=&track=&date=&race=&limit=&offset=
 *   GET /api/search/race-videos?track=&date=&q=&limit=&offset=
 *   POST /api/admin/race-videos/index   staff backfill / daily run
 */
import { Router, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { requireAuth, requireRole } from "../middleware/auth";
import { horsePastRaces, searchPastRaces } from "../lib/raceVideoQuery";
import { searchRaceVideoLibrary } from "../lib/raceVideoLibrary";
import { loadRaceView } from "../lib/raceView";
import { raceVideoIndexBusy, runRaceVideoIndex } from "../lib/raceVideoIndex";
import { raceVideoChannels } from "../lib/raceVideoChannels";

const readLimit = authLimit("race-past-races", 120, 60_000);
const searchLimit = authLimit("race-past-search", 60, 60_000);

function pageNum(raw: unknown, fallback: number) {
  const n = typeof raw === "string" ? Number(raw) : NaN;
  return Number.isInteger(n) ? n : fallback;
}

export const racingHorseRaceView = [
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const raceRaw = typeof req.query.race === "string" ? Number(req.query.race) : NaN;
    const raceId = typeof req.params.raceId === "string" ? req.params.raceId : typeof req.query.id === "string" ? req.query.id : undefined;
    const body = await loadRaceView({
      raceId,
      track: typeof req.query.track === "string" ? req.query.track : undefined,
      date: typeof req.query.date === "string" ? req.query.date : undefined,
      race: Number.isInteger(raceRaw) ? raceRaw : undefined,
      code: typeof req.query.code === "string" ? req.query.code : undefined,
    });
    if (!body) {
      const asked = !!(raceId || (req.query.track && req.query.date && req.query.race));
      return res.status(asked ? 404 : 400).json({ error: asked ? "That race isn't on file." : "Choose a race id, or a track, date, and race number." });
    }
    res.set("Cache-Control", "no-store");
    res.json(body);
  }),
] as const;

export const racingHorsePastRaces = [
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const body = await horsePastRaces({
      id: typeof req.query.id === "string" ? req.query.id : undefined,
      code: typeof req.query.code === "string" ? req.query.code : undefined,
      name: typeof req.query.name === "string" ? req.query.name : undefined,
      limit: pageNum(req.query.limit, 20),
      offset: pageNum(req.query.offset, 0),
    });
    if (!body) return res.status(400).json({ error: "Choose a horse id, or gallops/harness and a horse name." });
    res.set("Cache-Control", "no-store");
    res.json(body);
  }),
] as const;

const router = Router();

router.get(
  "/past-races",
  searchLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const raceRaw = typeof req.query.race === "string" ? Number(req.query.race) : NaN;
    const body = await searchPastRaces({
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      horse: typeof req.query.horse === "string" ? req.query.horse : undefined,
      track: typeof req.query.track === "string" ? req.query.track : undefined,
      date: typeof req.query.date === "string" ? req.query.date : undefined,
      race: Number.isInteger(raceRaw) ? raceRaw : undefined,
      limit: pageNum(req.query.limit, 20),
      offset: pageNum(req.query.offset, 0),
    });
    if ("error" in body) return res.status(400).json({ error: body.error });
    res.set("Cache-Control", "no-store");
    res.json(body);
  }),
);

router.get(
  "/race-videos",
  searchLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const body = await searchRaceVideoLibrary({
      track: typeof req.query.track === "string" ? req.query.track : undefined,
      date: typeof req.query.date === "string" ? req.query.date : undefined,
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      limit: pageNum(req.query.limit, 20),
      offset: pageNum(req.query.offset, 0),
    });
    if ("error" in body) return res.status(400).json({ error: body.error });
    res.set("Cache-Control", "no-store");
    res.json(body);
  }),
);

export const raceVideoSearch = router;

export const raceVideoAdmin = Router();
raceVideoAdmin.post(
  "/index",
  requireAuth,
  requireRole("admin"),
  asyncRoute(async (_req: Request, res: Response) => {
    if (raceVideoIndexBusy()) return res.status(409).json({ error: "A race-video index run is already going." });
    const result = await runRaceVideoIndex();
    res.json({ ...result, channels: raceVideoChannels().map((channel) => ({ id: channel.id, name: channel.name, track: channel.track })) });
  }),
);
