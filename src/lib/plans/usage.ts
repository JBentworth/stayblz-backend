import { supabase } from "../supabase";
import { schemaMissing, warnOnce } from "../schemaGap";
import { billingAlert } from "../billing/alerts";
import { sendTransactionalEmail } from "../transactionalEmail";
import { livePlanKey, readPlan } from "./store";
import { monthlyCap, overageCents, planByKey, type PlanKey, type UsageKind } from "./catalog";
import { periodLabel, periodStart } from "./period";
import { usageBillingOn } from "./flags";
import { reportMeterEvent } from "./stripeSync";

export interface UsageMeter {
  kind: UsageKind;
  used: number;
  included: number;
  cap: number;
  remaining: number;
  overage: number;
  overageCents: number;
  label: string;
  atCap: boolean;
  warn: boolean;
}

export interface UsageSnapshot {
  plan: PlanKey;
  periodStart: string;
  periodLabel: string;
  texts: UsageMeter;
  ai: UsageMeter;
  video: UsageMeter;
}

function missing(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  if (schemaMissing(error)) {
    warnOnce("platform-usage-schema", "[plans] usage tables from 202701080006 are not applied");
    return true;
  }
  return false;
}

function meter(kind: UsageKind, used: number, plan: PlanKey): UsageMeter {
  const allowances = planByKey(plan).allowances;
  const included = kind === "texts" ? allowances.texts : kind === "ai" ? allowances.ai : allowances.videoMinutes;
  const cap = monthlyCap(plan, kind);
  const overage = Math.max(0, used - included);
  const unit = kind === "texts" ? "texts" : kind === "ai" ? "AI drafts" : "video minutes";
  return {
    kind,
    used,
    included,
    cap,
    remaining: Math.max(0, included - used),
    overage,
    overageCents: overage * overageCents(kind),
    label: `${used} of ${included} ${unit} this month`,
    atCap: cap > 0 ? used >= cap : used >= included && included === 0 ? used > 0 || kind === "texts" && included === 0 : used >= cap,
    warn: included > 0 && used >= Math.ceil(included * 0.8),
  };
}

async function monthRow(accountId: string, start: string) {
  const { data, error } = await supabase.from("platform_usage_months").select("*").eq("account_id", accountId).eq("period_start", start).maybeSingle();
  if (error) {
    if (missing(error)) return { texts: 0, ai: 0, video_minutes: 0 };
    throw error;
  }
  return (data as { texts: number; ai: number; video_minutes: number } | null) ?? { texts: 0, ai: 0, video_minutes: 0 };
}

export async function usageSnapshot(accountId: string): Promise<UsageSnapshot> {
  const plan = livePlanKey(await readPlan(accountId));
  const start = periodStart();
  const row = await monthRow(accountId, start);
  return {
    plan,
    periodStart: start,
    periodLabel: periodLabel(),
    texts: meter("texts", Number(row.texts ?? 0), plan),
    ai: meter("ai", Number(row.ai ?? 0), plan),
    video: meter("video", Number(row.video_minutes ?? 0), plan),
  };
}

export class UsageCapError extends Error {
  readonly status = 402;
  readonly code = "USAGE_CAP";
  readonly upgrade = true;
  constructor(
    message: string,
    readonly kind: UsageKind,
    readonly snapshot: UsageSnapshot,
  ) {
    super(message);
  }
}

export async function assertUsageAllowed(accountId: string, kind: UsageKind, quantity = 1) {
  if (!usageBillingOn()) return;
  const snap = await usageSnapshot(accountId);
  const current = kind === "texts" ? snap.texts : kind === "ai" ? snap.ai : snap.video;
  if (current.cap === 0 && current.included === 0) {
    throw new UsageCapError(
      kind === "texts" ? "This plan does not include texts. Upgrade to send texts." : "This plan has no remaining allowance. Upgrade to keep going.",
      kind,
      snap,
    );
  }
  if (current.used + quantity > current.cap) {
    throw new UsageCapError("You have reached this month's limit. Upgrade to keep going.", kind, snap);
  }
}

async function emailAccount(accountId: string, subject: string, text: string) {
  const { data } = await supabase.from("accounts").select("email,first_name").eq("id", accountId).maybeSingle();
  const to = typeof data?.email === "string" ? data.email : "";
  if (!to) return;
  await sendTransactionalEmail({
    to,
    subject,
    text,
    html: `<p>${text.replace(/</g, "")}</p>`,
  }).catch(() => undefined);
}

async function alertIfNeeded(accountId: string, kind: UsageKind, used: number, included: number, start: string) {
  if (included <= 0) return;
  const pct = used / included;
  const col80 = kind === "texts" ? "alert_80_texts" : kind === "ai" ? "alert_80_ai" : "alert_80_video";
  const col100 = kind === "texts" ? "alert_100_texts" : kind === "ai" ? "alert_100_ai" : "alert_100_video";
  const { data } = await supabase.from("platform_usage_months").select(`${col80},${col100}`).eq("account_id", accountId).eq("period_start", start).maybeSingle();
  const row = (data ?? {}) as Record<string, boolean>;
  const unit = kind === "texts" ? "texts" : kind === "ai" ? "AI drafts" : "video minutes";
  if (pct >= 1 && !row[col100]) {
    await supabase.from("platform_usage_months").update({ [col100]: true }).eq("account_id", accountId).eq("period_start", start);
    billingAlert([accountId], "Monthly allowance used", `You have used all ${included} ${unit} included this month. Extra use is billed as overage until the monthly cap.`, "/billing/plans", null);
    await emailAccount(accountId, "Stayblz monthly allowance used", `You have used all ${included} ${unit} included this month. Open Billing to see usage or upgrade.`);
  } else if (pct >= 0.8 && !row[col80]) {
    await supabase.from("platform_usage_months").update({ [col80]: true }).eq("account_id", accountId).eq("period_start", start);
    billingAlert([accountId], "Monthly allowance almost used", `You have used ${used} of ${included} ${unit} this month.`, "/billing/plans", null);
    await emailAccount(accountId, "Stayblz monthly allowance almost used", `You have used ${used} of ${included} ${unit} this month. Open Billing to see usage.`);
  }
}

export async function recordUsage(opts: { accountId: string; kind: UsageKind; quantity?: number; idempotencyKey: string; stripeCustomerId?: string | null }) {
  if (!usageBillingOn()) return usageSnapshot(opts.accountId);
  const quantity = Math.max(1, Math.floor(opts.quantity ?? 1));
  await assertUsageAllowed(opts.accountId, opts.kind, quantity);
  const start = periodStart();
  const { error: eventError } = await supabase.from("platform_usage_events").insert({
    account_id: opts.accountId,
    period_start: start,
    kind: opts.kind,
    quantity,
    idempotency_key: opts.idempotencyKey.slice(0, 200),
  });
  if (eventError) {
    if ((eventError as { code?: string }).code === "23505") return usageSnapshot(opts.accountId);
    if (missing(eventError)) return usageSnapshot(opts.accountId);
    throw eventError;
  }
  const current = await monthRow(opts.accountId, start);
  const next = {
    account_id: opts.accountId,
    period_start: start,
    texts: Number(current.texts ?? 0) + (opts.kind === "texts" ? quantity : 0),
    ai: Number(current.ai ?? 0) + (opts.kind === "ai" ? quantity : 0),
    video_minutes: Number(current.video_minutes ?? 0) + (opts.kind === "video" ? quantity : 0),
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabase.from("platform_usage_months").upsert(next, { onConflict: "account_id,period_start" });
  if (error && !missing(error)) throw error;
  const plan = livePlanKey(await readPlan(opts.accountId));
  const included = opts.kind === "texts" ? planByKey(plan).allowances.texts : opts.kind === "ai" ? planByKey(plan).allowances.ai : planByKey(plan).allowances.videoMinutes;
  const used = opts.kind === "texts" ? next.texts : opts.kind === "ai" ? next.ai : next.video_minutes;
  await alertIfNeeded(opts.accountId, opts.kind, used, included, start);
  const overageQty = Math.max(0, used - included) - Math.max(0, used - quantity - included);
  if (overageQty > 0 && opts.stripeCustomerId) {
    await reportMeterEvent({ customerId: opts.stripeCustomerId, kind: opts.kind, quantity: overageQty, idempotencyKey: opts.idempotencyKey }).catch(() => undefined);
  }
  return usageSnapshot(opts.accountId);
}
