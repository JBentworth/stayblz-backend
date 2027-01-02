import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { FEATURES, type StayblzAiFeature } from "./stayblzAiEngine";

/**
 * Aggregate Stayblz AI outcomes from rows Stayblz already stores.
 * Counts only. No note text, prompt text, horse names, or other members' ids.
 * A missing table leaves that outcome empty instead of failing usage.
 */

type Row = Record<string, unknown>;

const FOLLOW_MS = 48 * 60 * 60 * 1000;
const PAGE = 1000;
const MAX_PAGES = 20;

export type FeatureOutcome = {
  feature: StayblzAiFeature | "global_assistant";
  runs: number;
  accounts: number;
  repeatAccounts: number;
  followedByInvoice: number | null;
  followedByListing: number | null;
  followedByStallionSaveOrInquiry: number | null;
  scoredBriefings: number | null;
  topPickWinPct: number | null;
};

export type OutcomeReport = {
  storedNoteOrPrompt: false;
  features: FeatureOutcome[];
};

function staffSafeEmpty(feature: StayblzAiFeature | "global_assistant"): FeatureOutcome {
  return {
    feature,
    runs: 0,
    accounts: 0,
    repeatAccounts: 0,
    followedByInvoice: feature === "invoice_draft" ? 0 : null,
    followedByListing: feature === "listing_writer" ? 0 : null,
    followedByStallionSaveOrInquiry: feature === "stallion_match" ? 0 : null,
    scoredBriefings: feature === "race_briefing" ? 0 : null,
    topPickWinPct: feature === "race_briefing" ? null : null,
  };
}

async function pageRows(build: () => { range: (from: number, to: number) => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }> }) {
  const rows: Row[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * PAGE;
    const found = await build().range(from, from + PAGE - 1);
    if (found.error) {
      if (schemaMissing(found.error)) return { rows: [] as Row[], missing: true };
      warnOnce("stayblz-ai-outcomes-read", "[stayblz-ai] an outcome source could not be read.");
      return { rows: [] as Row[], missing: false, failed: true };
    }
    const batch = (found.data ?? []) as Row[];
    rows.push(...batch);
    if (batch.length < PAGE) break;
  }
  return { rows, missing: false, failed: false };
}

function laterWithin(events: { userId: string; at: number }[], userId: string, start: number) {
  const end = start + FOLLOW_MS;
  return events.some((event) => event.userId === userId && event.at > start && event.at <= end);
}

function pct(part: number, whole: number) {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 1000) / 10;
}

export async function loadFeatureOutcomes(input: {
  userId: string | null;
  periodStart: string;
  periodEnd: string;
  usageRows: Row[];
}): Promise<OutcomeReport> {
  const byFeature = new Map<string, { runs: number; users: Map<string, number>; times: { userId: string; at: number }[] }>();
  for (const feature of [...FEATURES, "global_assistant"]) byFeature.set(feature, { runs: 0, users: new Map(), times: [] });
  for (const row of input.usageRows) {
    const feature = String(row.feature ?? "");
    const bucket = byFeature.get(feature);
    if (!bucket) continue;
    const userId = String(row.user_id ?? "");
    const at = Date.parse(String(row.created_at ?? ""));
    bucket.runs += 1;
    if (userId) bucket.users.set(userId, (bucket.users.get(userId) ?? 0) + 1);
    if (userId && Number.isFinite(at)) bucket.times.push({ userId, at });
  }

  const followStart = input.periodStart;
  const followEnd = new Date(Date.parse(input.periodEnd) + FOLLOW_MS).toISOString();

  const invoices = await pageRows(() => {
    let query = supabase
      .from("billing_invoices")
      .select("created_by,created_at")
      .eq("issuer", "stable")
      .gte("created_at", followStart)
      .lt("created_at", followEnd)
      .order("created_at", { ascending: true });
    if (input.userId) query = query.eq("created_by", input.userId);
    return query;
  });
  const listings = await pageRows(() => {
    let query = supabase
      .from("marketplace_listings")
      .select("seller_id,created_at")
      .gte("created_at", followStart)
      .lt("created_at", followEnd)
      .order("created_at", { ascending: true });
    if (input.userId) query = query.eq("seller_id", input.userId);
    return query;
  });
  const saves = await pageRows(() => {
    let query = supabase
      .from("stallion_saves")
      .select("account_id,created_at")
      .gte("created_at", followStart)
      .lt("created_at", followEnd)
      .order("created_at", { ascending: true });
    if (input.userId) query = query.eq("account_id", input.userId);
    return query;
  });
  const inquiries = await pageRows(() => {
    let query = supabase
      .from("stallion_inquiries")
      .select("sender_id,created_at")
      .gte("created_at", followStart)
      .lt("created_at", followEnd)
      .order("created_at", { ascending: true });
    if (input.userId) query = query.eq("sender_id", input.userId);
    return query;
  });
  const briefings = await pageRows(() => {
    let query = supabase
      .from("stayblz_ai_race_briefing_outcomes")
      .select("user_id,top_pick_won,scored_at,created_at")
      .gte("created_at", input.periodStart)
      .lt("created_at", input.periodEnd)
      .order("created_at", { ascending: true });
    if (input.userId) query = query.eq("user_id", input.userId);
    return query;
  });

  const invoiceEvents = invoices.missing || invoices.failed
    ? null
    : invoices.rows
        .map((row) => ({ userId: String(row.created_by ?? ""), at: Date.parse(String(row.created_at ?? "")) }))
        .filter((row) => row.userId && Number.isFinite(row.at));
  const listingEvents = listings.missing || listings.failed
    ? null
    : listings.rows
        .map((row) => ({ userId: String(row.seller_id ?? ""), at: Date.parse(String(row.created_at ?? "")) }))
        .filter((row) => row.userId && Number.isFinite(row.at));
  const stallionEvents =
    saves.missing || saves.failed || inquiries.missing || inquiries.failed
      ? null
      : [
          ...saves.rows.map((row) => ({ userId: String(row.account_id ?? ""), at: Date.parse(String(row.created_at ?? "")) })),
          ...inquiries.rows.map((row) => ({ userId: String(row.sender_id ?? ""), at: Date.parse(String(row.created_at ?? "")) })),
        ].filter((row) => row.userId && Number.isFinite(row.at));
  const scored = briefings.missing || briefings.failed ? null : briefings.rows.filter((row) => row.scored_at);

  const features = [...FEATURES, "global_assistant"].map((feature) => {
    const bucket = byFeature.get(feature)!;
    const outcome = staffSafeEmpty(feature as StayblzAiFeature);
    outcome.runs = bucket.runs;
    outcome.accounts = bucket.users.size;
    outcome.repeatAccounts = [...bucket.users.values()].filter((count) => count >= 2).length;
    if (feature === "invoice_draft") {
      outcome.followedByInvoice = invoiceEvents
        ? bucket.times.filter((run) => laterWithin(invoiceEvents, run.userId, run.at)).length
        : null;
    }
    if (feature === "listing_writer") {
      outcome.followedByListing = listingEvents
        ? bucket.times.filter((run) => laterWithin(listingEvents, run.userId, run.at)).length
        : null;
    }
    if (feature === "stallion_match") {
      outcome.followedByStallionSaveOrInquiry = stallionEvents
        ? bucket.times.filter((run) => laterWithin(stallionEvents, run.userId, run.at)).length
        : null;
    }
    if (feature === "race_briefing") {
      outcome.scoredBriefings = scored ? scored.length : null;
      outcome.topPickWinPct = scored && scored.length ? pct(scored.filter((row) => row.top_pick_won === true).length, scored.length) : scored ? 0 : null;
    }
    return outcome;
  });

  return { storedNoteOrPrompt: false, features };
}
