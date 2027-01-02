import { remember } from "./lib/freshCache";
import { probeTimedOut, statusResponse, type DatabaseState } from "./lib/apiStatus";
import { pushConfig } from "./lib/push";
import { deliveryReadiness } from "./lib/deliveryReadiness";
import express, { Request, Response, ErrorRequestHandler } from "express";
import cors from "cors";
import authRoutes from "./routes/auth";
import accountDeletionRoutes from "./routes/accountDeletion";
import racingRoutes from "./routes/racing";
import publicRacingRoutes from "./routes/publicRacing";
import workspaceRoutes from "./routes/workspaces";
import {
  memberInventory,
  inventoryPhotos,
  memberHorses,
  memberFeed,
} from "./routes/memberStable";
import memberMessages from "./routes/memberMessages";
import watchlistRoutes from "./routes/watchlist";
import adminRoutes from "./routes/admin";
import jamesonAdminRoutes from "./routes/jamesonAdmin";
import contentReportRoutes from "./routes/contentReports";
import appleIapRoutes from "./routes/appleIap";
import personalMessages from "./routes/personalMessages";
import myRacingRoutes from "./routes/myRacing";
import { virtualRouter } from "./routes/virtualStayblz";
import { requireAuth, requireRole } from "./middleware/auth";
import { requireStable } from "./middleware/stable";
import updatesRoutes from "./routes/updates";
import adminRacingRoutes from "./routes/adminRacing";
import marketplaceRoutes from "./routes/marketplace";
import tvRoutes from "./routes/tv";
import horseWatchGroupRoutes, { publicWatchGroupRoutes } from "./routes/horseWatchGroups";
import { horseWorkouts, workoutAdmin, workoutIngestAdmin, workoutShare, workoutVideos } from "./routes/workoutVideos";
import { workoutIndexRoutes } from "./routes/workoutIndex";
import paddockRoutes from "./routes/paddock";
import paddockLiveRoutes from "./routes/paddockLive";
import communityRoutes from "./routes/community";
import storageRoutes from "./routes/storage";
import avatarRoutes from "./routes/avatars";
import horsePaperRoutes from "./routes/horsePapers";
import { careAdmin, carePublic, careRecords, myHorses, ownershipTransfers, providerInvites } from "./routes/care";
import clientInviteRoutes from "./routes/clientInvitesPublic";
import horseHandoffRoutes, { publicHandoffRoutes } from "./routes/horseHandoffs";
import invitePreviewRoutes from "./routes/invitePreview";
import registryIngestRoutes from "./routes/registryIngest";
import { registryInbound } from "./routes/breedEvidence";
import registryMembershipRoutes from "./routes/registryMemberships";
import registryAccountRoutes from "./routes/registryAccount";
import featureRoutes from "./routes/features";
import nominationRoutes from "./routes/nominations";
import nominationPayRoutes from "./routes/nominationPay";
import nominationMailRoutes, { nominationMailAdminRoutes } from "./routes/nominationMail";
import adminNominationPayRoutes from "./routes/adminNominationPay";
import adminNominationRoutes from "./routes/adminNominations";
import gifRoutes from "./routes/gifs";
import notificationRoutes from "./routes/notifications";
import stayblzDataRoutes from "./routes/stayblzData";
import formFavRoutes from "./routes/formFav";
import resultsArchiveRoutes from "./routes/resultsArchive";
import { formFavFailure, raceDataState, raceRefreshHealth, settleRaceData } from "./lib/formFav";
import { stayblzAiProviderStatus } from "./lib/stayblzAiProviderStatus";
import { indexStatus } from "./lib/formFavIndex";
import billingRoutes from "./routes/billing";
import billingWebhookRoutes from "./routes/billingWebhook";
import stableBillingRoutes from "./routes/stableBilling";
import { quickbooksCallback } from "./routes/quickbooksImport";
import featureConsentRoutes from "./routes/featureConsents";
import bankLinkRoutes, { plaidWebhookRouter } from "./routes/bankLink";
import smsWebhookRoutes from "./routes/smsWebhook";
import smsAlertRoutes from "./routes/smsAlerts";
import { adminSmsRouter } from "./routes/smsBilling";
import payRoutes, { payProcessor } from "./routes/pay";
import adminBillingRoutes from "./routes/adminBilling";
import stallionRoutes from "./routes/stallions";
import publicStallionRoutes from "./routes/stallionsPublic";
import publicMarketplaceRoutes from "./routes/marketplacePublic";
import marketplaceShareRoutes from "./routes/marketplaceShare";
import payShareRoutes from "./routes/payShare";
import publicPostRoutes from "./routes/publicPosts";
import publicHorseRoutes, { horsePage, racingHorseHistory, racingHorseHistoryBackfill, racingHorseHistoryChart, racingHorseShare, sendBrand } from "./routes/publicHorses";
import { racingHorsePastRaces, racingHorseRaceView, raceVideoAdmin, raceVideoSearch } from "./routes/raceVideos";
import dashboardGrowthRoutes from "./routes/dashboardGrowth";
import teamTaskRoutes from "./routes/teamTasks";
import auctionPublicRoutes, { auctionAdminRouter, communitySalesHistory, horseCatalogPages, horseSalesHistory, stallionSalesHistory } from "./routes/auction";
import shortlistWorkbookRoutes, { auctionShortlistRoutes } from "./routes/shortlistWorkbooks";
import claimGameRoutes from "./routes/claimGame";
import challengeRoutes from "./routes/challenge";
import stayblzAiRoutes from "./routes/stayblzAi";
import aiCreditsRoutes from "./routes/aiCredits";
import globalAssistantRoutes from "./routes/globalAssistant";
import hipAiPaywallRoutes from "./routes/hipAiPaywall";
import horsePublicFactsRoutes from "./routes/horsePublicFacts";
import horseAiFillRoutes from "./routes/horseAiFill";
import catalogSearchRoutes, { catalogStubHorse } from "./routes/catalogSearch";
import catalogHipRoutes, { catalogRefund, horseCatalogConfirm, horseCatalogDismiss, horseCatalogUnlink } from "./routes/catalogLookup";
import catalogBuiltRoutes from "./routes/catalogBuilt";
import { supabase } from "./lib/supabase";
import { createHash } from "node:crypto";
import { apiLimit } from "./middleware/authLimits";
import { frontendOrigins, isProduction, STORE_ORIGINS, storeMayRead } from "./lib/site";
import alertRoutes, { alertAdminRoutes } from "./routes/alerts";
import { directCallRefused } from "./lib/clientAddress";
import { relayState } from "./lib/paddock";
import { measureRequests, serverSpeed } from "./lib/serverLoad";
import { markHttpRequest } from "./lib/dbGate";
import { breedingAgentQueue } from "./routes/breedingReports";
import { reproductionPublic, reproductionStaff } from "./routes/reproduction";
import { reproClientShareStaff, reproFoalingTrackerClient } from "./routes/reproClientShares";
import barnWatchRoutes, { barnWatchDevice, barnWatchPublic } from "./routes/barnWatch";
import barnWatchAlertControlRoutes from "./routes/barnWatchAlertControl";
import barnWatchMeRoutes from "./routes/barnWatchMe";
import barnWatchTvRoutes, { barnWatchTvOwner } from "./routes/barnWatchTv";
import adminAiSpendRoutes from "./routes/adminAiSpend";
import { aiSpendMeteringOn, aiSpendRequestContext } from "./lib/aiSpendMeter";

export const app = express();
app.disable("x-powered-by");
// Number of reverse proxies in front of the app (nginx = 1). Never trust headers when not behind one.
const proxyHops = Number(process.env.TRUST_PROXY ?? (process.env.RENDER === "true" ? 1 : 0));
app.set("trust proxy", proxyHops > 0 ? proxyHops : false);
const production = isProduction();
app.use((_req, res, next) => {
  // The API only ever returns JSON: nothing here may be framed, cached or run as a page.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  if (production)
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains",
    );
  next();
});

const allowedOrigins = frontendOrigins();

const siteCors = cors({
  origin: allowedOrigins,
  credentials: true,
  // Lets a cross-origin frontend (local development) read the wait time on "too many attempts".
  exposedHeaders: ["Retry-After"],
});
// The Shopify store reads a few public answers (lib/site.ts): no cookies, no writes (the origin check below refuses them).
const storeCors = cors({
  origin: STORE_ORIGINS,
  methods: ["GET", "HEAD"],
  allowedHeaders: ["Content-Type"],
  exposedHeaders: ["Retry-After"],
});
app.use((req, res, next) =>
  (storeMayRead(req.headers.origin, req.path) ? storeCors : siteCors)(req, res, next),
);
// Optional: once Vercel stamps the proxy secret, calls that skip the website can be refused (docs/security.md).
app.use((req, res, next) => {
  if (!directCallRefused(req)) return next();
  res.status(403).json({ error: "Use https://stayblz-app.com to reach Stayblz.", code: "direct_call_refused" });
});
// Answer before the rate limiter, JSON parsing, and the PostgREST gate. CORS still runs so the store can read health.
app.get("/api/health", (_req: Request, res: Response) => {
  res.json({
    ok: true,
    service: "stayblz-api",
    version: process.env.RENDER_GIT_COMMIT?.slice(0, 12) ?? "local",
    authProvider: createHash("sha256")
      .update(process.env.SUPABASE_URL ?? "")
      .digest("hex")
      .slice(0, 12),
    time: new Date().toISOString(),
  });
});
app.use("/api", (req, res, next) =>
  req.path === "/health" ? next() : apiLimit(req, res, next),
);
// Timings only, for the Status page's speed check (lib/serverLoad.ts).
app.use(measureRequests);
// Live requests keep the full PostgREST cap; background jobs share a smaller slice.
app.use(markHttpRequest);
app.use(aiSpendRequestContext);
// Request bodies stay small. The admin endpoints that need more room (Update posts, race-card imports and
// racing data-feed files) read their body inside their routes, only after sign-in and the admin check,
// so nobody can make the server read a large body anonymously.
const smallJson = express.json({ limit: "32kb" });
// Barn invoice CSV, TSV, and Excel previews are larger than the 32 KB JSON cap.
const quickbooksPreviewJson = express.json({ limit: "5mb" });
const largeBodyPath = /^\/api\/admin\/(updates(\/[^/]+)?|racing\/days\/[^/]+\/import|racing\/feed\/import)$/;
// Stallion roster import: an admin file of a few thousand horses. The route reads the body only after the admin check.
const stallionImportPath = /^\/api\/stallions\/import$/;
// Claim Game value report: the Dec 18 sheet is about 11 MB. The route reads it only after the admin check.
const valueReportPath = /^\/api\/claim-game\/value-reports$/;
// Claim Game value gather: an admin can send Danny's saved horse records (about the same size as the report).
const valueGatherPath = /^\/api\/claim-game\/value-gather$/;
const nominationImportPath = /^\/api\/admin\/nominations\/import$/;
const nominationDocPath = /^\/api\/(?:admin\/nominations\/races\/[^/]+\/documents|nominations\/horses\/[^/]+\/nominations\/[^/]+\/documents|nominations\/races\/[^/]+\/kit)$/;
// Team tasks: a long description plus a full checklist can pass 32 KB; routes/teamTasks.ts reads up to 48 KB itself,
// after sign-in and the board check.
const taskBodyPath = /^\/api\/team-tasks(\/[0-9a-f-]{36})?$/;
// Call-setup signals for Stayblz Paddock: one connection offer is about 11 KB and a browser sends one per person
// in the call in a single request, so the small limit refused them once four people were in a call (and the
// browser tried the same batch for ever: "Connecting…"). The route still caps the count and size of each signal.
const callSignals = express.json({ limit: "256kb" });
// Stayblz AI photo attachments are parsed on the signed-in chat routes, up to 3 images of 4 MB each.
const assistantChatBodyPath = /^\/api\/ai\/assistant\/chat(?:\/stream)?$/;
// Challenge e-sign: a drawn iPhone Retina signature is a PNG data URL well over 32 KB.
// routes/challenge.ts reads up to 2 MB on these two POSTs, only after sign-in.
const challengeEsignBodyPath = /^\/api\/challenge\/(signatures|w9)$/;
app.use((req, res, next) => {
  if (req.path === "/api/paddock/live/send" && req.method === "POST") return callSignals(req, res, next);
  if (req.method === "POST" && req.path === "/api/workspace/billing/quickbooks/preview") return quickbooksPreviewJson(req, res, next);
  if (req.method === "POST" && assistantChatBodyPath.test(req.path)) return next();
  if (req.method === "POST" && challengeEsignBodyPath.test(req.path)) return next();
  if (req.method === "POST" && (stallionImportPath.test(req.path) || nominationImportPath.test(req.path) || nominationDocPath.test(req.path) || valueReportPath.test(req.path) || valueGatherPath.test(req.path))) return next();
  // The processor's webhooks are checked against their raw body, so routes/billingWebhook.ts reads it itself.
  if (((largeBodyPath.test(req.path) || taskBodyPath.test(req.path)) && req.method !== "GET") || req.path.startsWith("/api/billing/webhook/"))
    return next();
  // PostGrid signs the raw body. routes/nominationMail.ts reads it itself.
  if (req.path === "/api/nominations/mail/postgrid") return next();
  if (req.path === "/api/plaid/webhook") return next();
  if (req.path === "/api/sms/webhook") return next();
  if (req.path === "/api/barns/watch-calls/webhook") return next();
  if (req.method === "POST" && /^\/api\/barns\/[^/]+\/cameras\/[^/]+\/clips$/.test(req.path)) return next();
  if (req.method === "POST" && req.path === "/api/barn-watch/device/events") return next();
  if (req.path === "/api/ai/hip-analysis/webhook") return next();
  if (req.path === "/api/ai/credits/webhook") return next();
  if (req.path === "/api/challenge/webhook") return next();
  if (req.path === "/api/alerts/sms/inbound") return next();
  // Saved drawn signatures and inbound registry mail with PDF attachments are larger than 32 KB.
  if (req.method === "PUT" && req.path === "/api/registry-documents/signature") return next();
  if (req.method === "POST" && req.path === "/api/internal/registry-inbound") return next();
  if (req.method === "POST" && /^\/api\/my-horses\/[^/]+\/registry-documents\/[^/]+\/papers$/.test(req.path)) return next();
  // Ultrasound stills and live-camera frames are larger than the 32 KB JSON cap. The reproduction routes
  // read those bodies themselves after sign-in (staff) or after the share token check (public media is GET).
  if (req.method === "POST" && /^\/api\/workspace\/reproduction\/(ai\/(analyze-ultrasound|walkthrough)|checks\/[0-9a-f-]{36}\/media)$/.test(req.path))
    return next();
  smallJson(req, res, next);
});
app.use("/api", (req, res, next) => {
  if (
    ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
    req.headers.origin &&
    !allowedOrigins.includes(req.headers.origin)
  ) {
    res.status(403).json({ error: "This request origin is not allowed." });
    return;
  }
  next();
});

app.get("/api/db-health", async (_req: Request, res: Response) => {
  try {
    // One row, not a full count. Counting every account held this check for tens of seconds.
    await remember("db-health", { ttlMs: 15_000, staleMs: 120_000, timeoutMs: 2_000 }, async () => {
      const { error } = await supabase.from("accounts").select("id").limit(1);
      if (error) throw error;
      return true;
    });
    return res.json({ ok: true, database: "connected" });
  } catch {
    return res.status(500).json({
      ok: false,
      error: "Database connection failed",
    });
  }
});

/**
 * The /status page: is the API answering, can it reach the database, how long since it started, and an optional
 * notice from the team (`STATUS_NOTICE`, plain words, e.g. a planned move). The database is checked at most every 10 s.
 */
let statusCache: { at: number; database: DatabaseState; databaseMs: number | null } | null = null;
let statusProbe: Promise<void> | null = null;

const RACE_SHEET_STALE_MS = 30 * 60_000;

function raceSheetFreshness() {
  const status = indexStatus();
  const updatedAt = status.updatedAt ?? status.savedAt ?? null;
  const ageMs = updatedAt ? Date.now() - Date.parse(updatedAt) : null;
  const stale = status.stale || status.building || ageMs == null || ageMs > RACE_SHEET_STALE_MS;
  return {
    state: status.building ? "building" : stale ? "stale" : "working",
    updatedAt,
    savedAt: status.savedAt,
    stale,
    ageMs,
    coverage: status.coverage,
  };
}

async function readDatabaseStatus() {
  const started = Date.now();
  let database: DatabaseState = "down";
  let databaseMs: number | null = null;
  let kept = false;
  try {
    const result = await supabase.from("accounts").select("id").limit(1).abortSignal(AbortSignal.timeout(2_000));
    if (!result.error) {
      databaseMs = Date.now() - started;
      database = databaseMs > 2_000 ? "slow" : "ok";
    } else if (
      probeTimedOut(result.error, result.status) &&
      statusCache &&
      statusCache.database !== "down" &&
      Date.now() - statusCache.at < 60_000
    ) {
      kept = true;
      statusCache = { ...statusCache, at: Date.now() };
    }
  } catch {
    if (statusCache && statusCache.database !== "down" && Date.now() - statusCache.at < 60_000) {
      kept = true;
      statusCache = { ...statusCache, at: Date.now() };
    }
  }
  if (!kept) statusCache = { at: Date.now(), database, databaseMs };
}

app.get("/api/status", async (_req: Request, res: Response) => {
  res.set("Cache-Control", "no-store");
  if (!statusCache || Date.now() - statusCache.at > 10_000) {
    statusProbe ??= readDatabaseStatus().finally(() => {
      statusProbe = null;
    });
    await statusProbe;
  }
  if (!statusCache) statusCache = { at: Date.now(), database: "down", databaseMs: null };
  const notice = (process.env.STATUS_NOTICE ?? "").trim().slice(0, 400);
  const speed = serverSpeed();
  if (raceDataState() === "checking" && process.env.NODE_ENV !== "test") void settleRaceData();
  const { stallionsListHealth } = await import("./routes/stallionsPublic.js");
  const { claimPicksHealth } = await import("./lib/claimPicks.js");
  const { claimBoardHealth } = await import("./lib/claimGame.js");
  const stallions = stallionsListHealth();
  const picks = claimPicksHealth();
  const board = claimBoardHealth();
  const claimGame = {
    state: picks.state === "failing" ? "failing" : board.boardReady || picks.state === "working" ? "working" : picks.state,
    boardReady: board.boardReady,
    scoredPoolReady: picks.scoredPoolReady,
    lastOkAt: picks.lastOkAt,
    lastErrorAt: picks.lastErrorAt,
  };
  const reported = statusResponse(statusCache.database, speed, { stallions, claimGame });
  const sheets = raceSheetFreshness();
  res.status(reported.httpStatus).json({
    ok: reported.ok,
    status: reported.status,
    server: "up",
    database: statusCache.database,
    databaseMs: statusCache.databaseMs,
    uptimeSeconds: Math.round(process.uptime()),
    notice: notice || null,
    stallions,
    claimGame,
    // Phone/computer alerts while Stayblz is closed (Web Push): "off" means the server has no PUSH_VAPID_* keys.
    // Alerts still reach the bell and open apps. (Production lost them once in a host move, 2026-11-27.)
    pushAlerts: pushConfig() ? "on" : "off",
    // Invoice and invite delivery. Booleans only: whether Resend and Telnyx settings are present.
    delivery: deliveryReadiness(),
    // Paddock calls between phones on mobile data or strict office Wi-Fi need a relay (PADDOCK_TURN_*): "off" = none set.
    // "failing" = keys are set but the relay refused the last request for addresses (wrong or expired key).
    callRelay: relayState(),
    // US/Canada race data (FORMFAV_API_KEY): "off" = no key, "failing" = FormFav refuses the key, "checking" = not used yet.
    raceData: raceDataState(),
    // Separates a missing key, a refused key, a timeout, a quota response, and an upstream error. Null when FormFav has answered.
    raceDataDetail: formFavFailure(),
    // Today's and tomorrow's live card refresh. A failed upstream fetch is named here and in the API log.
    raceRefresh: raceRefreshHealth(),
    raceSheets: sheets,
    // How fast the API has been answering in the last five minutes (timings only; lib/serverLoad.ts).
    speed,
    horseLookup: await horseLookupHealth().catch(() => null),
    stayblzAi: stayblzAiProviderStatus(),
    catalogCoverage: await catalogCoverageHealth().catch(() => null),
    time: new Date().toISOString(),
  });
});

async function horseLookupHealth() {
  const { horsePublicLookupV2On } = await import("./lib/features.js");
  if (!horsePublicLookupV2On()) return { enabled: false };
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase.from("horse_public_lookup_runs").select("status").gte("created_at", since).limit(5000);
  if (error) return { enabled: true, ready: false };
  const rows = data ?? [];
  const count = (status: string) => rows.filter((row) => row.status === status).length;
  const total = rows.length;
  const jobs = await supabase.from("horse_public_lookup_jobs").select("status").eq("status", "error").limit(5000);
  const errorJobs = jobs.error ? 0 : (jobs.data ?? []).length;
  const { lookupProviderStatus } = await import("./lib/horsePublicLookup.js");
  const lookup = lookupProviderStatus();
  const shared = aiSpendMeteringOn() ? stayblzAiProviderStatus() : null;
  const newer = (sharedAt: string | null, lookupAt: string | null) => !!sharedAt && (!lookupAt || sharedAt >= lookupAt);
  const providers = {
    gemini: shared && newer(shared.geminiAt, lookup.geminiAt) ? shared.gemini : lookup.gemini,
    geminiAt: shared && newer(shared.geminiAt, lookup.geminiAt) ? shared.geminiAt : lookup.geminiAt,
    geminiHttpStatus: shared && newer(shared.geminiAt, lookup.geminiAt) ? shared.geminiHttpStatus : lookup.geminiHttpStatus,
    xai: shared && newer(shared.xaiAt, lookup.xaiAt) ? shared.xai : lookup.xai,
    xaiAt: shared && newer(shared.xaiAt, lookup.xaiAt) ? shared.xaiAt : lookup.xaiAt,
    xaiHttpStatus: shared && newer(shared.xaiAt, lookup.xaiAt) ? shared.xaiHttpStatus : lookup.xaiHttpStatus,
    last: lookup.last,
  };
  return {
    enabled: true,
    ready: true,
    runs24h: total,
    found: count("found"),
    partial: count("partial"),
    notFound: count("not_found"),
    error: count("error"),
    errorJobs,
    alert: errorJobs > 0,
    gemini: providers.gemini,
    geminiAt: providers.geminiAt,
    geminiHttpStatus: providers.geminiHttpStatus,
    xai: providers.xai,
    xaiAt: providers.xaiAt,
    xaiHttpStatus: providers.xaiHttpStatus,
    providers: providers.last,
    emptyRate: total ? Number(((count("not_found") + count("error")) / total).toFixed(4)) : 0,
    successRate: total ? Number(((count("found") + count("partial")) / total).toFixed(4)) : 0,
  };
}

async function catalogCoverageHealth() {
  const { catalogCoverageBySale } = await import("./lib/auction/keenelandCatalogLoader.js");
  return catalogCoverageBySale();
}

const LONG_REQUEST = /\/(alerts|updates|stream|live|hls)(\/|$|\?)/;
app.use("/api", (req, res, next) => {
  if (LONG_REQUEST.test(req.path) || req.path.startsWith("/paddock/")) return next();
  const timer = setTimeout(() => {
    if (res.headersSent) return;
    console.error("[api] request timed out", req.method, req.path);
    res.status(503).json({ error: "Stayblz took too long to answer. Please try again.", code: "request_timeout" });
  }, 25_000);
  const clear = () => clearTimeout(timer);
  res.on("finish", clear);
  res.on("close", clear);
  next();
});

app.use("/api/auth", authRoutes);
app.use("/api/me", barnWatchMeRoutes);
app.use("/api/me", accountDeletionRoutes);
app.use("/api", contentReportRoutes);
app.use("/api", appleIapRoutes);
// Auction catalog facts. Registered before the stallion and racing routers so /sales-history is not swallowed.
app.use("/api/auction", auctionPublicRoutes);
app.use("/api/shortlist-workbooks", shortlistWorkbookRoutes);
app.use("/api/claim-game", claimGameRoutes);
app.use("/api/challenge", challengeRoutes);
// Hip payment routes sit in front of Stayblz AI so GET /api/ai/hip-analysis/payment-method
// is not read as a job id by /hip-analysis/:jobId.
app.use("/api", hipAiPaywallRoutes);
// Global assistant sits in front of Stayblz AI so /assistant/* is not read as a workflow name.
app.use("/api/ai/assistant", globalAssistantRoutes);
app.use("/api/ai/credits", aiCreditsRoutes);
app.use("/api/ai", stayblzAiRoutes);
app.use("/api/auctions", auctionShortlistRoutes);
app.use("/api/search", raceVideoSearch);
app.use("/api/search", catalogSearchRoutes);
app.use("/api/catalog-hips", catalogHipRoutes);
app.use("/api/catalog", catalogBuiltRoutes);
app.post("/api/admin/catalog-purchases/:id/refund", ...catalogRefund);
app.post("/api/catalog-pages/:id/horse", ...catalogStubHorse);
app.get("/api/public/stallions/:id/sales-history", ...stallionSalesHistory);
app.get("/api/public/racing/horses/:id/sales-history", ...horseSalesHistory);
app.get("/api/public/racing/horses/:id/catalog-pages", ...horseCatalogPages);
// Stayblz Stallions: the public directory and pages (before the other public routes), and the signed-in side.
app.use("/api/public/stallions", publicStallionRoutes);
// Marketplace cards without anything about the seller; one listing's public details for share pages.
app.use("/api/public/marketplace", publicMarketplaceRoutes);
// Facebook / social Open Graph HTML for a public listing. The marketplace itself still needs sign-in.
app.use("/api/share", marketplaceShareRoutes);
app.use("/api/share", payShareRoutes);
// Community posts the author has opened to the web (share links). Private posts stay 404.
app.use("/api/public/posts", publicPostRoutes);
// Public horse cards (stable horses, racing horses, and Virtual Stable race-data horses) and the unfurl image.
app.get("/api/public/brand.png", sendBrand);
app.get("/api/public/racing-horses/share", ...racingHorseShare);
app.get("/api/public/racing-horses/history", ...racingHorseHistory);
app.get("/api/public/racing-horses/past-races", ...racingHorsePastRaces);
app.get("/api/public/racing-horses/race", ...racingHorseRaceView);
app.get("/api/public/racing-horses/races/:raceId", ...racingHorseRaceView);
app.get("/api/public/racing-horses/history/chart", ...racingHorseHistoryChart);
app.post("/api/public/racing-horses/history/backfill", ...racingHorseHistoryBackfill);
app.use("/api/public/horses", publicHorseRoutes);
app.use("/api/features", featureRoutes);
app.use("/api/public/invites", carePublic);
app.use("/api/public/client-invites", clientInviteRoutes);
app.use("/api/public/barn-watch", barnWatchPublic);
app.use("/api/public/handoffs", publicHandoffRoutes);
app.use("/api/horse-handoffs", horseHandoffRoutes);
app.use("/api/public/watch-groups", publicWatchGroupRoutes);
app.use("/api/watch-groups", horseWatchGroupRoutes);
// Member invite preview for /join?ref=<member id>: display name, role label, and up to 4 member-visible horses.
app.use("/api/public", invitePreviewRoutes);
app.use("/api/public", publicRacingRoutes);
app.use("/api/updates", updatesRoutes);
app.use("/api/racing", racingRoutes);
app.use("/api/workspaces", workspaceRoutes);
app.use("/api/barns", barnWatchTvOwner);
app.use("/api/barns", barnWatchRoutes);
app.use("/api/barn-watch", barnWatchAlertControlRoutes);
app.use("/api/barn-watch", barnWatchDevice);
app.use("/api/feed", memberFeed);
app.use("/api/messages", personalMessages);
app.use("/api/team-messages", memberMessages);
// Virtual Stayblz: a private list under My racing, and a shared one for the active stable.
app.use("/api/my-racing/virtual", virtualRouter("personal"));
app.use("/api/workspace/virtual", requireAuth, requireStable, virtualRouter("stable"));
// Stayblz Billing: your plans, cards and bills; the stable's billing (owners/managers); public pay links.
// Processor webhooks (no sign-in: signature-checked) come before /api/billing, which needs a signed-in person.
app.use("/api/billing/webhook", billingWebhookRoutes);
app.use("/api/billing", billingRoutes);
app.use("/api/workspace/billing/bank", requireAuth, requireStable, bankLinkRoutes);
app.use("/api/workspace/billing/feature-consents", requireAuth, requireStable, featureConsentRoutes);
// Intuit redirects the browser here without X-Stayblz-Stable. The signed-in user and the one-time state carry the barn.
app.get("/api/workspace/billing/quickbooks/callback", requireAuth, quickbooksCallback);
app.use("/api/workspace/billing", requireAuth, requireStable, stableBillingRoutes);
app.use("/api/workspace/reproduction", requireAuth, requireStable, reproductionStaff);
app.use("/api/workspace/reproduction", requireAuth, requireStable, reproClientShareStaff);
app.use("/api/reproduction/share", reproductionPublic);
// Signed-in clients and token links must mount before the staff-only /api/reproduction stable gate.
app.use("/api/reproduction/shared-foaling-tracker", reproFoalingTrackerClient);
app.use("/api/reproduction", requireAuth, requireStable, reproductionStaff);
app.use("/api/reproduction", requireAuth, requireStable, reproClientShareStaff);
app.use("/api/plaid/webhook", plaidWebhookRouter);
app.use("/api/sms", smsAlertRoutes);
app.use("/api/sms", smsWebhookRoutes);
app.use("/api/admin/sms", requireAuth, requireRole("admin"), adminSmsRouter);
app.get("/api/pay/processor", ...payProcessor);
app.use("/api/pay", payRoutes);
app.use("/api/my-racing", myRacingRoutes);
app.use("/api/dashboard", dashboardGrowthRoutes);
// Stayblz Paddock: in-call + guest routes use seats/passes (no cookie); the rest need sign-in.
app.use("/api/paddock/live", paddockLiveRoutes);
app.use("/api/paddock", paddockRoutes);
app.use("/api/inventory", memberInventory);
app.use("/api/inventory-photos", inventoryPhotos);
app.use("/api/my-horses", myHorses);
app.use("/api/ownership-transfers", ownershipTransfers);
app.use("/api/internal/registry-evidence", registryIngestRoutes);
app.use("/api/internal/registry-inbound", registryInbound);
app.use("/api/registry-memberships", registryMembershipRoutes);
app.use("/api/registry-documents", registryAccountRoutes);
app.use("/api/provider-invites", providerInvites);
// Care records share /api/horses with stable inventory. This router only handles /:id/records.
app.get("/api/horses/:id/sales-history", ...horseSalesHistory);
app.get("/api/horses/:id/catalog-pages", ...horseCatalogPages);
app.post("/api/horses/:horseId/catalog-hips/:hipId/confirm", ...horseCatalogConfirm);
app.post("/api/horses/:horseId/catalog-hips/:hipId/dismiss", ...horseCatalogDismiss);
app.post("/api/horses/:horseId/catalog-hips/:hipId/unlink", ...horseCatalogUnlink);
app.delete("/api/horses/:horseId/catalog-hips/:hipId", ...horseCatalogUnlink);
app.use("/api/horses", horseAiFillRoutes);
app.use("/api/horses", horsePublicFactsRoutes);
app.use("/api/horses", horseWorkouts);
app.use("/api/horses", careRecords);
app.use("/api/horses", memberHorses);
app.use("/api/watchlist", watchlistRoutes);
app.use("/api/marketplace", marketplaceRoutes);
app.get("/api/stallions/:id/sales-history", ...stallionSalesHistory);
app.use("/api/stallions", stallionRoutes);
app.use("/api/tv/barn-watch", barnWatchTvRoutes);
app.use("/api/tv", workoutShare);
app.use("/api/tv", tvRoutes);
app.use("/api/tv", workoutVideos);
app.use("/api/workout-horses", workoutIndexRoutes);
// Stayblz Data → FormFav: live form, results, predictions and stats via FormFav (signed in; FORMFAV_API_KEY).
app.use("/api/stayblz-data/formfav", formFavRoutes);
// Stayblz Data Results: stored charts for today through the past 14 days (signed in).
app.use("/api/stayblz-data/results", resultsArchiveRoutes);
// Stayblz Data (Explore): the Equibase race day kept as JSON in data/horse-racing (signed in).
app.use("/api/stayblz-data", stayblzDataRoutes);
// Stayblz Community: horse profiles, members, follows and the feed (photos are uploaded as raw image bodies).
app.get("/api/community/horses/:id/sales-history", ...communitySalesHistory);
app.use("/api/community", communityRoutes);
// Horse papers (microchip / ID, Coggins, health certificate, registration): the horse's owners only.
app.use("/api/horse-papers", horsePaperRoutes);
// Profile pictures (signed-in members; stored by lib/communityStorage: R2 when set up, else Supabase).
app.use("/api/avatars", avatarRoutes);
// GIF search for Stayblz Chat (GIPHY, only when GIPHY_API_KEY is set).
app.use("/api/gifs", gifRoutes);
// Notification settings + Web Push devices (signed in). Stayblz Chat is the first feature that notifies.
app.use("/api/notifications", notificationRoutes);
app.use("/api/alerts", alertRoutes);
app.use("/api/admin/alerts", alertAdminRoutes);
app.use("/api/nominations", nominationMailRoutes);
app.use("/api/nominations", nominationPayRoutes);
app.use("/api/nominations", nominationRoutes);
app.use("/api/admin/nominations", nominationMailAdminRoutes);
app.use("/api/admin/nominations", adminNominationPayRoutes);
app.use("/api/admin/nominations", adminNominationRoutes);
app.use("/api/admin/racing", adminRacingRoutes);
app.use("/api/admin/billing", adminBillingRoutes);
// Cloudflare R2 (shared with Suprah, Stayblz files under stayblz/ only): admin status + connection check.
app.use("/api/admin/storage", storageRoutes);
app.use("/api/team-tasks", teamTaskRoutes);
app.use("/api/admin/care", careAdmin);
app.use("/api/admin/breeding-report-agents", requireAuth, breedingAgentQueue);
app.use("/api/admin/workouts", workoutIngestAdmin);
app.use("/api/admin/race-videos", raceVideoAdmin);
app.use("/api/admin/workout-videos", workoutAdmin);
app.use("/api/admin/auction", auctionAdminRouter);
app.use("/api/admin/jameson", jamesonAdminRoutes);
app.use("/api/admin/ai-spend", adminAiSpendRoutes);
app.use("/api/admin", adminRoutes);

// Pretty horse link on this API. The share URL that crawlers fetch is /api/public/horses/:id/card.
app.get("/h/:id", ...horsePage);

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
});

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  const status =
    error?.type === "entity.too.large"
      ? 413
      : error?.type === "entity.parse.failed"
        ? 400
        : 500;
  if (status === 500 && process.env.NODE_ENV !== "test") console.error("Unhandled API error", error);
  res.status(status).json({
    error:
      status === 413
        ? "That's too much to send at once. Try something shorter or smaller."
        : status === 400
          ? "That request couldn't be read. Reload the page and try again."
          : "Something went wrong on our side. Please try again.",
    code: status === 413 ? "too_large" : status === 400 ? "bad_request" : "server_error",
  });
};
app.use(errorHandler);
