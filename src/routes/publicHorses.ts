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
  publicHorseRaceRef,
  publicRaceByName,
  SHARE_NETWORKS,
  type HorseCard,
} from "../lib/horseShare";
import { claimValueForScore, loadClaimValueProfile } from "../lib/claimValueProfile";
import { loadStudFeeForSire } from "../lib/claimPickEnrich";
import { applyStayblzScore, stayblzFromHistory, stayblzScoreFromPublicFacts } from "../lib/publicHorseStayblzScore";
import { fillRaceDataHeader } from "../lib/publicHorseCard";
import { loadPublicHorseHistory, type PublicHorseHistory } from "../lib/publicHorseHistory";
import { peekCachedClaimPickCard } from "../lib/claimGame";
import { stayblzPublicPayload } from "../lib/claimPickScore";
import { publicHorseTokenFacts, type PublicHorseTokenFacts } from "../lib/horseShare";
import { inferPublicBreed, namedBreed } from "../lib/publicHorseBreed";
import { directoryBreedForParent, pedigreeLinksFor, peekStallionNameIndex } from "../lib/stallionNameIndex";
import { horsePageHistory1223On } from "../lib/features";
import { loadPublicRaceChart } from "../lib/horsePageChart";
import { BillingError, sendBillingError } from "../lib/billing/errors";
import { horseWebReturnTo } from "../lib/horseWebBilling";
import { backfillCareerWithGemini } from "../lib/geminiCareerHistory";
import { horseKey } from "../lib/formFavIndex";
import { freshCacheEnabled, peekFresh, remember } from "../lib/freshCache";
import { emptyPublicHorseHistory } from "../lib/publicHorseHistory";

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
const SHARE_HISTORY_MS = 800;
const SHARE_HEADER_MS = 700;
const SHARE_STUD_MS = 600;
const SHARE_SCORE_MS = 700;
const SHARE_BUDGET_MS = 1_500;
const SHARE_CACHE = { ttlMs: 30_000, staleMs: 5 * 60_000, timeoutMs: 1_500, keepLast: true };

function shareBudgetMs() {
  if (process.env.NODE_ENV === "test") {
    const n = Number(process.env.PUBLIC_HORSE_SHARE_BUDGET_MS);
    if (Number.isFinite(n) && n > 0) return n;
    return 20_000;
  }
  return SHARE_BUDGET_MS;
}

function shareStepMs(prodMs: number) {
  if (process.env.NODE_ENV === "test" && process.env.PUBLIC_HORSE_SHARE_TIGHT_BUDGET !== "on") return 8_000;
  return prodMs;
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

function mark(stages: Record<string, number>, name: string, started: number) {
  stages[name] = Date.now() - started;
}

function setServerTiming(res: Response, stages: Record<string, number>, totalStarted: number) {
  const parts = Object.entries(stages).map(([name, dur]) => `${name};dur=${dur}`);
  parts.push(`total;dur=${Date.now() - totalStarted}`);
  res.set("Server-Timing", parts.join(", "));
}

function shareCacheKey(id: string, ref: string | null, viewer: string | null) {
  return `horse-share:${id}:${ref ?? ""}:${viewer ?? "anon"}`;
}

function incompleteShareBody(
  loaded: HorseCard,
  ref: string | null,
  history: PublicHorseHistory | null,
): Record<string, unknown> {
  const body = cardJson(loaded, ref) as Record<string, unknown>;
  applyHistoryToShare(body, history);
  body.historyRefreshing = true;
  body.profileRefreshing = true;
  body.shareRefreshing = true;
  return body;
}

async function buildSharePayload(
  id: string,
  ref: string | null,
  viewer: string | null,
  stages: Record<string, number>,
  loadedHint?: HorseCard | null,
  historyHint?: Promise<PublicHorseHistory | null>,
): Promise<Record<string, unknown>> {
  const raceRef = publicHorseRaceRef(id);
  const historyWait =
    historyHint ??
    (raceRef && horsePageHistory1223On()
      ? loadPublicHorseHistory(raceRef.code, raceRef.name).catch(() => null)
      : Promise.resolve(null));
  const loaded = loadedHint ?? (await publicHorse(id, ref, viewer));
  if (!loaded) {
    const error = new Error("missing_horse") as Error & { status?: number };
    error.status = 404;
    throw error;
  }
  const raceData = loaded.source === "race_data" && loaded.formfavCode && loaded.name;
  let step = Date.now();
  const historyBudget = withBudget(
    raceData && horsePageHistory1223On()
      ? raceRef && raceRef.code === loaded.formfavCode && raceRef.name.toLowerCase() === loaded.name.toLowerCase()
        ? historyWait
        : loadPublicHorseHistory(loaded.formfavCode!, loaded.name).catch(() => null)
      : Promise.resolve(null),
    shareStepMs(SHARE_HISTORY_MS),
  );
  const claimBudget = withBudget(loadClaimValueProfile({ horseId: id, horseName: loaded.name }).catch(() => null), shareStepMs(SHARE_CLAIM_MS));
  const [history, value] = await Promise.all([historyBudget, claimBudget]);
  mark(stages, "history", step);
  mark(stages, "claim", step);
  const historyRefreshing = !!(raceData && horsePageHistory1223On() && (!history || history.historyRefreshing));
  step = Date.now();
  const filled =
    loaded.source === "race_data"
      ? (await withBudget(fillRaceDataHeader(loaded, history), shareStepMs(SHARE_HEADER_MS))) ?? { card: loaded, photo: history?.photo ?? null }
      : { card: loaded, photo: null };
  mark(stages, "header", step);
  const card = filled.card;
  const body = cardJson(card, ref) as Record<string, unknown>;
  body.photo = filled.photo;
  applyHistoryToShare(body, history);
  applyTokenAndPedigreeLinks(body, publicHorseTokenFacts(id), history);
  if (value?.stored) body.claimValue = value;
  if (history?.historyRefreshing) body.historyRefreshing = true;
  if (history?.profileRefreshing) body.profileRefreshing = true;
  const shareCode = loaded.formfavCode === "harness" || loaded.formfavCode === "gallops" ? loaded.formfavCode : null;
  const cached = shareCode && loaded.name
    ? peekCachedClaimPickCard({
      name: loaded.name,
      code: shareCode,
      sire: typeof body.sire === "string" ? body.sire : loaded.sire,
      dam: typeof body.dam === "string" ? body.dam : loaded.dam,
    })
    : null;
  const fromHistory = cached ? stayblzPublicPayload(cached) : stayblzFromHistory(history);
  step = Date.now();
  if (fromHistory) applyStayblzScore(body, fromHistory);
  else {
    const studFee = await withBudget(
      loadStudFeeForSire(typeof body.sire === "string" ? body.sire : card.sire, card.formfavCode === "harness").catch(() => null),
      shareStepMs(SHARE_STUD_MS),
    );
    mark(stages, "stud", step);
    const scored = await withBudget(
      Promise.resolve(
        stayblzScoreFromPublicFacts({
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
        }),
      ),
      shareStepMs(SHARE_SCORE_MS),
    );
    if (scored) applyStayblzScore(body, scored);
  }
  mark(stages, "score", step);
  const headerIncomplete = loaded.source === "race_data" && filled.card === loaded && historyRefreshing;
  if (historyRefreshing || headerIncomplete || (history == null && raceData && horsePageHistory1223On())) {
    body.shareRefreshing = true;
    body.historyRefreshing = true;
  }
  return body;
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
  const { enqueuePublicHorsePageView } = await import("../lib/horseCareerStore.js");
  void enqueuePublicHorsePageView(req.params.id, loaded.name);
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
    const totalStarted = Date.now();
    const stages: Record<string, number> = {};
    const viewer = viewerOf(req);
    const ref = refOf(req);
    const cacheKey = shareCacheKey(req.params.id, ref, viewer);
    const cachedShare = peekFresh<Record<string, unknown>>(cacheKey);
    if (cachedShare) {
      void remember(cacheKey, { ...SHARE_CACHE, timeoutMs: shareBudgetMs() }, () => buildSharePayload(req.params.id, ref, viewer, stages)).catch(() => undefined);
      mark(stages, "cache", totalStarted);
      setServerTiming(res, stages, totalStarted);
      res.set("Cache-Control", viewer ? "private, max-age=60" : "public, max-age=60, stale-while-revalidate=300");
      return res.json(cachedShare);
    }

    const raceRef = publicHorseRaceRef(req.params.id);
    const historyWait =
      raceRef && horsePageHistory1223On()
        ? loadPublicHorseHistory(raceRef.code, raceRef.name).catch(() => null)
        : Promise.resolve(null);
    let horseStarted = Date.now();
    const loaded = await publicHorse(req.params.id, ref, viewer);
    mark(stages, "horse", horseStarted);
    if (!loaded) return missing(res);
    const { enqueuePublicHorsePageView } = await import("../lib/horseCareerStore.js");
    void enqueuePublicHorsePageView(req.params.id, loaded.name);

    const build = () => buildSharePayload(req.params.id, ref, viewer, stages, loaded, historyWait);
    const budget = shareBudgetMs();
    const finish = (body: Record<string, unknown>, refreshing: boolean) => {
      if (refreshing) {
        body.shareRefreshing = true;
        body.historyRefreshing = body.historyRefreshing ?? true;
      }
      if (freshCacheEnabled()) {
        void remember(cacheKey, { ...SHARE_CACHE, timeoutMs: budget }, async () => body);
      }
      setServerTiming(res, stages, totalStarted);
      res.set("Cache-Control", viewer ? "private, max-age=60" : "public, max-age=60, stale-while-revalidate=300");
      res.json(body);
    };
    const remaining = budget - (Date.now() - totalStarted);
    if (remaining <= 0) {
      const history = await withBudget(historyWait, 20);
      void build().catch(() => undefined);
      finish(incompleteShareBody(loaded, ref, history), true);
      return;
    }

    if (freshCacheEnabled()) {
      try {
        const body = await remember(cacheKey, { ...SHARE_CACHE, timeoutMs: remaining }, build);
        finish(body, body.shareRefreshing === true);
        return;
      } catch {
        const stored = peekFresh<Record<string, unknown>>(cacheKey);
        if (stored) {
          finish(stored, true);
          return;
        }
        const history = await withBudget(historyWait, 50);
        void build().then((body) => {
          if (freshCacheEnabled()) void remember(cacheKey, SHARE_CACHE, async () => body);
        }).catch(() => undefined);
        finish(incompleteShareBody(loaded, ref, history), true);
        return;
      }
    }

    const built = await withBudget(build(), remaining);
    if (built) {
      finish(built, built.shareRefreshing === true);
      return;
    }
    const history = await withBudget(historyWait, 50);
    void build().catch(() => undefined);
    finish(incompleteShareBody(loaded, ref, history), true);
  }),
);

router.get("/:id/card", readLimit, shareAuthLimit, optionalAuth, asyncRoute(sendHorseCard));

router.get(
  "/:id/claim-value",
  readLimit,
  asyncRoute(async (req, res) => {
    const totalStarted = Date.now();
    const stages: Record<string, number> = {};
    let step = Date.now();
    const value = await loadClaimValueProfile({ horseId: req.params.id });
    mark(stages, "claim", step);
    if (!value) return missing(res);
    const raceRef = publicHorseRaceRef(req.params.id);
    const cached = raceRef && value.horseName
      ? peekCachedClaimPickCard({ name: value.horseName, code: raceRef.code, sire: value.sire, dam: value.dam })
      : null;
    step = Date.now();
    if (cached) applyStayblzScore(value as unknown as Record<string, unknown>, stayblzPublicPayload(cached));
    else {
      const studFee = await withBudget(loadStudFeeForSire(value.sire).catch(() => null), SHARE_STUD_MS);
      mark(stages, "stud", step);
      applyStayblzScore(value as unknown as Record<string, unknown>, stayblzScoreFromPublicFacts({
        horseName: value.horseName ?? "",
        sex: value.sex,
        age: value.age,
        claim: claimValueForScore(value),
        studFee,
      }));
    }
    mark(stages, "score", step);
    setServerTiming(res, stages, totalStarted);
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
    const { enqueueRacingHorseByName } = await import("../lib/horseCareerStore.js");
    void enqueueRacingHorseByName(loaded.name);
    const history = loaded.formfavCode && loaded.name ? await historyWait : null;
    const filled = await fillRaceDataHeader(loaded, history);
    res.set("Cache-Control", viewerOf(req) ? "private, max-age=60" : "public, max-age=60, stale-while-revalidate=300");
    const body = cardJson(filled.card, refOf(req)) as Record<string, unknown>;
    body.photo = filled.photo;
    applyHistoryToShare(body, history);
    applyTokenAndPedigreeLinks(body, null, history);
    const shareCode = loaded.formfavCode === "harness" || loaded.formfavCode === "gallops" ? loaded.formfavCode : null;
    const cached = shareCode && loaded.name
      ? peekCachedClaimPickCard({
        name: loaded.name,
        code: shareCode,
        sire: typeof body.sire === "string" ? body.sire : loaded.sire,
        dam: typeof body.dam === "string" ? body.dam : loaded.dam,
      })
      : null;
    const fromHistory = cached ? stayblzPublicPayload(cached) : stayblzFromHistory(history);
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
    const totalStarted = Date.now();
    const stages: Record<string, number> = {};
    let history: PublicHorseHistory | null = null;
    try {
      history = await loadPublicHorseHistory(code, name);
    } catch {
      const folded = code.trim().toLowerCase();
      if (folded === "gallops" || folded === "harness") {
        history = emptyPublicHorseHistory(folded, name.trim().replace(/\s+/g, " "));
      }
    }
    mark(stages, "history", totalStarted);
    if (!history) return res.status(400).json({ error: "Choose gallops or harness and a horse name." });
    setServerTiming(res, stages, totalStarted);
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
