import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import {
  aiCreditPacksPublic,
  aiGlobalDailySpendCapCents,
  aiGlobalMonthlySpendCapCents,
  aiPaidRunsOn,
  aiPlanIncludedRuns,
  aiRunCostCents,
  aiRunWeight,
} from "./aiPaidRunsConfig";
import type { User } from "../types";

async function engine() {
  return import("./stayblzAiEngine.js");
}

export class AiCreditsUnavailable extends Error {
  readonly status = 503;
  readonly code: string;
  constructor(code = "ai_credits_unavailable", message = "Stayblz AI credits aren't ready yet.") {
    super(message);
    this.code = code;
  }
}

type LedgerRow = {
  delta?: number;
  reason?: string;
  amount_cents?: number | null;
  created_at?: string;
};

type SettingsRow = {
  auto_refill_enabled?: boolean;
  auto_refill_pack_id?: string | null;
  auto_refill_threshold?: number;
  monthly_spend_cap_cents?: number | null;
  refill_in_flight?: boolean;
  last_refill_at?: string | null;
  stripe_customer_id?: string | null;
  stripe_payment_method_id?: string | null;
};

const pendingReservations = new Map<string, { externalId: string; feature: string; weight: number }[]>();

async function periodBounds(now = new Date()) {
  const { billingPeriod } = await engine();
  return billingPeriod(now);
}

async function periodKey(now = new Date()) {
  return (await periodBounds(now)).start;
}

function missingLedger(error: { code?: string; message?: string } | null | undefined) {
  return schemaMissing(error) || /ai_credit_/i.test(String(error?.message ?? ""));
}

export function aiCreditsSchemaPending() {
  return new AiCreditsUnavailable("schema_pending", "Stayblz AI credits aren't ready yet.");
}

async function applyLedger(input: {
  memberId: string;
  delta: number;
  reason: "monthly_grant" | "purchase" | "usage" | "refund" | "adjustment";
  source: "stripe" | "apple" | "system";
  externalId: string;
  packId?: string | null;
  amountCents?: number | null;
  feature?: string | null;
  included?: number;
}) {
  const included = input.included ?? aiPlanIncludedRuns("stayblz_ai");
  const { data, error } = await supabase.rpc("ai_credit_apply", {
    p_member: input.memberId,
    p_delta: input.delta,
    p_reason: input.reason,
    p_source: input.source,
    p_external_id: input.externalId,
    p_included: included,
    p_period_key: await periodKey(),
    p_pack_id: input.packId ?? null,
    p_amount_cents: input.amountCents ?? null,
    p_feature: input.feature ?? null,
  });
  if (error) {
    if (missingLedger(error)) throw aiCreditsSchemaPending();
    if (String(error.message ?? "").includes("ai_runs_exhausted")) {
      throw await exhaustedError(input.memberId);
    }
    warnOnce("ai-credit-apply", "[ai-credits] ledger write failed.");
    throw new AiCreditsUnavailable();
  }
  return data as { ok: boolean; replayed: boolean; balance: number; id: string };
}

export async function ensureMonthlyGrant(memberId: string, included = aiPlanIncludedRuns("stayblz_ai")) {
  if (included <= 0) return;
  await applyLedger({
    memberId,
    delta: included,
    reason: "monthly_grant",
    source: "system",
    externalId: `monthly_grant:${memberId}:${await periodKey()}`,
    included,
  });
}

export async function ledgerBalance(memberId: string) {
  await ensureMonthlyGrant(memberId);
  const { data, error } = await supabase.rpc("ai_credit_balance", { p_member: memberId });
  if (error) {
    if (missingLedger(error)) throw aiCreditsSchemaPending();
    throw new AiCreditsUnavailable();
  }
  return Math.max(0, Number(data ?? 0) || 0);
}

async function periodLedger(memberId: string) {
  const period = await periodBounds();
  const { data, error } = await supabase
    .from("ai_credit_ledger")
    .select("delta,reason,amount_cents,created_at")
    .eq("member_id", memberId)
    .gte("created_at", period.start)
    .lt("created_at", period.end);
  if (error) {
    if (missingLedger(error)) throw aiCreditsSchemaPending();
    throw new AiCreditsUnavailable();
  }
  return (data ?? []) as LedgerRow[];
}

export async function loadCreditSettings(memberId: string): Promise<SettingsRow> {
  const { data, error } = await supabase.from("ai_credit_settings").select("*").eq("member_id", memberId).maybeSingle();
  if (error) {
    if (missingLedger(error)) throw aiCreditsSchemaPending();
    throw new AiCreditsUnavailable();
  }
  return (data ?? {}) as SettingsRow;
}

export async function saveCreditSettings(memberId: string, patch: SettingsRow) {
  const current = await loadCreditSettings(memberId);
  const row = {
    member_id: memberId,
    auto_refill_enabled: patch.auto_refill_enabled ?? current.auto_refill_enabled ?? false,
    auto_refill_pack_id: patch.auto_refill_pack_id === undefined ? current.auto_refill_pack_id ?? null : patch.auto_refill_pack_id,
    auto_refill_threshold: patch.auto_refill_threshold ?? current.auto_refill_threshold ?? 10,
    monthly_spend_cap_cents: patch.monthly_spend_cap_cents === undefined ? current.monthly_spend_cap_cents ?? null : patch.monthly_spend_cap_cents,
    refill_in_flight: patch.refill_in_flight ?? current.refill_in_flight ?? false,
    last_refill_at: patch.last_refill_at === undefined ? current.last_refill_at ?? null : patch.last_refill_at,
    stripe_customer_id: patch.stripe_customer_id === undefined ? current.stripe_customer_id ?? null : patch.stripe_customer_id,
    stripe_payment_method_id: patch.stripe_payment_method_id === undefined ? current.stripe_payment_method_id ?? null : patch.stripe_payment_method_id,
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from("ai_credit_settings").upsert(row, { onConflict: "member_id" });
  if (error) {
    if (missingLedger(error)) throw aiCreditsSchemaPending();
    throw new AiCreditsUnavailable();
  }
  return row;
}

export async function memberHasSavedCard(memberId: string) {
  const settings = await loadCreditSettings(memberId);
  if (settings.stripe_payment_method_id) return true;
  const { data } = await supabase
    .from("billing_methods")
    .select("id,type,provider_ref,status")
    .eq("account_id", memberId)
    .eq("status", "active")
    .eq("type", "card")
    .limit(1);
  return Array.isArray(data) && data.length > 0;
}

export async function savedCardRefs(memberId: string) {
  const settings = await loadCreditSettings(memberId);
  if (settings.stripe_customer_id && settings.stripe_payment_method_id) {
    return { customerId: settings.stripe_customer_id, paymentMethodId: settings.stripe_payment_method_id };
  }
  const { data: customer } = await supabase
    .from("billing_provider_customers")
    .select("ref")
    .eq("account_id", memberId)
    .eq("provider", "stripe")
    .limit(1)
    .maybeSingle();
  const { data: method } = await supabase
    .from("billing_methods")
    .select("provider_ref,type,status")
    .eq("account_id", memberId)
    .eq("status", "active")
    .eq("type", "card")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const paymentMethodId = typeof method?.provider_ref === "string" ? method.provider_ref : "";
  const customerId = typeof customer?.ref === "string" ? customer.ref : settings.stripe_customer_id ?? "";
  if (paymentMethodId && (paymentMethodId.startsWith("pm_") || process.env.NODE_ENV === "test")) {
    return { customerId: customerId || `cus_test_${memberId.slice(0, 8)}`, paymentMethodId };
  }
  if (settings.stripe_payment_method_id) {
    return { customerId: settings.stripe_customer_id ?? customerId, paymentMethodId: settings.stripe_payment_method_id };
  }
  return null;
}

export async function grantPurchasedRuns(input: {
  memberId: string;
  runs: number;
  source: "stripe" | "apple";
  externalId: string;
  packId: string;
  amountCents?: number | null;
}) {
  return applyLedger({
    memberId: input.memberId,
    delta: input.runs,
    reason: "purchase",
    source: input.source,
    externalId: input.externalId,
    packId: input.packId,
    amountCents: input.amountCents ?? null,
  });
}

export async function reversePurchasedRuns(input: {
  memberId: string;
  runs: number;
  source: "stripe" | "apple";
  externalId: string;
  packId?: string | null;
}) {
  const balance = await ledgerBalance(input.memberId);
  const delta = -Math.min(input.runs, Math.max(0, balance));
  if (delta === 0) {
    return { ok: true, replayed: false, balance, id: "" };
  }
  return applyLedger({
    memberId: input.memberId,
    delta,
    reason: "refund",
    source: input.source,
    externalId: input.externalId,
    packId: input.packId ?? null,
  });
}

export async function chargeAiRuns(memberId: string, weight: number, feature: string, externalId: string) {
  if (weight <= 0) return { ok: true, replayed: false, balance: await ledgerBalance(memberId), id: "" };
  const result = await applyLedger({
    memberId,
    delta: -weight,
    reason: "usage",
    source: "system",
    externalId,
    feature,
  });
  const { maybeAutoRefill } = await import("./aiCreditsAutoRefill.js");
  await maybeAutoRefill(memberId, result.balance);
  return result;
}

export async function refundAiRuns(memberId: string, weight: number, feature: string, externalId: string) {
  if (weight <= 0) return;
  await applyLedger({
    memberId,
    delta: weight,
    reason: "refund",
    source: "system",
    externalId,
    feature,
  });
}

function rememberReservation(memberId: string, reservation: { externalId: string; feature: string; weight: number }) {
  const list = pendingReservations.get(memberId) ?? [];
  list.push(reservation);
  pendingReservations.set(memberId, list);
}

function takeReservation(memberId: string, feature: string) {
  const list = pendingReservations.get(memberId) ?? [];
  const index = list.findIndex((item) => item.feature === feature);
  if (index < 0) return null;
  const [found] = list.splice(index, 1);
  if (list.length) pendingReservations.set(memberId, list);
  else pendingReservations.delete(memberId);
  return found ?? null;
}

export async function reserveAiRuns(user: User, feature: string, weight: number) {
  const { isComplimentary } = await engine();
  if (!aiPaidRunsOn() || weight <= 0 || isComplimentary(user)) return null;
  await assertGlobalAiSpendGuard();
  const externalId = `reserve:${user.id}:${randomUUID()}`;
  await chargeAiRuns(user.id, weight, feature, externalId);
  const reservation = { externalId, feature, weight };
  rememberReservation(user.id, reservation);
  return reservation;
}

export async function settleAiReservation(user: User, feature: string) {
  return takeReservation(user.id, feature);
}

export async function releaseAiReservation(user: User, feature: string) {
  const reservation = takeReservation(user.id, feature);
  if (!reservation) return;
  await refundAiRuns(user.id, reservation.weight, feature, `refund:${reservation.externalId}`);
}

export async function assertPaidAiRunAllowed(user: User, feature: string, weight = aiRunWeight(feature)) {
  const { isComplimentary } = await engine();
  if (!aiPaidRunsOn() || isComplimentary(user) || weight <= 0) return;
  await assertGlobalAiSpendGuard();
  const remaining = await ledgerBalance(user.id);
  if (remaining < weight) throw await exhaustedError(user.id);
}

async function exhaustedError(memberId: string) {
  const remaining = await ledgerBalance(memberId).catch(() => 0);
  return new BillingError(402, "ai_runs_exhausted", "You're out of Stayblz AI runs. Buy more to keep going.", {
    remaining,
    packs: aiCreditPacksPublic(),
  });
}

export async function assertGlobalAiSpendGuard() {
  const cost = aiRunCostCents();
  const dailyCap = aiGlobalDailySpendCapCents();
  const monthlyCap = aiGlobalMonthlySpendCapCents();
  const period = await periodBounds();
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const [daily, monthly] = await Promise.all([
    supabase.from("stayblz_ai_usage_logs").select("credits_used").gte("created_at", dayStart.toISOString()),
    supabase.from("stayblz_ai_usage_logs").select("credits_used").gte("created_at", period.start).lt("created_at", period.end),
  ]);
  const sum = (rows: { credits_used?: number }[] | null) => (rows ?? []).reduce((total, row) => total + Number(row.credits_used ?? 0), 0);
  if (!daily.error && sum(daily.data as { credits_used?: number }[]) * cost >= dailyCap) {
    throw new BillingError(503, "ai_spend_guard", "Stayblz AI is paused for today. Try again tomorrow.");
  }
  if (!monthly.error && sum(monthly.data as { credits_used?: number }[]) * cost >= monthlyCap) {
    throw new BillingError(503, "ai_spend_guard", "Stayblz AI is paused for this month.");
  }
}

export async function loadAiCreditsView(user: User) {
  const { isComplimentary, cycleLabel } = await engine();
  const period = await periodBounds();
  const included = aiPlanIncludedRuns(isComplimentary(user) ? "complimentary" : "stayblz_ai");
  await ensureMonthlyGrant(user.id, included);
  const [balance, rows, settings, hasSavedCard, usage] = await Promise.all([
    ledgerBalance(user.id),
    periodLedger(user.id),
    loadCreditSettings(user.id),
    memberHasSavedCard(user.id),
    supabase
      .from("stayblz_ai_usage_logs")
      .select("credits_used")
      .eq("user_id", user.id)
      .gte("created_at", period.start)
      .lt("created_at", period.end),
  ]);
  const usedThisPeriod = (usage.data ?? []).reduce((sum: number, row: { credits_used?: number }) => sum + Number(row.credits_used ?? 0), 0);
  const purchased = rows.filter((row) => row.reason === "purchase").reduce((sum, row) => sum + Number(row.delta ?? 0), 0);
  const refunded = rows.filter((row) => row.reason === "refund" && Number(row.delta ?? 0) < 0).reduce((sum, row) => sum + Math.abs(Number(row.delta ?? 0)), 0);
  return {
    included,
    usedThisPeriod,
    purchased: Math.max(0, purchased - refunded),
    remaining: isComplimentary(user) ? included : balance,
    resetsAt: period.end,
    cycle: cycleLabel(),
    autoRefill: {
      enabled: settings.auto_refill_enabled === true,
      packId: settings.auto_refill_pack_id ?? null,
      threshold: Number(settings.auto_refill_threshold ?? 10),
    },
    packs: aiCreditPacksPublic(),
    hasSavedCard,
  };
}

export async function monthPurchaseSpendCents(memberId: string) {
  const rows = await periodLedger(memberId);
  return rows
    .filter((row) => row.reason === "purchase" && row.amount_cents != null)
    .reduce((sum, row) => sum + Number(row.amount_cents ?? 0), 0);
}

export async function paidRunsPricingIncluded() {
  if (aiPaidRunsOn()) return aiPlanIncludedRuns("stayblz_ai");
  const { stayblzAiPricing } = await engine();
  return stayblzAiPricing().includedCredits;
}
