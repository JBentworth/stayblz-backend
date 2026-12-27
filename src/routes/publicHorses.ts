/**
 * Public horse share cards. No sign-in for the preview.
 * Stable horses that every member can see, published racing horses, and Virtual Stable
 * race-data horses (uuid, racing horse id, `ff_` base64url JSON, or `gallops|name`).
 *   GET  /api/public/horses/:id/share
 *   GET  /api/public/horses/:id/card     HTML unfurl (og + twitter)
 *   GET  /api/public/horses/:id/photo    cover photo, public horses only
 *   POST /api/public/horses/:id/share    { network } counts one share
 *   GET  /api/public/racing-horses/share?code=&name=
 *   GET  /h/:id                          same HTML card. Share links use https://stayblz-app.com/h/<id>
 */
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { optionalAuth, requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid, readOptionalStableId } from "../middleware/stable";
import { communityStorage, IMAGE_TYPES } from "../lib/communityStorage";
import { withoutMetadata } from "../lib/photoMetadata";
import { brandPng } from "../lib/brandMark";
import { schemaMissing, warnOnce } from "../lib/schemaGap";
import { supabase } from "../lib/supabase";
import {
  horseCardHtml,
  horseShareUrl,
  publicHorse,
  publicHorseName,
  publicHorseRaceRef,
  publicRaceByName,
  SHARE_NETWORKS,
  type HorseCard,
} from "../lib/horseShare";
import { loadClaimValueProfile } from "../lib/claimValueProfile";
import { loadStudFeeForSire } from "../lib/claimPickEnrich";
import { applyStayblzScore, stayblzFromHistory, stayblzScoreFromPublicFacts } from "../lib/publicHorseStayblzScore";
import { fillRaceDataHeader } from "../lib/publicHorseCard";
import { loadPublicHorseHistory, type PublicHorseHistory } from "../lib/publicHorseHistory";
import { publicHorseTokenFacts, type PublicHorseTokenFacts } from "../lib/horseShare";
import { inferPublicBreed, namedBreed } from "../lib/publicHorseBreed";
import { directoryBreedForParent, pedigreeLinksFor, peekStallionNameIndex } from "../lib/stallionNameIndex";
import { horsePageHistory1223On } from "../lib/features";
import { loadPublicRaceChart } from "../lib/horsePageChart";
import { BillingError, sendBillingError } from "../lib/billing/errors";
import { horseWebReturnTo } from "../lib/horseWebBilling";
import { backfillCareerWithGemini } from "../lib/geminiCareerHistory";
import { horseKey } from "../lib/formFavIndex";

const router = Router();
const readLimit = authLimit("public-horse", 300, 60_000);
const photoLimit = authLimit("public-horse-photo", 600, 60_000);
const shareAuthLimit = rateLimit({
  windowMs: 60_000,
  limit: 300,
  standardHeaders: false,
  legacyHeaders: false,
  validate: { trustProxy: false, xForwardedForHeader: false },
  handler: (_req, res) => {
    res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
  },
});
const missing = (res: Response) => res.status(404).json({ error: "That horse isn't available." });

function refOf(req: Request) {
  const ref = req.query.ref;
  return typeof ref === "string" ? ref : null;
}

function sourceOf(req: Request) {
  const source = req.query.utm_source;
  return typeof source === "string" ? source : null;
}

function viewerOf(req: Request) {
  return (req as AuthenticatedRequest).user?.id ?? null;
}

const SHARE_CLAIM_MS = 800;

/**
 * Guest share answers, kept in this process for a short time. pm2 runs one fork, so one copy is enough.
 * A remembered answer is at most SHARE_MEMORY_MS old, well inside the 60s browser cache.
 */
const SHARE_MEMORY_MS = 30_000;
const SHARE_MEMORY_MAX = 500;
const guestShares = new Map<string, { at: number; body: Record<string, unknown> }>();

function shareMemoryOn() {
  return process.env.NODE_ENV !== "test" || process.env.SHARE_MEMORY_CACHE === "on";
}

function recallGuestShare(key: string): Record<string, unknown> | null {
  if (!shareMemoryOn()) return null;
  const hit = guestShares.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > SHARE_MEMORY_MS) {
    guestShares.delete(key);
    return null;
  }
  return structuredClone(hit.body);
}

function keepGuestShare(key: string, body: Record<string, unknown>) {
  if (!shareMemoryOn()) return;
  guestShares.delete(key);
  guestShares.set(key, { at: Date.now(), body: structuredClone(body) });
  while (guestShares.size > SHARE_MEMORY_MAX) {
    const oldest = guestShares.keys().next().value;
    if (oldest === undefined) break;
    guestShares.delete(oldest);
  }
}

function withBudget<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Fill pedigree and breed the stored rows left empty from the ff_ link token,
 * then attach stored-first pedigree links. Reads only the in-memory stallion
 * directory, so it adds no database round trip to /share.
 */
function applyTokenAndPedigreeLinks(body: Record<string, unknown>, token: PublicHorseTokenFacts | null, history: PublicHorseHistory | null) {
  if (token) {
    for (const key of ["sire", "dam", "damSire"] as const) {
      if (!str(body[key]) && token[key]) body[key] = token[key];
    }
  }
  const code = body.formfavCode === "harness" || body.code === "harness" ? "harness" : "gallops";
  if (code === "gallops") {
    const directory = peekStallionNameIndex();
    const current = str(body.breed);
    const tokenBreed = namedBreed(token?.breed);
    if (tokenBreed === "Quarter Horse" && namedBreed(current) !== "Quarter Horse") {
      body.breed = "Quarter Horse";
    } else if (!current || namedBreed(current) === "Thoroughbred") {
      const inferred = inferPublicBreed({
        code,
        tokenBreed: token?.breed ?? null,
        raceTexts: (history?.races ?? []).flatMap((race) => [race.race, race.raceClass, race.raceType]),
        distances: (history?.races ?? []).map((race) => race.distance),
        sireStallionBreed: directoryBreedForParent(str(body.sire), directory),
        damSireStallionBreed: directoryBreedForParent(str(body.damSire), directory),
      });
      if (inferred) body.breed = inferred;
    }
  }
  body.pedigreeLinks = pedigreeLinksFor({
    code,
    breed: str(body.breed),
    sire: str(body.sire),
    dam: str(body.dam),
    damSire: str(body.damSire),
  });
}

function applyHistoryToShare(body: Record<string, unknown>, history: PublicHorseHistory | null) {
  if (!horsePageHistory1223On() || !history) return;
  if (history.sex) body.sex = history.sex;
  if (history.careerStats) body.careerStats = history.careerStats;
  body.breed = history.breed || body.breed;
  body.age = history.age ?? body.age;
  body.foalYear = history.foalYear ?? body.foalYear;
  body.color = history.color || body.color;
  body.sire = history.sire || body.sire;
  body.dam = history.dam || body.dam;
  body.damSire = history.damSire || body.damSire;
  body.trainer = history.trainer || body.trainer;
  body.about = history.about ?? body.about ?? null;
  body.shows = history.careerStats?.shows ?? body.shows ?? null;
  body.winRate = history.winRate ?? body.winRate ?? null;
  body.inTheMoneyPct = history.inTheMoneyPct ?? body.inTheMoneyPct ?? null;
}

export function cardJson(card: HorseCard, ref: string | null) {
  return {
    id: card.id,
    source: card.source,
    name: card.name,
    photoUrl: card.photoUrl,
    breed: card.breed,
    sex: card.sex,
    age: card.age,
    foalYear: card.foalYear,
    color: card.color,
    status: card.status,
    sire: card.sire,
    dam: card.dam,
    damSire: card.damSire,
    trainer: card.trainer,
    starts: card.starts,
    wins: card.wins,
    places: card.top3,
    earnings: card.earnings,
    earningsCents: card.earnings == null ? null : card.earnings * 100,
    shows: card.shows ?? null,
    winRate: card.winRate ?? null,
    inTheMoneyPct: card.inTheMoneyPct ?? null,
    about: card.about ?? null,
    top3: card.top3,
    recentRaces: card.recentRaces,
    logCount: card.statsWindow === "career" ? card.starts : card.recentRaces,
    statsWindow: card.statsWindow,
    formfavKey: card.formfavKey,
    formfavCode: card.formfavCode,
    code: card.formfavCode,
    profilePath: card.profilePath,
    sharedBy: card.sharedBy,
    shareUrl: horseShareUrl(card.id, ref, null),
    photo: null as { url: string; credit: string | null; sourceUrl: string | null; verifiedMatch: true } | null,
  };
}

export async function sendHorseCard(req: Request, res: Response) {
  const loaded = await publicHorse(req.params.id, refOf(req), viewerOf(req));
  if (!loaded) return missing(res);
  const card = loaded.source === "race_data" ? (await fillRaceDataHeader(loaded)).card : loaded;
  const page = horseShareUrl(card.id, refOf(req), sourceOf(req));
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", viewerOf(req) ? "private, max-age=60" : "public, max-age=60, stale-while-revalidate=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(horseCardHtml(card, page));
}

router.get(
  "/:id/share",
  readLimit,
  shareAuthLimit,
  optionalAuth,
  asyncRoute(async (req, res) => {
    // A guest share with no referrer is the same answer for everyone. Remember it briefly so a
    // repeat open does not repeat the card, history, claim, and photo reads. Signed-in viewers
    // can get a community profile path, so their reads are never served from this cache.
    const guestKey =
      !viewerOf(req) && !refOf(req) ? `guest:${req.params.id.trim().toLowerCase()}` : null;
    const remembered = guestKey ? recallGuestShare(guestKey) : null;
    if (remembered) {
      res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      res.json(remembered);
      return;
    }
    const raceRef = publicHorseRaceRef(req.params.id);
    const historyWait =
      raceRef && horsePageHistory1223On()
        ? loadPublicHorseHistory(raceRef.code, raceRef.name).catch(() => null)
        : Promise.resolve(null);
    // The claim value read only needs the horse name, which a race-data id already carries.
    // Start it beside the card read instead of after it.
    const earlyName = raceRef?.name ?? publicHorseName(req.params.id);
    const earlyValue = earlyName
      ? loadClaimValueProfile({ horseId: req.params.id, horseName: earlyName }).catch(() => null)
      : null;
    const earlyValueAt = Date.now();
    const loaded = await publicHorse(req.params.id, refOf(req), viewerOf(req));
    if (!loaded) return missing(res);
    const raceData = loaded.source === "race_data" && loaded.formfavCode && loaded.name;
    const sameName = !!earlyName && !!loaded.name && earlyName.trim().toLowerCase() === loaded.name.trim().toLowerCase();
    const [history, value] = await Promise.all([
      raceData && horsePageHistory1223On()
        ? raceRef && raceRef.code === loaded.formfavCode && raceRef.name.toLowerCase() === loaded.name.toLowerCase()
          ? historyWait
          : loadPublicHorseHistory(loaded.formfavCode!, loaded.name).catch(() => null)
        : Promise.resolve(null),
      earlyValue && (sameName || !loaded.name)
        ? withBudget(earlyValue, SHARE_CLAIM_MS - (Date.now() - earlyValueAt))
        : withBudget(loadClaimValueProfile({ horseId: req.params.id, horseName: loaded.name }).catch(() => null), SHARE_CLAIM_MS),
    ]);
    const filled = loaded.source === "race_data" ? await fillRaceDataHeader(loaded, history) : { card: loaded, photo: null };
    const card = filled.card;
    res.set("Cache-Control", viewerOf(req) ? "private, max-age=60" : "public, max-age=60, stale-while-revalidate=300");
    const body = cardJson(card, refOf(req)) as Record<string, unknown>;
    body.photo = filled.photo;
    applyHistoryToShare(body, history);
    applyTokenAndPedigreeLinks(body, publicHorseTokenFacts(req.params.id), history);
    if (value?.stored) body.claimValue = value;
    const fromHistory = stayblzFromHistory(history);
    if (fromHistory) applyStayblzScore(body, fromHistory);
    else {
      const studFee = await loadStudFeeForSire(typeof body.sire === "string" ? body.sire : card.sire, card.formfavCode === "harness").catch(() => null);
      applyStayblzScore(body, stayblzScoreFromPublicFacts({
        horseName: card.name,
        sex: typeof body.sex === "string" ? body.sex : card.sex,
        age: typeof body.age === "number" ? body.age : card.age,
        history,
        claim: value,
        studFee,
        starts: card.starts,
        wins: card.wins,
        places: card.top3 != null && card.wins != null ? Math.max(0, card.top3 - card.wins) : card.top3,
        shows: typeof body.shows === "number" ? body.shows : card.shows ?? 0,
        earningsUsd: card.earnings,
      }));
    }
    if (guestKey && !(history?.historyRefreshing || history?.profileRefreshing || history?.profile?.refreshing)) {
      keepGuestShare(guestKey, body);
    }
    res.json(body);
  }),
);

router.get("/:id/card", readLimit, shareAuthLimit, optionalAuth, asyncRoute(sendHorseCard));

router.get(
  "/:id/claim-value",
  readLimit,
  asyncRoute(async (req, res) => {
    const value = await loadClaimValueProfile({ horseId: req.params.id });
    if (!value) return missing(res);
    const studFee = await loadStudFeeForSire(value.sire).catch(() => null);
    applyStayblzScore(value as unknown as Record<string, unknown>, stayblzScoreFromPublicFacts({
      horseName: value.horseName ?? "",
      sex: value.sex,
      age: value.age,
      claim: value,
      studFee,
    }));
    res.set("Cache-Control", "public, max-age=60");
    res.json(value);
  }),
);

router.get(
  "/:id/photo",
  photoLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return missing(res);
    const card = await publicHorse(req.params.id, null);
    if (!card?.photoUrl || card.source !== "stable") return missing(res);
    const { data: horse } = await supabase.from("owner_horses").select("cover_image_id").eq("id", req.params.id).maybeSingle();
    if (!horse?.cover_image_id) return missing(res);
    const { data: image } = await supabase
      .from("owner_horse_images")
      .select("path,content_type,kind")
      .eq("id", horse.cover_image_id)
      .eq("horse_id", req.params.id)
      .maybeSingle();
    const type = image?.content_type ?? "";
    const check = IMAGE_TYPES[type];
    if (!image?.path || image.kind === "video" || !check) return missing(res);
    let file: Buffer;
    try {
      file = await communityStorage.download(image.path);
    } catch {
      return missing(res);
    }
    if (!check(file)) return missing(res);
    const picture = type === "image/gif" ? file : withoutMetadata(file, type);
    if (!picture) return missing(res);
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Content-Length", String(picture.length));
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.end(picture);
  }),
);

router.post(
  "/:id/share",
  rateLimit({
    windowMs: 10 * 60_000,
    limit: 30,
    standardHeaders: false,
    legacyHeaders: false,
    validate: { trustProxy: false, xForwardedForHeader: false },
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many attempts. Please try again later.", code: "auth_rate_limited" });
    },
  }),
  optionalAuth,
  asyncRoute(async (req, res) => {
    const network = typeof req.body?.network === "string" ? req.body.network.trim().toLowerCase() : "";
    if (!(SHARE_NETWORKS as readonly string[]).includes(network))
      return res.status(400).json({ error: "Choose where you're sharing this." });
    const card = await publicHorse(req.params.id, null);
    if (!card) return missing(res);
    const sharer = (req as AuthenticatedRequest).user?.id;
    const row: { horse_key: string; network: string; sharer_id?: string } = { horse_key: card.horseKey, network };
    if (isUuid(sharer)) row.sharer_id = sharer;
    const saved = await supabase.from("horse_shares").insert(row).select("id");
    if (saved.error) {
      if (schemaMissing(saved.error)) {
        warnOnce("horse-shares", "[horse-share] share count skipped (migration not applied)");
        return res.json({ ok: true, shares: 0, saved: false });
      }
      return res.status(503).json({ error: "That share couldn't be counted. Try again." });
    }
    const total = await supabase.from("horse_shares").select("id", { count: "exact", head: true }).eq("horse_key", card.horseKey);
    const shares = typeof total.count === "number" ? total.count : (total.data?.length ?? 1);
    res.json({ ok: true, shares, saved: true });
  }),
);

export const horsePage = [readLimit, shareAuthLimit, optionalAuth, asyncRoute(sendHorseCard)] as const;

/** GET /api/public/racing-horses/share?code=&name= — a race-data horse when the id is not a uuid. */
export const racingHorseShare = [
  readLimit,
  shareAuthLimit,
  optionalAuth,
  asyncRoute(async (req: Request, res: Response) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const name = typeof req.query.name === "string" ? req.query.name : "";
    const historyWait =
      horsePageHistory1223On() && code.trim() && name.trim()
        ? loadPublicHorseHistory(code, name).catch(() => null)
        : Promise.resolve(null);
    const loaded = await publicRaceByName(code, name, refOf(req), viewerOf(req));
    if (!loaded) return missing(res);
    const history = loaded.formfavCode && loaded.name ? await historyWait : null;
    const filled = await fillRaceDataHeader(loaded, history);
    res.set("Cache-Control", viewerOf(req) ? "private, max-age=60" : "public, max-age=60, stale-while-revalidate=300");
    const body = cardJson(filled.card, refOf(req)) as Record<string, unknown>;
    body.photo = filled.photo;
    applyHistoryToShare(body, history);
    applyTokenAndPedigreeLinks(body, null, history);
    const fromHistory = stayblzFromHistory(history);
    if (fromHistory) applyStayblzScore(body, fromHistory);
    else {
      const studFee = await loadStudFeeForSire(typeof body.sire === "string" ? body.sire : filled.card.sire, filled.card.formfavCode === "harness").catch(() => null);
      applyStayblzScore(body, stayblzScoreFromPublicFacts({
        horseName: filled.card.name,
        sex: typeof body.sex === "string" ? body.sex : filled.card.sex,
        age: typeof body.age === "number" ? body.age : filled.card.age,
        history,
        studFee,
        starts: filled.card.starts,
        wins: filled.card.wins,
        places: filled.card.top3 != null && filled.card.wins != null ? Math.max(0, filled.card.top3 - filled.card.wins) : filled.card.top3,
        shows: typeof body.shows === "number" ? body.shows : filled.card.shows ?? 0,
        earningsUsd: filled.card.earnings,
      }));
    }
    res.json(body);
  }),
] as const;

/** GET /api/public/racing-horses/history?code=&name= — stored races, clips, and career stats. No sign-in. */
export const racingHorseHistory = [
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const name = typeof req.query.name === "string" ? req.query.name : "";
    if (!code.trim() || !name.trim()) return res.status(400).json({ error: "Choose a race code and a horse name." });
    const history = await loadPublicHorseHistory(code, name);
    if (!history) return res.status(400).json({ error: "Choose gallops or harness and a horse name." });
    res.set(
      "Cache-Control",
      history.historyRefreshing || history.profileRefreshing
        ? "public, max-age=5, stale-while-revalidate=30"
        : "public, max-age=60, stale-while-revalidate=300",
    );
    res.json(history);
  }),
] as const;

/** GET /api/public/racing-horses/history/chart?code=&name=&date=&track=&race= — in-app chart. Flag off is 404. */
export const racingHorseHistoryChart = [
  readLimit,
  asyncRoute(async (req: Request, res: Response) => {
    if (!horsePageHistory1223On()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const name = typeof req.query.name === "string" ? req.query.name : "";
    const date = typeof req.query.date === "string" ? req.query.date : "";
    const track = typeof req.query.track === "string" ? req.query.track.slice(0, 120) : "";
    const raceRaw = typeof req.query.race === "string" ? Number(req.query.race) : NaN;
    const raceNumber = Number.isInteger(raceRaw) ? raceRaw : null;
    if (!code.trim() || !name.trim() || !date.trim()) return res.status(400).json({ error: "Choose a race code, a horse name, and a race date." });
    if (name.trim().length > 100 || date.trim().length > 10) return res.status(400).json({ error: "Choose a race code, a horse name, and a race date." });
    const history = await loadPublicHorseHistory(code, name);
    if (!history) return res.status(400).json({ error: "Choose gallops or harness and a horse name." });
    const race =
      history.races.find((row) => row.date === date.slice(0, 10) && (raceNumber == null || row.raceNumber === raceNumber) && (!track || (row.track ?? "").toLowerCase() === track.toLowerCase())) ??
      history.races.find((row) => row.date === date.slice(0, 10) && (raceNumber == null || row.raceNumber === raceNumber)) ??
      null;
    const chart = await loadPublicRaceChart({
      code: history.code,
      name: history.name,
      date,
      track: track || race?.track || null,
      raceNumber: raceNumber ?? race?.raceNumber ?? null,
      race,
    });
    if (!chart) return res.status(404).json({ error: "Chart unavailable.", code: "chart_unavailable" });
    res.set("Cache-Control", "public, max-age=60");
    res.json(chart);
  }),
] as const;

const backfillLimit = authLimit("career-history-backfill", 5, 60_000, (req) => (req as AuthenticatedRequest).user?.id ?? null);

function returnPath(value: unknown) {
  if (typeof value !== "string") return horseWebReturnTo("/");
  const path = value.trim();
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) return horseWebReturnTo("/");
  return horseWebReturnTo(path.slice(0, 200));
}

/** POST /api/public/racing-horses/history/backfill — signed-in Gemini career lookup. Page views never call this. */
export const racingHorseHistoryBackfill = [
  requireAuth,
  backfillLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = typeof body.code === "string" ? body.code : typeof req.query.code === "string" ? req.query.code : "";
    const nameRaw = typeof body.name === "string" ? body.name : typeof req.query.name === "string" ? req.query.name : "";
    const name = nameRaw.trim().replace(/\s+/g, " ");
    if (!code.trim() || !name) return res.status(400).json({ error: "Choose a race code and a horse name." });
    const history = await loadPublicHorseHistory(code, name);
    if (!history) return res.status(400).json({ error: "Choose gallops or harness and a horse name." });
    const viewer = (req as AuthenticatedRequest).user;
    const key = horseKey(history.name, history.code);
    try {
      const filled = await backfillCareerWithGemini({
        horseKey: key,
        horseName: history.name,
        hints: {
          name: history.name,
          trainer: history.races.find((row) => row.trainer)?.trainer ?? null,
          sire: typeof body.sire === "string" ? body.sire : null,
          dam: typeof body.dam === "string" ? body.dam : null,
          recentStarts: history.races
            .filter((row) => row.status === "finished")
            .slice(0, 6)
            .map((row) => ({ date: row.date, track: row.track, raceNumber: row.raceNumber })),
        },
        breed: history.races.find((row) => row.breed)?.breed ?? null,
        newestKnownDate: history.races.find((row) => row.status === "finished")?.date ?? null,
        actor: viewer,
        stableId: readOptionalStableId(req),
        returnTo: returnPath(body.returnTo),
      });
      const next = await loadPublicHorseHistory(code, name);
      res.json({
        ...(next ?? history),
        webBackfillBilling: filled.billing,
        webBackfillSkipped: filled.skippedReason,
      });
    } catch (error) {
      if (error instanceof BillingError) return sendBillingError(res, error);
      throw error;
    }
  }),
] as const;

export function sendBrand(_req: Request, res: Response) {
  const png = brandPng();
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Content-Length", String(png.length));
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.end(png);
}

export default router;
