import { createHash } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { utahToday } from "./appTime";
import { hasActivePaymentMethod } from "./billing/engine";
import { BillingError } from "./billing/errors";
import {
  claimingFromCondition,
  claimingFromText,
  isClaimingRace,
  moneyAmount,
  purseFromFormFav,
  resolveClaiming,
} from "./raceMoney";
import type { ClaimValue } from "./claimGameValue";
import { blackTypeCredential, foldHorse, forgetStoredRunnerFacts, horseNameKey, normalizeRunnerSex, raceBlackTypeFor, sexFromRaceConditions, storedRaceBlackType, storedRunnerFacts, type StoredRunnerFacts } from "./entriesEnrich";
import {
  canonicalSireName,
  claimHorseToken,
  collapseRaceText,
  displayHorseName,
  distinctRaceConditions,
  entryRichness,
  horseSexAgeLabel,
  horseSexLabel,
  sanitizeClaimText,
  sireNameKey,
  stableHorseSex,
} from "./claimGamePolish";
import { applyStoredBlackType, blackTypeFromSources, readHorseBlackType, writeHorseBlackType, type HorseBlackType } from "./claimGameBlackType";
import { careerStartsCount, claimGameValuationCacheTag, pickBestCareerRecord, reconcileTagMultiples } from "./claimPickScore";
import { ensurePedigreeCacheLoaded, pedigreeCacheIsLoaded, pedigreeFactFor, type PedigreeFact } from "./claimPedigreeEnrich";
import { listAheadCards, type AheadCard } from "./entriesAhead";
import { indexedMeetings } from "./formFavIndex";
import { canonicalTrack, shownTrackName } from "./trackNames";
import { trackTimezone } from "./trackTimezone";
import { listPostedResults, loadPostedResults } from "./resultsArchive";
import { CLAIM_BOARD_SNAPSHOT_VERSION, clearClaimBoardSnapshotMemory, loadClaimBoardSnapshot, readClaimBoardSnapshot, writeClaimBoardSnapshot } from "./claimGameSnapshot";
import { yieldEvery, yieldLoop } from "./yieldLoop";
import { runAsBackground, withDatabaseDeadline } from "./dbGate";
import { boardNeedsPickCards, enrichClaimPickCards } from "./claimPickEnrich";
import { attachClaimAuctionSales, auctionSalesForCard, type ClaimAuctionSale } from "./claimGameSalesHistory";
import { collectClaimSaleComps, collectSireSaleComps, saleInputFromHistory, type ClaimSaleComp } from "./claimSaleComps";
import {
  blackTypeNotesWithoutDam,
  cleanWatchOuts,
  compsStatusFor,
  dedupeSaleComps,
  dedupeSaleLines,
  firstDamLine,
  formatSalesHistory,
  salesHistoryTextFor as formattedSalesHistoryText,
  stripDamLabel,
} from "./claimGameFormat";
import { attachStoredHorsePhotos } from "./horseVerifiedPhoto";
import { queueClaimPickPhotoEnrichment } from "./claimPickPhotoEnrich";

/**
 * Stayblz Claim Game. While CLAIM_GAME_FREE is unset or on, every signed-in
 * member opens Claim Game free during beta. Status copy says it is free while
 * bugs are being refined, with no billing and no monthly charge.
 * Set CLAIM_GAME_FREE=off to restore the $99/month Stayblz price, consent, and
 * payment-method gate. That paid price is Stayblz's own, not a third-party pass-through.
 * An admin or superadmin (the role this request acts with, or the account's real
 * platform role), and any account email in CLAIM_GAME_COMPLIMENTARY_EMAILS, still
 * opens Claim Game as complimentary. That grant is not a consent row and not a charge.
 * Claim Game never charges a historical race and never invents a horse.
 * The board, picks, and entries scan read the same upcoming cards as Stayblz Data:
 * entries ahead, stored FormFav, and published racing entries. Track aliases
 * (`Parx` and `Parx Racing`, `GP` and `Gulfstream Park`) share one display name
 * and one start. A race with no claiming price stays on the board and is labeled
 * as not a claiming race. Harness cards from Meadowlands and Woodbine Mohawk Park
 * stay on that same board. A start drops after its printed post time. A Meadowlands
 * program clock such as `6:20` is that night card's PM post; the stored text is
 * not rewritten. With no post time, a start drops when its chart or a later race
 * on the same card is already posted, and otherwise stays through the track's racing day.
 */
export const CLAIM_GAME_CONSENT_VERSION = "claim-game-2026-12-17";
export const CLAIM_GAME_PLAN_NAME = "Stayblz Claim Game";
export const CLAIM_GAME_PRO_NAME = "Stayblz Pro";
export const BILLING_RETURN_PATH = "/billing/methods?returnTo=/claim-game";
export const PAYMENT_REQUIRED_BODY = {
  error: "Add a payment method to unlock Claim Game.",
  code: "PAYMENT_METHOD_REQUIRED",
  returnTo: BILLING_RETURN_PATH,
} as const;

const DEFAULT_PRICE_CENTS = 9900;
const DEFAULT_DAYS = 14;
let boardClock: Date | null = null;

/** Test clock for post-time checks. Production uses the current time. */
export function setClaimGameNow(value: Date | null) {
  boardClock = value;
}

function boardNow() {
  return boardClock ?? new Date();
}
const SCAN_LIMIT = 8000;
const BRIEF_LIMIT = 1000;
const REVIEW_STATUSES = ["new", "shortlisted", "watching", "claimed", "dismissed"] as const;
const REVIEW_ALIASES: Record<string, (typeof REVIEW_STATUSES)[number]> = {
  new: "new",
  shortlisted: "shortlisted",
  shortlist: "shortlisted",
  targeting: "shortlisted",
  target: "shortlisted",
  watching: "watching",
  watch: "watching",
  claimed: "claimed",
  claim: "claimed",
  dismissed: "dismissed",
  dismiss: "dismissed",
  passed: "dismissed",
  pass: "dismissed",
};

export function normalizeReviewStatus(value: unknown) {
  const key = String(value ?? "").trim().toLowerCase();
  return REVIEW_ALIASES[key] ?? null;
}
const REPORT_STATUSES = ["published", "draft", "archived"] as const;
const CLOSED = new Set(["final", "official", "resulted", "abandoned", "cancelled", "canceled", "complete", "completed"]);

export const TIERS = [
  { id: "under_15", label: "Under $15,000", min: 0, max: 14999 },
  { id: "15_25", label: "$15,000 to $24,999", min: 15000, max: 24999 },
  { id: "25_50", label: "$25,000 to $49,999", min: 25000, max: 49999 },
  { id: "50_100", label: "$50,000 to $99,999", min: 50000, max: 99999 },
  { id: "100_plus", label: "$100,000+", min: 100000, max: null },
] as const;

export class ClaimGameUnavailable extends Error {
  readonly status = 503;
  readonly code = "claim_game_unavailable";
  constructor(message = "Claim Game isn't ready yet.") {
    super(message);
  }
}

type Row = Record<string, any>;

export interface BoardEntry {
  horseKey: string;
  horseName: string;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  sex: string | null;
  sexLabel?: string | null;
  sexAgeLabel?: string | null;
  age: number | null;
  trackName: string | null;
  trackSlug: string | null;
  raceNumber: number | null;
  raceDate: string;
  postTime: string | null;
  claimingPrice: number | null;
  isClaiming: boolean;
  programNumber: string | null;
  postPosition: number | null;
  owner: string | null;
  morningLine: string | null;
  distance: string | null;
  surface: string | null;
  raceType: string | null;
  purse: number | null;
  raceConditions: string | null;
  isOptionalClaiming: boolean;
  optionalClaimingNote: string | null;
  reEntered: boolean;
  reEnteredNote: string | null;
  notChecked: string[];
  watchlistItem: Record<string, unknown> | null;
  claimingLabel: string;
  summaryNotes: string | null;
  crossNotes: string | null;
  scoutAgentName: string | null;
  scoutBriefId: string | null;
  reportId: string | null;
  reviewStatus: string | null;
  equibaseUrl: string | null;
  source: "formfav" | "racing" | "scout_brief" | "value_report" | "entries_ahead";
  id: string | null;
  pedigree: string | null;
  postTimeLocal: string | null;
  postTimeZone: string | null;
  optionalClaimNote: string | null;
  salesChecked: boolean;
  vetChecked: boolean;
  status: string | null;
  managerNotes: string | null;
  blackTypeNotes: string | null;
  ownBlackType?: boolean | null;
  ownBlackTypeText?: string | null;
  damBlackType?: boolean;
  damBlackTypeText?: string | null;
  ownStakesWinner?: boolean | null;
  ownStakesPlaced?: boolean | null;
  damStakesWinner?: boolean | null;
  damStakesPlaced?: boolean | null;
  pickCard?: import("./claimPickScore").ClaimPickCard | null;
  profileCareer?: import("./claimPickEnrich").ProfileCareerFact | null;
  stayblzScore?: number | null;
  overallScore?: number | null;
  overallGrade?: import("./claimPickScore").ClaimPickCard["overallGrade"] | null;
  scoreTrack?: import("./claimPickScore").ClaimPickCard["scoreTrack"] | null;
  dataConfidence?: import("./claimPickScore").ClaimPickCard["dataConfidence"] | null;
  dataCoveragePct?: number | null;
  scoreBreakdown?: import("./claimPickScore").ClaimPickCard["scoreBreakdown"] | null;
  factorsAvailableCount?: number | null;
  factorsTotalCount?: number | null;
  valueTier?: import("./claimPickScore").ClaimPickCard["valueTier"] | null;
  valueTierLabel?: import("./claimPickScore").ClaimPickCard["valueTierLabel"] | null;
  valueTierPhrase?: string | null;
  whatsGood?: string[] | null;
  whatsNotGood?: string[] | null;
  record?: string | null;
  careerStarts?: number | null;
  ageAndRunway?: import("./claimPickScore").ClaimPickCard["ageAndRunway"];
  commercialValueEstimate?: import("./claimPickScore").ClaimPickCard["commercialValueEstimate"];
  salesHistory?: ClaimValue["salesHistory"] | null;
  salesHistoryText?: string | null;
  auctionSaleHistory?: ClaimAuctionSale[] | null;
  salesHistoryRows?: ClaimAuctionSale[] | null;
  earningsUsd?: number | null;
  salePriceUsd?: number | null;
  comps?: ClaimSaleComp[];
  saleComps?: ClaimSaleComp[];
  compCount?: number;
  sireSaleComps?: ClaimSaleComp[];
  auctionSales?: unknown;
  verifiedPhoto?: import("./horseVerifiedPhoto").ClaimPickPhoto | null;
  firstDamText?: string | null;
  firstDamLine?: string | null;
  compsStatus?: "ready" | "none" | "pending";
  classDrop?: boolean;
  breedingUpside?: boolean;
  hotScore?: number;
  matchReasons?: string[];
  broodmareSire?: string | null;
  sireBookNotes: string | null;
  riskNotes: string | null;
  trainer: string | null;
  jockey: string | null;
  stayblzProfileUrl: string | null;
  formfavCode: "gallops" | "harness" | null;
  valueEntryId: string | null;
  publishedBriefId: string | null;
  value: ClaimValue | null;
  scoutBrief: Record<string, unknown> | null;
}

/** Who is asking. `role` is the role this request acts with. `platformRole` is the account's real role. */
export interface ClaimGameActor {
  role?: string;
  platformRole?: string;
  email?: string;
  username?: string;
}

export interface ClaimGameStatus {
  available: boolean;
  hasAccess: boolean;
  hasConsent: boolean;
  hasPaymentMethod: boolean;
  includedInPro: boolean;
  complimentary: boolean;
  free: boolean;
  beta: boolean;
  planName: string;
  priceCents: number;
  priceFormatted: string;
  interval: string;
  consentVersion: string;
  consentText: string;
  billingReturnPath: string;
  billingDown: boolean;
}

const STAFF_ROLES = new Set(["admin", "superadmin"]);

/** Account emails that open Claim Game free. Unset or blank means nobody is on the list. */
export function complimentaryEmailList() {
  return (process.env.CLAIM_GAME_COMPLIMENTARY_EMAILS ?? "")
    .split(/[,;\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item));
}

export function isComplimentaryClaimGame(actor: ClaimGameActor | null | undefined) {
  if (!actor) return false;
  if (STAFF_ROLES.has(actor.role ?? "") || STAFF_ROLES.has(actor.platformRole ?? "")) return true;
  const allow = complimentaryEmailList();
  if (!allow.length) return false;
  const emails = [actor.email, actor.username]
    .map((value) => (value ?? "").trim().toLowerCase())
    .filter((value) => value.includes("@"));
  return emails.some((email) => allow.includes(email));
}

export function claimGamePriceCents() {
  const raw = (process.env.CLAIM_GAME_PRICE_CENTS ?? "").trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_PRICE_CENTS;
  const value = Number(raw);
  return value <= 1_000_000 ? value : DEFAULT_PRICE_CENTS;
}

export function formatMonthly(cents: number) {
  const dollars = cents / 100;
  const body = Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
  return `$${body}/month`;
}

/** Free while bugs are being refined. Unset, empty, or on keeps Claim Game free. */
export function claimGameFreeBeta() {
  const raw = (process.env.CLAIM_GAME_FREE ?? "on").trim().toLowerCase();
  return raw !== "off" && raw !== "0" && raw !== "false";
}

export const CLAIM_GAME_FREE_COPY =
  "Stayblz Claim Game is free right now while it is in beta and being refined. There is no billing and no monthly charge. It covers upcoming and active claiming entries only. Historical races are not charged.";

export function consentCopy(cents: number) {
  if (claimGameFreeBeta()) return CLAIM_GAME_FREE_COPY;
  return `Stayblz Claim Game is ${formatMonthly(cents)}, billed monthly. This is a Stayblz price. It covers upcoming and active claiming entries only. Historical races are not charged. I agree to this Stayblz price.`;
}

export function tierFor(price: number) {
  return TIERS.find((tier) => price >= tier.min && (tier.max == null || price <= tier.max)) ?? TIERS[TIERS.length - 1];
}

export function groupTiers(entries: BoardEntry[]) {
  const buckets = TIERS.map((tier) => ({ ...tier, entries: [] as BoardEntry[] }));
  for (const entry of entries) {
    if (entry.claimingPrice == null || entry.claimingPrice <= 0) continue;
    const tier = tierFor(entry.claimingPrice);
    const bucket = buckets.find((item) => item.id === tier.id);
    if (bucket) bucket.entries.push(entry);
  }
  return buckets
    .filter((bucket) => bucket.entries.length > 0)
    .map((bucket) => ({
      id: bucket.id,
      label: bucket.label,
      min: bucket.min,
      max: bucket.max,
      minPrice: bucket.min,
      maxPrice: bucket.max,
      entries: bucket.entries,
    }));
}

const VALUE_TIER_ORDER = ["$50k+", "$25k-$49k", "$10k-$24k", "Under $10k"] as const;
const VALUE_TIER_BOUNDS: Record<(typeof VALUE_TIER_ORDER)[number], { id: string; min: number | null; max: number | null }> = {
  "$50k+": { id: "50", min: 50000, max: null },
  "$25k-$49k": { id: "25", min: 25000, max: 49999 },
  "$10k-$24k": { id: "10", min: 10000, max: 24999 },
  "Under $10k": { id: "u10", min: null, max: 9999 },
};

export function groupValueTiers(entries: BoardEntry[]) {
  const valued = entries.filter((entry) => entry.value?.tier);
  valued.sort((a, b) => (a.value?.sortIndex ?? 0) - (b.value?.sortIndex ?? 0) || a.horseName.localeCompare(b.horseName));
  return VALUE_TIER_ORDER.flatMap((label) => {
    const rows = valued.filter((entry) => entry.value?.tier === label);
    if (!rows.length) return [];
    const bounds = VALUE_TIER_BOUNDS[label];
    return [{ id: bounds.id, label, min: bounds.min, max: bounds.max, minPrice: bounds.min, maxPrice: bounds.max, entries: rows }];
  });
}

export function addDays(iso: string, days: number) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function dayOf(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

export function isHistoricalRace(raceDate: string, today = utahToday()) {
  return raceDate < today;
}

/** True when the race date is before today on that track's local calendar. */
export function claimTargetIsPast(raceDate: string | null | undefined, trackName?: string | null) {
  const day = dayOf(raceDate);
  if (!day) return false;
  const zone = trackTimezone(trackName || "");
  const todayLocal = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(boardNow());
  return day < todayLocal;
}

/** Path ids may still contain `%7C` when a proxy leaves the horse key encoded. */
export function claimLookupId(raw: string) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed.includes("%")) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

const WATCH_PIPELINE = new Set(["new", "shortlisted", "watching", "claimed", "dismissed"]);

function watchPipelineStatus(row: Row | null | undefined) {
  const status = blank(row?.review_status, 20);
  return status && WATCH_PIPELINE.has(status) ? status : null;
}

export function claimHorseKey(name: string, raceDate: string, trackOrRef: string) {
  const fold = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  const track = canonicalTrack(trackOrRef)?.key ?? fold(trackOrRef).replace(/ /g, "-");
  return `${claimHorseToken(name) || fold(name)}|${raceDate}|${track}`.slice(0, 180);
}

function foldBoardToken(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}

function foldHorseToken(value: string) {
  return claimHorseToken(value) || foldBoardToken(value);
}

function trackToken(track: string | null, slug: string | null) {
  return canonicalTrack(track || "")?.key ?? canonicalTrack(slug || "")?.key ?? foldBoardToken(track || slug || "");
}

function boardDedupeKey(track: string | null, slug: string | null, raceDate: string, raceNumber: number | null, horseName: string) {
  return `${trackToken(track, slug)}|${raceDate}|${raceNumber ?? ""}|${foldHorseToken(horseName)}`;
}

function richerText(current: string | null | undefined, next: string | null | undefined) {
  const left = collapseRaceText(current) || "";
  const right = collapseRaceText(next) || "";
  if (!left) return right || null;
  if (!right) return left;
  const foldedLeft = left.toLowerCase();
  const foldedRight = right.toLowerCase();
  if (foldedRight.length > foldedLeft.length && foldedRight.includes(foldedLeft)) return right;
  if (foldedLeft.length > foldedRight.length && foldedLeft.includes(foldedRight)) return left;
  return left;
}

const NOT_CLAIMING_LABEL = "Not a claiming race";

function publishedPrice(value: unknown) {
  const direct = wholePrice(value);
  if (direct != null) return direct;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !/\d/.test(trimmed)) return null;
  return wholePrice(trimmed.replace(/[^0-9.]/g, ""));
}

function claimFacts(type: unknown, texts: unknown[], runnerPrice: number | null, racePrice: number | null) {
  const conditionText = texts.filter((part): part is string => typeof part === "string" && !!part.trim()).join(" ");
  const conditionPrice = claimingFromCondition(conditionText)?.price ?? claimingFromText(...texts)?.price ?? null;
  const resolved = resolveClaiming({ type, texts, runnerPrices: [runnerPrice] });
  const explicit = runnerPrice ?? racePrice;
  const isClaiming = resolved.isClaiming || explicit != null || conditionPrice != null;
  const price = isClaiming ? (explicit ?? resolved.race.price ?? conditionPrice) : null;
  return { isClaiming, price: price != null && price > 0 ? price : null };
}

function programOf(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 40) return String(value);
    const text = blank(value, 8);
    if (text && /^[0-9]{1,2}[A-Za-z]?$/.test(text)) return text.toUpperCase();
  }
  return null;
}

function postOf(value: unknown) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 40 ? number : null;
}

function morningOf(...values: unknown[]) {
  for (const value of values) {
    const text = blank(value, 20);
    if (!text) continue;
    const match = text.match(/\d{1,3}\s*[/-]\s*\d{1,2}/);
    if (match) return match[0].replace(/\s+/g, "");
  }
  return null;
}

function surfaceOf(...values: unknown[]) {
  for (const value of values) {
    const text = blank(value, 40);
    if (text && /^(?:dirt|turf|synthetic|all[- ]weather|inner turf|outer turf)$/i.test(text)) return text;
  }
  return null;
}

function distanceOf(value: unknown, unit?: unknown) {
  const text = blank(value, 40);
  if (text && /\d/.test(text) && /furlong|mile|yard|meter|\b[fmy]\b/i.test(text)) return text;
  const amount = typeof value === "number" ? value : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : Number.NaN;
  const unitText = blank(unit, 20);
  if (!Number.isFinite(amount) || amount <= 0 || !unitText) return null;
  const shown = Number.isInteger(amount) ? String(amount) : String(amount);
  return `${shown} ${unitText}`.slice(0, 40);
}

function named(...values: unknown[]) {
  for (const value of values) {
    const text = blank(value, 120);
    if (text) return text;
  }
  return null;
}

function aheadRaces(value: unknown): Row[] {
  if (Array.isArray(value)) return value.filter((row) => row && typeof row === "object") as Row[];
  if (typeof value === "string") {
    try {
      return aheadRaces(JSON.parse(value));
    } catch {
      return [];
    }
  }
  return [];
}

export function hashIp(ip: string | null) {
  if (!ip || ip === "unknown") return null;
  return createHash("sha256").update(ip).digest("hex");
}

function blank(value: unknown, max: number): string | null {
  const text = sanitizeClaimText(value);
  if (!text) return null;
  return text.slice(0, max);
}

function objectOf(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

function textList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}") && !trimmed.startsWith("{[")) {
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    } catch {
      return [];
    }
  }
  return [];
}

function jsonArray(value: unknown) {
  return JSON.stringify(textList(value));
}

function httpsOrNull(value: unknown) {
  const url = blank(value, 500);
  if (!url) return null;
  return url.startsWith("https://") ? url : undefined;
}

function wholePrice(value: unknown) {
  const amount = moneyAmount(value);
  if (amount == null || amount > 2_000_000_000) return null;
  return amount;
}

function priceInClaimingColumn(value: unknown) {
  const text = blank(value, 80);
  if (!text) return null;
  const parsed = claimingFromText(text);
  if (parsed?.price) return parsed.price;
  const bare = text.match(/\$?\s*(\d{1,3}(?:,\d{3})+|\d{4,7})/);
  if (!bare) return null;
  const amount = wholePrice(bare[1].replace(/,/g, ""));
  return amount != null && amount >= 1000 ? amount : null;
}

function firstMoney(source: Row, keys: string[]) {
  for (const key of keys) {
    if (key in source) {
      const amount = wholePrice(source[key]);
      if (amount != null) return amount;
    }
  }
  return null;
}

function joined(parts: unknown[]) {
  return parts.filter((part) => typeof part === "string" && part.trim()).join(" ");
}

function isOptionalClaim(...parts: unknown[]) {
  return /optional\s+claim|\bocl\b/i.test(joined(parts));
}

function isMaidenClaim(...parts: unknown[]) {
  return /\bmaiden\b|\bmcl\b/i.test(joined(parts));
}

export function claimingLabelFor(price: number, optional: boolean, maiden: boolean) {
  const money = `$${price.toLocaleString("en-US")}`;
  if (optional && maiden) return `CLAIM FOR ${money} (maiden-optional tag)`;
  if (optional) return `CLAIM FOR ${money} (optional claiming)`;
  return `CLAIM FOR ${money}`;
}

const OPTIONAL_NOTE = "Optional claiming. Confirm the horse is entered to be claimed.";
const ARCHIVE_NOTE = "Seen in an earlier archived entry.";

function closedStatus(status: unknown, abandoned: unknown) {
  if (abandoned === true) return true;
  return CLOSED.has(String(status ?? "").trim().toLowerCase());
}

function refOf(details: Row) {
  return blank(details.horse_refno ?? details.horseRefno ?? details.refno ?? details.referenceNumber, 40);
}

function damSireOf(details: Row, fallback?: unknown) {
  return blank(details.damSire ?? details.dam_sire ?? details.damsire ?? fallback, 120);
}

function equibaseOf(details: Row) {
  const url = details.equibaseUrl ?? details.equibase_url ?? details.equibase;
  const parsed = httpsOrNull(url);
  return parsed === undefined ? null : parsed;
}

function notCheckedList(raw: unknown, watch: Row | null) {
  const published = textList(raw)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^[a-z][a-z0-9_-]{1,20}$/.test(item))
    .slice(0, 8);
  let list = published.length ? published : ["sales", "vet"];
  if (watch?.sales_checked === true) list = list.filter((item) => item !== "sales");
  if (watch?.vet_checked === true) list = list.filter((item) => item !== "vet");
  return list;
}

function fill(entry: BoardEntry, patch: Partial<BoardEntry>) {
  const keys = Object.keys(patch) as (keyof BoardEntry)[];
  for (const key of keys) {
    const next = patch[key];
    if (next == null || next === "") continue;
    const current = entry[key];
    if (current == null || current === "" || (Array.isArray(current) && current.length === 0 && Array.isArray(next))) {
      (entry as unknown as Row)[key] = next;
    }
  }
}

function mergeEntry(existing: BoardEntry, entry: BoardEntry) {
  if (entryRichness(entry) > entryRichness(existing)) {
    const keep = { ...existing };
    Object.assign(existing, entry);
    fill(existing, keep);
  } else {
    fill(existing, entry);
  }
  if (foldHorseToken(existing.horseName) === foldHorseToken(entry.horseName)) {
    existing.horseName = displayHorseName(existing.horseName) || existing.horseName;
  }
  if (existing.sire && entry.sire && sireNameKey(existing.sire) === sireNameKey(entry.sire)) {
    existing.sire = canonicalSireName([existing.sire, entry.sire]);
  }
  existing.raceType = richerText(existing.raceType, entry.raceType);
  existing.raceConditions = richerText(existing.raceConditions, entry.raceConditions);
  const races = distinctRaceConditions(existing.raceType, existing.raceConditions);
  existing.raceType = races.raceType;
  existing.raceConditions = races.raceConditions;
  if (entry.reEntered) existing.reEntered = true;
  if (entry.isOptionalClaiming) {
    existing.isOptionalClaiming = true;
    existing.optionalClaimingNote = existing.optionalClaimingNote ?? entry.optionalClaimingNote;
  }
  if (entry.claimingPrice != null && entry.claimingPrice > 0) {
    if (existing.claimingPrice == null || existing.claimingPrice <= 0) {
      existing.claimingPrice = entry.claimingPrice;
      existing.claimingLabel = entry.claimingLabel;
    }
    existing.isClaiming = true;
    if (existing.claimingLabel === NOT_CLAIMING_LABEL) existing.claimingLabel = entry.claimingLabel;
  } else if (entry.isClaiming && !existing.isClaiming && existing.claimingPrice == null) {
    existing.isClaiming = true;
    existing.claimingLabel = entry.claimingLabel || "Claiming";
  }
  if (entry.ownBlackType) {
    existing.ownBlackType = true;
    existing.ownBlackTypeText = existing.ownBlackTypeText || entry.ownBlackTypeText;
  }
  if (entry.damBlackType) {
    existing.damBlackType = true;
    existing.damBlackTypeText = existing.damBlackTypeText || entry.damBlackTypeText;
  }
  const shown = shownTrackName(existing.trackName, existing.trackSlug) ?? shownTrackName(entry.trackName, entry.trackSlug);
  if (shown) existing.trackName = shown;
  stampTrackZone(existing);
}

/**
 * One row per horse, date, canonical track, and race number.
 * A row with no race number joins the numbered start for that horse and track.
 * Two numbered races stay separate. Blank fields are filled from the later row,
 * and a longer race type replaces a shorter one it already contains.
 */
export function dedupeClaimEntries(entries: BoardEntry[]): BoardEntry[] {
  const strict = new Map<string, BoardEntry>();
  const loose = new Map<string, BoardEntry | "conflict">();
  const out: BoardEntry[] = [];
  for (const entry of entries) {
    const shown = shownTrackName(entry.trackName, entry.trackSlug);
    if (shown) entry.trackName = shown;
    const trackKey = trackToken(entry.trackName, entry.trackSlug);
    const horse = foldHorseToken(entry.horseName);
    if (!horse || !entry.raceDate || !trackKey) {
      out.push(entry);
      continue;
    }
    const base = `${horse}|${entry.raceDate}|${trackKey}`;
    const race = entry.raceNumber == null ? "" : String(entry.raceNumber);
    let existing = strict.get(`${base}|${race}`);
    if (!existing && entry.raceNumber != null) {
      const open = strict.get(`${base}|`);
      if (open && open.raceNumber == null) existing = open;
    }
    if (!existing) {
      const hit = loose.get(base);
      if (hit && hit !== "conflict" && (hit.raceNumber == null || entry.raceNumber == null || hit.raceNumber === entry.raceNumber)) existing = hit;
    }
    if (!existing) {
      strict.set(`${base}|${race}`, entry);
      const prev = loose.get(base);
      if (!prev) loose.set(base, entry);
      else if (prev !== "conflict" && prev.raceNumber != null && entry.raceNumber != null && prev.raceNumber !== entry.raceNumber) loose.set(base, "conflict");
      out.push(entry);
      continue;
    }
    mergeEntry(existing, entry);
    if (existing.raceNumber != null) strict.delete(`${base}|`);
    strict.set(`${base}|${existing.raceNumber ?? ""}`, existing);
    const prev = loose.get(base);
    if (prev === "conflict") continue;
    if (prev && prev !== existing && prev.raceNumber != null && existing.raceNumber != null && prev.raceNumber !== existing.raceNumber) loose.set(base, "conflict");
    else loose.set(base, existing);
  }
  return out;
}

async function rows(table: string, build: (query: ReturnType<typeof supabase.from>) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build(supabase.from(table));
  if (result.error) {
    if (schemaMissing(result.error)) {
      warnOnce(`claim-game-${table}`, `[claim-game] ${table} is not available yet.`);
      return { rows: [] as Row[], missing: true };
    }
    warnOnce(`claim-game-${table}-error`, `[claim-game] ${table} could not be read.`);
    return { rows: [] as Row[], missing: false };
  }
  return { rows: (result.data ?? []) as Row[], missing: false };
}

function aheadMemoryRow(card: AheadCard): Row {
  return {
    race_date: card.date,
    code: card.code,
    track_slug: card.slug,
    country: card.country,
    track_name: card.track,
    races: card.races,
    fetched_at: new Date(card.at).toISOString(),
  };
}

function aheadRowKey(row: Row) {
  return `${String(row.code ?? "")}|${String(row.track_slug ?? "")}|${dayOf(row.race_date) ?? ""}`;
}

/** Memory wins on the same track and day. A card that only exists in one place is kept. */
function mergeAheadRows(stored: Row[], memory: Row[]) {
  const byKey = new Map<string, Row>();
  for (const row of stored) byKey.set(aheadRowKey(row), row);
  for (const row of memory) {
    const key = aheadRowKey(row);
    if (key === "||" || key.startsWith("|") || key.endsWith("|")) continue;
    byKey.set(key, row);
  }
  return [...byKey.values()];
}

/** Entries-ahead cards are optional until BE #202's migration is applied. Never fail the board. */
async function loadAheadCards(today: string, through: string) {
  let stored = { rows: [] as Row[], missing: true };
  try {
    stored = await rows("entries_ahead_cards", (query) => query.select(AHEAD_COLUMNS).gte("race_date", today).lte("race_date", through).limit(2000));
  } catch (error) {
    if (schemaMissing(error as { code?: string; message?: string })) {
      warnOnce("claim-game-entries_ahead_cards", "[claim-game] entries_ahead_cards is not available yet.");
    } else {
      warnOnce("claim-game-entries_ahead_cards-error", "[claim-game] entries_ahead_cards could not be read.");
    }
  }
  const memory = listAheadCards(today, through).map(aheadMemoryRow);
  return { rows: mergeAheadRows(stored.rows, memory), missing: stored.missing && memory.length === 0 };
}

/** Upcoming FormFav index meetings, used when the catalog entries have not been written yet. */
function indexWindowRows(today: string, through: string) {
  const cards: Row[] = [];
  const entries: Row[] = [];
  for (let date = today; date <= through; date = addDays(date, 1)) {
    const meetings = indexedMeetings(date);
    if (!meetings?.length) continue;
    for (const meeting of meetings) {
      if (!meeting.slug || (meeting.country !== "us" && meeting.country !== "ca")) continue;
      for (const race of meeting.races) {
        if (!Number.isInteger(race.number) || race.abandoned || closedStatus(race.status, race.abandoned)) continue;
        const price = wholePrice(race.claimingPrice);
        cards.push({
          code: meeting.code,
          race_date: date,
          slug: meeting.slug,
          race_number: race.number,
          track: meeting.track,
          status: race.status,
          abandoned: false,
          claiming: price != null ? `$${price.toLocaleString("en-US")}` : null,
          race_class: race.raceClass ?? null,
          race_name: race.name ?? null,
          conditions: null,
          condition: null,
          details: price != null ? { claimingPrice: price } : {},
          prize_money: race.purse ?? null,
          country: meeting.country,
          start_time: race.startTime,
          distance: race.distance ?? null,
          timezone: "America/New_York",
        });
        for (const runner of race.runners) {
          if (!runner.name || runner.scratched) continue;
          const runnerPrice = wholePrice(runner.claimingPrice);
          entries.push({
            horse_key: `index|${meeting.code}|${runner.name.trim().toLowerCase()}`,
            horse_name: runner.name,
            race_date: date,
            code: meeting.code,
            slug: meeting.slug,
            race_number: race.number,
            scratched: false,
            details: runnerPrice != null ? { claimingPrice: runnerPrice } : {},
            sire: null,
            dam: null,
            sex: null,
            age: null,
            program: runner.number != null ? String(runner.number) : null,
            jockey_name: runner.jockey,
            trainer_name: runner.trainer,
          });
        }
      }
    }
  }
  return { cards, entries };
}

const IN_BATCH = 100;
const PAGE = 1000;

async function rowsIn(table: string, column: string, values: string[], fields: string, cap: number, order = "id") {
  const collected: Row[] = [];
  const chunks: string[][] = [];
  for (let index = 0; index < values.length; index += IN_BATCH) chunks.push(values.slice(index, index + IN_BATCH));
  for (let index = 0; index < chunks.length; index += 3) {
    const group = chunks.slice(index, index + 3);
    const pages = await Promise.all(group.map(async (chunk) => {
      const rowsForChunk: Row[] = [];
      for (let from = 0; from < cap; from += PAGE) {
        const result = await rows(table, (query) =>
          query.select(fields).in(column, chunk).order(order).range(from, Math.min(from + PAGE, cap) - 1),
        );
        if (result.missing) return { rows: [] as Row[], missing: true };
        rowsForChunk.push(...result.rows);
        if (result.rows.length < PAGE) break;
      }
      return { rows: rowsForChunk, missing: false };
    }));
    for (const page of pages) {
      if (page.missing) return { rows: [] as Row[], missing: true };
      collected.push(...page.rows);
    }
  }
  return { rows: collected.slice(0, cap), missing: false };
}

async function paymentOnFile(userId: string) {
  try {
    const status = await hasActivePaymentMethod(userId);
    return { hasPaymentMethod: status.hasPaymentMethodOnFile, billingDown: false };
  } catch (error) {
    if (error instanceof BillingError) return { hasPaymentMethod: false, billingDown: error.code === "billing_unavailable" };
    throw error;
  }
}

async function proSubscription(userId: string) {
  const found = await supabase
    .from("billing_subscriptions")
    .select("plan_id,family,status,interval")
    .eq("account_id", userId)
    .in("status", ["trialing", "active", "past_due"])
    .limit(20);
  if (found.error || !found.data?.length) return null;
  const subs = found.data as Row[];
  const ids = [...new Set(subs.map((row) => String(row.plan_id ?? "")).filter(Boolean))];
  let catalog: Row[] = [];
  if (ids.length) {
    const plans = await supabase.from("billing_catalog").select("id,family,name,features,interval").in("id", ids).limit(20);
    if (!plans.error) catalog = (plans.data ?? []) as Row[];
  }
  for (const row of subs) {
    const plan = catalog.find((item) => item.id === row.plan_id);
    const features = textList(plan?.features);
    const family = String(plan?.family ?? row.family ?? "");
    const id = String(row.plan_id ?? "");
    const included = family === "pro" || id === "stayblz_pro" || id === "claim_game_pro" || features.includes("pro") || features.includes("claim_game");
    if (!included) continue;
    return {
      interval: String(plan?.interval ?? row.interval ?? "month"),
      name: CLAIM_GAME_PRO_NAME,
    };
  }
  return null;
}

function statusFrom(input: {
  available: boolean;
  hasConsent: boolean;
  hasPaymentMethod: boolean;
  includedInPro: boolean;
  interval: string;
  billingDown: boolean;
  complimentary: boolean;
}): ClaimGameStatus {
  const free = claimGameFreeBeta();
  const cents = free ? 0 : claimGamePriceCents();
  const granted = input.available && (input.complimentary || free);
  const hasConsent = input.hasConsent || granted;
  const hasUnlock = input.hasPaymentMethod || input.includedInPro || granted;
  return {
    available: input.available,
    hasAccess: input.available && hasUnlock && hasConsent,
    hasConsent,
    hasPaymentMethod: input.hasPaymentMethod,
    includedInPro: input.includedInPro,
    complimentary: input.complimentary,
    free: free && input.available,
    beta: free,
    planName: CLAIM_GAME_PLAN_NAME,
    priceCents: cents,
    priceFormatted: free ? "Free" : formatMonthly(claimGamePriceCents()),
    interval: free ? "free" : "month",
    consentVersion: CLAIM_GAME_CONSENT_VERSION,
    consentText: consentCopy(cents),
    billingReturnPath: BILLING_RETURN_PATH,
    billingDown: free ? false : input.billingDown,
  };
}

export function publicStatus(status: ClaimGameStatus) {
  return {
    available: status.available,
    hasAccess: status.hasAccess,
    hasConsent: status.hasConsent,
    hasPaymentMethod: status.hasPaymentMethod,
    includedInPro: status.includedInPro,
    complimentary: status.complimentary,
    free: status.free,
    beta: status.beta,
    planName: status.planName,
    priceCents: status.priceCents,
    priceFormatted: status.priceFormatted,
    interval: status.interval,
    consentVersion: status.consentVersion,
    consentText: status.consentText,
    billingReturnPath: status.billingReturnPath,
  };
}

const lastGoodStatus = new Map<string, ClaimGameStatus>();

async function readConsentProbe(userId: string, complimentary: boolean) {
  const columns = complimentary ? "id" : "id,consent_version,price_cents,currency";
  const limit = complimentary ? 1 : 20;
  try {
    return await supabase.from("claim_game_consents").select(columns).eq("user_id", userId).limit(limit);
  } catch (error) {
    return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

function rememberGoodStatus(userId: string, status: ClaimGameStatus) {
  if (status.available) lastGoodStatus.set(userId, status);
  else lastGoodStatus.delete(userId);
  return status;
}

function transientClaimGameStatus(
  userId: string,
  complimentary: boolean,
  payment?: { hasPaymentMethod: boolean; billingDown: boolean },
  pro?: { interval: string } | null,
): ClaimGameStatus {
  const kept = lastGoodStatus.get(userId);
  if (kept && kept.available && (kept.hasAccess || !claimGameFreeBeta())) return kept;
  // A signed-in member already reached this request. A slow or failed consent
  // read must not bounce them to 402 CONSENT_REQUIRED or a dead-end error.
  return statusFrom({
    available: true,
    hasConsent: true,
    hasPaymentMethod: payment?.hasPaymentMethod ?? complimentary,
    includedInPro: !!pro,
    interval: pro?.interval ?? "month",
    billingDown: false,
    complimentary,
  });
}

const STATUS_READ_MS = process.env.NODE_ENV === "test" ? 2_000 : 180;
const statusInflight = new Map<string, Promise<ClaimGameStatus>>();

export async function loadStatus(userId: string, actor?: ClaimGameActor): Promise<ClaimGameStatus> {
  const complimentary = isComplimentaryClaimGame(actor);
  const inflightKey = `${userId}:${actor?.role ?? ""}:${actor?.platformRole ?? ""}`;
  const pending = statusInflight.get(inflightKey);
  if (pending) return pending;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const job = (async () => {
    try {
      return await Promise.race([
        withDatabaseDeadline(STATUS_READ_MS, () => loadStatusUncapped(userId, actor)),
        new Promise<ClaimGameStatus>((resolve) => {
          timer = setTimeout(() => resolve(transientClaimGameStatus(userId, complimentary)), STATUS_READ_MS);
        }),
      ]);
    } catch {
      warnOnce("claim-game-status-error", "[claim-game] status could not be read.");
      return transientClaimGameStatus(userId, complimentary);
    } finally {
      if (timer) clearTimeout(timer);
    }
  })().finally(() => {
    if (statusInflight.get(inflightKey) === job) statusInflight.delete(inflightKey);
  });
  statusInflight.set(inflightKey, job);
  return job;
}

async function loadStatusUncapped(userId: string, actor?: ClaimGameActor): Promise<ClaimGameStatus> {
  const complimentary = isComplimentaryClaimGame(actor);
  const free = claimGameFreeBeta();
  try {
    if (complimentary || free) {
      const [payment, pro, probe] = await Promise.all([
        paymentOnFile(userId),
        proSubscription(userId),
        readConsentProbe(userId, true),
      ]);
      if (probe.error) {
        if (schemaMissing(probe.error)) {
          lastGoodStatus.delete(userId);
          return statusFrom({
            available: false,
            hasConsent: false,
            hasPaymentMethod: payment.hasPaymentMethod,
            includedInPro: !!pro,
            interval: pro?.interval ?? "month",
            billingDown: false,
            complimentary,
          });
        }
        warnOnce("claim-game-consents-error", "[claim-game] consent records could not be read.");
        return transientClaimGameStatus(userId, complimentary, payment, pro);
      }
      return rememberGoodStatus(userId, statusFrom({
        available: true,
        hasConsent: true,
        hasPaymentMethod: payment.hasPaymentMethod,
        includedInPro: !!pro,
        interval: pro?.interval ?? "month",
        billingDown: false,
        complimentary,
      }));
    }
    const [payment, pro, firstProbe] = await Promise.all([
      paymentOnFile(userId),
      proSubscription(userId),
      readConsentProbe(userId, false),
    ]);
    const probe = firstProbe;
    if (probe.error) {
      if (schemaMissing(probe.error)) {
        lastGoodStatus.delete(userId);
        return statusFrom({
          available: false,
          hasConsent: false,
          hasPaymentMethod: payment.hasPaymentMethod,
          includedInPro: !!pro,
          interval: pro?.interval ?? "month",
          billingDown: payment.billingDown,
          complimentary,
        });
      }
      warnOnce("claim-game-consents-error", "[claim-game] consent records could not be read.");
      return transientClaimGameStatus(userId, complimentary, payment, pro);
    }
    const cents = claimGamePriceCents();
    const rows = (probe.data ?? []) as Row[];
    const hasConsent = rows.some(
      (row) => row.consent_version === CLAIM_GAME_CONSENT_VERSION && Number(row.price_cents) === cents && row.currency === "usd",
    );
    return rememberGoodStatus(userId, statusFrom({
      available: true,
      hasConsent,
      hasPaymentMethod: payment.hasPaymentMethod,
      includedInPro: !!pro,
      interval: pro?.interval ?? "month",
      billingDown: payment.billingDown,
      complimentary,
    }));
  } catch {
    warnOnce("claim-game-status-error", "[claim-game] status could not be read.");
    return transientClaimGameStatus(userId, complimentary);
  }
}

export function assertUnlocked(status: ClaimGameStatus) {
  if (!status.available) throw new ClaimGameUnavailable();
  if ((status.complimentary || status.free || claimGameFreeBeta()) && status.hasAccess) return;
  if (status.billingDown && !status.includedInPro) {
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  }
  if (!status.hasPaymentMethod && !status.includedInPro) {
    const error = new BillingError(402, PAYMENT_REQUIRED_BODY.code, PAYMENT_REQUIRED_BODY.error);
    (error as BillingError & { body: typeof PAYMENT_REQUIRED_BODY }).body = PAYMENT_REQUIRED_BODY;
    throw error;
  }
  if (!status.hasConsent) {
    throw new BillingError(402, "CONSENT_REQUIRED", "Approve the Stayblz Claim Game price before opening the board.", publicStatus(status));
  }
}

export async function recordConsent(userId: string, ip: string | null, userAgent: string | null, actor?: ClaimGameActor) {
  const status = await loadStatus(userId, actor);
  if (!status.available) throw new ClaimGameUnavailable();
  if ((status.complimentary || status.free || claimGameFreeBeta()) && status.hasAccess) return status;
  if (status.billingDown && !status.includedInPro) {
    throw new BillingError(503, "billing_unavailable", "Billing is temporarily unavailable. Please try again.");
  }
  if (!status.hasPaymentMethod && !status.includedInPro) {
    const error = new BillingError(402, PAYMENT_REQUIRED_BODY.code, PAYMENT_REQUIRED_BODY.error);
    (error as BillingError & { body: typeof PAYMENT_REQUIRED_BODY }).body = PAYMENT_REQUIRED_BODY;
    throw error;
  }
  const { error } = await supabase.from("claim_game_consents").insert({
    user_id: userId,
    consent_version: status.consentVersion,
    price_cents: status.priceCents,
    currency: "usd",
    consent_text: status.consentText,
    ip_hash: hashIp(ip),
    user_agent: blank(userAgent, 300),
  });
  if (error) {
    if (schemaMissing(error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("The approval couldn't be saved. Try again.");
  }
  return loadStatus(userId);
}

export function profileView(row: Row | null) {
  return {
    minClaimPrice: row?.min_claim_price ?? null,
    maxClaimPrice: row?.max_claim_price ?? null,
    sexFilter: row?.sex_filter ?? null,
    targetStallion: row?.target_stallion ?? null,
    tracks: textList(row?.tracks),
    notifyOnMatch: row?.notify_on_match === true,
    notifyBeforePost: row?.notify_before_post === true,
    updatedAt: row?.updated_at ?? null,
  };
}

export async function loadProfile(userId: string) {
  const { data, error } = await supabase.from("claim_game_profiles").select("*").eq("user_id", userId).maybeSingle();
  if (error) {
    if (schemaMissing(error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  return profileView((data as Row | null) ?? null);
}

export function profileInput(body: Row) {
  const min = body.minClaimPrice == null || body.minClaimPrice === "" ? null : Number(body.minClaimPrice);
  const max = body.maxClaimPrice == null || body.maxClaimPrice === "" ? null : Number(body.maxClaimPrice);
  if (min != null && (!Number.isInteger(min) || min < 0 || min > 2_000_000_000)) return null;
  if (max != null && (!Number.isInteger(max) || max < 0 || max > 2_000_000_000)) return null;
  if (min != null && max != null && min > max) return null;
  const tracks = Array.isArray(body.tracks) ? body.tracks : [];
  const names = [...new Set(tracks.map((track) => blank(track, 80)).filter((track): track is string => !!track))].slice(0, 40);
  return {
    min_claim_price: min,
    max_claim_price: max,
    sex_filter: blank(body.sexFilter, 40),
    target_stallion: blank(body.targetStallion, 80),
    tracks: JSON.stringify(names),
    notify_on_match: body.notifyOnMatch === true,
    notify_before_post: body.notifyBeforePost === true,
    updated_at: new Date().toISOString(),
  };
}

export async function saveProfile(userId: string, body: Row) {
  const input = profileInput(body);
  if (!input) return { error: "Check the claiming prices, sex, stallion, and tracks.", code: "profile_invalid" as const };
  const saved = await supabase
    .from("claim_game_profiles")
    .upsert({ user_id: userId, ...input }, { onConflict: "user_id" })
    .select("*")
    .single();
  if (saved.error || !saved.data) {
    if (schemaMissing(saved.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("The scouting profile couldn't be saved. Try again.");
  }
  return { profile: profileView(saved.data as Row) };
}

export function watchView(row: Row, extra: Row = {}) {
  const alertOn = row.alert_before_post === true;
  const entryId = extra.entryId ?? extra.valueEntryId ?? row.horse_key ?? row.id;
  return {
    id: row.id,
    userId: row.user_id,
    horseKey: row.horse_key,
    horseName: row.horse_name,
    raceDate: dayOf(row.race_date),
    trackName: row.track_name ?? null,
    raceNumber: row.race_number ?? null,
    claimingPrice: row.claiming_price ?? null,
    sire: row.sire ?? null,
    dam: row.dam ?? null,
    damSire: row.dam_sire ?? null,
    equibaseUrl: row.equibase_url ?? null,
    scoutNotes: row.scout_notes ?? null,
    notes: row.scout_notes ?? null,
    crossNote: row.cross_note ?? null,
    salesChecked: row.sales_checked === true,
    vetChecked: row.vet_checked === true,
    alertBeforePost: alertOn,
    postTimeAlert: alertOn,
    alert: alertOn,
    entryId,
    valueEntryId: extra.valueEntryId ?? null,
    scoutBriefId: extra.scoutBriefId ?? extra.valueEntryId ?? null,
    status: extra.status ?? "watching",
    reviewStatus: extra.status ?? "watching",
    watching: true,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function boolish(value: unknown) {
  if (value === true || value === "true" || value === 1 || value === "1") return true;
  if (value === false || value === "false" || value === 0 || value === "0") return false;
  return null;
}

function alertFromBody(body: Row) {
  if (body.alertBeforePost !== undefined) return boolish(body.alertBeforePost);
  if (body.postTimeAlert !== undefined) return boolish(body.postTimeAlert);
  if (body.alert !== undefined) return boolish(body.alert);
  if (body.alertOn !== undefined) return boolish(body.alertOn);
  return undefined;
}

function wantsUnwatch(body: Row) {
  return body.watch === false || body.watching === false || body.remove === true || body.unwatch === true || body.on === false;
}

function wantsWatchOff(body: Row) {
  if (wantsUnwatch(body)) return true;
  if (body.keepWatch === true || body.alertOnly === true) return false;
  const alert = alertFromBody(body);
  if (alert !== false) return false;
  return body.postTimeAlert !== undefined && body.alertBeforePost === undefined && body.notes === undefined && body.scoutNotes === undefined;
}

async function valueLinkForHorseKey(horseKey: string) {
  const { findValueEntry } = await import("./claimGameValue.js");
  const found = await findValueEntry(horseKey);
  if (found.missing || !found.row) return { valueEntryId: null as string | null, status: null as string | null };
  return { valueEntryId: String(found.row.id), status: null as string | null };
}

async function enrichWatch(userId: string, row: Row) {
  const link = await valueLinkForHorseKey(String(row.horse_key ?? ""));
  let status = watchPipelineStatus(row) ?? "watching";
  if (link.valueEntryId) {
    const { loadBoardActions } = await import("./claimGameValue.js");
    const actions = await loadBoardActions(userId);
    const action = actions.get(link.valueEntryId);
    if (action?.review_status) status = String(action.review_status);
  }
  return watchView(row, {
    entryId: link.valueEntryId ?? row.horse_key,
    valueEntryId: link.valueEntryId,
    scoutBriefId: link.valueEntryId,
    status,
  });
}

function looksLikeUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function findWatchRow(userId: string, id: string) {
  const key = String(id ?? "").trim();
  if (!key) return null;
  if (looksLikeUuid(key)) {
    const byId = await supabase.from("claim_game_watchlist").select("*").eq("id", key).eq("user_id", userId).maybeSingle();
    if (byId.error) {
      if (schemaMissing(byId.error)) throw new ClaimGameUnavailable();
      throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
    }
    if (byId.data) return byId.data as Row;
  }
  const byKey = await supabase.from("claim_game_watchlist").select("*").eq("horse_key", key).eq("user_id", userId).maybeSingle();
  if (byKey.error) {
    if (schemaMissing(byKey.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  if (byKey.data) return byKey.data as Row;
  const { findValueEntry } = await import("./claimGameValue.js");
  const found = await findValueEntry(key);
  if (found.missing || !found.row) return null;
  const byEntry = await supabase.from("claim_game_watchlist").select("*").eq("horse_key", String(found.row.entry_key)).eq("user_id", userId).maybeSingle();
  if (byEntry.error) {
    if (schemaMissing(byEntry.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  return (byEntry.data as Row | null) ?? null;
}

function watchFields(body: Row, partial: boolean) {
  const raceDate = body.raceDate == null && partial ? undefined : dayOf(body.raceDate);
  if (!partial && !raceDate) return { error: "Enter the race date.", code: "race_date_required" as const };
  if (raceDate && !/^\d{4}-\d{2}-\d{2}$/.test(raceDate)) return { error: "Enter the race date.", code: "race_date_required" as const };
  if (raceDate && isHistoricalRace(raceDate)) {
    return {
      error: "Claim Game is for upcoming races. Historical races are not charged and cannot be saved.",
      code: "historical_race" as const,
    };
  }
  const horseName = body.horseName == null && partial ? undefined : blank(body.horseName, 120);
  if (!partial && !horseName) return { error: "Enter the horse.", code: "horse_required" as const };
  const trackSource = body.trackName !== undefined ? body.trackName : body.track;
  const trackName = trackSource == null && partial ? undefined : blank(trackSource, 120);
  const price = body.claimingPrice == null || body.claimingPrice === "" ? (partial ? undefined : null) : wholePrice(body.claimingPrice);
  if (body.claimingPrice != null && body.claimingPrice !== "" && price == null) {
    return { error: "That claiming price is not a number we can store.", code: "claiming_price_invalid" as const };
  }
  const equibase = body.equibaseUrl == null || body.equibaseUrl === "" ? (partial ? undefined : null) : httpsOrNull(body.equibaseUrl);
  if (body.equibaseUrl != null && body.equibaseUrl !== "" && equibase === undefined) {
    return { error: "An Equibase link has to start with https://.", code: "invalid_url" as const };
  }
  const raceNumber = body.raceNumber == null || body.raceNumber === "" ? (partial ? undefined : null) : Number(body.raceNumber);
  if (raceNumber != null && (!Number.isInteger(raceNumber) || raceNumber < 1 || raceNumber > 99)) {
    return { error: "Enter the race number.", code: "race_number_invalid" as const };
  }
  const fields: Row = { updated_at: new Date().toISOString() };
  if (horseName !== undefined) fields.horse_name = horseName;
  if (raceDate !== undefined && raceDate) fields.race_date = raceDate;
  if (trackName !== undefined) fields.track_name = trackName;
  if (raceNumber !== undefined) fields.race_number = raceNumber;
  if (price !== undefined) fields.claiming_price = price;
  if (body.sire !== undefined || !partial) fields.sire = blank(body.sire, 120);
  if (body.dam !== undefined || !partial) fields.dam = blank(body.dam, 120);
  if (body.damSire !== undefined || !partial) fields.dam_sire = blank(body.damSire, 120);
  if (equibase !== undefined) fields.equibase_url = equibase;
  const notes = body.scoutNotes !== undefined ? body.scoutNotes : body.notes;
  const cross = body.crossNote !== undefined ? body.crossNote : body.stallionCrossNote;
  const alert = alertFromBody(body);
  if (notes !== undefined || !partial) fields.scout_notes = blank(notes, 2000);
  if (cross !== undefined || !partial) fields.cross_note = blank(cross, 2000);
  if (body.salesChecked !== undefined || !partial) fields.sales_checked = body.salesChecked === true;
  if (body.vetChecked !== undefined || !partial) fields.vet_checked = body.vetChecked === true;
  if (alert !== undefined || !partial) fields.alert_before_post = alert === true;
  return { fields };
}

export async function listWatchlist(userId: string) {
  let listed = await supabase.from("claim_game_watchlist").select("*").eq("user_id", userId).order("race_date").limit(500);
  if (listed.error && !schemaMissing(listed.error)) {
    listed = await supabase.from("claim_game_watchlist").select("*").eq("user_id", userId).order("race_date").limit(500);
  }
  const { data, error } = listed;
  if (error) {
    if (schemaMissing(error)) throw new ClaimGameUnavailable();
    warnOnce("claim-game-watchlist-read", "[claim-game] watchlist could not be read.");
    return [];
  }
  const rows = (data ?? []) as Row[];
  if (!rows.length) return [];
  const keys = [...new Set(rows.map((row) => String(row.horse_key ?? "")).filter(Boolean))];
  const uuidKeys = keys.filter(looksLikeUuid);
  const [byId, byKey] = await Promise.all([
    uuidKeys.length
      ? supabase.from("claim_game_value_entries").select("id,race_date,entry_key,horse_name").in("id", uuidKeys)
      : Promise.resolve({ data: [] as Row[], error: null }),
    keys.length
      ? supabase.from("claim_game_value_entries").select("id,race_date,entry_key,horse_name").in("entry_key", keys)
      : Promise.resolve({ data: [] as Row[], error: null }),
  ]);
  if (byId.error && !schemaMissing(byId.error)) warnOnce("claim-game-watch-value-id", "[claim-game] watchlist value rows could not be read.");
  if (byKey.error && !schemaMissing(byKey.error)) warnOnce("claim-game-watch-value-key", "[claim-game] watchlist value rows could not be read.");
  const entries = new Map<string, Row>();
  for (const row of [...((byId.data ?? []) as Row[]), ...((byKey.data ?? []) as Row[])]) {
    if (row.id) entries.set(String(row.id), row);
    if (row.entry_key) entries.set(String(row.entry_key), row);
  }
  const valueIds = [...new Set([...entries.values()].map((row) => String(row.id ?? "")).filter(Boolean))];
  const actions = new Map<string, Row>();
  if (valueIds.length) {
    const found = await supabase.from("claim_game_value_actions").select("entry_id,review_status").eq("user_id", userId).in("entry_id", valueIds);
    if (found.error && !schemaMissing(found.error)) warnOnce("claim-game-watch-actions", "[claim-game] watchlist review rows could not be read.");
    for (const row of (found.data ?? []) as Row[]) {
      if (row.entry_id) actions.set(String(row.entry_id), row);
    }
  }
  return rows.map((row) => {
    const key = String(row.horse_key ?? "");
    const found = entries.get(key) ?? null;
    const valueEntryId = found ? String(found.id) : null;
    let status = watchPipelineStatus(row) ?? "watching";
    if (valueEntryId) {
      const action = actions.get(valueEntryId);
      if (action?.review_status) status = String(action.review_status);
    }
    return watchView(row, {
      entryId: valueEntryId ?? row.horse_key,
      valueEntryId,
      scoutBriefId: valueEntryId,
      status,
    });
  });
}

export async function createWatch(userId: string, body: Row) {
  if (wantsUnwatch(body) || (alertFromBody(body) === false && body.horseName == null && body.entryId)) {
    const removed = await deleteWatch(userId, String(body.entryId ?? body.horseKey ?? body.id ?? ""));
    return removed ? { deleted: true, watching: false, postTimeAlert: false } : { error: "That watchlist item is not on your account.", code: "watchlist_not_found" as const };
  }
  const parsed = watchFields(body, false);
  if ("error" in parsed && parsed.error) return parsed;
  const fields = parsed.fields ?? {};
  const track = String(fields.track_name ?? body.trackSlug ?? body.track ?? body.refno ?? "");
  let horseKey = blank(body.horseKey, 180);
  if (!horseKey && typeof body.entryId === "string" && body.entryId.includes("|")) horseKey = blank(body.entryId, 180);
  if (!horseKey && typeof body.entryId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.entryId)) {
    const { entryKeyForWatch } = await import("./claimGameValue.js");
    horseKey = await entryKeyForWatch(body.entryId);
  }
  horseKey = horseKey ?? claimHorseKey(String(fields.horse_name), String(fields.race_date), track || "track");
  if (horseKey.length < 3) return { error: "Enter the horse.", code: "horse_required" as const };
  const existing = await findWatchRow(userId, horseKey);
  if (existing) {
    if (wantsWatchOff(body) || wantsUnwatch(body)) {
      await deleteWatch(userId, String(existing.id));
      return { deleted: true, watching: false, postTimeAlert: false };
    }
    const saved = await supabase.from("claim_game_watchlist").update(fields).eq("id", existing.id).eq("user_id", userId).select("*").single();
    if (saved.error || !saved.data) throw new ClaimGameUnavailable("The watchlist item couldn't be saved. Try again.");
    forgetClaimMemberOverlay(userId);
    return { item: await enrichWatch(userId, saved.data as Row), updated: true };
  }
  const saved = await supabase
    .from("claim_game_watchlist")
    .insert({ user_id: userId, horse_key: horseKey, ...fields })
    .select("*")
    .single();
  if (saved.error || !saved.data) {
    if (schemaMissing(saved.error)) throw new ClaimGameUnavailable();
    const message = String(saved.error?.message ?? "");
    if (saved.error?.code === "23505" || /duplicate key/i.test(message)) {
      const again = await findWatchRow(userId, horseKey);
      if (again) {
        forgetClaimMemberOverlay(userId);
        return { item: await enrichWatch(userId, again), updated: true };
      }
      return { error: "That horse is already on your watchlist.", code: "watchlist_exists" as const };
    }
    throw new ClaimGameUnavailable("The watchlist item couldn't be saved. Try again.");
  }
  forgetClaimMemberOverlay(userId);
  return { item: await enrichWatch(userId, saved.data as Row) };
}

export async function patchWatch(userId: string, id: string, body: Row) {
  const existing = await findWatchRow(userId, id);
  if (!existing) return null;
  if (wantsUnwatch(body) || wantsWatchOff(body)) {
    await deleteWatch(userId, String(existing.id));
    return { deleted: true, watching: false, postTimeAlert: false, alertBeforePost: false };
  }
  const parsed = watchFields(body, true);
  if ("error" in parsed) return parsed;
  const saved = await supabase.from("claim_game_watchlist").update(parsed.fields).eq("id", existing.id).eq("user_id", userId).select("*").single();
  if (saved.error || !saved.data) throw new ClaimGameUnavailable("The watchlist item couldn't be saved. Try again.");
  forgetClaimMemberOverlay(userId);
  const item = await enrichWatch(userId, saved.data as Row);
  return { item, postTimeAlert: item.postTimeAlert, alertBeforePost: item.alertBeforePost, watching: true };
}

/** Save My Targets status on a watched horse that has no value-report row. */
export async function patchWatchPipeline(userId: string, id: string, body: Row) {
  const existing = await findWatchRow(userId, claimLookupId(id));
  if (!existing) return null;
  const raceDate = dayOf(existing.race_date);
  if (!raceDate || isHistoricalRace(raceDate)) {
    return { error: "Claim Game is for upcoming races. Historical races are not charged and cannot be saved.", code: "historical_race" as const };
  }
  const sent = body.status ?? body.reviewStatus ?? body.review_status;
  const notesSent = body.managerNotes !== undefined || body.manager_notes !== undefined || body.barnNotes !== undefined;
  if (sent == null && !notesSent) return { error: "Choose what to update.", code: "brief_update_empty" as const };
  const fields: Row = { updated_at: new Date().toISOString() };
  if (sent != null) {
    const status = normalizeReviewStatus(sent);
    if (!status || !WATCH_PIPELINE.has(status)) {
      return { error: "That review status isn't one Claim Game uses.", code: "review_status_invalid" as const };
    }
    fields.review_status = status;
  }
  if (notesSent) fields.scout_notes = blank(body.managerNotes ?? body.manager_notes ?? body.barnNotes, 2000);
  const saved = await supabase.from("claim_game_watchlist").update(fields).eq("id", existing.id).eq("user_id", userId).select("*").single();
  if (saved.error || !saved.data) {
    if (schemaMissing(saved.error)) throw new ClaimGameUnavailable("That status couldn't be saved. Try again.");
    throw new ClaimGameUnavailable("That status couldn't be saved. Try again.");
  }
  forgetClaimMemberOverlay(userId);
  const row = saved.data as Row;
  const status = watchPipelineStatus(row) ?? "watching";
  return {
    brief: {
      id: String(row.id),
      reviewStatus: status,
      status,
      managerNotes: row.scout_notes ?? null,
      horseName: row.horse_name,
      raceDate,
      horseKey: row.horse_key,
    },
  };
}

export async function deleteWatch(userId: string, id: string) {
  const existing = await findWatchRow(userId, id);
  if (!existing) return false;
  const removed = await supabase.from("claim_game_watchlist").delete().eq("id", existing.id).eq("user_id", userId);
  if (removed.error) throw new ClaimGameUnavailable("The watchlist item couldn't be removed. Try again.");
  forgetClaimMemberOverlay(userId);
  return true;
}

export function briefView(row: Row) {
  return {
    id: row.id,
    horseKey: row.horse_key,
    horseName: row.horse_name,
    sire: row.sire ?? null,
    dam: row.dam ?? null,
    damSire: row.dam_sire ?? null,
    equibaseUrl: row.equibase_url ?? null,
    trackName: row.track_name ?? null,
    raceNumber: row.race_number ?? null,
    raceDate: dayOf(row.race_date),
    postTime: row.post_time ?? null,
    claimingPrice: row.claiming_price ?? null,
    claimingLabel: row.claiming_label ?? null,
    isOptionalClaiming: row.is_optional_claiming === true,
    reEntered: row.re_entered === true,
    reEnteredNote: row.re_entered_note ?? null,
    summaryNotes: row.summary_notes ?? null,
    crossNotes: row.cross_notes ?? null,
    notChecked: textList(row.not_checked),
    scoutAgentName: row.scout_agent_name ?? "Danny",
    publishedByUserId: row.published_by_user_id ?? null,
    publishedAt: row.published_at,
    reportId: row.report_id ?? null,
    reviewStatus: row.review_status ?? "new",
    managerNotes: row.manager_notes ?? null,
    published: row.published !== false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function briefInput(body: Row, today: string) {
  const horseName = blank(body.horseName ?? body.horse_name, 120);
  if (!horseName) return { error: "Enter the horse.", code: "horse_required" };
  const raceDate = dayOf(body.raceDate ?? body.race_date);
  if (!raceDate) return { error: "Enter the race date.", code: "race_date_required" };
  if (isHistoricalRace(raceDate, today)) {
    return { error: "Claim Game is for upcoming races. Historical races are not charged and cannot be published.", code: "historical_race" };
  }
  const trackName = blank(body.trackName ?? body.track_name, 120);
  const trackSlug = blank(body.trackSlug ?? body.track_slug, 100);
  const refno = blank(body.refno ?? body.horseRefno ?? body.horse_refno, 40);
  if (!trackName && !trackSlug && !refno) return { error: "Enter the track.", code: "track_required" };
  const priceRaw = body.claimingPrice ?? body.claiming_price;
  const claimingPrice = priceRaw == null || priceRaw === "" ? null : wholePrice(priceRaw);
  if (priceRaw != null && priceRaw !== "" && claimingPrice == null) {
    return { error: "That claiming price is not a number we can store.", code: "claiming_price_invalid" };
  }
  if (claimingPrice == null) return { error: "A published scout brief needs the claiming price that was on the entry.", code: "claiming_price_required" };
  const equibase = httpsOrNull(body.equibaseUrl ?? body.equibase_url);
  if (equibase === undefined) return { error: "An Equibase link has to start with https://.", code: "invalid_url" };
  const raceNumberRaw = body.raceNumber ?? body.race_number;
  const raceNumber = raceNumberRaw == null || raceNumberRaw === "" ? null : Number(raceNumberRaw);
  if (raceNumber != null && (!Number.isInteger(raceNumber) || raceNumber < 1 || raceNumber > 99)) {
    return { error: "Enter the race number.", code: "race_number_invalid" };
  }
  const sentKey = blank(body.horseKey ?? body.horse_key, 180);
  const horseKey = sentKey && sentKey.length >= 3 ? sentKey : claimHorseKey(horseName, raceDate, trackName || trackSlug || refno || "track");
  const optional = body.isOptionalClaiming === true || body.is_optional_claiming === true;
  const maiden = isMaidenClaim(body.claimingLabel ?? body.claiming_label, body.summaryNotes ?? body.summary_notes);
  const label = blank(body.claimingLabel ?? body.claiming_label, 160) ?? claimingLabelFor(claimingPrice, optional, maiden && optional);
  const notChecked = textList(body.notChecked ?? body.not_checked);
  const agent = blank(body.scoutAgentName ?? body.scout_agent_name, 40) ?? "Danny";
  return {
    fields: {
      horse_key: horseKey,
      horse_name: horseName,
      sire: blank(body.sire, 120),
      dam: blank(body.dam, 120),
      dam_sire: blank(body.damSire ?? body.dam_sire, 120),
      equibase_url: equibase,
      track_name: trackName ?? trackSlug,
      race_number: raceNumber,
      race_date: raceDate,
      post_time: blank(body.postTime ?? body.post_time, 40),
      claiming_price: claimingPrice,
      claiming_label: label,
      is_optional_claiming: optional,
      re_entered: body.reEntered === true || body.re_entered === true,
      re_entered_note: blank(body.reEnteredNote ?? body.re_entered_note, 500),
      summary_notes: blank(body.summaryNotes ?? body.summary_notes, 8000),
      cross_notes: blank(body.crossNotes ?? body.cross_notes, 2000),
      not_checked: JSON.stringify(notChecked.length ? notChecked : ["sales", "vet"]),
      scout_agent_name: agent,
      published_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
  };
}

export function briefsFromBody(body: unknown): Row[] | null {
  if (Array.isArray(body)) return body.filter((item) => item && typeof item === "object") as Row[];
  if (!body || typeof body !== "object") return null;
  const record = body as Row;
  if (Array.isArray(record.briefs)) return record.briefs.filter((item) => item && typeof item === "object") as Row[];
  return [record];
}

export async function canPublishBriefs(user: { id: string; role: string }) {
  if (user.role === "admin" || user.role === "superadmin") return true;
  const { data, error } = await supabase.from("stable_memberships").select("role").eq("user_id", user.id).eq("role", "owner").limit(1);
  if (error) {
    if (schemaMissing(error)) return false;
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  return (data ?? []).length > 0;
}

function countOrNull(value: unknown) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 1_000_000) return undefined;
  return number;
}

function reportView(row: Row, review: Record<string, number>) {
  return {
    id: row.id,
    reportDate: dayOf(row.report_date),
    title: row.title,
    scoutAgentName: row.scout_agent_name ?? "Danny",
    totalRacesScanned: row.total_races_scanned ?? null,
    totalHorsesScanned: row.total_horses_scanned ?? null,
    claimersFound: row.claimers_found ?? null,
    status: row.status,
    summaryMd: row.summary_md ?? null,
    label: row.title,
    date: dayOf(row.report_date),
    publishedAt: row.updated_at ?? null,
    racesScanned: row.total_races_scanned ?? null,
    horsesScanned: row.total_horses_scanned ?? null,
    claimersScouted: row.claimers_found ?? null,
    shortlisted: review.shortlisted,
    watching: review.watching,
    coverage: row.summary_md ?? null,
    review,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function emptyReview() {
  return { new: 0, shortlisted: 0, watching: 0, claimed: 0, dismissed: 0 };
}

export async function publishScout(userId: string, body: unknown) {
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Row) : null;
  const reportBody = record && record.report && typeof record.report === "object" ? (record.report as Row) : null;
  const bodies = briefsFromBody(body);
  if (!bodies) return { error: "Send a scout brief.", code: "briefs_invalid" as const };
  if (!reportBody && !bodies.length) return { error: "Send a scout brief.", code: "briefs_invalid" as const };
  if (bodies.length > BRIEF_LIMIT) return { error: `Send up to ${BRIEF_LIMIT} scout briefs in one report.`, code: "briefs_invalid" as const };
  const today = utahToday();
  const parsed: Row[] = [];
  for (const item of bodies) {
    const brief = briefInput(item, today);
    if ("error" in brief && brief.error) return { error: brief.error, code: brief.code ?? "briefs_invalid" };
    const review = String(item.reviewStatus ?? item.review_status ?? "new");
    if (!REVIEW_STATUSES.includes(review as (typeof REVIEW_STATUSES)[number])) {
      return { error: "That review status isn't one Claim Game uses.", code: "review_status_invalid" as const };
    }
    parsed.push({ ...brief.fields, review_status: review, published: item.published });
  }
  let report: Row | null = null;
  let visible = true;
  if (reportBody) {
    const reportDate = dayOf(reportBody.reportDate ?? reportBody.report_date) ?? today;
    const status = String(reportBody.status ?? "published");
    if (!REPORT_STATUSES.includes(status as (typeof REPORT_STATUSES)[number])) {
      return { error: "A report is published, draft, or archived.", code: "report_status_invalid" as const };
    }
    const races = countOrNull(reportBody.totalRacesScanned ?? reportBody.total_races_scanned);
    const horses = countOrNull(reportBody.totalHorsesScanned ?? reportBody.total_horses_scanned);
    const found = countOrNull(reportBody.claimersFound ?? reportBody.claimers_found);
    if (races === undefined || horses === undefined || found === undefined) {
      return { error: "Scan counts have to be whole numbers.", code: "report_counts_invalid" as const };
    }
    const title = blank(reportBody.title, 160) ?? "Entries & Results Claimers Report";
    visible = status === "published";
    const saved = await supabase
      .from("claim_game_scout_reports")
      .insert({
        report_date: reportDate,
        title,
        scout_agent_name: blank(reportBody.scoutAgentName ?? reportBody.scout_agent_name, 40) ?? "Danny",
        total_races_scanned: races,
        total_horses_scanned: horses,
        claimers_found: found ?? parsed.length,
        status,
        summary_md: blank(reportBody.summaryMd ?? reportBody.summary_md, 20000),
        updated_at: new Date().toISOString(),
      })
      .select("*")
      .single();
    if (saved.error || !saved.data) {
      if (schemaMissing(saved.error)) throw new ClaimGameUnavailable();
      throw new ClaimGameUnavailable("The Claimers Report couldn't be saved. Try again.");
    }
    report = saved.data as Row;
  }
  const savedBriefs = [];
  for (const fields of parsed) {
    const { published: sentPublished, ...rest } = fields;
    const published = typeof sentPublished === "boolean" ? sentPublished : visible;
    const row = await supabase
      .from("claim_game_scout_briefs")
      .upsert(
        {
          ...rest,
          published_by_user_id: userId,
          report_id: report?.id ?? null,
          published,
        },
        { onConflict: "horse_key" },
      )
      .select("*")
      .single();
    if (row.error || !row.data) {
      if (schemaMissing(row.error)) throw new ClaimGameUnavailable();
      throw new ClaimGameUnavailable("The scout brief couldn't be saved. Try again.");
    }
    savedBriefs.push(briefView(row.data as Row));
  }
  forgetClaimBriefs();
  const review = emptyReview();
  for (const brief of savedBriefs) review[brief.reviewStatus as keyof ReturnType<typeof emptyReview>] += 1;
  return {
    report: report ? reportView(report, review) : null,
    briefs: savedBriefs,
    count: savedBriefs.length,
  };
}

export async function listReports(userId?: string) {
  const reports = await supabase.from("claim_game_scout_reports").select("*").order("report_date", { ascending: false }).limit(200);
  if (reports.error) {
    if (schemaMissing(reports.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  const briefs = await supabase.from("claim_game_scout_briefs").select("report_id,review_status").limit(5000);
  if (briefs.error) {
    if (schemaMissing(briefs.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  const byReport = new Map<string, Record<string, number>>();
  for (const row of (briefs.data ?? []) as Row[]) {
    if (!row.report_id) continue;
    const bucket: Record<string, number> = { ...(byReport.get(String(row.report_id)) ?? emptyReview()) };
    const status = String(row.review_status ?? "new");
    if (status in emptyReview()) bucket[status] = (bucket[status] ?? 0) + 1;
    byReport.set(String(row.report_id), bucket);
  }
  const scoutReports = ((reports.data ?? []) as Row[]).map((row) => reportView(row, byReport.get(String(row.id)) ?? emptyReview()));
  if (!userId) return scoutReports;
  const { listValueReports } = await import("./claimGameValue.js");
  const valueReports = await listValueReports(userId);
  return [...valueReports, ...scoutReports];
}

export async function patchBrief(id: string, body: Row) {
  const existing = await supabase.from("claim_game_scout_briefs").select("*").eq("id", id).maybeSingle();
  if (existing.error) {
    if (schemaMissing(existing.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  if (!existing.data) return null;
  const fields: Row = { updated_at: new Date().toISOString() };
  if (body.reviewStatus != null || body.review_status != null || body.status != null) {
    const review = normalizeReviewStatus(body.reviewStatus ?? body.review_status ?? body.status);
    if (!review) {
      return { error: "That review status isn't one Claim Game uses.", code: "review_status_invalid" as const };
    }
    fields.review_status = review;
  }
  if (body.managerNotes !== undefined || body.manager_notes !== undefined) fields.manager_notes = blank(body.managerNotes ?? body.manager_notes, 4000);
  if (body.published !== undefined) {
    if (typeof body.published !== "boolean") return { error: "Published is yes or no.", code: "published_invalid" as const };
    fields.published = body.published;
  }
  if (body.crossNotes !== undefined || body.cross_notes !== undefined) fields.cross_notes = blank(body.crossNotes ?? body.cross_notes, 2000);
  if (Object.keys(fields).length === 1) return { error: "Choose what to update.", code: "brief_update_empty" as const };
  const saved = await supabase.from("claim_game_scout_briefs").update(fields).eq("id", id).select("*").single();
  if (saved.error || !saved.data) throw new ClaimGameUnavailable("The scout brief couldn't be saved. Try again.");
  forgetClaimBriefs();
  return { brief: briefView(saved.data as Row) };
}

export async function deleteBrief(id: string) {
  const existing = await supabase.from("claim_game_scout_briefs").select("id").eq("id", id).maybeSingle();
  if (existing.error) {
    if (schemaMissing(existing.error)) throw new ClaimGameUnavailable();
    throw new ClaimGameUnavailable("Claim Game isn't ready yet.");
  }
  if (!existing.data) return false;
  const removed = await supabase.from("claim_game_scout_briefs").delete().eq("id", id);
  if (removed.error) throw new ClaimGameUnavailable("The scout brief couldn't be removed. Try again.");
  forgetClaimBriefs();
  return true;
}

export interface BoardFilters {
  minPrice: number | null;
  maxPrice: number | null;
  sex: string | null;
  track: string | null;
  days: number;
  targetStallion: string | null;
  reportId: string | null;
  limit: number | null;
  offset: number;
  tier: string | null;
  search: string | null;
  signals: string[];
  sort: string | null;
  sire: string | null;
  watchlistOnly: boolean;
  summaryOnly: boolean;
  date: string | null;
  claimingOnly: boolean;
  nonClaiming: boolean;
  minScore: number | null;
  optionalClaiming: "all" | "only" | "exclude";
  optionalClaim: "include" | "exclude" | "only";
}

export function filtersFromQuery(query: Row): BoardFilters | { error: string; code: string } {
  const daysRaw = query.days;
  let days = DEFAULT_DAYS;
  if (daysRaw != null && daysRaw !== "") {
    days = Number(Array.isArray(daysRaw) ? daysRaw[0] : daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 60) return { error: "Days has to be from 1 to 60.", code: "days_invalid" };
  }
  const readPrice = (value: unknown) => {
    if (value == null || value === "") return null;
    const number = Number(Array.isArray(value) ? value[0] : value);
    if (!Number.isInteger(number) || number < 0 || number > 2_000_000_000) return undefined;
    return number;
  };
  const minPrice = readPrice(query.minPrice);
  const maxPrice = readPrice(query.maxPrice);
  if (minPrice === undefined || maxPrice === undefined) return { error: "Those claiming prices are not numbers.", code: "price_invalid" };
  if (minPrice != null && maxPrice != null && minPrice > maxPrice) return { error: "The minimum claiming price is above the maximum.", code: "price_invalid" };
  const one = (value: unknown, max: number) => blank(Array.isArray(value) ? value[0] : value, max);
  const reportId = one(query.reportId, 80);
  if (reportId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(reportId)) {
    return { error: "That report id is not one Claim Game uses.", code: "report_id_invalid" };
  }
  const flag = (value: unknown) => {
    const text = String(Array.isArray(value) ? value[0] : value ?? "").trim().toLowerCase();
    return text === "1" || text === "true" || text === "yes";
  };
  const readCount = (value: unknown, max: number) => {
    if (value == null || value === "") return null;
    const number = Number(Array.isArray(value) ? value[0] : value);
    if (!Number.isInteger(number) || number < 0 || number > max) return undefined;
    return number;
  };
  let limit = readCount(query.limit, 500);
  if (limit === undefined || limit === 0) return { error: "Limit has to be from 1 to 500.", code: "limit_invalid" };
  if (limit == null) limit = 20;
  let offset = readCount(query.offset, 20_000);
  if (offset === undefined) return { error: "Offset has to be a whole number.", code: "offset_invalid" };
  const page = readCount(query.page, 500);
  if (page === undefined) return { error: "Page has to be a whole number.", code: "page_invalid" };
  if (offset == null && page != null && limit != null) offset = Math.max(0, page - 1) * limit;
  const rawSignals = query.signals ?? query.signal;
  const signals = (Array.isArray(rawSignals) ? rawSignals : [rawSignals])
    .flatMap((item) => String(item ?? "").split(","))
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 8);
  const date = one(query.date, 10);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "Enter the race date.", code: "date_invalid" };
  const minScore = readCount(query.minScore ?? query.min_score, 100);
  if (minScore === undefined) return { error: "Minimum Stayblz Score has to be a whole number from 0 to 100.", code: "min_score_invalid" };
  const optionalClaiming = readOptionalClaiming(query);
  if (optionalClaiming === undefined) {
    const rawClaim = query.optionalClaim ?? query.optional_claim;
    const claimText = String(Array.isArray(rawClaim) ? rawClaim[0] : rawClaim ?? "").trim();
    if (claimText) return { error: "Optional claim has to be include, exclude, or only.", code: "optional_claim_invalid" };
    return { error: "Optional claiming has to be all, only, or exclude.", code: "optional_claiming_invalid" };
  }
  const optionalClaim = optionalClaimFromFilter(optionalClaiming);
  return {
    minPrice,
    maxPrice,
    sex: blank(Array.isArray(query.sex) ? query.sex.join(",") : query.sex, 40),
    track: one(query.track, 80),
    days,
    targetStallion: one(query.targetStallion, 80),
    reportId,
    limit,
    offset: offset ?? 0,
    tier: one(query.tier, 40),
    search: one(query.search ?? query.q, 80),
    signals,
    sort: one(query.sort, 20),
    sire: one(query.sire, 80),
    watchlistOnly: flag(query.watchlistOnly),
    summaryOnly: flag(query.summaryOnly),
    date,
    claimingOnly: flag(query.claimingOnly) || flag(query.claiming_only),
    nonClaiming: flag(query.nonClaiming) || flag(query.non_claiming),
    minScore,
    optionalClaiming,
    optionalClaim,
  };
}

function optionalClaimFromFilter(value: BoardFilters["optionalClaiming"]): BoardFilters["optionalClaim"] {
  if (value === "only") return "only";
  if (value === "exclude") return "exclude";
  return "include";
}

function readOptionalClaiming(query: Row): BoardFilters["optionalClaiming"] | undefined {
  const claimRaw = query.optionalClaim ?? query.optional_claim;
  const claimText = String(Array.isArray(claimRaw) ? claimRaw[0] : claimRaw ?? "").trim().toLowerCase();
  if (claimText === "include" || claimText === "all") return "all";
  if (claimText === "exclude" || claimText === "straight") return "exclude";
  if (claimText === "only" || claimText === "optional") return "only";
  if (claimText) return undefined;
  const raw = query.optionalClaiming ?? query.optional_claiming;
  const text = String(Array.isArray(raw) ? raw[0] : raw ?? "").trim().toLowerCase();
  if (text === "straight" || text === "exclude") return "exclude";
  if (text === "optional" || text === "only") return "only";
  if (text === "all" || text === "include") return "all";
  if (text) return undefined;
  const flag = (value: unknown) => {
    const item = String(Array.isArray(value) ? value[0] : value ?? "").trim().toLowerCase();
    return item === "1" || item === "true" || item === "yes";
  };
  if (flag(query.optionalOnly) || flag(query.optional_only)) return "only";
  if (flag(query.excludeOptional) || flag(query.exclude_optional)) return "exclude";
  return "all";
}

function entryIsOptionalClaiming(entry: BoardEntry) {
  return entry.isOptionalClaiming === true || entry.value?.race?.optionalClaiming === true;
}

function entryStayblzScore(entry: BoardEntry) {
  if (typeof entry.stayblzScore === "number" && Number.isFinite(entry.stayblzScore)) return entry.stayblzScore;
  if (typeof entry.pickCard?.stayblzScore === "number" && Number.isFinite(entry.pickCard.stayblzScore)) return entry.pickCard.stayblzScore;
  return null;
}

function entryBase(input: {
  horseKey: string;
  horseName: string;
  raceDate: string;
  claimingPrice: number | null;
  isClaiming: boolean;
  source: BoardEntry["source"];
}): BoardEntry {
  const price = input.claimingPrice != null && input.claimingPrice > 0 ? input.claimingPrice : null;
  return {
    horseKey: input.horseKey,
    horseName: input.horseName,
    sire: null,
    dam: null,
    damSire: null,
    sex: null,
    sexLabel: null,
    sexAgeLabel: null,
    age: null,
    trackName: null,
    trackSlug: null,
    raceNumber: null,
    raceDate: input.raceDate,
    postTime: null,
    claimingPrice: price,
    isClaiming: input.isClaiming || price != null,
    programNumber: null,
    postPosition: null,
    owner: null,
    morningLine: null,
    distance: null,
    surface: null,
    raceType: null,
    purse: null,
    raceConditions: null,
    isOptionalClaiming: false,
    optionalClaimingNote: null,
    reEntered: false,
    reEnteredNote: null,
    notChecked: ["sales", "vet"],
    watchlistItem: null,
    claimingLabel: price != null ? claimingLabelFor(price, false, false) : input.isClaiming ? "Claiming" : NOT_CLAIMING_LABEL,
    summaryNotes: null,
    crossNotes: null,
    scoutAgentName: null,
    scoutBriefId: null,
    reportId: null,
    reviewStatus: null,
    equibaseUrl: null,
    source: input.source,
    id: null,
    pedigree: null,
    postTimeLocal: null,
    postTimeZone: null,
    optionalClaimNote: null,
    salesChecked: false,
    vetChecked: false,
    status: null,
    managerNotes: null,
    blackTypeNotes: null,
    ownBlackType: null,
    ownBlackTypeText: null,
    damBlackType: false,
    damBlackTypeText: null,
    firstDamText: null,
    classDrop: false,
    breedingUpside: false,
    hotScore: 0,
    matchReasons: [],
    broodmareSire: null,
    sireBookNotes: null,
    riskNotes: null,
    trainer: null,
    jockey: null,
    stayblzProfileUrl: null,
    formfavCode: null,
    valueEntryId: null,
    publishedBriefId: null,
    value: null,
    scoutBrief: null,
  };
}

function sexMatchesOne(sex: string | null, filter: string) {
  if (!sex) return false;
  const left = sex.toLowerCase();
  const right = filter.toLowerCase().replace(/[\s\-&/]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
  if (
    right === "filly_mare" || right === "fillies_mares" || right === "mares_fillies"
    || right === "fillies_and_mares" || right === "mares_and_fillies"
    || right === "fm" || right === "f_m" || right === "female"
  ) {
    return /filly|mare/.test(left) || left === "f" || left === "m";
  }
  if (right === "gelding" || right === "g") return /\bgelding\b/.test(left) || left === "g";
  if (right === "ce" || right === "colt_horse" || right === "colts_entires" || right === "colt_entire") {
    if (/\bgelding\b/.test(left) || left === "g") return false;
    return /\bcolt\b|\bentire\b|\bridgling\b|\bhorse\b/.test(left) || left === "c" || left === "h";
  }
  if (right === "colt_gelding" || right === "cg" || right === "male") return /colt|gelding|ridgling|entire|\bhorse\b/.test(left);
  return left === right || left.startsWith(right);
}

function sexMatches(sex: string | null, filter: string) {
  const parts = filter.split(",").map((item) => item.trim()).filter(Boolean);
  if (parts.length > 1) return parts.some((part) => sexMatchesOne(sex, part));
  return sexMatchesOne(sex, parts[0] ?? filter);
}

function inferEntrySex(entry: BoardEntry) {
  const normalized = normalizeRunnerSex(entry.sex);
  if (normalized) entry.sex = normalized;
  if (!entry.sex) {
    const inferred = sexFromRaceConditions(entry.raceConditions, entry.age)
      ?? sexFromRaceConditions(entry.raceType, entry.age)
      ?? sexFromRaceConditions(`${entry.raceType ?? ""} ${entry.raceConditions ?? ""}`, entry.age);
    if (inferred) entry.sex = inferred;
  }
  entry.sex = stableHorseSex(entry.sex, entry.age);
}

function entryIsClaiming(entry: BoardEntry) {
  return entry.isClaiming === true || (entry.claimingPrice != null && entry.claimingPrice > 0);
}

function localDay(at: Date, zone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function zoneParts(ms: number, zone: string) {
  const bag = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(new Date(ms))
      .map((part) => [part.type, part.value]),
  );
  return bag;
}

function zonedLocalMs(day: string, hour: number, minute: number, zone: string) {
  let utc = Date.parse(`${day}T12:00:00Z`);
  const want = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), hour, minute);
  for (let i = 0; i < 4; i++) {
    const part = zoneParts(utc, zone);
    const got = Date.UTC(Number(part.year), Number(part.month) - 1, Number(part.day), Number(part.hour), Number(part.minute));
    utc += want - got;
  }
  return utc;
}

function entryZone(entry: BoardEntry) {
  return trackTimezone(entry.trackSlug || entry.trackName || "");
}

function stampTrackZone(entry: BoardEntry) {
  entry.postTimeZone = entryZone(entry);
}

function harnessStart(entry: BoardEntry) {
  if (entry.formfavCode === "harness") return true;
  const key = canonicalTrack(entry.trackSlug || entry.trackName || "")?.key ?? "";
  return key === "meadowlands" || key === "woodbine-mohawk" || key === "mohawk";
}

function postInstant(entry: BoardEntry): number | null {
  const raw = String(entry.postTime ?? "").trim();
  if (!raw) return null;
  if (raw.includes("T") || /Z$/i.test(raw)) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const zone = entry.postTimeZone || entryZone(entry);
  const ampm = raw.match(/^(\d{1,2}):(\d{2})\s*([AP]M)\b/i);
  if (ampm) {
    let hour = Number(ampm[1]) % 12;
    if (/pm/i.test(ampm[3])) hour += 12;
    return zonedLocalMs(entry.raceDate, hour, Number(ampm[2]), zone);
  }
  const clock = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour > 23 || minute > 59) return null;
    // 24-hour clocks, including Meadowlands result off-times such as 18:32, stay as printed.
    if (hour >= 13) return zonedLocalMs(entry.raceDate, hour, minute, zone);
    // Meadowlands programs print POST - 6:20 with no AM/PM. That night card is PM.
    // Hours 1-11 on a harness card are read as PM. Hour 12 stays noon. The stored postTime is unchanged.
    if (harnessStart(entry) && hour >= 1 && hour <= 11) hour += 12;
    else if (hour === 24) return null;
    return zonedLocalMs(entry.raceDate, hour, minute, zone);
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

const postedRaceMax = new Map<string, number>();
let postedWarm: { from: string; through: string; at: number } | null = null;
const POSTED_WARM_MS = 30_000;

function postedTrackKey(date: string, track: string | null, slug: string | null) {
  const key = canonicalTrack(slug || "")?.key ?? canonicalTrack(track || "")?.key ?? String(slug || track || "").toLowerCase();
  return `${date}|${key}`;
}

let postedWarmInflight: Promise<void> | null = null;

async function loadPostedWindow(from: string, through: string) {
  postedRaceMax.clear();
  try {
    await loadPostedResults(from, through);
  } catch {
    // A missing results table leaves post-time drops in place.
  }
  for (const race of listPostedResults()) {
    if (race.date < from || race.date > through) continue;
    const key = postedTrackKey(race.date, race.trackName, race.trackSlug);
    const prev = postedRaceMax.get(key) ?? 0;
    if (race.raceNumber > prev) postedRaceMax.set(key, race.raceNumber);
  }
  postedWarm = { from, through, at: Date.now() };
}

/** Load stored result charts for the board window. Does not scrape and does not write. */
export async function warmPostedResults(from: string, through: string) {
  if (postedWarm && postedWarm.from === from && postedWarm.through === through && Date.now() - postedWarm.at < POSTED_WARM_MS) {
    return;
  }
  if (postedWarm && postedWarm.from === from && postedWarm.through === through) {
    if (!postedWarmInflight) {
      postedWarmInflight = loadPostedWindow(from, through).finally(() => {
        postedWarmInflight = null;
      });
      void postedWarmInflight.catch(() => undefined);
    }
    return;
  }
  if (postedWarmInflight) return postedWarmInflight;
  postedWarmInflight = loadPostedWindow(from, through).finally(() => {
    postedWarmInflight = null;
  });
  return postedWarmInflight;
}

function resultAlreadyPosted(entry: BoardEntry) {
  if (entry.raceNumber == null) return false;
  const max = postedRaceMax.get(postedTrackKey(entry.raceDate, entry.trackName, entry.trackSlug));
  return max != null && entry.raceNumber <= max;
}

/**
 * Keep a start until post. A harness clock with no AM/PM is the printed night-card time.
 * With no post time, drop the start when that race or a later race on the same card already has a chart.
 * With neither a post time nor a chart, keep it through that track's racing day.
 */
export function startStillUpcoming(entry: BoardEntry, at = boardNow()) {
  stampTrackZone(entry);
  if (resultAlreadyPosted(entry)) return false;
  const post = postInstant(entry);
  if (post != null) return at.getTime() < post;
  return localDay(at, entry.postTimeZone || entryZone(entry)) <= entry.raceDate;
}

function normalizeSire(value: string) {
  return sireNameKey(value).replace(/\s+/g, "");
}

function sireMatches(sire: string | null, filter: string) {
  if (!sire) return false;
  const right = filter.trim().toLowerCase();
  if (!right) return true;
  if (sire.toLowerCase().includes(right)) return true;
  const folded = normalizeSire(sire);
  const wanted = normalizeSire(filter);
  if (folded.length > 0 && folded === wanted) return true;
  return wanted.length > 0 && folded.includes(wanted);
}

export function applyFilters(entries: BoardEntry[], filters: BoardFilters, watched?: Set<string>) {
  return entries.filter((entry) => {
    if (filters.date && entry.raceDate !== filters.date) return false;
    if (filters.minPrice != null || filters.maxPrice != null) {
      if (entry.claimingPrice == null || entry.claimingPrice <= 0) return false;
      if (filters.minPrice != null && entry.claimingPrice < filters.minPrice) return false;
      if (filters.maxPrice != null && entry.claimingPrice > filters.maxPrice) return false;
    }
    if (filters.sex && !sexMatches(entry.sex, filters.sex)) return false;
    if (filters.claimingOnly && !entryIsClaiming(entry)) return false;
    if (filters.nonClaiming && entryIsClaiming(entry)) return false;
    if (filters.track) {
      const wanted = canonicalTrack(filters.track);
      const have = canonicalTrack(entry.trackName) ?? canonicalTrack(entry.trackSlug);
      if (wanted && have) {
        if (wanted.key !== have.key) return false;
      } else {
        const track = filters.track.toLowerCase();
        const name = (entry.trackName ?? "").toLowerCase();
        const slug = (entry.trackSlug ?? "").toLowerCase();
        if (!name.includes(track) && !slug.includes(track)) return false;
      }
    }
    if (filters.targetStallion) {
      const stallion = filters.targetStallion.toLowerCase();
      if (!(entry.sire ?? "").toLowerCase().includes(stallion)) return false;
    }
    if (filters.sire && !sireMatches(entry.sire, filters.sire)) return false;
    if (filters.tier) {
      const tier = filters.tier.toLowerCase();
      const valueTier = (entry.value?.tier ?? "").toLowerCase();
      const priceTier = entry.claimingPrice != null && entry.claimingPrice > 0 ? tierFor(entry.claimingPrice) : null;
      if (valueTier !== tier && priceTier?.id !== tier && priceTier?.label.toLowerCase() !== tier) return false;
    }
    if (filters.search && !searchMatches(entry, filters.search)) return false;
    if (filters.watchlistOnly && !watched?.has(entry.horseKey)) return false;
    if (filters.signals.length && !filters.signals.some((signal) => signalMatches(entry, signal))) return false;
    if (filters.minScore != null) {
      const score = entryStayblzScore(entry);
      if (score == null || score < filters.minScore) return false;
    }
    if (filters.optionalClaiming === "only" && !entryIsOptionalClaiming(entry)) return false;
    if (filters.optionalClaiming === "exclude" && entryIsOptionalClaiming(entry)) return false;
    return true;
  });
}

const CLASS_DROP = /\b(allowance|stakes|starter|drop(?:ping)? in class|class drop)\b/i;

function entryHasOwnBlack(entry: BoardEntry) {
  if (entry.ownBlackType === true) return true;
  if (entry.ownStakesWinner === true || entry.ownStakesPlaced === true) return true;
  return !!(storedBlackTypeText(entry.ownBlackTypeText) || storedBlackTypeText(entry.value?.ownBlackType.text));
}

function entryHasDamBlack(entry: BoardEntry) {
  if (entry.damBlackType === true) return true;
  if (entry.damStakesWinner === true || entry.damStakesPlaced === true) return true;
  return !!(
    storedBlackTypeText(entry.damBlackTypeText)
    || storedBlackTypeText(entry.firstDamText)
    || storedBlackTypeText(entry.value?.firstDam?.damBlackTypeText)
  );
}

function signalMatches(entry: BoardEntry, signal: string) {
  const key = signal.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (key === "standouts" || key === "standout") return entry.value?.standout === true;
  if (key === "own" || key === "ownblacktype") return entryHasOwnBlack(entry);
  if (
    key === "dam" || key === "damblacktype" || key === "firstdamblacktype"
    || key === "1stdamblacktype" || key === "firstdam" || key === "dambt"
  ) return entryHasDamBlack(entry);
  if (key === "drop" || key === "classdrop") return entry.classDrop === true || entryClassDrop(entry);
  if (key === "breeding" || key === "breedingupside") return entry.breedingUpside === true || entryBreedingUpside(entry);
  return false;
}

function searchMatches(entry: BoardEntry, search: string) {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  const black = entryHasOwnBlack(entry) || entryHasDamBlack(entry);
  const hay = [
    entry.horseName,
    entry.sire,
    entry.dam,
    entry.damSire,
    entry.trackName,
    entry.trainer,
    entry.jockey,
    entry.owner,
    entry.raceType,
    entry.raceConditions,
    entry.ownBlackTypeText,
    entry.damBlackTypeText,
    entry.firstDamText,
    entry.value?.ownBlackType.text,
    entry.value?.firstDam?.damBlackTypeText,
    black ? "black type black-type" : "",
    black && /\bstakes?\b/i.test(`${entry.ownBlackTypeText ?? ""} ${entry.damBlackTypeText ?? ""} ${entry.firstDamText ?? ""} ${entry.raceType ?? ""} ${entry.raceConditions ?? ""}`)
      ? "stakes"
      : "",
  ]
    .map((item) => String(item ?? "").toLowerCase())
    .join(" ");
  if (hay.includes(needle)) return true;
  if ((needle === "black type" || needle === "black-type" || needle === "blacktype") && black) return true;
  if ((needle === "stakes" || needle === "stake") && (black || /\bstakes?\b/i.test(hay))) return true;
  return false;
}

export function entryClassDrop(entry: {
  purse?: number | null;
  claimingPrice?: number | null;
  raceConditions?: string | null;
  raceType?: string | null;
  value?: { race?: { purseAmount?: number | null; claimingPrice?: number | null; conditions?: string | null; restrictions?: string | null } | null } | null;
}) {
  const purse = entry.purse ?? entry.value?.race?.purseAmount ?? null;
  const price = entry.claimingPrice ?? entry.value?.race?.claimingPrice ?? null;
  if (purse != null && price != null && price > 0 && purse >= price * 2) return true;
  const conditions = `${entry.raceConditions ?? ""} ${entry.raceType ?? ""} ${entry.value?.race?.conditions ?? ""} ${entry.value?.race?.restrictions ?? ""}`;
  return CLASS_DROP.test(conditions);
}

function entryBreedingUpside(entry: BoardEntry) {
  if (entry.value?.isGelding === true || /^gelding$/i.test(entry.sex ?? "") || entry.value?.breedingFutureCategory === "gelding") return false;
  if (entry.value?.breedingFutureCategory === "breeding_future") return true;
  return /^(filly|mare|colt|horse|ridgling)$/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function entryFemaleValue(entry: BoardEntry) {
  return /filly|mare/i.test(entry.sex ?? entry.value?.sex ?? "");
}

function entryPriceValue(entry: BoardEntry) {
  const price = entry.claimingPrice ?? entry.value?.race.claimingPrice ?? null;
  const purse = entry.purse ?? entry.value?.race.purseAmount ?? null;
  if (price != null && price > 0 && purse != null && purse >= price * 1.5) return true;
  if ((entry.value?.earningsToTag ?? 0) > 1) return true;
  if ((entry.value?.saleToTag ?? 0) > 1) return true;
  return false;
}

/** Claiming horses with a value signal score above the rest, then the other claimers, then the open races. */
export function claimHotScore(entry: BoardEntry) {
  let score = 0;
  if (entryHasOwnBlack(entry)) score += 25;
  if (entryHasDamBlack(entry)) score += 15;
  if (entryClassDrop(entry)) score += 10;
  if (entryBreedingUpside(entry)) score += 5;
  if (entryFemaleValue(entry)) score += 8;
  if (entryPriceValue(entry)) score += 12;
  return score;
}

function matchReasonsFor(entry: BoardEntry) {
  const reasons: string[] = [];
  if (entryHasOwnBlack(entry)) reasons.push("Own black type");
  if (entryHasDamBlack(entry)) reasons.push("1st-dam black type");
  if (entryClassDrop(entry)) reasons.push("Class drop");
  if (entryBreedingUpside(entry)) reasons.push("Breeding upside");
  if (entryFemaleValue(entry)) reasons.push("Mare/filly breeding value");
  if (entryPriceValue(entry)) reasons.push("Claiming price value");
  return reasons;
}

function byCard(a: BoardEntry, b: BoardEntry) {
  return a.raceDate.localeCompare(b.raceDate) || String(a.trackName ?? "").localeCompare(String(b.trackName ?? "")) || (a.raceNumber ?? 0) - (b.raceNumber ?? 0) || a.horseName.localeCompare(b.horseName);
}

function heatGroup(entry: BoardEntry) {
  const claiming = entry.isClaiming || (entry.claimingPrice != null && entry.claimingPrice > 0);
  if (!claiming) return 2;
  return claimHotScore(entry) > 0 ? 0 : 1;
}

function sortHottest(entries: BoardEntry[]) {
  entries.sort((a, b) => heatGroup(a) - heatGroup(b) || (heatGroup(a) === 0 ? claimHotScore(b) - claimHotScore(a) : 0) || byCard(a, b));
}

function sortBoard(entries: BoardEntry[], sort: string | null) {
  if (sort === "price") entries.sort((a, b) => (b.claimingPrice ?? -1) - (a.claimingPrice ?? -1) || a.horseName.localeCompare(b.horseName));
  else if (sort === "name") entries.sort((a, b) => a.horseName.localeCompare(b.horseName));
  else if (sort === "date") sortEntries(entries);
  else if (sort === "value") entries.sort((a, b) => (a.value?.sortIndex ?? 1_000_000) - (b.value?.sortIndex ?? 1_000_000) || a.horseName.localeCompare(b.horseName));
  else sortHottest(entries);
}

function clipNote(value: string | null | undefined, max: number) {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;
  if (text.length <= max) return text;
  const sliced = text.slice(0, max);
  const cut = Math.max(sliced.lastIndexOf(" "), sliced.lastIndexOf("|"), sliced.lastIndexOf(";"));
  return (cut >= Math.floor(max * 0.6) ? sliced.slice(0, cut) : sliced).replace(/[\s|,;:(-]+$/g, "").trim() || sliced.trim();
}

function presentWatchOuts(value: string | null | undefined) {
  return cleanWatchOuts(value, 160);
}

function presentDamFields(entry: { firstDamText?: string | null; damBlackTypeText?: string | null; dam?: string | null; blackTypeNotes?: string | null }) {
  const record = entry.firstDamText ?? entry.damBlackTypeText ?? null;
  const line = firstDamLine(record, entry.dam);
  return {
    firstDamText: line ?? record,
    firstDamLine: line,
    // Unlabeled record stays on damBlackTypeText. The labeled line is firstDamText.
    damBlackTypeText: stripDamLabel(entry.damBlackTypeText) ?? stripDamLabel(record),
    blackTypeNotes: blackTypeNotesWithoutDam(entry.blackTypeNotes, record, entry.dam),
  };
}

function compactBrief(entry: BoardEntry): Record<string, unknown> | null {
  if (!entry.scoutBrief && !entry.scoutBriefId && !entry.summaryNotes && !entry.blackTypeNotes && !entry.riskNotes) return null;
  const brief = entry.scoutBrief ?? {};
  const next: Record<string, unknown> = {
    id: entry.scoutBriefId ?? brief.id ?? null,
    summaryNotes: clipNote(entry.summaryNotes ?? (typeof brief.summaryNotes === "string" ? brief.summaryNotes : null), 180),
    blackTypeNotes: clipNote(blackTypeNotesWithoutDam(entry.blackTypeNotes ?? (typeof brief.blackTypeNotes === "string" ? brief.blackTypeNotes : null), entry.firstDamText ?? entry.damBlackTypeText, entry.dam), 220),
    riskNotes: presentWatchOuts(entry.riskNotes ?? (typeof brief.riskNotes === "string" ? brief.riskNotes : null)),
    crossNotes: clipNote(entry.crossNotes, 240),
    reEnteredNote: clipNote(entry.reEnteredNote, 240),
    sireBookNotes: clipNote(entry.sireBookNotes, 180),
    scoutAgentName: entry.scoutAgentName,
    equibaseUrl: entry.equibaseUrl,
    status: entry.status ?? entry.reviewStatus ?? "new",
    managerNotes: entry.managerNotes,
  };
  for (const [key, value] of Object.entries(next)) if (value == null || value === "") delete next[key];
  return next;
}

function sortEntries(entries: BoardEntry[]) {
  entries.sort((a, b) => a.raceDate.localeCompare(b.raceDate) || String(a.trackName).localeCompare(String(b.trackName)) || (a.raceNumber ?? 0) - (b.raceNumber ?? 0) || a.horseName.localeCompare(b.horseName));
}

const REQUIREMENT_FIELDS = new Set([
  "ownBlackType",
  "damBlackType",
  "ownBlackTypeText",
  "ownStakesWinner",
  "ownStakesPlaced",
  "damStakesWinner",
  "damStakesPlaced",
  "damBlackTypeText",
  "firstDamText",
  "classDrop",
  "breedingUpside",
  "isClaiming",
  "hotScore",
  "matchReasons",
  "sex",
  "sexLabel",
  "sexAgeLabel",
  "sire",
  "dam",
  "damSire",
  "broodmareSire",
  "jockey",
  "trainer",
  "owner",
  "postPosition",
  "morningLine",
  "raceType",
  "claimingPrice",
  "purse",
  "stayblzScore",
  "overallScore",
  "record",
  "careerStarts",
  "ageAndRunway",
]);

function salesHistoryTextFor(sales: ClaimValue["salesHistory"] | null | undefined) {
  return dedupeSaleLines(formattedSalesHistoryText(sales));
}

function boardSaleFields(entry: BoardEntry) {
  const raw = entry.salesHistory ?? entry.value?.salesHistory ?? null;
  const sales = formatSalesHistory(raw);
  const own = collectClaimSaleComps(saleInputFromHistory(sales ?? raw, entry.value?.whyValue));
  const comps = dedupeSaleComps(own.length ? own : (entry.sireSaleComps ?? []));
  const earningsUsd = entry.earningsUsd ?? entry.value?.earningsUsd ?? null;
  const commercialValueEstimate = entry.commercialValueEstimate ?? entry.pickCard?.commercialValueEstimate ?? null;
  return {
    salesHistory: sales,
    salesHistoryText: salesHistoryTextFor(sales ?? raw),
    earningsUsd: typeof earningsUsd === "number" ? earningsUsd : null,
    salePriceUsd: own.length ? own[0]!.priceUsd : null,
    comps,
    saleComps: comps,
    compCount: comps.length,
    commercialValueEstimate,
    compsStatus: compsStatusFor({
      compCount: comps.length,
      comps,
      commercialValueEstimate,
      commercialResolved: entry.pickCard?.commercialResolved === true,
      stayblzScore: entry.stayblzScore ?? entry.pickCard?.stayblzScore ?? null,
    }),
  };
}

export function boardCareerFields(entry: BoardEntry) {
  const record = pickBestCareerRecord(
    typeof entry.record === "string" ? entry.record : null,
    entry.value?.record,
    entry.profileCareer?.record,
  );
  const careerStarts = careerStartsCount(record) ?? (typeof entry.careerStarts === "number" ? entry.careerStarts : null);
  return { record, careerStarts };
}

function compactScoreBreakdown(breakdown: NonNullable<BoardEntry["scoreBreakdown"]>) {
  return {
    factorsAvailableCount: breakdown.factorsAvailableCount,
    factorsTotalCount: breakdown.factorsTotalCount,
    factors: breakdown.factors.map((factor) => ({
      key: factor.key,
      maxWeight: factor.maxWeight,
      score: factor.score,
      available: factor.available,
      tier: factor.tier,
      displayValue: factor.displayValue.length > 80 ? `${factor.displayValue.slice(0, 77)}...` : factor.displayValue,
    })),
  };
}

function stayblzCardFields(entry: BoardEntry) {
  const card = entry.pickCard;
  const score = entryStayblzScore(entry);
  const breakdown = entry.scoreBreakdown ?? card?.scoreBreakdown ?? null;
  return {
    stayblzScore: score,
    overallScore: typeof entry.overallScore === "number" ? entry.overallScore : (card?.overallScore ?? score),
    overallGrade: entry.overallGrade ?? card?.overallGrade ?? null,
    scoreTrack: entry.scoreTrack ?? card?.scoreTrack ?? null,
    dataConfidence: entry.dataConfidence ?? card?.dataConfidence ?? null,
    dataCoveragePct: typeof entry.dataCoveragePct === "number" ? entry.dataCoveragePct : (card?.dataCoveragePct ?? null),
    scoreBreakdown: breakdown,
    factorsAvailableCount: typeof entry.factorsAvailableCount === "number"
      ? entry.factorsAvailableCount
      : (breakdown?.factorsAvailableCount ?? null),
    factorsTotalCount: typeof entry.factorsTotalCount === "number"
      ? entry.factorsTotalCount
      : (breakdown?.factorsTotalCount ?? (score != null ? 7 : null)),
    valueTier: entry.valueTier ?? card?.valueTier ?? null,
    valueTierLabel: entry.valueTierLabel ?? card?.valueTierLabel ?? null,
    valueTierPhrase: entry.valueTierPhrase ?? card?.valueTierPhrase ?? null,
    whatsGood: entry.whatsGood ?? card?.whatsGood ?? null,
    whatsNotGood: entry.whatsNotGood ?? card?.whatsNotGood ?? null,
  };
}

function preserveBoardScoreFields(entry: BoardEntry, next: Row) {
  const cardFields = stayblzCardFields(entry);
  if (cardFields.stayblzScore != null) {
    next.stayblzScore = cardFields.stayblzScore;
    next.overallScore = cardFields.overallScore ?? cardFields.stayblzScore;
  }
  if (cardFields.scoreTrack) next.scoreTrack = cardFields.scoreTrack;
  if (cardFields.dataConfidence) next.dataConfidence = cardFields.dataConfidence;
  if (cardFields.dataCoveragePct != null) next.dataCoveragePct = cardFields.dataCoveragePct;
  if (cardFields.scoreBreakdown) next.scoreBreakdown = compactScoreBreakdown(cardFields.scoreBreakdown);
  if (cardFields.factorsAvailableCount != null) next.factorsAvailableCount = cardFields.factorsAvailableCount;
  if (cardFields.factorsTotalCount != null) next.factorsTotalCount = cardFields.factorsTotalCount;
  if (cardFields.valueTier != null) next.valueTier = cardFields.valueTier;
  if (cardFields.valueTierLabel) next.valueTierLabel = cardFields.valueTierLabel;
  if (cardFields.valueTierPhrase) next.valueTierPhrase = cardFields.valueTierPhrase;
  const career = boardCareerFields(entry);
  next.record = career.record;
  next.careerStarts = career.careerStarts;
  if (entry.pickCard?.ageAndRunway) next.ageAndRunway = entry.pickCard.ageAndRunway;
  else if (entry.ageAndRunway) next.ageAndRunway = entry.ageAndRunway;
  const fields = boardSaleFields(entry);
  next.commercialValueEstimate = fields.commercialValueEstimate;
  next.salesHistory = fields.salesHistory;
  next.salesHistoryText = fields.salesHistoryText;
  next.earningsUsd = fields.earningsUsd;
  next.salePriceUsd = fields.salePriceUsd;
  next.comps = fields.comps;
  next.saleComps = fields.saleComps;
  next.compCount = fields.compCount;
  next.compsStatus = fields.compsStatus;
  const auctionSales = auctionSalesForCard(entry);
  if (auctionSales) next.salesHistoryRows = auctionSales;
  delete next.auctionSaleHistory;
  if (entry.auctionSales != null) next.auctionSales = entry.auctionSales;
}

function leanBoardEntry(entry: BoardEntry, keepValue: boolean): BoardEntry {
  const next: Row = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key === "value" || key === "pickCard" || key === "verifiedPhoto" || key === "profileCareer" || key === "auctionSaleHistory" || key === "whatsGood" || key === "whatsNotGood" || key === "overallGrade") continue;
    if (REQUIREMENT_FIELDS.has(key)) {
      next[key] = value ?? (key === "matchReasons" ? [] : null);
      continue;
    }
    if (value == null || value === "") {
      if (key === "watchlistItem" || key === "managerNotes" || key === "status") next[key] = value ?? null;
      continue;
    }
    if (Array.isArray(value) && value.length === 0) continue;
    next[key] = value;
  }
  if (!keepValue || !entry.value) {
    next.value = null;
    next.summaryNotes = clipNote(entry.summaryNotes, 180);
    const dam = presentDamFields(entry);
    next.firstDamText = dam.firstDamText;
    next.firstDamLine = dam.firstDamLine;
    next.damBlackTypeText = dam.damBlackTypeText;
    next.blackTypeNotes = clipNote(dam.blackTypeNotes, 220);
    next.riskNotes = presentWatchOuts(entry.riskNotes);
    next.scoutBriefId = entry.scoutBriefId;
    next.scoutBrief = compactBrief(entry);
    preserveBoardScoreFields(entry, next);
    return next as BoardEntry;
  }
  next.summaryNotes = clipNote(entry.summaryNotes, 180);
  const dam = presentDamFields(entry);
  next.firstDamText = dam.firstDamText;
  next.firstDamLine = dam.firstDamLine;
  next.damBlackTypeText = dam.damBlackTypeText;
  next.blackTypeNotes = clipNote(dam.blackTypeNotes, 220);
  next.riskNotes = presentWatchOuts(entry.riskNotes);
  next.scoutBriefId = entry.scoutBriefId;
  next.valueEntryId = entry.valueEntryId;
  next.scoutBrief = compactBrief(entry);
  const value: Row = { ...(entry.value as Row) };
  value.blackTypeNotes = clipNote(blackTypeNotesWithoutDam(entry.value.blackTypeNotes, entry.firstDamText ?? entry.damBlackTypeText, entry.dam), 220);
  value.riskNotes = presentWatchOuts(entry.value.riskNotes);
  for (const [key, item] of Object.entries(value)) {
    if (item == null && key !== "earningsToTag" && key !== "saleToTag") delete value[key];
  }
  if (value.vetsList && typeof value.vetsList === "object") {
    const vets = { ...(value.vetsList as Row) };
    for (const [key, item] of Object.entries(vets)) if (item == null && key !== "onList") delete vets[key];
    value.vetsList = vets;
  }
  if (value.race && typeof value.race === "object") {
    const race = { ...(value.race as Row) };
    for (const key of ["track", "trackSlug", "date", "raceNumber", "postTime", "claimingPrice", "purseAmount", "conditions", "trainer", "jockey"]) delete race[key];
    value.race = race;
  }
  if (value.pedigree && typeof value.pedigree === "object") {
    const pedigree = { ...(value.pedigree as Row) };
    for (const key of ["sire", "dam", "damSire", "line", "status", "source"]) delete pedigree[key];
    if (Object.keys(pedigree).length) value.pedigree = pedigree;
    else delete value.pedigree;
  }
  if (value.layoff && typeof value.layoff === "object") {
    const layoff = value.layoff as Row;
    value.layoff = {
      checked: layoff.checked ?? null,
      method: layoff.method ?? null,
      daysSinceLastStart: layoff.daysSinceLastStart ?? layoff.daysSinceLastStartForEntry ?? null,
      isLongLayoff: layoff.isLongLayoff ?? layoff.isLongLayoffForEntry ?? null,
    };
  }
  const career = boardCareerFields(entry);
  if (!value.record && career.record) value.record = career.record;
  next.value = value;
  preserveBoardScoreFields(entry, next);
  return next as BoardEntry;
}

type BoardCacheSlot = { at: number; generation: number; entries: BoardEntry[]; reportOnly: boolean };
const boardCache = new Map<string, BoardCacheSlot>();
const boardInflight = new Map<string, Promise<BoardCacheSlot>>();
let boardBuildHold: Promise<void> | null = null;

/** Tests: hold a board rebuild so status and board reads can prove they do not wait on it. */
export function holdClaimBoardBuild(hold: Promise<void> | null) {
  boardBuildHold = hold;
}

let careerAttachHold: Promise<void> | null = null;

/** Tests: hold career-fact attach so restore can prove it still serves the snapshot. */
export function holdClaimCareerAttach(hold: Promise<void> | null) {
  careerAttachHold = hold;
}
/** Shared board stays fresh for 5 minutes. Rebuilds used to run every 60s and stall the 903 MB host. */
export const CLAIM_BOARD_TTL_MS = 5 * 60_000;
const BOARD_TTL_MS = CLAIM_BOARD_TTL_MS;
const BOARD_STALE_MS = 30 * 60_000;
export const CLAIM_BOARD_WARM_MS = 5 * 60_000;
const CAREER_ATTACH_MS = process.env.NODE_ENV === "test" ? 5_000 : 2_000;
const COLD_BOARD_WAIT_MS = process.env.NODE_ENV === "test" ? 12_000 : 8_000;

async function settleWithin<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  void work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function claimCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.CLAIM_BOARD_CACHE === "on";
}

type Timed<T> = { at: number; value: T };
type BriefRead = { rows: Row[]; missing: boolean };
type WatchRead = { rows: Row[]; missing: boolean };
const briefCache = new Map<string, Timed<BriefRead>>();
const briefInflight = new Map<string, Promise<BriefRead>>();
const watchCache = new Map<string, Timed<WatchRead>>();
const watchInflight = new Map<string, Promise<WatchRead>>();
const actionCache = new Map<string, Timed<Map<string, Row>>>();
const actionInflight = new Map<string, Promise<Map<string, Row>>>();

function keepCached<T>(value: T) {
  return !(value && typeof value === "object" && "missing" in (value as object) && (value as { missing?: boolean }).missing);
}

async function cachedClaimRead<T>(
  cache: Map<string, Timed<T>>,
  inflight: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  if (!claimCacheOn()) return load();
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age <= BOARD_TTL_MS) return hit.value;
  const running = inflight.get(key);
  if (hit && age <= BOARD_STALE_MS) {
    if (!running) {
      const job = load().then((value) => {
        if (keepCached(value)) cache.set(key, { at: Date.now(), value });
        return value;
      }).finally(() => {
        if (inflight.get(key) === job) inflight.delete(key);
      });
      inflight.set(key, job);
      void job.catch(() => undefined);
    }
    return hit.value;
  }
  if (running) return running;
  const job = load().then((value) => {
    if (keepCached(value)) cache.set(key, { at: Date.now(), value });
    return value;
  }).finally(() => {
    if (inflight.get(key) === job) inflight.delete(key);
  });
  inflight.set(key, job);
  return job;
}

async function readBriefs(today: string, through: string) {
  return cachedClaimRead(briefCache, briefInflight, `${today}|${through}`, () =>
    rows("claim_game_scout_briefs", (query) => query.select(BRIEF_COLUMNS).gte("race_date", today).lte("race_date", through).limit(500)),
  );
}

async function readWatch(userId: string) {
  if (!userId) return { rows: [] as Row[], missing: false };
  return cachedClaimRead(watchCache, watchInflight, userId, () => readWatchRows(userId));
}

async function readActions(userId: string) {
  const { loadBoardActions } = await import("./claimGameValue.js");
  return cachedClaimRead(actionCache, actionInflight, userId, () => loadBoardActions(userId));
}

type PresentedBoard = Awaited<ReturnType<typeof presentBoard>>;
const presentedCache = new Map<string, { at: number; boardAt: number; overlay: number; body: PresentedBoard }>();
const PRESENTED_TTL_MS = 20_000;
const PRESENTED_STALE_MS = 10 * 60_000;
const BOARD_READ_MS = process.env.NODE_ENV === "test" ? 2_500 : 2_500;
let boardPresentHold: Promise<void> | null = null;

/** Tests: hold board presentation so a read can prove it serves the last snapshot. */
export function holdClaimBoardPresent(hold: Promise<void> | null) {
  boardPresentHold = hold;
}
const presentedRefresh = new Map<string, Promise<PresentedBoard>>();
type PicksBoardCache = {
  at: number;
  boardAt: number;
  today: string;
  through: string;
  entries: BoardEntry[];
  generation: number;
};
const picksBoardCache = new Map<string, PicksBoardCache>();
const PICKS_BOARD_MS = 20_000;

function presentedCacheOn() {
  return process.env.NODE_ENV !== "test" || process.env.CLAIM_BOARD_CACHE === "on";
}

function presentedKey(userId: string, filters: BoardFilters) {
  return `${userId}|${claimGameValuationCacheTag()}|${JSON.stringify(filters)}`;
}

function stampPresentedBoard(body: PresentedBoard) {
  const generatedAt = new Date().toISOString();
  return { ...body, generatedAt, updatedAt: generatedAt };
}

function readPresentedBoard(userId: string, filters: BoardFilters, boardAt: number, allowStale = false) {
  if (!presentedCacheOn()) return null;
  const hit = presentedCache.get(presentedKey(userId, filters));
  if (!hit) return null;
  const overlayMatches = hit.overlay === claimOverlayGeneration(userId);
  const boardMatches = hit.boardAt === boardAt;
  if (!allowStale && (!boardMatches || !overlayMatches)) return null;
  const age = Date.now() - hit.at;
  if (age > PRESENTED_STALE_MS && !allowStale) return null;
  return { body: stampPresentedBoard(hit.body), fresh: age <= PRESENTED_TTL_MS && boardMatches && overlayMatches };
}

function lastPresentedBoard(userId: string, filters: BoardFilters) {
  return readPresentedBoard(userId, filters, 0, true);
}

function keepPresentedBoard(userId: string, filters: BoardFilters, boardAt: number, body: PresentedBoard) {
  if (!presentedCacheOn()) return;
  presentedCache.set(presentedKey(userId, filters), {
    at: Date.now(),
    boardAt,
    overlay: claimOverlayGeneration(userId),
    body,
  });
  while (presentedCache.size > 200) {
    const oldest = presentedCache.keys().next().value;
    if (oldest === undefined) break;
    presentedCache.delete(oldest);
  }
}

/** Tests: age presented board answers so expiry can be checked without waiting. */
export function agePresentedBoardsForTest(ms: number) {
  if (!(ms > 0)) return;
  for (const slot of presentedCache.values()) slot.at -= ms;
}

function forgetPresentedBoards(userId?: string) {
  if (!userId) {
    presentedCache.clear();
    presentedRefresh.clear();
    picksBoardCache.clear();
    return;
  }
  for (const key of [...presentedCache.keys()]) {
    if (key.startsWith(`${userId}|`)) presentedCache.delete(key);
  }
  for (const key of [...presentedRefresh.keys()]) {
    if (key.startsWith(`${userId}|`)) presentedRefresh.delete(key);
  }
  picksBoardCache.delete(userId);
}

async function loadBoardOverlay(userId: string, today: string, through: string) {
  const [briefsResult, watchResult, actions] = await Promise.all([
    readBriefs(today, through),
    readWatch(userId),
    readActions(userId),
  ]);
  if (watchResult.missing) throw new ClaimGameUnavailable();
  return { briefsResult, watchResult, actions };
}

const overlayGeneration = new Map<string, number>();

export function claimOverlayGeneration(userId: string) {
  return overlayGeneration.get(userId) ?? 0;
}

let dropClaimPicks: ((userId: string) => void) | null = null;

export function onClaimPicksForget(drop: (userId: string) => void) {
  dropClaimPicks = drop;
}

export function forgetClaimMemberOverlay(userId: string) {
  if (!userId) return;
  watchCache.delete(userId);
  watchInflight.delete(userId);
  actionCache.delete(userId);
  actionInflight.delete(userId);
  overlayGeneration.set(userId, (overlayGeneration.get(userId) ?? 0) + 1);
  forgetPresentedBoards(userId);
  dropClaimPicks?.(userId);
}

export function forgetClaimBriefs() {
  briefCache.clear();
  briefInflight.clear();
  forgetPresentedBoards();
  if (!claimCacheOn()) {
    boardCache.clear();
    boardInflight.clear();
    return;
  }
  for (const slot of boardCache.values()) slot.at = 0;
}

export function clearClaimBoardCache() {
  lastGoodStatus.clear();
  statusInflight.clear();
  boardCache.clear();
  boardInflight.clear();
  forgetClaimBriefs();
  watchCache.clear();
  watchInflight.clear();
  actionCache.clear();
  actionInflight.clear();
  postedWarm = null;
  postedRaceMax.clear();
  overlayGeneration.clear();
  forgetPresentedBoards();
  forgetStoredRunnerFacts();
}

/** Keep the last good board on screen and rebuild in the background after entries change. */
export function refreshClaimBoardCache() {
  if (!claimCacheOn()) {
    clearClaimBoardCache();
    return;
  }
  for (const slot of boardCache.values()) slot.at = 0;
  postedWarm = null;
  forgetStoredRunnerFacts();
  briefCache.clear();
  void (async () => {
    const pending = [...boardInflight.values()];
    if (pending.length) await Promise.all(pending.map((job) => job.catch(() => undefined)));
    await warmSharedBoard();
  })().catch(() => undefined);
}
const CARD_COLUMNS = "code,race_date,slug,race_number,track,status,abandoned,claiming,race_class,race_name,conditions,condition,details,prize_money,country,start_time,distance,timezone";
const ENTRY_COLUMNS = "horse_key,horse_name,race_date,code,slug,race_number,scratched,details,sire,dam,sex,age,program,barrier,jockey_name,trainer_name";
/** Matches `entries_ahead_cards` from migration 202612280011. */
const AHEAD_COLUMNS = "race_date,code,track_slug,country,track_name,races,fetched_at";
const DAY_COLUMNS = "id,race_date,status,track_id";
const PROFILE_COLUMNS = "horse_key,horse_name,sire,dam,sex,details";
const RACE_COLUMNS = "id,day_id,race_number,status,race_type,name,conditions,claiming_price,purse,post_time,distance_value,distance_unit,surface";
const RUNNER_COLUMNS = "race_id,horse_id,scratched,claiming_price,program_number,post_position,morning_line,jockey_id,trainer_id,owner_id";
const HORSE_COLUMNS = "id,name,sire,dam,dam_sire,sex,foaled_year";
const TRACK_COLUMNS = "id,name,code,breed";
const BRIEF_COLUMNS = "id,horse_key,horse_name,race_date,claiming_price,track_name,race_number,post_time,equibase_url,sire,dam,dam_sire,summary_notes,cross_notes,scout_agent_name,report_id,review_status,claiming_label,is_optional_claiming,re_entered,re_entered_note,manager_notes,published,not_checked";
const WATCH_COLUMNS = "id,user_id,horse_key,horse_name,race_date,track_name,race_number,claiming_price,sire,dam,dam_sire,equibase_url,scout_notes,cross_note,sales_checked,vet_checked,alert_before_post,created_at,updated_at";
const WATCH_COLUMNS_STATUS = `${WATCH_COLUMNS},review_status`;
let watchStatusColumn: boolean | null = null;

function watchSelectColumns() {
  return watchStatusColumn === false ? WATCH_COLUMNS : WATCH_COLUMNS_STATUS;
}

async function readWatchRows(userId: string) {
  const columns = watchSelectColumns();
  const result = await rows("claim_game_watchlist", (query) => query.select(columns).eq("user_id", userId).limit(500));
  if (result.missing && columns !== WATCH_COLUMNS) {
    watchStatusColumn = false;
    return rows("claim_game_watchlist", (query) => query.select(WATCH_COLUMNS).eq("user_id", userId).limit(500));
  }
  if (!result.missing && columns !== WATCH_COLUMNS) watchStatusColumn = true;
  return result;
}

function boardCacheKey(today: string, through: string, reportId: string | null) {
  return `${today}|${through}|${reportId ?? ""}|${claimGameValuationCacheTag()}`;
}

/** A warmed 14-day board answers every shorter window. Longer windows keep their own build. */
function cacheThroughFor(today: string, through: string) {
  const defaultThrough = addDays(today, DEFAULT_DAYS);
  return through <= defaultThrough ? defaultThrough : through;
}

function startBoardBuild(
  userId: string,
  filters: BoardFilters,
  today: string,
  through: string,
  cacheKey: string,
  loadValueWindow: typeof import("./claimGameValue.js").loadValueWindow,
  boardValueFromRow: typeof import("./claimGameValue.js").boardValueFromRow,
) {
  const pending = boardInflight.get(cacheKey);
  if (pending) return pending;
  const job = buildSharedBoard(userId, filters, today, through, loadValueWindow, boardValueFromRow).then(async (shared) => {
    if (shared.entries.length > 0) {
      if (!filters.reportId && through === addDays(today, DEFAULT_DAYS)) {
        await writeClaimBoardSnapshot({
          version: CLAIM_BOARD_SNAPSHOT_VERSION,
          today,
          through,
          savedAt: Date.now(),
          generation: shared.generation,
          reportOnly: shared.reportOnly,
          entries: shared.entries,
        });
      }
      boardCache.set(cacheKey, shared);
    } else {
      const previous = boardCache.get(cacheKey);
      if (!previous || previous.entries.length === 0) boardCache.delete(cacheKey);
    }
    return boardCache.get(cacheKey) ?? shared;
  }).finally(() => {
    if (boardInflight.get(cacheKey) === job) boardInflight.delete(cacheKey);
  });
  boardInflight.set(cacheKey, job);
  return job;
}

/** Cached upcoming board rows, if a snapshot or earlier build is already in memory. This does not rebuild the board. */
export async function peekClaimBoardEntries() {
  const today = utahToday();
  const through = addDays(today, DEFAULT_DAYS);
  return (await peekSharedBoard(today, through, null))?.entries ?? [];
}

async function seedRestoredSnapshot(snapshot: NonNullable<ReturnType<typeof readClaimBoardSnapshot>>, today: string, through: string, cacheKey: string) {
  const entries: BoardEntry[] = [];
  let kept = 0;
  for (const entry of snapshot.entries as BoardEntry[]) {
    await yieldEvery(++kept);
    const raceDate = dayOf(entry.raceDate);
    if (!!raceDate && raceDate >= today && raceDate <= through) {
      if (!Array.isArray(entry.notChecked)) entry.notChecked = [];
      if (!Array.isArray(entry.matchReasons)) entry.matchReasons = [];
      entries.push(entry);
    }
  }
  if (!entries.length) return null;
  // Serve the restored rows immediately. Career attach stays off the first read.
  boardCache.set(cacheKey, {
    at: 0,
    generation: snapshot.generation,
    entries,
    reportOnly: snapshot.reportOnly === true,
  });
  return entries;
}

async function finishRestoredSnapshot(entries: BoardEntry[], snapshot: NonNullable<ReturnType<typeof readClaimBoardSnapshot>>, cacheKey: string) {
  try {
    await settleWithin((async () => {
      if (careerAttachHold) await careerAttachHold;
      const { loadRecentCareerRows, boardValueFromRow } = await import("./claimGameValue.js");
      const careerRows = await loadRecentCareerRows(utahToday());
      await attachCarriedCareerFacts(entries, careerRows, boardValueFromRow);
    })(), CAREER_ATTACH_MS, undefined);
  } catch {
    // A career-row miss still serves the restored board; the background rebuild retries.
  }
  await settleBoardEntries(entries);
  await applyDamBlackTypeFromCacheAsync(entries);
  await yieldLoop();
  propagateDamBlackType(entries);
  await yieldLoop();
  void warmDamBlackTypeCache().catch(() => undefined);
  if (boardNeedsPickCards(entries) || entries.some((entry) => entryNeedsCareerCards(entry))) {
    await enrichClaimPickCards(entries);
  }
  await stampBoardScores(entries);
  try {
    await attachClaimAuctionSales(entries);
  } catch {
    // Auction history is optional on restore. The seeded snapshot still answers.
  }
  if (entries.some((entry) => entry.verifiedPhoto === undefined)) {
    void runAsBackground(async () => {
      await attachStoredHorsePhotos(entries);
      queueClaimPickPhotoEnrichment(entries);
    }).catch(() => undefined);
  }
  boardCache.set(cacheKey, {
    at: 0,
    generation: snapshot.generation,
    entries,
    reportOnly: snapshot.reportOnly === true,
  });
}

let snapshotRestore: Promise<boolean> | null = null;

/** Put the last saved board in memory so a restart or date rollover does not wait on a cold build. */
export async function restoreClaimBoardSnapshot() {
  if (snapshotRestore) return snapshotRestore;
  snapshotRestore = (async () => {
    if (!claimCacheOn()) return false;
    const today = utahToday();
    const through = addDays(today, DEFAULT_DAYS);
    const cacheKey = boardCacheKey(today, through, null);
    const cached = boardCache.get(cacheKey);
    if (cached && cached.entries.length > 0) return true;
    const snapshot = readClaimBoardSnapshot() ?? await loadClaimBoardSnapshot();
    if (!snapshot) return false;
    await yieldLoop();
    const entries = await seedRestoredSnapshot(snapshot, today, through, cacheKey);
    // The in-memory board now owns these rows. Drop the parsed snapshot copy.
    if (entries) {
      clearClaimBoardSnapshotMemory();
      // Career attach stays bounded. A slow attach still leaves the seeded rows readable.
      await settleWithin(finishRestoredSnapshot(entries, snapshot, cacheKey), CAREER_ATTACH_MS + 500, undefined);
    }
    return !!entries;
  })().finally(() => {
    snapshotRestore = null;
  });
  return snapshotRestore;
}

async function restoreClaimBoardForRead() {
  if (!claimCacheOn()) return false;
  const today = utahToday();
  const through = addDays(today, DEFAULT_DAYS);
  const cacheKey = boardCacheKey(today, cacheThroughFor(today, through), null);
  const cached = boardCache.get(cacheKey);
  if (cached && cached.entries.length > 0) return true;
  // Disk seed is the cold-start path. Wait for the snapshot rows, not the background rescore.
  return settleWithin(restoreClaimBoardSnapshot(), BOARD_READ_MS, false);
}

async function sharedBoard(userId: string, filters: BoardFilters, today: string, through: string) {
  const { loadValueWindow, boardValueFromRow, valueCacheGeneration } = await import("./claimGameValue.js");
  const cacheThrough = cacheThroughFor(today, through);
  const cacheKey = boardCacheKey(today, cacheThrough, filters.reportId);
  if (claimCacheOn() && !filters.reportId) await restoreClaimBoardForRead();
  const cached = claimCacheOn() ? boardCache.get(cacheKey) : undefined;
  const age = cached ? Date.now() - cached.at : Infinity;
  if (cached && cached.entries.length > 0 && cached.generation === valueCacheGeneration() && age <= BOARD_TTL_MS) return cached;
  if (cached && cached.entries.length > 0) {
    void runAsBackground(() => startBoardBuild(filters.reportId ? userId : "", filters, today, cacheThrough, cacheKey, loadValueWindow, boardValueFromRow)).catch(() => undefined);
    return cached;
  }
  const pending = boardInflight.get(cacheKey);
  if (pending) {
    const stale = boardCache.get(cacheKey);
    if (stale && stale.entries.length > 0) return stale;
    return waitForColdBoard(pending, cacheKey);
  }
  return waitForColdBoard(
    startBoardBuild(filters.reportId ? userId : "", filters, today, cacheThrough, cacheKey, loadValueWindow, boardValueFromRow),
    cacheKey,
  );
}

async function waitForColdBoard(pending: Promise<BoardCacheSlot>, cacheKey: string) {
  const cachedNow = () => {
    const slot = boardCache.get(cacheKey);
    return slot && slot.entries.length > 0 ? slot : null;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  void pending.catch(() => undefined);
  try {
    const winner = await Promise.race([
      pending.then(
        (slot) => ({ ok: true as const, slot }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
      new Promise<{ ok: true; slot: BoardCacheSlot | null }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: true, slot: cachedNow() }), COLD_BOARD_WAIT_MS);
      }),
    ]);
    if (!winner.ok) {
      const cached = cachedNow();
      if (cached) return cached;
      throw winner.error;
    }
    if (winner.slot && winner.slot.entries.length > 0) return winner.slot;
    const cached = cachedNow();
    if (cached) return cached;
    return winner.slot ?? { at: Date.now(), generation: 0, entries: [], reportOnly: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const CLAIM_COUNTRY_CODES = new Set(["IRE", "GB", "USA", "UAE", "AUS", "NZ", "JPN", "ARG", "BRZ", "CHI", "SAF", "GER", "ITY", "CAN", "FR", "KY", "NY", "PA", "MD", "FL", "CA", "LA", "ON"]);

function splitClaimCountry(value: string | null | undefined) {
  const text = (value ?? "").trim();
  if (!text.endsWith(")")) return { name: text, code: null as string | null };
  const open = text.lastIndexOf("(");
  if (open <= 0) return { name: text, code: null as string | null };
  const code = text.slice(open + 1, -1).trim().toUpperCase();
  if (!CLAIM_COUNTRY_CODES.has(code)) return { name: text, code: null as string | null };
  const name = text.slice(0, open).trimEnd();
  return name ? { name, code } : { name: text, code: null as string | null };
}

function claimCountryCode(value: string | null | undefined) {
  return splitClaimCountry(value).code;
}

function foldClaimIdentity(value: string | null | undefined) {
  return splitClaimCountry(value).name.replace(/\s+/g, " ").toLowerCase();
}

function claimCountryCodesConflict(left: string | null | undefined, right: string | null | undefined) {
  const leftCode = claimCountryCode(left);
  const rightCode = claimCountryCode(right);
  return !!leftCode && !!rightCode && leftCode !== rightCode;
}

/**
 * Read a scored card already sitting on the in-memory Claim Game board.
 * Does not restore a snapshot, rebuild the board, or start a career-start load.
 * Name and code must match. A known sire or dam must agree. Two different scores are a miss.
 * A trailing country code is ignored. Other parentheticals stay.
 * Two explicit country codes that differ do not match.
 */
export function peekCachedClaimPickCard(input: {
  name: string;
  code: "gallops" | "harness";
  sire?: string | null;
  dam?: string | null;
}): import("./claimPickScore").ClaimPickCard | null {
  const wantName = foldClaimIdentity(input.name);
  if (!wantName) return null;
  const wantSire = foldClaimIdentity(input.sire);
  const wantDam = foldClaimIdentity(input.dam);
  const cards: import("./claimPickScore").ClaimPickCard[] = [];
  for (const slot of boardCache.values()) {
    for (const entry of slot.entries) {
      if (foldClaimIdentity(entry.horseName) !== wantName) continue;
      if (claimCountryCodesConflict(input.name, entry.horseName)) continue;
      const code = entry.formfavCode === "harness" ? "harness" : entry.formfavCode === "gallops" ? "gallops" : null;
      if (code !== input.code) continue;
      if (wantSire && entry.sire && (foldClaimIdentity(entry.sire) !== wantSire || claimCountryCodesConflict(input.sire, entry.sire))) continue;
      if (wantDam && entry.dam && (foldClaimIdentity(entry.dam) !== wantDam || claimCountryCodesConflict(input.dam, entry.dam))) continue;
      const card = entry.pickCard;
      if (card && typeof card.stayblzScore === "number" && card.scoreBreakdown?.factorsTotalCount === 7) cards.push(card);
    }
  }
  if (!cards.length) return null;
  const scores = new Set(cards.map((card) => card.stayblzScore));
  if (scores.size !== 1) return null;
  return cards[0];
}

/** Tests seed the in-memory board. Production reads only fill it from a build or snapshot restore. */
export function seedClaimGameBoardCacheForTest(entries: BoardEntry[]) {
  boardCache.set("test-claim-game-board", { at: Date.now(), generation: 0, entries, reportOnly: false });
}

async function peekSharedBoard(today: string, through: string, reportId: string | null) {
  if (!claimCacheOn()) return undefined;
  if (!reportId) await restoreClaimBoardForRead();
  const cacheKey = boardCacheKey(today, cacheThroughFor(today, through), reportId);
  const cached = boardCache.get(cacheKey);
  return cached && cached.entries.length > 0 ? cached : undefined;
}

async function loadPresentedEntries(userId: string, days: number) {
  const today = utahToday();
  const through = addDays(today, days);
  void warmPostedResults(today, through);
  const filters: BoardFilters = {
    minPrice: null,
    maxPrice: null,
    sex: null,
    track: null,
    days,
    targetStallion: null,
    reportId: null,
    date: null,
    limit: null,
    offset: 0,
    tier: null,
    search: null,
    signals: [],
    sort: null,
    sire: null,
    watchlistOnly: false,
    summaryOnly: false,
    claimingOnly: false,
    nonClaiming: false,
    minScore: null,
    optionalClaiming: "all",
    optionalClaim: "include",
  };
  const [shared, overlay] = await Promise.all([
    sharedBoard(userId, filters, today, through),
    loadBoardOverlay(userId, today, through),
  ]);
  const windowed: BoardEntry[] = [];
  let kept = 0;
  for (const entry of shared.entries) {
    await yieldEvery(++kept);
    if (entry.raceDate <= through && startStillUpcoming(entry)) windowed.push(entry);
  }
  const entries = await overlayClaimEntriesAsync(windowed, overlay);
  return { today, through, entries, briefs: overlay.briefsResult.rows };
}

async function presentLoadedBoard(userId: string, filters: BoardFilters) {
  if (boardPresentHold) await boardPresentHold;
  const today = utahToday();
  const through = addDays(today, filters.days);
  const [shared, overlay] = await Promise.all([
    sharedBoard(userId, filters, today, through),
    loadBoardOverlay(userId, today, through),
  ]);
  const windowed = shared.entries.filter((entry) => entry.raceDate <= through && startStillUpcoming(entry));
  ensureDamBlackTypeReady(windowed);
  const body = await presentBoard(userId, filters, windowed, shared.reportOnly, overlay.briefsResult, overlay.watchResult, overlay.actions, today, through);
  keepPresentedBoard(userId, filters, shared.at, body);
  return body;
}

async function filterSnapshotBoard(userId: string, filters: BoardFilters, peeked: { at: number; entries: BoardEntry[]; reportOnly: boolean }) {
  const today = utahToday();
  const through = addDays(today, filters.days);
  const windowed = peeked.entries.filter((entry) => entry.raceDate <= through && startStillUpcoming(entry));
  const body = await presentBoard(
    userId,
    filters,
    windowed,
    peeked.reportOnly,
    { rows: [], missing: false },
    { rows: [], missing: false },
    new Map(),
    today,
    through,
    { skipScore: true },
  );
  const staleBody = { ...body, stale: true };
  keepPresentedBoard(userId, filters, peeked.at, staleBody);
  return staleBody;
}

async function quickPresentedBoard(userId: string, filters: BoardFilters) {
  const today = utahToday();
  const through = addDays(today, filters.days);
  const peeked = await peekSharedBoard(today, through, filters.reportId);
  if (!peeked) return null;
  return filterSnapshotBoard(userId, filters, peeked);
}

function refreshPresentedBoard(userId: string, filters: BoardFilters) {
  const key = presentedKey(userId, filters);
  const running = presentedRefresh.get(key);
  if (running) return running;
  const job = presentLoadedBoard(userId, filters).finally(() => {
    if (presentedRefresh.get(key) === job) presentedRefresh.delete(key);
  });
  presentedRefresh.set(key, job);
  void job.catch(() => undefined);
  return job;
}

export async function loadBoard(userId: string, filters: BoardFilters) {
  const today = utahToday();
  const through = addDays(today, filters.days);
  const peeked = await peekSharedBoard(today, through, filters.reportId);
  if (peeked) {
    const cached = readPresentedBoard(userId, filters, peeked.at);
    if (cached?.fresh) {
      void warmPostedResults(today, through);
      return cached.body;
    }
    if (cached) {
      void warmPostedResults(today, through);
      refreshPresentedBoard(userId, filters);
      return cached.body;
    }
    if (boardPresentHold) {
      const held = lastPresentedBoard(userId, filters);
      if (held) {
        void warmPostedResults(today, through);
        refreshPresentedBoard(userId, filters);
        return held.body;
      }
    }
    // Prefer a presented board so watch and review overlays stay current.
    // If that misses the budget, filter the restored rows in memory.
    void warmPostedResults(today, through);
    const pendingPresented = refreshPresentedBoard(userId, filters);
    const presented = await settleWithin(pendingPresented.then((body) => body, () => null), BOARD_READ_MS, null);
    if (presented) return presented;
    const filtered = await settleWithin(filterSnapshotBoard(userId, filters, peeked), BOARD_READ_MS, null);
    if (filtered) return filtered;
    const held = lastPresentedBoard(userId, filters);
    if (held) return held.body;
  }
  // Posted-result refresh stays off the request. A just-posted race can remain until the next warm.
  void warmPostedResults(today, through);
  const pending = refreshPresentedBoard(userId, filters);
  const fresh = await settleWithin(pending.then((body) => body, () => null), BOARD_READ_MS, null);
  if (fresh) return fresh;
  const stale = lastPresentedBoard(userId, filters);
  if (stale) return stale.body;
  const latePeek = await peekSharedBoard(today, through, filters.reportId);
  if (latePeek) return filterSnapshotBoard(userId, filters, latePeek);
  const late = await settleWithin(pending.then((body) => body, () => null), BOARD_READ_MS, null);
  if (late) return late;
  throw new ClaimGameUnavailable("Race entries took too long. Try again.");
}

/** The same presented board entries the Claim Game board already builds, for the weekly picks. */
export async function loadBoardPool(userId: string) {
  return loadPresentedEntries(userId, DEFAULT_DAYS);
}

export type ClaimPicksOverlay = {
  briefsResult: { rows: Row[]; missing: boolean };
  watchResult: { rows: Row[]; missing: boolean };
  actions: Map<string, Row>;
};

/**
 * Shared upcoming runners for Top 20 Picks. Scoring reads these rows directly.
 * Watchlist, review, and brief overlays are applied only to the selected picks.
 */
export async function loadPicksBoard(userId: string) {
  const today = utahToday();
  const through = addDays(today, DEFAULT_DAYS);
  await restoreClaimBoardForRead();
  void warmPostedResults(today, through);
  const filters: BoardFilters = {
    minPrice: null,
    maxPrice: null,
    sex: null,
    track: null,
    days: DEFAULT_DAYS,
    targetStallion: null,
    reportId: null,
    date: null,
    limit: null,
    offset: 0,
    tier: null,
    search: null,
    signals: [],
    sort: null,
    sire: null,
    watchlistOnly: false,
    summaryOnly: false,
    claimingOnly: false,
    nonClaiming: false,
    minScore: null,
    optionalClaiming: "all",
    optionalClaim: "include",
  };
  const [shared, overlay] = await Promise.all([
    sharedBoard(userId, filters, today, through),
    loadBoardOverlay(userId, today, through),
  ]);
  const cached = picksBoardCache.get(userId);
  let entries = cached
    && cached.boardAt === shared.at
    && cached.today === today
    && cached.through === through
    && Date.now() - cached.at <= PICKS_BOARD_MS
    ? cached.entries
    : null;
  if (!entries) {
    entries = [];
    let kept = 0;
    for (const entry of shared.entries) {
      await yieldEvery(++kept);
      if (entry.raceDate <= through && startStillUpcoming(entry)) entries.push(entry);
    }
    ensureDamBlackTypeReady(entries);
    picksBoardCache.set(userId, {
      at: Date.now(),
      boardAt: shared.at,
      today,
      through,
      entries,
      generation: shared.generation,
    });
  } else {
    entries = entries.filter((entry) => entry.raceDate <= through && startStillUpcoming(entry));
  }
  return {
    today,
    through,
    entries,
    sharedEntries: shared.entries,
    briefs: overlay.briefsResult.rows,
    overlay,
    builtAt: shared.at,
    generation: shared.generation,
    overlayGeneration: claimOverlayGeneration(userId),
  };
}

export function overlayClaimEntries(entries: BoardEntry[], overlay: ClaimPicksOverlay) {
  const indexes = overlayIndexes(overlay.briefsResult, overlay.watchResult);
  return entries.map((entry) => overlayEntry(entry, overlay.briefsResult, overlay.watchResult, overlay.actions, indexes));
}

async function overlayClaimEntriesAsync(entries: BoardEntry[], overlay: ClaimPicksOverlay) {
  const indexes = overlayIndexes(overlay.briefsResult, overlay.watchResult);
  const next: BoardEntry[] = [];
  let overlaid = 0;
  for (const entry of entries) {
    await yieldEvery(++overlaid);
    next.push(overlayEntry(entry, overlay.briefsResult, overlay.watchResult, overlay.actions, indexes));
  }
  return next;
}

/** Rebuild the default shared board before a visitor has to wait on a cold build. */
export async function warmSharedBoard() {
  const today = utahToday();
  const through = addDays(today, DEFAULT_DAYS);
  await restoreClaimBoardSnapshot();
  const filters = { reportId: null, days: DEFAULT_DAYS } as BoardFilters;
  const { loadValueWindow, boardValueFromRow } = await import("./claimGameValue.js");
  const cacheKey = boardCacheKey(today, through, null);
  await startBoardBuild("", filters, today, through, cacheKey, loadValueWindow, boardValueFromRow);
}

/** Snapshot first, then a background rebuild of the shared board and posted-result window. */
export async function prewarmClaimBoard() {
  const today = utahToday();
  const through = addDays(today, DEFAULT_DAYS);
  await restoreClaimBoardSnapshot();
  await Promise.all([warmPostedResults(today, through), warmSharedBoard(), warmDamBlackTypeCache()]);
  const { warmClaimPicksPool } = await import("./claimPicks.js");
  await warmClaimPicksPool();
}

export function claimBoardHealth() {
  let entries = 0;
  for (const slot of boardCache.values()) entries = Math.max(entries, slot.entries.length);
  return { boardReady: entries > 0, entries };
}

export function startClaimBoardWarm() {
  if (process.env.NODE_ENV === "test") return false;
  void restoreClaimBoardSnapshot().catch(() => undefined);
  let rebuilding = false;
  const run = () => {
    if (rebuilding) return;
    rebuilding = true;
    void import("./bootQueue.js")
      .then(({ enqueueWarmJob }) =>
        enqueueWarmJob("claim-board", async () => {
          try {
            await prewarmClaimBoard();
          } finally {
            rebuilding = false;
          }
        }),
      )
      .catch(() => {
        rebuilding = false;
      });
  };
  // Restore the snapshot now so picks can answer. The rebuild waits so catalog,
  // racing, and Challenge warm-ups are not stuck behind a 4-minute Claim Game pass.
  const first = setTimeout(run, 22_000);
  if (typeof first.unref === "function") first.unref();
  const timer = setInterval(run, CLAIM_BOARD_WARM_MS);
  if (typeof timer.unref === "function") timer.unref();
  return true;
}

async function buildSharedBoard(
  userId: string,
  filters: BoardFilters,
  today: string,
  through: string,
  loadValueWindow: typeof import("./claimGameValue.js").loadValueWindow,
  boardValueFromRow: typeof import("./claimGameValue.js").boardValueFromRow,
): Promise<BoardCacheSlot> {
  if (boardBuildHold) await boardBuildHold;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const { valueCacheGeneration } = await import("./claimGameValue.js");
  const emptyRead = { rows: [] as Row[], missing: false };
  const valuePromise = loadValueWindow(today, through, filters.reportId, userId);
  const pedigreePromise = ensurePedigreeCacheLoaded();
  const reportOnly = filters.reportId ? (await valuePromise).reportOnly === true : false;
  const [cards, entries, days, briefsResult, watchResult, aheadCards, imported] = await Promise.all([
    reportOnly ? emptyRead : rows("formfav_cards", (query) => query.select(CARD_COLUMNS).gte("race_date", today).lte("race_date", through).limit(2000)),
    reportOnly ? emptyRead : rows("formfav_entries", (query) => query.select(ENTRY_COLUMNS).gte("race_date", today).lte("race_date", through).limit(8000)),
    reportOnly ? emptyRead : rows("racing_days", (query) => query.select(DAY_COLUMNS).gte("race_date", today).lte("race_date", through).eq("status", "published").limit(400)),
    reportOnly ? emptyRead : rows("claim_game_scout_briefs", (query) => query.select(BRIEF_COLUMNS).gte("race_date", today).lte("race_date", through).limit(500)),
    userId
      ? readWatchRows(userId)
      : Promise.resolve(emptyRead),
    reportOnly ? emptyRead : loadAheadCards(today, through),
    valuePromise,
    pedigreePromise.then(() => null),
  ]);
  if ((!reportOnly && briefsResult.missing) || watchResult.missing) throw new ClaimGameUnavailable();
  if (!reportOnly && entries.rows.length === 0) {
    const indexed = indexWindowRows(today, through);
    if (indexed.entries.length) {
      entries.rows = indexed.entries;
      const seen = new Set(cards.rows.map((card) => `${card.code}|${dayOf(card.race_date)}|${card.slug}|${card.race_number}`));
      for (const card of indexed.cards) {
        const key = `${card.code}|${dayOf(card.race_date)}|${card.slug}|${card.race_number}`;
        if (seen.has(key)) continue;
        cards.rows.push(card);
        seen.add(key);
      }
    }
  }

  const cardByRace = new Map<string, Row>();
  let mapped = 0;
  for (const card of cards.rows) {
    await yieldEvery(++mapped);
    const date = dayOf(card.race_date);
    if (!date || date < today || date > through) continue;
    cardByRace.set(`${card.code}|${date}|${card.slug}|${card.race_number}`, card);
  }
  const formfavKeys = [...new Set(entries.rows.map((entry) => String(entry.horse_key ?? "")).filter((key) => key.length >= 3))];
  const dayById = new Map<string, Row>();
  mapped = 0;
  for (const day of days.rows) {
    await yieldEvery(++mapped);
    const date = dayOf(day.race_date);
    if (!date || date < today || date > through || day.status !== "published") continue;
    dayById.set(String(day.id), day);
  }
  const dayIds = [...dayById.keys()];
  const [formfavLookups, racingLookups] = await Promise.all([
    (async () => {
      const [profiles, earlierEntries] = await Promise.all([
        formfavKeys.length
          ? rowsIn("formfav_horse_profiles", "horse_key", formfavKeys, PROFILE_COLUMNS, 2000, "horse_key")
          : emptyRead,
        formfavKeys.length
          ? rowsIn("formfav_entries", "horse_key", formfavKeys, "horse_key,race_date", 4000)
          : emptyRead,
      ]);
      return { profiles, earlierEntries };
    })(),
    (async () => {
      const races = dayIds.length
        ? await rowsIn("racing_races", "day_id", dayIds, RACE_COLUMNS, 2000)
        : emptyRead;
      const raceById = new Map(races.rows.map((race) => [String(race.id), race]));
      const raceIds = [...raceById.keys()];
      const runners = raceIds.length
        ? await rowsIn("racing_runners", "race_id", raceIds, RUNNER_COLUMNS, 8000)
        : emptyRead;
      const horseIds = [...new Set(runners.rows.map((runner) => String(runner.horse_id ?? "")).filter(Boolean))];
      const trackIds = [...new Set([...dayById.values()].map((day) => String(day.track_id ?? "")).filter(Boolean))];
      const personIds = [...new Set(runners.rows.flatMap((runner) => [runner.jockey_id, runner.trainer_id, runner.owner_id].map((id) => String(id ?? "")).filter((id) => id.length > 8)))];
      const [horses, tracks, people, earlierRunners] = await Promise.all([
        horseIds.length ? rowsIn("racing_horses", "id", horseIds, HORSE_COLUMNS, 4000) : emptyRead,
        trackIds.length ? rowsIn("racing_tracks", "id", trackIds, TRACK_COLUMNS, 400) : emptyRead,
        personIds.length ? rowsIn("racing_people", "id", personIds, "id,name", 4000) : emptyRead,
        horseIds.length ? rowsIn("racing_runners", "horse_id", horseIds, "horse_id,race_id", 4000) : emptyRead,
      ]);
      const earlierRaceIds = [...new Set(earlierRunners.rows.map((runner) => String(runner.race_id)).filter((id) => !raceById.has(id)))];
      const earlierRaces = earlierRaceIds.length
        ? await rowsIn("racing_races", "id", earlierRaceIds, "id,day_id", 2000)
        : emptyRead;
      const earlierDayIds = [...new Set(earlierRaces.rows.map((race) => String(race.day_id)).filter((id) => !dayById.has(id)))];
      const earlierDays = earlierDayIds.length
        ? await rowsIn("racing_days", "id", earlierDayIds, "id,race_date", 400)
        : emptyRead;
      return { runners, horses, tracks, people, earlierRunners, earlierRaces, earlierDays, raceById };
    })(),
  ]);
  const profiles = formfavLookups.profiles;
  const earlierEntries = formfavLookups.earlierEntries;
  const profileByKey = new Map(profiles.rows.map((row) => [String(row.horse_key), row]));
  const { runners, horses, tracks, people, earlierRunners, earlierRaces, earlierDays, raceById } = racingLookups;
  const horseById = new Map(horses.rows.map((horse) => [String(horse.id), horse]));
  const trackById = new Map(tracks.rows.map((track) => [String(track.id), track]));
  const personById = new Map(people.rows.map((person) => [String(person.id), blank(person.name, 120)]));
  const personName = (id: unknown) => {
    const key = String(id ?? "");
    return key.length > 8 ? personById.get(key) ?? null : null;
  };
  const earlierDayById = new Map(earlierDays.rows.map((day) => [String(day.id), day]));
  const earlierRaceById = new Map(earlierRaces.rows.map((race) => [String(race.id), race]));

  const earliestFormfav = new Map<string, string>();
  for (const row of earlierEntries.rows) {
    const key = String(row.horse_key ?? "");
    const date = dayOf(row.race_date);
    if (!key || !date) continue;
    const prev = earliestFormfav.get(key);
    if (!prev || date < prev) earliestFormfav.set(key, date);
  }
  const seenEarlier = (horseKey: string, raceDate: string) => {
    const earliest = earliestFormfav.get(horseKey);
    return !!earliest && earliest < raceDate;
  };

  const earliestRacing = new Map<string, string>();
  for (const runner of earlierRunners.rows) {
    const horseId = String(runner.horse_id ?? "");
    if (!horseId) continue;
    const race = raceById.get(String(runner.race_id)) ?? earlierRaceById.get(String(runner.race_id));
    if (!race) continue;
    const day = dayById.get(String(race.day_id)) ?? earlierDayById.get(String(race.day_id));
    const date = dayOf(day?.race_date);
    if (!date) continue;
    const prev = earliestRacing.get(horseId);
    if (!prev || date < prev) earliestRacing.set(horseId, date);
  }
  const racingSeenEarlier = (horseId: string, raceDate: string) => {
    const earliest = earliestRacing.get(horseId);
    return !!earliest && earliest < raceDate;
  };

  const built = new Map<string, BoardEntry>();
  const byDedupe = new Map<string, BoardEntry>();
  const byLoose = new Map<string, BoardEntry | "conflict">();
  const dedupeKeysFor = (entry: BoardEntry) => {
    const keys = new Set<string>();
    if (entry.trackName) keys.add(boardDedupeKey(entry.trackName, null, entry.raceDate, entry.raceNumber, entry.horseName));
    if (entry.trackSlug) keys.add(boardDedupeKey(null, entry.trackSlug, entry.raceDate, entry.raceNumber, entry.horseName));
    return [...keys].filter((key) => !key.startsWith("|"));
  };
  const looseId = (entry: BoardEntry) => `${trackToken(entry.trackName, entry.trackSlug)}|${entry.raceDate}|${foldHorseToken(entry.horseName)}`;
  const storeNew = (entry: BoardEntry) => {
    const occupied = built.get(entry.horseKey);
    if (occupied && occupied !== entry && occupied.raceNumber != null && entry.raceNumber != null && occupied.raceNumber !== entry.raceNumber) {
      built.set(`${entry.horseKey}|${entry.raceNumber}`, entry);
      return;
    }
    built.set(entry.horseKey, entry);
  };
  const remember = (entry: BoardEntry) => {
    storeNew(entry);
    for (const key of dedupeKeysFor(entry)) byDedupe.set(key, entry);
    const loose = looseId(entry);
    const prev = byLoose.get(loose);
    if (!prev) byLoose.set(loose, entry);
    else if (prev !== "conflict" && prev !== entry && prev.raceNumber != null && entry.raceNumber != null && prev.raceNumber !== entry.raceNumber) byLoose.set(loose, "conflict");
    else if (prev !== "conflict") byLoose.set(loose, entry);
  };
  const put = (entry: BoardEntry) => {
    const byKey = built.get(entry.horseKey);
    const sameRace = !!byKey && (byKey.raceNumber == null || entry.raceNumber == null || byKey.raceNumber === entry.raceNumber);
    const looseHit = byLoose.get(looseId(entry));
    const loose = looseHit && looseHit !== "conflict" && (looseHit.raceNumber == null || entry.raceNumber == null || looseHit.raceNumber === entry.raceNumber) ? looseHit : undefined;
    const existing = dedupeKeysFor(entry).map((key) => byDedupe.get(key)).find((row) => row) ?? loose ?? (sameRace ? byKey : undefined);
    stampTrackZone(entry);
    if (!existing) {
      remember(entry);
      return;
    }
    mergeEntry(existing, entry);
    remember(existing);
    if (!built.has(entry.horseKey)) built.set(entry.horseKey, existing);
  };

  let builtCount = 0;
  for (const row of entries.rows) {
    if (++builtCount % 40 === 0) await yieldLoop();
    if (row.scratched === true) continue;
    const raceDate = dayOf(row.race_date);
    if (!raceDate || isHistoricalRace(raceDate, today) || raceDate > through) continue;
    const card = cardByRace.get(`${row.code}|${raceDate}|${row.slug}|${row.race_number}`);
    if (card && raceDate === today && closedStatus(card.status, card.abandoned)) continue;
    if (card?.abandoned === true) continue;
    const details = objectOf(row.details);
    const cardDetails = objectOf(card?.details);
    const profile = profileByKey.get(String(row.horse_key));
    const profileDetails = objectOf(profile?.details);
    const texts = [card?.claiming, card?.race_class, card?.race_name, card?.conditions, card?.condition];
    const runnerPrice = publishedPrice(firstMoney(details, ["claimingPrice", "claimPrice", "claim_price", "claim_price_usd"]));
    const columnPrice = priceInClaimingColumn(card?.claiming);
    const cardPrice = publishedPrice(firstMoney(cardDetails, ["claimingPrice", "claim_price", "claim_price_usd"]));
    const claim = claimFacts(card?.race_class, texts, runnerPrice, columnPrice ?? cardPrice);
    const horseName = blank(row.horse_name, 120) ?? blank(profile?.horse_name, 120);
    if (!horseName) continue;
    const ref = refOf(details) ?? refOf(profileDetails);
    const trackSlug = blank(row.slug ?? card?.slug, 100);
    const trackName = shownTrackName(blank(card?.track, 120), trackSlug);
    const horseKey = claimHorseKey(horseName, raceDate, trackName || trackSlug || ref || "track");
    const optional = isOptionalClaim(...texts) || String(card?.race_class ?? "").toLowerCase().includes("optional");
    const maiden = isMaidenClaim(...texts);
    const purse = purseFromFormFav(card?.prize_money, card?.country);
    const age = Number.isInteger(Number(row.age)) ? Number(row.age) : null;
    const reEntered = seenEarlier(String(row.horse_key), raceDate);
    const entry = entryBase({ horseKey, horseName, raceDate, claimingPrice: claim.price, isClaiming: claim.isClaiming, source: "formfav" });
    entry.sire = blank(row.sire ?? profile?.sire, 120);
    entry.dam = blank(row.dam ?? profile?.dam, 120);
    entry.damSire = damSireOf(details, damSireOf(profileDetails));
    entry.sex = normalizeRunnerSex(row.sex ?? profile?.sex) ?? blank(row.sex ?? profile?.sex, 40);
    entry.age = age != null && age >= 1 && age <= 30 ? age : null;
    entry.trackName = trackName;
    entry.trackSlug = trackSlug;
    entry.raceNumber = Number.isInteger(Number(row.race_number)) ? Number(row.race_number) : null;
    entry.postTime = blank(card?.start_time, 40);
    entry.postTimeZone = blank(card?.timezone, 64);
    entry.purse = purse.amount;
    entry.raceConditions = blank(card?.conditions, 500) ?? blank(card?.race_class, 300);
    entry.raceType = blank(card?.race_class, 300);
    entry.distance = distanceOf(card?.distance);
    entry.surface = surfaceOf(cardDetails.surface, cardDetails.trackSurface);
    entry.programNumber = programOf(row.program, details.program, details.programNumber, details.number);
    entry.postPosition = postOf(row.barrier ?? details.barrier ?? details.postPosition ?? details.post);
    entry.trainer = named(row.trainer_name, details.trainer, details.trainerName);
    entry.jockey = named(row.jockey_name, details.jockey, details.jockeyName);
    entry.owner = named(details.owner, details.ownerName, details.owner_name);
    entry.morningLine = morningOf(details.morningLine, details.morning_line, details.mlOdds, details.ml_odds, details.ml);
    entry.isOptionalClaiming = optional;
    entry.optionalClaimingNote = optional ? OPTIONAL_NOTE : null;
    entry.reEntered = reEntered;
    entry.reEnteredNote = reEntered ? ARCHIVE_NOTE : null;
    entry.claimingLabel = claim.price != null ? claimingLabelFor(claim.price, optional, maiden && optional) : entry.claimingLabel;
    entry.equibaseUrl = equibaseOf(details) ?? equibaseOf(profileDetails);
    entry.formfavCode = row.code === "harness" ? "harness" : row.code === "gallops" ? "gallops" : null;
    put(entry);
  }

  for (const runner of runners.rows) {
    if (++builtCount % 40 === 0) await yieldLoop();
    if (runner.scratched === true) continue;
    const race = raceById.get(String(runner.race_id));
    const day = race ? dayById.get(String(race.day_id)) : undefined;
    const raceDate = dayOf(day?.race_date);
    if (!race || !day || !raceDate || isHistoricalRace(raceDate, today) || raceDate > through) continue;
    if (raceDate === today && closedStatus(race.status, false)) continue;
    if (race.status === "cancelled") continue;
    const horse = horseById.get(String(runner.horse_id));
    const horseName = blank(horse?.name, 120);
    if (!horseName) continue;
    const texts = [race.race_type, race.name, race.conditions];
    const runnerPrice = publishedPrice(runner.claiming_price);
    const racePrice = publishedPrice(race.claiming_price);
    const claim = claimFacts(race.race_type, texts, runnerPrice, racePrice);
    const track = trackById.get(String(day.track_id));
    const trackSlug = blank(track?.code, 12);
    const trackName = shownTrackName(blank(track?.name, 120), trackSlug);
    const horseKey = claimHorseKey(horseName, raceDate, trackName || trackSlug || "track");
    const optional = race.race_type === "optional_claiming" || isOptionalClaim(race.name, race.conditions);
    const maiden = race.race_type === "maiden_claiming" || isMaidenClaim(race.name, race.conditions);
    const year = Number(raceDate.slice(0, 4));
    const foaled = Number(horse?.foaled_year);
    const age = Number.isInteger(foaled) && foaled >= 1980 && year - foaled >= 1 && year - foaled <= 30 ? year - foaled : null;
    const reEntered = racingSeenEarlier(String(runner.horse_id), raceDate);
    const entry = entryBase({ horseKey, horseName, raceDate, claimingPrice: claim.price, isClaiming: claim.isClaiming, source: "racing" });
    entry.sire = blank(horse?.sire, 120);
    entry.dam = blank(horse?.dam, 120);
    entry.damSire = blank(horse?.dam_sire, 120);
    entry.sex = normalizeRunnerSex(horse?.sex) ?? blank(horse?.sex, 40);
    entry.age = age;
    entry.trackName = trackName;
    entry.trackSlug = trackSlug;
    entry.raceNumber = Number.isInteger(Number(race.race_number)) ? Number(race.race_number) : null;
    entry.postTime = blank(race.post_time, 40);
    entry.purse = wholePrice(race.purse);
    entry.raceConditions = blank(race.conditions, 500) ?? blank(race.name, 300);
    entry.raceType = blank(race.race_type, 40);
    entry.distance = distanceOf(race.distance_value, race.distance_unit);
    entry.surface = surfaceOf(race.surface);
    entry.programNumber = programOf(runner.program_number);
    entry.postPosition = postOf(runner.post_position);
    entry.morningLine = morningOf(runner.morning_line);
    entry.jockey = personName(runner.jockey_id);
    entry.trainer = personName(runner.trainer_id);
    entry.owner = personName(runner.owner_id);
    entry.isOptionalClaiming = optional;
    entry.optionalClaimingNote = optional ? OPTIONAL_NOTE : null;
    entry.reEntered = reEntered;
    entry.reEnteredNote = reEntered ? ARCHIVE_NOTE : null;
    entry.claimingLabel = claim.price != null ? claimingLabelFor(claim.price, optional, maiden) : entry.claimingLabel;
    entry.formfavCode = track?.breed === "harness" ? "harness" : track ? "gallops" : null;
    put(entry);
  }

  for (const card of aheadCards.rows) {
    const raceDate = dayOf(card.race_date);
    if (!raceDate || isHistoricalRace(raceDate, today) || raceDate > through) continue;
    const trackSlug = blank(card.track_slug, 100);
    const trackName = shownTrackName(blank(card.track_name, 120), trackSlug);
    const code = blank(card.code, 20);
    for (const race of aheadRaces(card.races)) {
      if (race.abandoned === true) continue;
      const raceNumber = Number.isInteger(Number(race.number)) ? Number(race.number) : null;
      const texts = [race.raceClass, race.name, race.race_class, race.conditions, race.restrictions];
      const racePrice = publishedPrice(race.claimingPrice ?? race.claiming_price);
      const runners = Array.isArray(race.runners) ? race.runners : [];
      for (const raw of runners) {
        if (++builtCount % 40 === 0) await yieldLoop();
        const runner = objectOf(raw);
        if (runner.scratched === true) continue;
        const horseName = blank(runner.name, 120);
        if (!horseName) continue;
        const runnerPrice = publishedPrice(runner.claimingPrice ?? runner.claiming_price);
        const claim = claimFacts(race.raceClass ?? race.race_class, texts, runnerPrice, racePrice);
        const horseKey = claimHorseKey(horseName, raceDate, trackName || trackSlug || "track");
        const optional = isOptionalClaim(...texts);
        const maiden = isMaidenClaim(...texts);
        const entry = entryBase({ horseKey, horseName, raceDate, claimingPrice: claim.price, isClaiming: claim.isClaiming, source: "entries_ahead" });
        const age = Number.isInteger(Number(runner.age)) && Number(runner.age) >= 1 && Number(runner.age) <= 30 ? Number(runner.age) : null;
        entry.sire = blank(runner.sire, 120);
        entry.dam = blank(runner.dam, 120);
        entry.damSire = blank(runner.damSire ?? runner.dam_sire, 120);
        entry.age = age;
        entry.sex = normalizeRunnerSex(runner.sex) ?? blank(runner.sex, 40)
          ?? sexFromRaceConditions(race.conditions ?? race.restrictions ?? race.raceClass ?? race.race_class, age)
          ?? sexFromRaceConditions(`${race.conditions ?? ""} ${race.restrictions ?? ""} ${race.raceClass ?? race.race_class ?? ""}`, age);
        entry.ownBlackTypeText = blackTypeCredential(runner.ownBlackTypeText ?? runner.own_black_type_text);
        entry.damBlackTypeText = blackTypeCredential(runner.damBlackTypeText ?? runner.dam_black_type_text);
        entry.ownBlackType = !!entry.ownBlackTypeText || runner.ownBlackType === true || runner.own_black_type === true
          ? true
          : runner.ownBlackType === false || runner.own_black_type === false
            ? false
            : null;
        entry.damBlackType = !!entry.damBlackTypeText || runner.damBlackType === true || runner.dam_black_type === true;
        if (entry.ownBlackTypeText) entry.ownBlackType = true;
        if (entry.damBlackTypeText) entry.damBlackType = true;
        entry.trackName = trackName;
        entry.trackSlug = trackSlug;
        entry.raceNumber = raceNumber;
        entry.postTime = blank(race.startTime ?? race.start_time, 40);
        entry.purse = wholePrice(race.purse) ?? publishedPrice(race.purse);
        entry.raceConditions = blank(race.conditions ?? race.raceClass ?? race.race_class ?? race.name, 500);
        entry.raceType = blank(race.raceClass ?? race.race_class ?? race.name, 300);
        entry.distance = distanceOf(race.distance);
        entry.surface = surfaceOf(race.surface);
        entry.programNumber = programOf(runner.number, runner.program, runner.programNumber);
        entry.postPosition = postOf(runner.barrier ?? runner.postPosition ?? runner.post);
        entry.morningLine = morningOf(runner.morningLine, runner.morning_line, runner.mlOdds, runner.ml);
        entry.owner = named(runner.owner, runner.ownerName);
        entry.postTimeZone = blank(race.timezone, 64);
        entry.isOptionalClaiming = optional;
        entry.optionalClaimingNote = optional ? OPTIONAL_NOTE : null;
        entry.claimingLabel = claim.price != null ? claimingLabelFor(claim.price, optional, maiden && optional) : entry.claimingLabel;
        entry.trainer = blank(runner.trainer, 120);
        entry.jockey = blank(runner.jockey, 120);
        entry.formfavCode = code === "harness" ? "harness" : "gallops";
        put(entry);
      }
    }
  }

  const watchByKey = new Map(watchResult.rows.map((row) => [String(row.horse_key), row]));
  for (const brief of briefsResult.rows) {
    if (brief.published === false || brief.review_status === "dismissed") continue;
    const raceDate = dayOf(brief.race_date);
    const price = wholePrice(brief.claiming_price);
    const horseName = blank(brief.horse_name, 120);
    if (!raceDate || !horseName || price == null || isHistoricalRace(raceDate, today) || raceDate > through) continue;
    const horseKey = String(brief.horse_key);
    const computed = claimHorseKey(horseName, raceDate, String(brief.track_name ?? ""));
    const existing = built.get(horseKey) ?? built.get(computed);
    const target = existing ?? entryBase({ horseKey, horseName, raceDate, claimingPrice: price, isClaiming: true, source: "scout_brief" });
    if (!existing) built.set(horseKey, target);
    if (!target.sire) target.sire = blank(brief.sire, 120);
    if (!target.dam) target.dam = blank(brief.dam, 120);
    if (!target.damSire) target.damSire = blank(brief.dam_sire, 120);
    if (!target.trackName) target.trackName = shownTrackName(blank(brief.track_name, 120), null);
    else target.trackName = shownTrackName(target.trackName, target.trackSlug) ?? target.trackName;
    if (!target.raceNumber && brief.race_number != null) target.raceNumber = Number(brief.race_number);
    if (!target.postTime) target.postTime = blank(brief.post_time, 40);
    if (!target.equibaseUrl) target.equibaseUrl = blank(brief.equibase_url, 500);
    target.summaryNotes = blank(brief.summary_notes, 8000);
    target.crossNotes = blank(brief.cross_notes, 2000);
    target.scoutAgentName = blank(brief.scout_agent_name, 40) ?? "Danny";
    target.scoutBriefId = String(brief.id);
    target.reportId = brief.report_id ? String(brief.report_id) : null;
    target.reviewStatus = blank(brief.review_status, 20) ?? "new";
    if (brief.claiming_label) target.claimingLabel = String(brief.claiming_label);
    if (brief.is_optional_claiming === true) {
      target.isOptionalClaiming = true;
      target.optionalClaimingNote = target.optionalClaimingNote ?? OPTIONAL_NOTE;
    }
    if (brief.re_entered === true) target.reEntered = true;
    if (blank(brief.re_entered_note, 500)) target.reEnteredNote = blank(brief.re_entered_note, 500);
    else if (target.reEntered && !target.reEnteredNote) target.reEnteredNote = ARCHIVE_NOTE;
    if (!target.managerNotes) target.managerNotes = blank(brief.manager_notes, 4000);
    target.scoutBrief = compactBrief(target);
  }

  if (imported.reportOnly) {
    built.clear();
    byDedupe.clear();
  }
  for (const row of imported.rows) {
    const raceDate = dayOf(row.race_date);
    const price = wholePrice(row.claiming_price);
    const horseName = blank(row.horse_name, 200);
    if (!raceDate || !horseName || price == null || isHistoricalRace(raceDate, today) || raceDate > through) continue;
    const entryKey = String(row.entry_key);
    const value = boardValueFromRow(row);
    const existing = built.get(entryKey);
    const target = existing ?? entryBase({ horseKey: entryKey, horseName, raceDate, claimingPrice: price, isClaiming: true, source: "value_report" });
    if (!existing) built.set(entryKey, target);
    if (target.scoutBriefId && target.scoutBriefId !== String(row.id)) target.publishedBriefId = target.scoutBriefId;
    target.value = value;
    target.valueEntryId = String(row.id);
    target.id = String(row.id);
    target.scoutBriefId = String(row.id);
    if (!target.sire) target.sire = value.pedigree.sire;
    if (!target.dam) target.dam = value.pedigree.dam;
    if (!target.damSire) target.damSire = value.pedigree.damSire;
    if (!target.pedigree) target.pedigree = value.pedigree.line;
    if (!target.sex) target.sex = value.sex;
    if (value.ownBlackType.confirmed || value.ownBlackType.text) {
      target.ownBlackType = true;
      if (!target.ownBlackTypeText) target.ownBlackTypeText = value.ownBlackType.text;
    }
    if (value.firstDam.damBlackTypeConfirmed || value.firstDam.damBlackTypeText) {
      target.damBlackType = true;
      if (!target.damBlackTypeText) target.damBlackTypeText = value.firstDam.damBlackTypeText;
    }
    if (target.age == null) target.age = value.age;
    if (!target.trackName) target.trackName = shownTrackName(value.race.track, value.race.trackSlug);
    else target.trackName = shownTrackName(target.trackName, target.trackSlug) ?? target.trackName;
    if (!target.trackSlug) target.trackSlug = value.race.trackSlug;
    if (!target.raceNumber && value.race.raceNumber != null) target.raceNumber = value.race.raceNumber;
    if (!target.postTime) target.postTime = value.race.postTime;
    if (target.purse == null) target.purse = value.race.purseAmount;
    if (!target.raceConditions) target.raceConditions = value.race.conditions;
    if (!target.trainer) target.trainer = value.race.trainer;
    if (!target.jockey) target.jockey = value.race.jockey;
    if (!target.programNumber) target.programNumber = blank(value.race.program, 8);
    if (!target.distance && value.race.distanceSurface) target.distance = blank(value.race.distanceSurface, 80);
    if (!target.stayblzProfileUrl) target.stayblzProfileUrl = value.stayblzProfileUrl;
    if (!target.formfavCode) target.formfavCode = value.formfavCode;
    if (!target.summaryNotes) target.summaryNotes = value.whyValue;
    if (!target.blackTypeNotes) target.blackTypeNotes = value.blackTypeNotes;
    if (!target.riskNotes) target.riskNotes = value.riskNotes;
    if (value.race.optionalClaiming) {
      target.isOptionalClaiming = true;
      target.optionalClaimingNote = value.race.optionalClaimNote ?? target.optionalClaimingNote ?? OPTIONAL_NOTE;
    }
    if (value.reEntered) {
      target.reEntered = true;
      if (!target.reEnteredNote) target.reEnteredNote = value.reEnteredNote;
    }
    target.notChecked = value.notChecked;
    target.summaryNotes = clipNote(target.summaryNotes, 180);
    target.blackTypeNotes = clipNote(blackTypeNotesWithoutDam(target.blackTypeNotes, target.firstDamText ?? target.damBlackTypeText, target.dam), 220);
    target.riskNotes = presentWatchOuts(target.riskNotes);
    target.scoutBrief = compactBrief(target);
  }

  await yieldLoop();
  const all = dedupeClaimEntries([...new Set(built.values())]);
  built.clear();
  byDedupe.clear();
  byLoose.clear();
  try {
    await attachCarriedCareerFacts(all, imported.careerRows ?? [], boardValueFromRow);
  } catch {
    // Career attach is optional. The upcoming board still answers from the rows already built.
  }
  if (imported.reportOnly) await applyCachedPedigree(all);
  else await applyNationwideFacts(all);
  await syncStoredBlackType(all);
  await fillMissingBlackTypeText(all);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await applyDamBlackTypeFromCacheAsync(all);
  await yieldLoop();
  propagateDamBlackType(all);
  await yieldLoop();
  await settleBoardEntries(all);
  await enrichClaimPickCards(all);
  await stampBoardScores(all);
  try {
    await attachClaimAuctionSales(all);
  } catch {
    // Auction history is optional. The upcoming board still answers from the rows already built.
  }
  await attachStoredHorsePhotos(all);
  queueClaimPickPhotoEnrichment(all);
  return { at: Date.now(), generation: valueCacheGeneration(), entries: all, reportOnly: imported.reportOnly };
}

function tagRatio(amount: number | null | undefined, price: number | null | undefined) {
  if (amount == null || !(amount > 0) || price == null || !(price > 0)) return null;
  return Math.round((amount / price) * 100) / 100;
}

function salesHistoryPresent(sales: ClaimValue["salesHistory"] | null | undefined) {
  return !!(sales && (sales.salesPq || sales.catalogSales || sales.maxSalePriceUsd != null));
}

function entryNeedsCareerCards(entry: BoardEntry) {
  const sales = entry.salesHistory ?? entry.value?.salesHistory ?? null;
  const earnings = entry.earningsUsd ?? entry.value?.earningsUsd ?? null;
  if (salesHistoryPresent(sales) && !entry.pickCard?.commercialValueEstimate && !entry.commercialValueEstimate) return true;
  if (earnings != null && entry.pickCard && !entry.pickCard.commercialValueEstimate && !entry.commercialValueEstimate) {
    return (entry.sireSaleComps?.length ?? 0) > 0 || (entry.pickCard.sireStudFeeCents ?? 0) > 0 || entry.ownBlackType === true;
  }
  return false;
}

async function stampBoardScores(entries: BoardEntry[]) {
  if (boardNeedsPickCards(entries) || entries.some((entry) => entryNeedsCareerCards(entry))) await enrichClaimPickCards(entries);
  let stamped = 0;
  for (const entry of entries) {
    await yieldEvery(++stamped);
    const card = entry.pickCard;
    if (card && typeof card.stayblzScore === "number") {
      entry.stayblzScore = card.stayblzScore;
      entry.overallScore = typeof card.overallScore === "number" ? card.overallScore : card.stayblzScore;
      entry.overallGrade = card.overallGrade;
      entry.scoreTrack = card.scoreTrack;
      entry.dataConfidence = card.dataConfidence;
      entry.dataCoveragePct = card.dataCoveragePct;
      entry.scoreBreakdown = card.scoreBreakdown;
      entry.factorsAvailableCount = card.scoreBreakdown.factorsAvailableCount;
      entry.factorsTotalCount = card.scoreBreakdown.factorsTotalCount;
      entry.valueTier = card.valueTier;
      entry.valueTierLabel = card.valueTierLabel;
      entry.valueTierPhrase = card.valueTierPhrase;
      entry.whatsGood = card.whatsGood;
      entry.whatsNotGood = card.whatsNotGood;
      if (card.commercialValueEstimate) entry.commercialValueEstimate = card.commercialValueEstimate;
      if (card.ageAndRunway) entry.ageAndRunway = card.ageAndRunway;
    }
    const career = boardCareerFields(entry);
    entry.record = career.record;
    entry.careerStarts = career.careerStarts;
    if (entry.value && !entry.value.record && career.record) entry.value.record = career.record;
    if (entry.value?.salesHistory) entry.salesHistory = entry.value.salesHistory;
    if (entry.value?.earningsUsd != null) entry.earningsUsd = entry.value.earningsUsd;
    const fields = boardSaleFields(entry);
    entry.salesHistory = fields.salesHistory ?? entry.salesHistory;
    entry.salesHistoryText = fields.salesHistoryText;
    entry.salePriceUsd = fields.salePriceUsd;
    entry.comps = fields.comps;
    entry.saleComps = fields.saleComps;
    entry.compCount = fields.compCount;
    entry.compsStatus = fields.compsStatus;
    const dam = presentDamFields(entry);
    entry.firstDamText = dam.firstDamText;
    entry.firstDamLine = dam.firstDamLine;
    entry.blackTypeNotes = dam.blackTypeNotes;
    entry.riskNotes = presentWatchOuts(entry.riskNotes);
  }
}

function careerRaceFor(entry: BoardEntry, carried: ClaimValue) {
  const price = entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : 0;
  const sale = typeof carried.salesHistory?.maxSalePriceUsd === "number" ? carried.salesHistory.maxSalePriceUsd : null;
  carried.race = {
    track: entry.trackName,
    trackSlug: entry.trackSlug,
    date: entry.raceDate,
    raceNumber: entry.raceNumber,
    program: entry.programNumber,
    postTime: entry.postTime,
    postTimeLocal: entry.postTimeLocal,
    distanceSurface: entry.distance,
    conditions: entry.raceConditions,
    restrictions: null,
    claimingPrice: price,
    purse: null,
    purseAmount: entry.purse,
    optionalClaiming: entry.isOptionalClaiming,
    optionalClaimNote: entry.optionalClaimingNote,
    alsoEligible: false,
    scratched: false,
    scratchNote: null,
    trainer: entry.trainer,
    jockey: entry.jockey,
    entriesSource: null,
  };
  carried.earningsToTag = tagRatio(carried.earningsUsd, price);
  carried.saleToTag = tagRatio(sale, price);
  if (carried.whyValue && price > 0) carried.whyValue = reconcileTagMultiples(carried.whyValue, price);
  carried.standout = false;
  carried.standoutRank = null;
  carried.reEntered = entry.reEntered;
  carried.reEnteredNote = entry.reEnteredNote;
  if (carried.layoff && typeof carried.layoff === "object") {
    carried.layoff = {
      ...carried.layoff,
      daysSinceLastStartForEntry: null,
      isLongLayoffForEntry: null,
    };
  }
  return carried;
}

function mergeCarriedCareerFacts(entry: BoardEntry, carried: ClaimValue) {
  if (!entry.value) {
    entry.value = careerRaceFor(entry, carried);
  } else {
    if (!salesHistoryPresent(entry.value.salesHistory) && salesHistoryPresent(carried.salesHistory)) {
      entry.value.salesHistory = carried.salesHistory;
    }
    if (entry.value.earningsUsd == null && carried.earningsUsd != null) {
      entry.value.earningsUsd = carried.earningsUsd;
      const price = entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : 0;
      entry.value.earningsToTag = tagRatio(carried.earningsUsd, price);
    }
    if (!entry.value.record && carried.record) entry.value.record = carried.record;
    if (!entry.value.whyValue && carried.whyValue) {
      const price = entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : 0;
      entry.value.whyValue = price > 0 ? reconcileTagMultiples(carried.whyValue, price) : carried.whyValue;
    }
    if (!entry.value.pedigree?.sire && carried.pedigree.sire) entry.value.pedigree = { ...entry.value.pedigree, ...carried.pedigree };
    if (!entry.value.ownBlackType) entry.value.ownBlackType = carried.ownBlackType;
    if (!entry.value.firstDam) entry.value.firstDam = carried.firstDam;
    if (!entry.value.sex && carried.sex) entry.value.sex = carried.sex;
    if (entry.value.age == null && carried.age != null) entry.value.age = carried.age;
    if (entry.value.saleToTag == null && carried.salesHistory?.maxSalePriceUsd != null) {
      const price = entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : 0;
      entry.value.saleToTag = tagRatio(carried.salesHistory.maxSalePriceUsd, price);
    }
  }
  if (salesHistoryPresent(entry.value?.salesHistory)) entry.salesHistory = entry.value!.salesHistory;
  else if (salesHistoryPresent(carried.salesHistory)) entry.salesHistory = carried.salesHistory;
  if (entry.value?.earningsUsd != null) entry.earningsUsd = entry.value.earningsUsd;
  else if (carried.earningsUsd != null) entry.earningsUsd = carried.earningsUsd;
  if (!entry.sire) entry.sire = carried.pedigree.sire;
  if (!entry.dam) entry.dam = carried.pedigree.dam;
  if (!entry.damSire) entry.damSire = carried.pedigree.damSire;
  if (!entry.pedigree) entry.pedigree = carried.pedigree.line;
  if (!entry.sex) entry.sex = carried.sex;
  if (entry.age == null) entry.age = carried.age;
  if (carried.ownBlackType.confirmed || carried.ownBlackType.text) {
    entry.ownBlackType = true;
    if (!entry.ownBlackTypeText) entry.ownBlackTypeText = carried.ownBlackType.text;
  }
  if (carried.firstDam.damBlackTypeConfirmed || carried.firstDam.damBlackTypeText) {
    entry.damBlackType = true;
    if (!entry.damBlackTypeText) entry.damBlackTypeText = carried.firstDam.damBlackTypeText;
  }
  if (!entry.summaryNotes && carried.whyValue) {
    const price = entry.claimingPrice != null && entry.claimingPrice > 0 ? entry.claimingPrice : 0;
    entry.summaryNotes = price > 0 ? reconcileTagMultiples(carried.whyValue, price) : carried.whyValue;
  }
  if (!entry.blackTypeNotes) entry.blackTypeNotes = carried.blackTypeNotes;
  if (!entry.riskNotes) entry.riskNotes = carried.riskNotes;
  if (!entry.stayblzProfileUrl) entry.stayblzProfileUrl = carried.stayblzProfileUrl;
}

async function attachCarriedCareerFacts(
  entries: BoardEntry[],
  careerRows: Row[],
  boardValueFromRow: typeof import("./claimGameValue.js").boardValueFromRow,
) {
  if (!entries.length) return;
  const { careerFactFor, indexCareerFacts } = await import("./claimGameValue.js");
  const index = careerRows.length ? indexCareerFacts(careerRows) : new Map<string, Row>();
  let applied = 0;
  for (const entry of entries) {
    if (++applied % 40 === 0) await yieldLoop();
    const needsSales = !salesHistoryPresent(entry.salesHistory ?? entry.value?.salesHistory);
    const needsEarnings = (entry.earningsUsd ?? entry.value?.earningsUsd) == null;
    if (entry.value && !needsSales && !needsEarnings) {
      entry.sireSaleComps = collectSireSaleComps(entry.sire ?? entry.value.pedigree?.sire, entry.horseName, careerRows);
      continue;
    }
    const row = careerRows.length
      ? careerFactFor(index, entry.horseName) ?? careerFactFor(index, foldHorse(entry.horseName)) ?? careerFactFor(index, horseNameKey(entry.horseName))
      : null;
    if (row) mergeCarriedCareerFacts(entry, boardValueFromRow(row));
    entry.sireSaleComps = collectSireSaleComps(entry.sire ?? entry.value?.pedigree?.sire, entry.horseName, careerRows);
  }
}

function storedBlackTypeFor(stored: Map<string, HorseBlackType>, name: string) {
  const key = horseNameKey(name) || foldHorse(name);
  return stored.get(key)
    ?? stored.get(foldHorse(name))
    ?? stored.get(name.trim().replace(/\s+/g, " ").toLowerCase())
    ?? stored.get(horseNameKey(name.replace(/['’]/g, "")));
}

/** Copy a mare's own black type onto every foal, using normalized dam names. */
export function applyDamBlackTypeFromCache(entries: BoardEntry[]) {
  for (const entry of entries) {
    if (!entry.dam) continue;
    applyFact(entry, pedigreeFactFor(entry.horseName, entry.dam));
    settleBlackType(entry);
  }
}

async function applyDamBlackTypeFromCacheAsync(entries: BoardEntry[]) {
  let applied = 0;
  for (const entry of entries) {
    await yieldEvery(++applied);
    if (!entry.dam) continue;
    applyFact(entry, pedigreeFactFor(entry.horseName, entry.dam));
    settleBlackType(entry);
  }
}

/** If one foal already has 1st-dam black type, every foal of that mare matches. */
export function propagateDamBlackType(entries: BoardEntry[]) {
  const byDam = new Map<string, { text: string | null; winner: boolean; placed: boolean }>();
  for (const entry of entries) {
    if (!entry.dam) continue;
    settleBlackType(entry);
    if (!entryHasDamBlack(entry)) continue;
    const key = horseNameKey(entry.dam);
    if (!key) continue;
    const prev = byDam.get(key);
    byDam.set(key, {
      text: storedBlackTypeText(entry.damBlackTypeText) ?? prev?.text ?? storedBlackTypeText(entry.value?.firstDam?.damBlackTypeText) ?? null,
      winner: prev?.winner === true || entry.damStakesWinner === true,
      placed: prev?.placed === true || entry.damStakesPlaced === true,
    });
  }
  for (const entry of entries) {
    if (!entry.dam) continue;
    const fact = byDam.get(horseNameKey(entry.dam));
    if (!fact) continue;
    entry.damBlackType = true;
    if (fact.winner) entry.damStakesWinner = true;
    if (fact.placed) entry.damStakesPlaced = true;
    if (fact.text && !storedBlackTypeText(entry.damBlackTypeText)) entry.damBlackTypeText = fact.text;
    settleBlackType(entry);
  }
}

/** In-memory 1st-dam fill. Request paths must not wait on the pedigree table. */
export function applyDamBlackTypeInMemory(entries: BoardEntry[]) {
  applyDamBlackTypeFromCache(entries);
  propagateDamBlackType(entries);
}

function refreshDamBlackTypeOnCachedBoards() {
  for (const slot of boardCache.values()) applyDamBlackTypeInMemory(slot.entries);
  forgetPresentedBoards();
}

async function warmDamBlackTypeCache() {
  try {
    await ensurePedigreeCacheLoaded();
  } catch {
    // Pedigree cache is optional.
  }
  refreshDamBlackTypeOnCachedBoards();
}

function ensureDamBlackTypeReady(entries: BoardEntry[]) {
  applyDamBlackTypeInMemory(entries);
  if (!pedigreeCacheIsLoaded()) void warmDamBlackTypeCache().catch(() => undefined);
}

function applyDamOwnBlackType(entry: BoardEntry, row: HorseBlackType) {
  const text = storedBlackTypeText(row.ownBlackTypeText);
  if (row.ownStakesWinner !== true && row.ownStakesPlaced !== true && !text) return;
  entry.damBlackType = true;
  if (row.ownStakesWinner === true) entry.damStakesWinner = true;
  if (row.ownStakesPlaced === true) entry.damStakesPlaced = true;
  if (text && !storedBlackTypeText(entry.damBlackTypeText)) entry.damBlackTypeText = text;
}

/** Prefer the stored booleans. If the table is missing, keep the source facts already on the entry. */
async function syncStoredBlackType(entries: BoardEntry[]) {
  const stored = await readHorseBlackType([
    ...entries.map((entry) => entry.horseName),
    ...entries.map((entry) => entry.dam).filter((name): name is string => !!name),
  ]);
  if (stored === "missing") return;
  const writes = [];
  let synced = 0;
  for (const entry of entries) {
    await yieldEvery(++synced);
    const row = storedBlackTypeFor(stored, entry.horseName);
    if (entry.dam) {
      const damRow = storedBlackTypeFor(stored, entry.dam);
      if (damRow) applyDamOwnBlackType(entry, damRow);
    }
    if (row) {
      applyStoredBlackType(entry, row);
      continue;
    }
    const derived = blackTypeFromSources({
      horseName: entry.horseName,
      ownText: entry.ownBlackTypeText ?? entry.value?.ownBlackType.text,
      damText: entry.damBlackTypeText ?? entry.value?.firstDam?.damBlackTypeText,
      ownKnown: false,
      damKnown: false,
      source: "board",
    });
    applyStoredBlackType(entry, derived);
    writes.push(derived);
  }
  if (writes.length) {
    if (process.env.NODE_ENV === "test") await writeHorseBlackType(writes);
    else void writeHorseBlackType(writes);
  }
}

function applyFact(entry: BoardEntry, fact: StoredRunnerFacts | PedigreeFact | null | undefined) {
  if (!fact) return;
  if (!entry.sex && fact.sex) entry.sex = fact.sex;
  if (!entry.sire && fact.sire) entry.sire = fact.sire;
  if (!entry.dam && fact.dam) entry.dam = fact.dam;
  if (!entry.damSire && fact.damSire) entry.damSire = fact.damSire;
  const ownText = blackTypeCredential(fact.ownBlackTypeText);
  if (ownText || fact.ownBlackType) {
    entry.ownBlackType = true;
    if (!entry.ownBlackTypeText && ownText) entry.ownBlackTypeText = ownText;
  }
  const damText = blackTypeCredential(fact.damBlackTypeText);
  if (damText || fact.damBlackType) {
    entry.damBlackType = true;
    if (!entry.damBlackTypeText && damText) entry.damBlackTypeText = damText;
  }
}

function storedBlackTypeText(value: unknown) {
  return blackTypeCredential(sanitizeClaimText(value) ?? value);
}

function fallbackOwnBlackTypeText(entry: BoardEntry) {
  return storedBlackTypeText(entry.ownBlackTypeText)
    ?? storedBlackTypeText(entry.value?.ownBlackType?.text)
    ?? storedBlackTypeText(entry.blackTypeNotes)
    ?? storedBlackTypeText(pedigreeFactFor(entry.horseName, entry.dam)?.ownBlackTypeText);
}

function fallbackDamBlackTypeText(entry: BoardEntry) {
  return storedBlackTypeText(entry.damBlackTypeText)
    ?? storedBlackTypeText(entry.firstDamText)
    ?? storedBlackTypeText(entry.value?.firstDam?.damBlackTypeText)
    ?? storedBlackTypeText(entry.value?.firstDam?.catalogDamNotes)
    ?? storedBlackTypeText(entry.value?.firstDam?.damProduceNote)
    ?? storedBlackTypeText(pedigreeFactFor(entry.horseName, entry.dam)?.damBlackTypeText);
}

function applyRaceBlackType(
  entry: BoardEntry,
  race: { text: string; winner: boolean; placed: boolean } | null,
  side: "own" | "dam",
) {
  if (!race) return;
  const text = storedBlackTypeText(race.text);
  if (side === "own") {
    entry.ownBlackType = true;
    if (race.winner) entry.ownStakesWinner = true;
    if (race.placed) entry.ownStakesPlaced = true;
    if (text && !storedBlackTypeText(entry.ownBlackTypeText)) entry.ownBlackTypeText = text;
    return;
  }
  entry.damBlackType = true;
  if (race.winner) entry.damStakesWinner = true;
  if (race.placed) entry.damStakesPlaced = true;
  if (text && !storedBlackTypeText(entry.damBlackTypeText)) entry.damBlackTypeText = text;
}

const BLACK_TYPE_NAME_BATCH = 80;

function mergeRaceBlackType(
  into: Map<string, { text: string; winner: boolean; placed: boolean }>,
  found: Map<string, { text: string; winner: boolean; placed: boolean }>,
) {
  for (const [key, value] of found) {
    const prev = into.get(key);
    if (!prev) {
      into.set(key, value);
      continue;
    }
    into.set(key, {
      text: prev.text.includes(value.text) ? prev.text : `${prev.text}; ${value.text}`.slice(0, 400),
      winner: prev.winner || value.winner,
      placed: prev.placed || value.placed,
    });
  }
}

/** Enrich upcoming runners and 1st dams from stored stakes finishes and pedigree facts. */
export async function fillMissingBlackTypeText(entries: BoardEntry[]) {
  if (!entries.length) return;
  try {
    await ensurePedigreeCacheLoaded();
  } catch {
    // Pedigree cache is optional. The board still answers from the facts already on each entry.
  }
  let scored = 0;
  for (const entry of entries) {
    if (++scored % 40 === 0) await yieldLoop();
    applyFact(entry, pedigreeFactFor(entry.horseName, entry.dam));
  }
  try {
    const storedDams = await readHorseBlackType(entries.map((entry) => entry.dam).filter((name): name is string => !!name));
    if (storedDams !== "missing") {
      for (const entry of entries) {
        if (++scored % 40 === 0) await yieldLoop();
        if (!entry.dam) continue;
        const damRow = storedBlackTypeFor(storedDams, entry.dam);
        if (damRow) applyDamOwnBlackType(entry, damRow);
      }
    }
  } catch {
    // Stored dam rows are optional. Pedigree facts and race history still fill the flag.
  }
  const damNames = [...new Set(entries.flatMap((entry) => {
    const missingDam = !!entry.dam && (entry.damBlackType !== true || !storedBlackTypeText(entry.damBlackTypeText));
    return missingDam && entry.dam ? [entry.dam] : [];
  }))];
  const ownNames = [...new Set(entries.flatMap((entry) => {
    const missingOwn = entry.ownBlackType !== true || !storedBlackTypeText(entry.ownBlackTypeText);
    return missingOwn ? [entry.horseName] : [];
  }))];
  const names = [...damNames, ...ownNames.filter((name) => !damNames.includes(name))];
  const raceBlack = new Map<string, { text: string; winner: boolean; placed: boolean }>();
  for (let index = 0; index < names.length; index += BLACK_TYPE_NAME_BATCH) {
    const batch = names.slice(index, index + BLACK_TYPE_NAME_BATCH);
    try {
      mergeRaceBlackType(raceBlack, await storedRaceBlackType(batch));
    } catch {
      try {
        mergeRaceBlackType(raceBlack, await storedRaceBlackType(batch));
      } catch {
        // A failed batch leaves the flags already on the entry.
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  for (const entry of entries) {
    if (++scored % 40 === 0) await yieldLoop();
    applyFact(entry, pedigreeFactFor(entry.horseName, entry.dam));
    applyRaceBlackType(entry, raceBlackTypeFor(raceBlack, entry.horseName), "own");
    if (!storedBlackTypeText(entry.ownBlackTypeText)) {
      const text = fallbackOwnBlackTypeText(entry);
      if (text) {
        entry.ownBlackTypeText = text;
        entry.ownBlackType = true;
      }
    }
    if (entry.dam) {
      applyRaceBlackType(entry, raceBlackTypeFor(raceBlack, entry.dam), "dam");
      if (!storedBlackTypeText(entry.damBlackTypeText)) {
        const text = fallbackDamBlackTypeText(entry);
        if (text) {
          entry.damBlackTypeText = text;
          entry.damBlackType = true;
        }
      }
    }
  }
}

export function settleBlackType(entry: BoardEntry) {
  const own = fallbackOwnBlackTypeText(entry);
  if (own) {
    entry.ownBlackTypeText = own;
    entry.ownBlackType = true;
  } else {
    entry.ownBlackTypeText = storedBlackTypeText(entry.ownBlackTypeText);
    if (
      entry.ownBlackType === true
      || entry.ownStakesWinner === true
      || entry.ownStakesPlaced === true
      || !!entry.ownBlackTypeText
    ) {
      entry.ownBlackType = true;
    } else if (entry.ownStakesWinner === false && entry.ownStakesPlaced === false) {
      entry.ownBlackType = false;
    } else {
      entry.ownBlackType = null;
    }
  }
  const dam = fallbackDamBlackTypeText(entry);
  if (dam) {
    entry.damBlackTypeText = dam;
    entry.damBlackType = true;
    entry.firstDamText = dam;
  } else {
    entry.damBlackTypeText = storedBlackTypeText(entry.damBlackTypeText);
    entry.damBlackType = entry.damBlackType === true
      || entry.damStakesWinner === true
      || entry.damStakesPlaced === true
      || !!entry.damBlackTypeText;
    if (entry.damBlackType && !entry.firstDamText) entry.firstDamText = entry.damBlackTypeText ?? null;
    if (!entry.damBlackType) entry.firstDamText = storedBlackTypeText(entry.firstDamText);
  }
}

async function settleBoardEntries(entries: BoardEntry[]) {
  const sires = new Map<string, string[]>();
  let settled = 0;
  for (const entry of entries) {
    if (++settled % 40 === 0) await yieldLoop();
    if (!entry.sire) continue;
    const key = sireNameKey(entry.sire);
    if (!key) continue;
    const list = sires.get(key) ?? [];
    list.push(entry.sire);
    sires.set(key, list);
  }
  const canonical = new Map([...sires.entries()].map(([key, names]) => [key, canonicalSireName(names)]));
  settled = 0;
  for (const entry of entries) {
    if (++settled % 40 === 0) await yieldLoop();
    entry.horseName = displayHorseName(entry.horseName) || entry.horseName;
    if (entry.sire) entry.sire = canonical.get(sireNameKey(entry.sire)) || canonicalSireName([entry.sire]);
    if (entry.dam) entry.dam = sanitizeClaimText(entry.dam) ?? entry.dam;
    if (entry.damSire) entry.damSire = canonicalSireName([entry.damSire]) || entry.damSire;
    const races = distinctRaceConditions(entry.raceType, entry.raceConditions);
    entry.raceType = races.raceType;
    entry.raceConditions = races.raceConditions;
    entry.claimingLabel = sanitizeClaimText(entry.claimingLabel) ?? entry.claimingLabel;
    entry.ownBlackTypeText = sanitizeClaimText(entry.ownBlackTypeText);
    entry.damBlackTypeText = sanitizeClaimText(entry.damBlackTypeText);
    entry.firstDamText = sanitizeClaimText(entry.firstDamText);
    entry.pedigree = sanitizeClaimText(entry.pedigree);
    entry.summaryNotes = sanitizeClaimText(entry.summaryNotes);
    entry.blackTypeNotes = sanitizeClaimText(entry.blackTypeNotes);
    settleBlackType(entry);
    inferEntrySex(entry);
    entry.sexLabel = horseSexLabel(entry.sex, entry.age);
    entry.sexAgeLabel = horseSexAgeLabel(entry.sex, entry.age);
  }
}

async function applyCachedPedigree(entries: BoardEntry[]) {
  let applied = 0;
  for (const entry of entries) {
    await yieldEvery(++applied);
    applyFact(entry, pedigreeFactFor(entry.horseName, entry.dam));
    inferEntrySex(entry);
  }
}

async function applyNationwideFacts(entries: BoardEntry[]) {
  let facts = new Map<string, StoredRunnerFacts>();
  if (entries.length) {
    try {
      facts = await storedRunnerFacts(entries.map((entry) => ({
        name: entry.horseName,
        sire: entry.sire,
        dam: entry.dam,
      })), undefined, { compact: true, skipRaceBlack: true });
    } catch {
      facts = new Map();
    }
  }
  let applied = 0;
  for (const entry of entries) {
    if (++applied % 40 === 0) await yieldLoop();
    applyFact(entry, facts.get(foldHorse(entry.horseName)) ?? facts.get(horseNameKey(entry.horseName)));
    applyFact(entry, pedigreeFactFor(entry.horseName, entry.dam));
    if (entry.age == null) {
      const fact = facts.get(foldHorse(entry.horseName)) ?? facts.get(horseNameKey(entry.horseName));
      if (fact?.age != null) entry.age = fact.age;
    }
    inferEntrySex(entry);
  }
}

function briefIndex(rows: Row[]) {
  const briefByKey = new Map<string, Row>();
  for (const row of rows) {
    if (row.published === false || row.review_status === "dismissed") continue;
    const horseKey = String(row.horse_key ?? "");
    const computed = claimHorseKey(String(row.horse_name ?? ""), dayOf(row.race_date) ?? "", String(row.track_name ?? ""));
    if (horseKey && !briefByKey.has(horseKey)) briefByKey.set(horseKey, row);
    if (computed && !briefByKey.has(computed)) briefByKey.set(computed, row);
  }
  return briefByKey;
}

function attachRequirements(entry: BoardEntry) {
  const damText = entry.damBlackTypeText ?? entry.value?.firstDam?.damBlackTypeText ?? null;
  entry.firstDamText = damText;
  entry.broodmareSire = entry.damSire;
  entry.classDrop = entryClassDrop(entry);
  entry.breedingUpside = entryBreedingUpside(entry);
  entry.hotScore = claimHotScore(entry);
  entry.matchReasons = matchReasonsFor(entry);
  if (!entry.ownBlackTypeText) entry.ownBlackTypeText = blackTypeCredential(entry.value?.ownBlackType.text);
  if (entry.ownBlackTypeText) entry.ownBlackType = true;
  if (!entry.damBlackTypeText) entry.damBlackTypeText = blackTypeCredential(damText);
  if (entry.damBlackTypeText) entry.damBlackType = true;
  if (entry.ownBlackType && !entry.ownBlackTypeText && entry.value?.ownBlackType.text) {
    entry.ownBlackTypeText = blackTypeCredential(entry.value.ownBlackType.text) ?? entry.value.ownBlackType.text;
  }
}

function indexWatchRows(rows: Row[]) {
  const byKey = new Map<string, Row>();
  for (const row of rows) {
    const stored = String(row.horse_key ?? "");
    if (stored && !byKey.has(stored)) byKey.set(stored, row);
    const name = blank(row.horse_name, 120);
    const date = dayOf(row.race_date);
    const track = blank(row.track_name, 120);
    if (!name || !date || !track) continue;
    const computed = claimHorseKey(name, date, track);
    if (computed && !byKey.has(computed)) byKey.set(computed, row);
  }
  return byKey;
}

type OverlayIndexes = { watchByKey: Map<string, Row>; briefByKey: Map<string, Row> };

function overlayIndexes(
  briefsResult: { rows: Row[]; missing: boolean },
  watchResult: { rows: Row[]; missing: boolean },
): OverlayIndexes {
  return { watchByKey: indexWatchRows(watchResult.rows), briefByKey: briefIndex(briefsResult.rows) };
}

/** Shallow copy. Shared board rows stay untouched; overlay fields live on this copy. */
function overlayEntry(
  entry: BoardEntry,
  briefsResult: { rows: Row[]; missing: boolean },
  watchResult: { rows: Row[]; missing: boolean },
  actions: Map<string, Row>,
  indexes?: OverlayIndexes,
) {
  const watchByKey = indexes?.watchByKey ?? indexWatchRows(watchResult.rows);
  const briefByKey = indexes?.briefByKey ?? briefIndex(briefsResult.rows);
  const next: BoardEntry = { ...entry, notChecked: [...(entry.notChecked ?? [])], matchReasons: [...(entry.matchReasons ?? [])] };
  const action = next.valueEntryId ? actions.get(next.valueEntryId) ?? null : null;
  const looseWatch = claimHorseKey(next.horseName, next.raceDate, next.trackName || next.trackSlug || "");
  const candidate = watchByKey.get(next.horseKey) ?? (looseWatch ? watchByKey.get(looseWatch) : undefined) ?? null;
  const watchRace = Number(candidate?.race_number);
  const watch = candidate && (!Number.isInteger(watchRace) || watchRace <= 0 || next.raceNumber == null || next.raceNumber === watchRace) ? candidate : null;
  if (action) {
    next.status = blank(action.review_status, 20);
    next.reviewStatus = next.status;
    next.managerNotes = blank(action.manager_notes, 4000);
  } else {
    const stored = watchPipelineStatus(watch);
    if (stored) {
      next.status = stored;
      next.reviewStatus = stored;
    }
  }
  next.watchlistItem = watch ? watchView(watch, {
    entryId: next.valueEntryId || next.id || watch.horse_key,
    valueEntryId: next.valueEntryId,
    scoutBriefId: next.scoutBriefId,
    status: next.status ?? watchPipelineStatus(watch) ?? "watching",
  }) : null;
  const brief = briefByKey.get(next.horseKey) ?? briefByKey.get(looseWatch) ?? null;
  if (brief) {
    if (!next.sire) next.sire = blank(brief.sire, 120);
    if (!next.dam) next.dam = blank(brief.dam, 120);
    if (!next.damSire) next.damSire = blank(brief.dam_sire, 120);
    if (!next.trackName) next.trackName = shownTrackName(blank(brief.track_name, 120), null);
    if (!next.raceNumber && brief.race_number != null) next.raceNumber = Number(brief.race_number);
    if (!next.postTime) next.postTime = blank(brief.post_time, 40);
    if (!next.equibaseUrl) next.equibaseUrl = blank(brief.equibase_url, 500);
    next.summaryNotes = blank(brief.summary_notes, 8000) ?? next.summaryNotes;
    next.crossNotes = blank(brief.cross_notes, 2000) ?? next.crossNotes;
    next.scoutAgentName = blank(brief.scout_agent_name, 40) ?? next.scoutAgentName ?? "Danny";
    next.scoutBriefId = String(brief.id);
    next.reportId = brief.report_id ? String(brief.report_id) : next.reportId;
    if (!next.value) next.reviewStatus = blank(brief.review_status, 20) ?? next.reviewStatus ?? "new";
    if (brief.claiming_label) next.claimingLabel = String(brief.claiming_label);
    if (brief.is_optional_claiming === true) {
      next.isOptionalClaiming = true;
      next.optionalClaimingNote = next.optionalClaimingNote ?? OPTIONAL_NOTE;
    }
    if (brief.re_entered === true) next.reEntered = true;
    if (blank(brief.re_entered_note, 500)) next.reEnteredNote = blank(brief.re_entered_note, 500);
    if (!next.managerNotes) next.managerNotes = blank(brief.manager_notes, 4000);
  }
  if (next.value) {
    let tokens = [...next.value.notChecked];
    if (watch?.sales_checked === true) tokens = tokens.filter((item) => item !== "sales");
    if (watch?.vet_checked === true) tokens = tokens.filter((item) => item !== "vet");
    next.notChecked = tokens;
    next.salesChecked = watch?.sales_checked === true || !next.value.notChecked.includes("sales");
    next.vetChecked = watch?.vet_checked === true || (next.value.vetsList.checked === true);
  } else {
    next.notChecked = notCheckedList(brief?.not_checked, watch);
    next.salesChecked = watch?.sales_checked === true;
    next.vetChecked = watch?.vet_checked === true;
  }
  if (!next.status) next.status = next.reviewStatus ?? (next.value ? "new" : null);
  if (next.isOptionalClaiming && !next.optionalClaimingNote) next.optionalClaimingNote = OPTIONAL_NOTE;
  if (!next.isOptionalClaiming) next.optionalClaimingNote = null;
  next.optionalClaimNote = next.isOptionalClaiming ? next.optionalClaimingNote : null;
  if (next.scoutBrief || next.scoutBriefId || next.summaryNotes || next.blackTypeNotes || next.riskNotes) {
    next.scoutBrief = compactBrief(next);
  }
  attachRequirements(next);
  settleBlackType(next);
  inferEntrySex(next);
  next.breedingUpside = entryBreedingUpside(next);
  next.matchReasons = matchReasonsFor(next);
  next.sexLabel = horseSexLabel(next.sex, next.age);
  next.sexAgeLabel = horseSexAgeLabel(next.sex, next.age);
  const races = distinctRaceConditions(next.raceType, next.raceConditions);
  next.raceType = races.raceType;
  next.raceConditions = races.raceConditions;
  next.ownBlackTypeText = sanitizeClaimText(next.ownBlackTypeText);
  next.damBlackTypeText = sanitizeClaimText(next.damBlackTypeText);
  next.firstDamText = sanitizeClaimText(next.firstDamText);
  next.pedigree = sanitizeClaimText(next.pedigree);
  return next;
}

function sireChoices(entries: BoardEntry[]) {
  const names = new Map<string, string[]>();
  for (const entry of entries) {
    const name = (entry.sire ?? "").replace(/\s+/g, " ").trim();
    if (!name) continue;
    const key = sireNameKey(name);
    if (!key) continue;
    const list = names.get(key) ?? [];
    list.push(name);
    names.set(key, list);
  }
  return [...names.values()].map((group) => canonicalSireName(group)).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

async function presentBoard(
  userId: string,
  filters: BoardFilters,
  all: BoardEntry[],
  reportOnly: boolean,
  briefsResult: { rows: Row[]; missing: boolean },
  watchResult: { rows: Row[]; missing: boolean },
  actions: Map<string, Row>,
  today: string,
  through: string,
  options?: { skipScore?: boolean },
) {
  void userId;
  const watched = new Set(indexWatchRows(watchResult.rows).keys());
  let presented = 0;
  for (const entry of all) {
    if (++presented % 40 === 0) await yieldLoop();
    settleBlackType(entry);
    inferEntrySex(entry);
  }
  if (!options?.skipScore) await stampBoardScores(all);
  const availableSires = sireChoices(all);
  const matched = applyFilters(all, filters, watched);
  sortBoard(matched, filters.sort);
  const trackNames = [...new Map(matched.flatMap((entry) => {
    const name = shownTrackName(entry.trackName, entry.trackSlug) ?? entry.trackName;
    if (!name) return [];
    const key = canonicalTrack(name)?.key ?? name.toLowerCase();
    return [[key, name] as [string, string]];
  })).values()].sort((a, b) => a.localeCompare(b));
  const dates = [...new Set(matched.map((entry) => entry.raceDate).filter(Boolean))].sort();
  const tierCounts: Record<string, number> = {};
  for (const entry of matched) {
    const label = entry.value?.tier
      ?? (entry.claimingPrice != null && entry.claimingPrice > 0 ? tierFor(entry.claimingPrice).label : entry.isClaiming ? "Claiming" : NOT_CLAIMING_LABEL);
    tierCounts[label] = (tierCounts[label] ?? 0) + 1;
  }
  const copies = new Map<BoardEntry, BoardEntry>();
  const indexes = overlayIndexes(briefsResult, watchResult);
  const copy = (entry: BoardEntry) => {
    let next = copies.get(entry);
    if (!next) {
      next = overlayEntry(entry, briefsResult, watchResult, actions, indexes);
      copies.set(entry, next);
    }
    return next;
  };
  const standoutRefs = matched
    .filter((entry) => entry.value?.standout)
    .sort((a, b) => (a.value?.standoutRank ?? 999) - (b.value?.standoutRank ?? 999) || (a.value?.sortIndex ?? 0) - (b.value?.sortIndex ?? 0))
    .slice(0, 24);
  const standouts = standoutRefs.map((entry) => leanBoardEntry(copy(entry), true));
  const pageRefs = filters.summaryOnly
    ? []
    : filters.limit == null
      ? matched
      : matched.slice(filters.offset, filters.offset + filters.limit);
  const paged = pageRefs.map(copy);
  const listed = paged.filter((entry) => !entry.value);
  const priced = listed.filter((entry) => entry.claimingPrice != null && entry.claimingPrice > 0);
  const unpricedClaiming = listed.filter((entry) => entry.isClaiming && !(entry.claimingPrice != null && entry.claimingPrice > 0));
  const notClaiming = listed.filter((entry) => !entry.isClaiming);
  const openTier = (id: string, label: string, entries: BoardEntry[]) => entries.length
    ? [{ id, label, min: null, max: null, minPrice: null, maxPrice: null, entries: entries.map((entry) => leanBoardEntry(entry, false)) }]
    : [];
  const tiers = filters.summaryOnly ? [] : [
    ...groupTiers(priced).map((tier) => ({
      ...tier,
      entries: tier.entries.map((entry) => leanBoardEntry(entry, false)),
    })),
    ...openTier("claiming", "Claiming", unpricedClaiming),
    ...openTier("open", NOT_CLAIMING_LABEL, notClaiming),
  ];
  const valueTiers = filters.summaryOnly ? [] : groupValueTiers(paged).map((tier) => ({
    ...tier,
    entries: tier.entries.map((entry) => leanBoardEntry(entry, true)),
  }));
  const entries = paged.map((entry) => leanBoardEntry(entry, !!entry.value));
  const dropBreakdown = (entry: BoardEntry) => {
    if (entry && typeof entry === "object") {
      delete (entry as Row).scoreBreakdown;
      delete (entry as Row).valueTierPhrase;
      delete (entry as Row).dataCoveragePct;
      delete (entry as Row).factorsAvailableCount;
      delete (entry as Row).factorsTotalCount;
    }
    return entry;
  };
  for (const tier of tiers) tier.entries = tier.entries.map(dropBreakdown);
  for (const tier of valueTiers) tier.entries = tier.entries.map(dropBreakdown);
  for (let index = 0; index < standouts.length; index += 1) standouts[index] = dropBreakdown(standouts[index]!);
  const filtered = all.length > 0 && matched.length === 0;
  const limit = filters.limit;
  const offset = filters.summaryOnly ? 0 : filters.offset;
  const generatedAt = new Date().toISOString();
  return {
    available: true,
    asOf: today,
    generatedAt,
    updatedAt: generatedAt,
    through,
    days: filters.days,
    filters: {
      minPrice: filters.minPrice,
      maxPrice: filters.maxPrice,
      sex: filters.sex,
      track: filters.track,
      days: filters.days,
      targetStallion: filters.targetStallion,
      reportId: filters.reportId,
      date: filters.date,
      sire: filters.sire,
      sort: filters.sort || "hottest",
      minScore: filters.minScore,
      optionalClaiming: filters.optionalClaiming,
      optionalClaim: filters.optionalClaim,
    },
    tiers,
    valueTiers,
    entries,
    standouts,
    tracks: trackNames,
    dates,
    tierCounts,
    availableSires,
    total: matched.length,
    totalCount: matched.length,
    totalEntries: matched.length,
    limit,
    offset,
    hasMore: !filters.summaryOnly && limit != null && offset + limit < matched.length,
    count: matched.length,
    valueCount: matched.filter((entry) => entry.value).length,
    emptyReason: matched.length
      ? null
      : filtered
        ? "No upcoming claiming entries match these filters."
        : reportOnly
          ? "No upcoming claiming entries are in this report."
          : "No upcoming entries have a claiming price on file yet.",
  };
}

/** Every stored meeting, race, and horse in the recent and upcoming window, in one response. */
export async function loadEntriesScan(query: Row) {
  const today = utahToday();
  let days = DEFAULT_DAYS;
  if (query.days != null && query.days !== "") {
    days = Number(Array.isArray(query.days) ? query.days[0] : query.days);
    if (!Number.isInteger(days) || days < 1 || days > 60) return { error: "Days has to be from 1 to 60.", code: "days_invalid" as const };
  }
  const from = addDays(today, -days);
  const through = addDays(today, days);
  const [meetings, cards, formEntries, dayRows, profiles, aheadCards] = await Promise.all([
    rows("formfav_meetings", (query) => query.select("*").gte("race_date", from).lte("race_date", through).limit(SCAN_LIMIT)),
    rows("formfav_cards", (query) => query.select("*").gte("race_date", from).lte("race_date", through).limit(SCAN_LIMIT)),
    rows("formfav_entries", (query) => query.select("*").gte("race_date", from).lte("race_date", through).limit(SCAN_LIMIT)),
    rows("racing_days", (query) => query.select("*").gte("race_date", from).lte("race_date", through).limit(SCAN_LIMIT)),
    rows("formfav_horse_profiles", (query) => query.select("*").limit(SCAN_LIMIT)),
    loadAheadCards(from, through),
  ]);
  const profileByKey = new Map(profiles.rows.map((row) => [String(row.horse_key), row]));
  const dayIds = dayRows.rows.map((day) => String(day.id));
  const races = dayIds.length
    ? await rowsIn("racing_races", "day_id", dayIds, "*", SCAN_LIMIT)
    : { rows: [] as Row[], missing: false };
  const raceIds = races.rows.map((race) => String(race.id));
  const runners = raceIds.length
    ? await rowsIn("racing_runners", "race_id", raceIds, "*", SCAN_LIMIT)
    : { rows: [] as Row[], missing: false };
  const horseIds = [...new Set(runners.rows.map((runner) => String(runner.horse_id ?? "")).filter(Boolean))];
  const horses = horseIds.length
    ? await rowsIn("racing_horses", "id", horseIds, "*", SCAN_LIMIT)
    : { rows: [] as Row[], missing: false };
  const trackIds = [...new Set(dayRows.rows.map((day) => String(day.track_id ?? "")).filter(Boolean))];
  const tracks = trackIds.length
    ? await rowsIn("racing_tracks", "id", trackIds, "*", SCAN_LIMIT)
    : { rows: [] as Row[], missing: false };
  const horseById = new Map(horses.rows.map((horse) => [String(horse.id), horse]));
  const trackById = new Map(tracks.rows.map((track) => [String(track.id), track]));
  const dayById = new Map(dayRows.rows.map((day) => [String(day.id), day]));
  const cardByRace = new Map<string, Row>();
  for (const card of cards.rows) {
    const date = dayOf(card.race_date);
    if (!date) continue;
    cardByRace.set(`${card.code}|${date}|${card.slug}|${card.race_number}`, card);
  }

  const meetingRows = [
    ...meetings.rows.map((row) => ({
      source: "formfav" as const,
      code: row.code ?? null,
      raceDate: dayOf(row.race_date),
      trackSlug: blank(row.slug, 100),
      trackName: blank(row.track, 120),
      country: blank(row.country, 8),
      abandoned: row.abandoned === true,
    })),
    ...dayRows.rows.map((row) => {
      const track = trackById.get(String(row.track_id));
      return {
        source: "racing" as const,
        code: blank(track?.code, 12),
        raceDate: dayOf(row.race_date),
        trackSlug: blank(track?.code, 12),
        trackName: blank(track?.name, 120),
        country: blank(track?.country, 8),
        abandoned: false,
        status: row.status ?? null,
      };
    }),
  ].filter((row) => row.raceDate && row.raceDate >= from && row.raceDate <= through);

  const raceRows = [
    ...cards.rows.map((card) => {
      const date = dayOf(card.race_date);
      const texts = [card.claiming, card.race_class, card.race_name, card.conditions];
      const price = priceInClaimingColumn(card.claiming) ?? resolveClaiming({ type: card.race_class, texts, runnerPrices: [] }).race.price;
      const purse = purseFromFormFav(card.prize_money, card.country);
      return {
        source: "formfav" as const,
        raceDate: date,
        trackSlug: blank(card.slug, 100),
        trackName: blank(card.track, 120),
        raceNumber: card.race_number ?? null,
        raceName: blank(card.race_name, 300),
        raceClass: blank(card.race_class, 300),
        raceConditions: blank(card.conditions, 500),
        claiming: blank(card.claiming, 80),
        claimingPrice: price,
        isClaiming: isClaimingRace(card.race_class, ...texts) || price != null,
        purse: purse.amount,
        postTime: blank(card.start_time, 40),
        status: card.status ?? null,
      };
    }),
    ...races.rows.map((race) => {
      const day = dayById.get(String(race.day_id));
      const track = day ? trackById.get(String(day.track_id)) : undefined;
      const texts = [race.race_type, race.name, race.conditions];
      const price = wholePrice(race.claiming_price) ?? resolveClaiming({ type: race.race_type, texts, runnerPrices: [] }).race.price;
      return {
        source: "racing" as const,
        raceDate: dayOf(day?.race_date),
        trackSlug: blank(track?.code, 12),
        trackName: blank(track?.name, 120),
        raceNumber: race.race_number ?? null,
        raceName: blank(race.name, 120),
        raceClass: blank(race.race_type, 40),
        raceConditions: blank(race.conditions, 500),
        claiming: null,
        claimingPrice: price,
        isClaiming: isClaimingRace(race.race_type, ...texts) || wholePrice(race.claiming_price) != null,
        purse: wholePrice(race.purse),
        postTime: blank(race.post_time, 40),
        status: race.status ?? null,
      };
    }),
  ].filter((row) => row.raceDate && row.raceDate >= from && row.raceDate <= through);

  const scanPersonIds = [...new Set(runners.rows.flatMap((runner) => [runner.jockey_id, runner.trainer_id, runner.owner_id].map((id) => String(id ?? "")).filter((id) => id.length > 8)))];
  const scanPeople = scanPersonIds.length
    ? await rowsIn("racing_people", "id", scanPersonIds, "id,name", SCAN_LIMIT)
    : { rows: [] as Row[], missing: false };
  const scanPersonById = new Map(scanPeople.rows.map((person) => [String(person.id), blank(person.name, 120)]));
  const scanPerson = (id: unknown) => {
    const key = String(id ?? "");
    return key.length > 8 ? scanPersonById.get(key) ?? null : null;
  };
  const horseRows = [
    ...formEntries.rows.map((row) => {
      const date = dayOf(row.race_date);
      const card = date ? cardByRace.get(`${row.code}|${date}|${row.slug}|${row.race_number}`) : undefined;
      const details = objectOf(row.details);
      const profile = profileByKey.get(String(row.horse_key));
      const texts = [card?.claiming, card?.race_class, card?.race_name, card?.conditions];
      const runnerPrice = firstMoney(details, ["claimingPrice", "claimPrice", "claim_price", "claim_price_usd"]);
      const price = runnerPrice ?? priceInClaimingColumn(card?.claiming) ?? resolveClaiming({ type: card?.race_class, texts, runnerPrices: [runnerPrice] }).race.price;
      return {
        source: "formfav" as const,
        horseKey: blank(row.horse_key, 180),
        horseName: blank(row.horse_name, 120) ?? blank(profile?.horse_name, 120),
        sire: blank(row.sire ?? profile?.sire, 120),
        dam: blank(row.dam ?? profile?.dam, 120),
        damSire: damSireOf(details, damSireOf(objectOf(profile?.details))),
        sex: blank(row.sex ?? profile?.sex, 40),
        age: Number.isInteger(Number(row.age)) ? Number(row.age) : null,
        raceDate: date,
        trackSlug: blank(row.slug, 100),
        trackName: blank(card?.track, 120),
        raceNumber: row.race_number ?? null,
        scratched: row.scratched === true,
        claimingPrice: price,
        isClaiming: isClaimingRace(card?.race_class, ...texts) || price != null,
        programNumber: programOf(row.program, details.program, details.programNumber),
        trainer: named(row.trainer_name, details.trainer),
        jockey: named(row.jockey_name, details.jockey),
        owner: named(details.owner, details.ownerName, details.owner_name),
        morningLine: morningOf(details.morningLine, details.morning_line, details.mlOdds, details.ml),
        distance: distanceOf(card?.distance),
        surface: surfaceOf(objectOf(card?.details).surface),
      };
    }),
    ...runners.rows.map((runner) => {
      const race = races.rows.find((item) => String(item.id) === String(runner.race_id));
      const day = race ? dayById.get(String(race.day_id)) : undefined;
      const track = day ? trackById.get(String(day.track_id)) : undefined;
      const horse = horseById.get(String(runner.horse_id));
      const texts = [race?.race_type, race?.name, race?.conditions];
      const price = wholePrice(runner.claiming_price) ?? wholePrice(race?.claiming_price);
      return {
        source: "racing" as const,
        horseKey: horse ? claimHorseKey(String(horse.name), dayOf(day?.race_date) ?? "", String(track?.name ?? track?.code ?? "track")) : null,
        horseName: blank(horse?.name, 120),
        sire: blank(horse?.sire, 120),
        dam: blank(horse?.dam, 120),
        damSire: blank(horse?.dam_sire, 120),
        sex: blank(horse?.sex, 40),
        age: null,
        raceDate: dayOf(day?.race_date),
        trackSlug: blank(track?.code, 12),
        trackName: blank(track?.name, 120),
        raceNumber: race?.race_number ?? null,
        scratched: runner.scratched === true,
        claimingPrice: price,
        isClaiming: isClaimingRace(...texts) || price != null,
        programNumber: programOf(runner.program_number),
        trainer: scanPerson(runner.trainer_id),
        jockey: scanPerson(runner.jockey_id),
        owner: scanPerson(runner.owner_id),
        morningLine: morningOf(runner.morning_line),
        distance: distanceOf(race?.distance_value, race?.distance_unit),
        surface: surfaceOf(race?.surface),
      };
    }),
  ].filter((row) => row.horseName && row.raceDate && row.raceDate >= from && row.raceDate <= through);

  const aheadMeetings: Row[] = [];
  const aheadRaceRows: Row[] = [];
  const aheadHorses: Row[] = [];
  for (const card of aheadCards.rows) {
    const raceDate = dayOf(card.race_date);
    if (!raceDate || raceDate < from || raceDate > through) continue;
    const trackSlug = blank(card.track_slug, 100);
    const trackName = shownTrackName(blank(card.track_name, 120), trackSlug);
    aheadMeetings.push({
      source: "entries_ahead",
      code: blank(card.code, 20),
      raceDate,
      trackSlug,
      trackName,
      country: blank(card.country, 8),
      abandoned: false,
    });
    for (const race of aheadRaces(card.races)) {
      const texts = [race.raceClass, race.name, race.race_class, race.conditions, race.restrictions];
      const racePrice = publishedPrice(race.claimingPrice ?? race.claiming_price);
      const raceClaim = claimFacts(race.raceClass ?? race.race_class, texts, null, racePrice);
      const raceNumber = Number.isInteger(Number(race.number)) ? Number(race.number) : null;
      aheadRaceRows.push({
        source: "entries_ahead",
        raceDate,
        trackSlug,
        trackName,
        raceNumber,
        raceName: blank(race.name, 300),
        raceClass: blank(race.raceClass ?? race.race_class, 300),
        raceConditions: blank(race.conditions, 500),
        claiming: null,
        claimingPrice: raceClaim.price,
        isClaiming: raceClaim.isClaiming,
        purse: wholePrice(race.purse) ?? publishedPrice(race.purse),
        postTime: blank(race.startTime ?? race.start_time, 40),
        status: null,
        distance: distanceOf(race.distance),
        surface: surfaceOf(race.surface),
      });
      for (const raw of Array.isArray(race.runners) ? race.runners : []) {
        const runner = objectOf(raw);
        const horseName = blank(runner.name, 120);
        if (!horseName) continue;
        const runnerPrice = publishedPrice(runner.claimingPrice ?? runner.claiming_price);
        const runnerClaim = claimFacts(race.raceClass ?? race.race_class, texts, runnerPrice, racePrice);
        aheadHorses.push({
          source: "entries_ahead",
          horseKey: claimHorseKey(horseName, raceDate, trackName || trackSlug || "track"),
          horseName,
          sire: blank(runner.sire, 120),
          dam: blank(runner.dam, 120),
          damSire: blank(runner.damSire ?? runner.dam_sire, 120),
          sex: blank(runner.sex, 40),
          age: Number.isInteger(Number(runner.age)) ? Number(runner.age) : null,
          raceDate,
          trackSlug,
          trackName,
          raceNumber,
          scratched: runner.scratched === true,
          claimingPrice: runnerClaim.price,
          isClaiming: runnerClaim.isClaiming,
          programNumber: programOf(runner.number, runner.program, runner.programNumber),
          trainer: blank(runner.trainer, 120),
          jockey: blank(runner.jockey, 120),
          owner: named(runner.owner, runner.ownerName),
          morningLine: morningOf(runner.morningLine, runner.morning_line, runner.ml),
          distance: distanceOf(race.distance),
          surface: surfaceOf(race.surface),
        });
      }
    }
  }
  const scanKey = (row: Row, withHorse: boolean) => {
    const track = trackToken(row.trackName ?? null, row.trackSlug ?? null) || foldBoardToken(String(row.trackName || row.trackSlug || ""));
    const date = String(row.raceDate ?? "");
    const race = row.raceNumber == null || row.raceNumber === "" ? "" : String(row.raceNumber);
    return withHorse ? `${track}|${date}|${race}|${foldHorseToken(String(row.horseName ?? ""))}` : `${track}|${date}|${race}`;
  };
  const mergeScan = (rows: Row[], withHorse: boolean) => {
    const map = new Map<string, Row>();
    const loose = new Map<string, Row | "conflict">();
    const baseOf = (row: Row) => {
      const track = trackToken(row.trackName ?? null, row.trackSlug ?? null) || foldBoardToken(String(row.trackName || row.trackSlug || ""));
      return `${track}|${String(row.raceDate ?? "")}|${foldHorseToken(String(row.horseName ?? ""))}`;
    };
    const take = (existing: Row, row: Row) => {
      for (const [field, value] of Object.entries(row)) {
        if (value == null || value === "") continue;
        if (existing[field] == null || existing[field] === "") existing[field] = value;
      }
      if (row.scratched === true) existing.scratched = true;
      if (row.abandoned === true) existing.abandoned = true;
      if (row.isClaiming === true) existing.isClaiming = true;
      if (row.claimingPrice != null && existing.claimingPrice == null) existing.claimingPrice = row.claimingPrice;
      const shown = shownTrackName(existing.trackName, existing.trackSlug) ?? shownTrackName(row.trackName, row.trackSlug);
      if (shown) existing.trackName = shown;
    };
    for (const row of rows) {
      const shown = shownTrackName(row.trackName, row.trackSlug);
      if (shown) row.trackName = shown;
      const key = scanKey(row, withHorse);
      let existing = map.get(key);
      if (!existing && withHorse) {
        const hit = loose.get(baseOf(row));
        const raceMissing = row.raceNumber == null || row.raceNumber === "";
        if (hit && hit !== "conflict" && (hit.raceNumber == null || hit.raceNumber === "" || raceMissing || hit.raceNumber === row.raceNumber)) existing = hit;
      }
      if (!existing) {
        const copy = { ...row };
        map.set(key, copy);
        if (withHorse) {
          const base = baseOf(copy);
          const prev = loose.get(base);
          if (!prev) loose.set(base, copy);
          else if (prev !== "conflict" && prev.raceNumber != null && prev.raceNumber !== "" && copy.raceNumber != null && copy.raceNumber !== "" && prev.raceNumber !== copy.raceNumber) loose.set(base, "conflict");
        }
        continue;
      }
      take(existing, row);
    }
    return [...map.values()];
  };
  const scannedMeetings = mergeScan([...meetingRows, ...aheadMeetings], false);
  const scannedRaces = mergeScan([...raceRows, ...aheadRaceRows], false);
  const scannedHorses = mergeScan([...horseRows, ...aheadHorses], true);

  const truncated = [meetings, cards, formEntries, dayRows, races, runners, horses, aheadCards].some((set) => set.rows.length >= SCAN_LIMIT);
  const empty = scannedMeetings.length + scannedRaces.length + scannedHorses.length === 0;
  const savedAt = [meetings, cards, formEntries, dayRows, races, runners]
    .flatMap((set) => set.rows)
    .map((row) => {
      const value = row.last_seen_at ?? row.updated_at ?? row.published_at;
      const at = value ? Date.parse(String(value)) : Number.NaN;
      return Number.isNaN(at) ? null : new Date(at).toISOString();
    })
    .filter((value): value is string => !!value)
    .sort()[0] ?? null;
  return {
    asOf: today,
    from,
    through,
    days,
    savedAt,
    meetings: scannedMeetings,
    races: scannedRaces,
    horses: scannedHorses,
    counts: { meetings: scannedMeetings.length, races: scannedRaces.length, horses: scannedHorses.length },
    truncated,
    emptyReason: empty ? "No meetings, races, or horses are stored for this window." : null,
  };
}
