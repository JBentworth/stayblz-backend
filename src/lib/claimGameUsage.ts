/**
 * Admin Claim Game usage counts. Read-only: existing tables only, no writes.
 * Admin and superadmin accounts are left out of every usage count.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";

const PAGE = 1000;
const CAP = 50_000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const CLAIM_GAME_USAGE_CACHE_MS = 60_000;

const CLAIM_GAME_PLANS = new Set(["claim_game_pro", "stayblz_pro"]);

export type ClaimGameUsageWeek = {
  weekStart: string;
  firstConsents: number;
  targetsSaved: number;
};

export type ClaimGameUsage = {
  generatedAt: string;
  adminCount: number;
  totalConsentedUsers: number;
  consentsLast7d: number;
  consentsLast30d: number;
  firstConsentDates: string[];
  usersWithSavedTargets: number;
  totalSavedTargets: number;
  targetsSavedLast7d: number;
  targetsSavedLast30d: number;
  activeUsersLast7d: number | null;
  activeUsersLast30d: number | null;
  returningUsersLast30d: number | null;
  paidSubscribers: number;
  weekly: ClaimGameUsageWeek[];
  notes: string[];
};

type Row = Record<string, unknown>;

type CacheSlot = { at: number; value: ClaimGameUsage };

let cache: CacheSlot | null = null;
let pending: Promise<ClaimGameUsage> | null = null;

export function clearClaimGameUsageCache() {
  cache = null;
  pending = null;
}

function asTime(value: unknown): number | null {
  if (typeof value !== "string" && !(value instanceof Date) && typeof value !== "number") return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}

function utcDay(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

function mondayUtc(ms: number) {
  const date = new Date(Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate()));
  const weekday = date.getUTCDay();
  const back = weekday === 0 ? 6 : weekday - 1;
  date.setUTCDate(date.getUTCDate() - back);
  return date.toISOString().slice(0, 10);
}

function addUtcDays(day: string, days: number) {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function textList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      return trimmed
        .slice(1, -1)
        .split(",")
        .map((item) => item.trim().replace(/^"|"$/g, ""))
        .filter(Boolean);
    }
  }
  return [];
}

function isAdminRole(role: unknown) {
  return role === "admin" || role === "superadmin";
}

async function loadAll(
  table: string,
  columns: string,
  order: string,
  adminsOnly = false,
): Promise<{ rows: Row[]; missing: boolean }> {
  const rows: Row[] = [];
  for (let from = 0; from < CAP; from += PAGE) {
    const selected = supabase.from(table).select(columns);
    const filtered = adminsOnly ? selected.in("platform_role", ["admin", "superadmin"]) : selected;
    const { data, error } = await filtered.order(order).range(from, from + PAGE - 1);
    if (error) {
      if (schemaMissing(error)) {
        warnOnce(`claim-game-usage:${table}`, `[claim-game-usage] ${table} is unavailable`);
        return { rows: [], missing: true };
      }
      throw error;
    }
    const page = (data ?? []) as unknown as Row[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return { rows, missing: false };
}

function planIncludesClaimGame(planId: string, catalog: Map<string, Row>) {
  if (CLAIM_GAME_PLANS.has(planId)) return true;
  const plan = catalog.get(planId);
  if (!plan) return false;
  const family = String(plan.family ?? "");
  const features = textList(plan.features);
  return family === "pro" || features.includes("pro") || features.includes("claim_game");
}

export function computeClaimGameUsage(input: {
  now?: number;
  admins: Row[];
  consents: Row[];
  consentsMissing?: boolean;
  targets: Row[];
  targetsMissing?: boolean;
  subscriptions: Row[];
  subscriptionsMissing?: boolean;
  catalog: Row[];
  catalogMissing?: boolean;
}): ClaimGameUsage {
  const now = input.now ?? Date.now();
  const notes: string[] = [];
  const adminIds = new Set(
    input.admins.filter((row) => isAdminRole(row.platform_role)).map((row) => String(row.id ?? "")).filter(Boolean),
  );
  const skip = (userId: unknown) => adminIds.has(String(userId ?? ""));

  if (input.consentsMissing) notes.push("claim_game_consents is unavailable, so consent counts are 0.");
  if (input.targetsMissing) notes.push("claim_game_watchlist is unavailable, so saved-target counts are 0.");
  if (input.subscriptionsMissing || input.catalogMissing) {
    notes.push("billing_subscriptions or billing_catalog is unavailable, so paidSubscribers is 0.");
  }

  const firstConsent = new Map<string, number>();
  for (const row of input.consents) {
    const userId = String(row.user_id ?? "");
    const at = asTime(row.accepted_at);
    if (!userId || at == null || skip(userId)) continue;
    const previous = firstConsent.get(userId);
    if (previous == null || at < previous) firstConsent.set(userId, at);
  }
  const firstTimes = [...firstConsent.values()].sort((a, b) => a - b);
  const last7 = now - 7 * DAY_MS;
  const last30 = now - 30 * DAY_MS;

  const savedUsers = new Set<string>();
  let totalSavedTargets = 0;
  let targetsSavedLast7d = 0;
  let targetsSavedLast30d = 0;
  const targetTimes: number[] = [];
  for (const row of input.targets) {
    const userId = String(row.user_id ?? "");
    if (!userId || skip(userId)) continue;
    savedUsers.add(userId);
    totalSavedTargets += 1;
    const at = asTime(row.created_at);
    if (at == null) continue;
    targetTimes.push(at);
    if (at >= last7) targetsSavedLast7d += 1;
    if (at >= last30) targetsSavedLast30d += 1;
  }

  const catalog = new Map(input.catalog.map((row) => [String(row.id ?? ""), row]));
  const paid = new Set<string>();
  for (const row of input.subscriptions) {
    const accountId = String(row.account_id ?? "");
    if (!accountId || skip(accountId)) continue;
    if (String(row.status ?? "") !== "active") continue;
    if (!planIncludesClaimGame(String(row.plan_id ?? ""), catalog)) continue;
    paid.add(accountId);
  }

  const thisMonday = mondayUtc(now);
  const weekly: ClaimGameUsageWeek[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    const weekStart = addUtcDays(thisMonday, -7 * i);
    const weekEnd = addUtcDays(weekStart, 7);
    weekly.push({
      weekStart,
      firstConsents: firstTimes.filter((at) => {
        const day = utcDay(at);
        return day >= weekStart && day < weekEnd;
      }).length,
      targetsSaved: targetTimes.filter((at) => {
        const day = utcDay(at);
        return day >= weekStart && day < weekEnd;
      }).length,
    });
  }

  notes.push(
    "No Claim Game activity or event log exists. Board, picks, and target reads are not recorded, so activeUsersLast7d, activeUsersLast30d, and returningUsersLast30d are null.",
  );
  notes.push(
    "Consent windows use each person's first claim_game_consents.accepted_at. Saved targets are claim_game_watchlist rows (My Targets / watches).",
  );

  return {
    generatedAt: iso(now),
    adminCount: adminIds.size,
    totalConsentedUsers: firstConsent.size,
    consentsLast7d: firstTimes.filter((at) => at >= last7).length,
    consentsLast30d: firstTimes.filter((at) => at >= last30).length,
    firstConsentDates: firstTimes.map(iso),
    usersWithSavedTargets: savedUsers.size,
    totalSavedTargets,
    targetsSavedLast7d,
    targetsSavedLast30d,
    activeUsersLast7d: null,
    activeUsersLast30d: null,
    returningUsersLast30d: null,
    paidSubscribers: paid.size,
    weekly,
    notes,
  };
}

async function loadClaimGameUsage(now = Date.now()): Promise<ClaimGameUsage> {
  const [admins, consents, targets, subscriptions, catalog] = await Promise.all([
    loadAll("accounts", "id,platform_role", "id", true),
    loadAll("claim_game_consents", "id,user_id,accepted_at", "id"),
    loadAll("claim_game_watchlist", "id,user_id,created_at", "id"),
    loadAll("billing_subscriptions", "id,account_id,plan_id,status", "id"),
    loadAll("billing_catalog", "id,family,features", "id"),
  ]);
  if (admins.missing) throw new Error("accounts_unavailable");
  return computeClaimGameUsage({
    now,
    admins: admins.rows,
    consents: consents.rows,
    consentsMissing: consents.missing,
    targets: targets.rows,
    targetsMissing: targets.missing,
    subscriptions: subscriptions.rows,
    subscriptionsMissing: subscriptions.missing,
    catalog: catalog.rows,
    catalogMissing: catalog.missing,
  });
}

/** 60-second in-memory answer. Tests can clear it with clearClaimGameUsageCache. */
export async function claimGameUsage(now = Date.now()): Promise<ClaimGameUsage> {
  if (cache && Date.now() - cache.at < CLAIM_GAME_USAGE_CACHE_MS) {
    return cache.value;
  }
  if (pending) return pending;
  pending = loadClaimGameUsage(now)
    .then((value) => {
      cache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}
