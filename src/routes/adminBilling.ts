import { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { BillingError, rpc, sendBillingError } from "../lib/billing/errors";
import { liveProviderConfigured, paymentProvider } from "../lib/billing/provider";
import { refundPayment } from "../lib/billing/engine";
import { runBillingSweep } from "../lib/billing/schedule";
import { billingAlert, stableStaff } from "../lib/billing/alerts";
import * as input from "../lib/billing/input";

/**
 * Billing administration (admin and up). Superadmins only: fees, the paywall switch, the mode, pausing payments, holding a
 * stable, plan prices, discount codes and free access. Any admin can let someone buy from Stayblz again after a dispute.
 * Admins see Stayblz's own sales in full and stable payments as amounts and fees only (who paid a stable and
 * for what stays with that stable). Admins can refund Stayblz's own sales; stables refund their own clients.
 * Every change is recorded in billing_events.
 */
const router = Router();
router.use(requireAuth, requireRole("admin"));

const me = (req: Request) => (req as AuthenticatedRequest).user;
const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  asyncRoute(async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      sendBillingError(res, error);
    }
  });
const superOnly = (req: Request, what = "change billing settings") => {
  if (me(req).role !== "superadmin") throw new BillingError(403, "superadmin_only", `Only a superadmin can ${what}.`);
};
/** A switch must be said out loud: a missing or misspelled value never turns something on or off. */
const yesNo = (value: unknown, label: string) => {
  if (typeof value !== "boolean") throw new BillingError(400, "invalid_input", `Choose on or off for ${label}.`);
  return value;
};
const audit = (req: Request, event: string, detail: Record<string, unknown> = {}, account: string | null = null) =>
  rpc(supabase, "billing_event", { p_actor: me(req).id, p_account: account, p_stable: null, p_invoice: null, p_payment: null, p_event: event, p_detail: detail });

router.get(
  "/summary",
  handle(async (_req, res) => {
    const [summary, { data: settings }] = await Promise.all([
      rpc(supabase, "billing_admin_summary", {}),
      supabase.from("billing_settings").select("*").eq("id", true).maybeSingle(),
    ]);
    res.json({
      summary,
      settings: settings && {
        mode: settings.mode,
        enforcePaywalls: settings.enforce_paywalls,
        fees: settings.fees,
        costs: settings.costs,
        payoutDelayDays: settings.payout_delay_days,
        bankSettleMinutes: settings.bank_settle_minutes,
        paused: settings.paused === true,
        pausedAt: settings.paused_at ?? null,
        pauseNote: settings.pause_note ?? "",
        updatedAt: settings.updated_at,
      },
      provider: { name: paymentProvider().name, label: paymentProvider().label, live: paymentProvider().live, liveAvailable: liveProviderConfigured() },
    });
  }),
);

// Is the processor connected and talking to us? For whoever connects it (and for checking after go-live).
router.get(
  "/processor",
  handle(async (_req, res) => {
    const p = paymentProvider();
    const [{ data: settings }, { data: recent }, { count: failed }, { count: openDisputes }, { count: waiting }] = await Promise.all([
      supabase.from("billing_settings").select("mode").eq("id", true).maybeSingle(),
      supabase.from("billing_provider_events").select("type,status,note,received_at,processed_at,test").eq("provider", p.name).order("received_at", { ascending: false }).limit(20),
      supabase.from("billing_provider_events").select("event_id", { count: "exact", head: true }).eq("provider", p.name).eq("status", "failed"),
      supabase.from("billing_disputes").select("id", { count: "exact", head: true }).in("status", ["needs_response", "under_review"]),
      supabase.from("billing_payments").select("id", { count: "exact", head: true }).in("status", ["pending", "processing"]).neq("channel", "offline"),
    ]);
    const mode = (settings?.mode as string) ?? "test";
    res.json({
      processor: { ...p.publicConfig(), publishableKey: p.publicConfig().publishableKey ? "set" : null },
      mode,
      // The interlock: payments run only when the processor's mode matches billing's mode.
      modeMatches: (mode === "live") === p.live,
      webhookPath: `/api/billing/webhook/${p.name}`,
      events: (recent ?? []).map((e) => ({ type: e.type, status: e.status, note: e.note, receivedAt: e.received_at, processedAt: e.processed_at, test: e.test })),
      failedEvents: failed ?? 0,
      openDisputes: openDisputes ?? 0,
      paymentsInFlight: waiting ?? 0,
    });
  }),
);

// Disputes (chargebacks). Stayblz's own sales in full; a stable's as amount + status only (rule 3: the stable's
// client and what they paid for stay with the stable).
router.get(
  "/disputes",
  handle(async (_req, res) => {
    const { data, error } = await supabase
      .from("billing_disputes")
      .select("id,stable_id,invoice_id,status,reason,amount_cents,fee_cents,respond_by,test,created_at,closed_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw error;
    res.json({
      disputes: (data ?? []).map((d) => ({
        id: d.id,
        stableId: d.stable_id,
        invoiceId: d.stable_id ? null : d.invoice_id,
        status: d.status,
        reason: d.reason,
        amount: d.amount_cents,
        fee: d.fee_cents,
        respondBy: d.respond_by,
        test: d.test,
        createdAt: d.created_at,
        closedAt: d.closed_at,
      })),
    });
  }),
);

router.put(
  "/settings",
  handle(async (req, res) => {
    superOnly(req);
    const b = req.body ?? {};
    if (b.mode !== undefined && b.mode !== "test" && b.mode !== "live") throw new BillingError(400, "invalid_input", "Choose test or live.");
    const { data: current } = await supabase.from("billing_settings").select("mode").eq("id", true).maybeSingle();
    const switching = (b.mode === "test" || b.mode === "live") && b.mode !== current?.mode ? (b.mode as "test" | "live") : null;
    if (switching === "live" && !liveProviderConfigured())
      throw new BillingError(409, "no_live_provider", "No live payment processor is connected yet, so billing stays in test mode.");
    if (switching === "test" && paymentProvider().live)
      throw new BillingError(409, "live_keys_in_use", "The server uses the processor's live keys. Switch the server to test keys first.");
    const payoutDelay = b.payoutDelayDays ?? 2;
    const settle = b.bankSettleMinutes ?? 3;
    if (!Number.isInteger(payoutDelay) || payoutDelay < 0 || payoutDelay > 30) throw new BillingError(400, "invalid_input", "Payout delay is 0 to 30 days.");
    if (!Number.isInteger(settle) || settle < 0 || settle > 10080) throw new BillingError(400, "invalid_input", "Bank clearing time is 0 to 10,080 minutes.");
    const row = {
      enforce_paywalls: input.bool(b.enforcePaywalls, false),
      fees: input.rates(b.fees),
      costs: input.rates(b.costs),
      payout_delay_days: payoutDelay,
      bank_settle_minutes: settle,
      updated_at: new Date().toISOString(),
      updated_by: me(req).id,
    };
    // Test ↔ live first (it refuses while money is moving, and then nothing else changes): ends test plans, removes
    // test cards, asks every stable to set up payments again (SQL billing_set_mode).
    const switched = switching ? await rpc(supabase, "billing_set_mode", { p_mode: switching, p_provider: paymentProvider().name, p_actor: me(req).id }) : null;
    const { error } = await supabase.from("billing_settings").update(row).eq("id", true);
    if (error) throw error;
    await audit(req, "settings.updated", { enforcePaywalls: row.enforce_paywalls, fees: row.fees });
    res.json({ ok: true, ...(switched ? { mode: switched } : {}) });
  }),
);

router.post(
  "/run",
  handle(async (req, res) => {
    const report = await runBillingSweep();
    await audit(req, "schedule.run", report);
    res.json({ report });
  }),
);

/* ---------- Pausing payments, and holding one stable (superadmins) ---------- */

// Everything at once: no new card or bank payments or renewals anywhere in billing. Refunds still work, payments already
// under way finish, and nobody loses a plan over it (SQL billing_pause; billing_pay_start refuses).
router.post(
  "/pause",
  handle(async (req, res) => {
    superOnly(req, "pause payments");
    const paused = yesNo(req.body?.paused, "payments");
    res.json(await rpc(supabase, "billing_pause", { p_paused: paused, p_note: input.text(req.body?.note, 200, { label: "Note" }), p_actor: me(req).id }));
  }),
);

// Stables set up for payments: amounts only (who paid and for what stays with the stable).
router.get(
  "/stables",
  handle(async (req, res) => {
    const search = typeof req.query.q === "string" ? req.query.q.slice(0, 80) : "";
    res.json({ stables: await rpc(supabase, "billing_admin_stables", { p_search: search, p_limit: 50 }) });
  }),
);

router.post(
  "/stables/:id/hold",
  handle(async (req, res) => {
    superOnly(req, "pause a stable's payments or hold its payouts");
    if (!input.isUuid(req.params.id)) throw new BillingError(404, "stable_not_found", "That stable wasn't found.");
    const payments = yesNo(req.body?.payments, "payments");
    const payouts = yesNo(req.body?.payouts, "payouts");
    const note = input.text(req.body?.note, 200, { label: "Reason" });
    if ((payments || payouts) && !note) throw new BillingError(400, "invalid_input", "Write a short reason. The stable's owner and managers see it.");
    const hold = await rpc<{ stableId: string; note: string; paymentsChanged: boolean; payoutsChanged: boolean }>(supabase, "billing_stable_hold", {
      p_stable: req.params.id,
      p_payments: payments,
      p_payouts: payouts,
      p_note: note,
      p_actor: me(req).id,
    });
    if (hold.paymentsChanged || hold.payoutsChanged) {
      const staff = await stableStaff(hold.stableId);
      const why = hold.note ? ` Reason: ${hold.note}${/[.!?]$/.test(hold.note) ? "" : "."}` : "";
      const tell = (title: string, body: string, page: string) => billingAlert(staff, title, body, `/workspace/billing/${page}?stable=${hold.stableId}`, null);
      if (hold.paymentsChanged)
        if (payments) tell("Payments are paused", `Stayblz paused card and bank payments to your stable.${why} You can still record cash and cheques. Questions? Contact Stayblz support.`, "settings");
        else tell("Payments are back on", "Your clients can pay by card and bank again.", "settings");
      if (hold.payoutsChanged)
        if (payouts) tell("Payouts are on hold", `Stayblz is holding your stable's payouts. The money stays on your balance.${why} Questions? Contact Stayblz support.`, "payouts");
        else tell("Payouts are back on", "You can pay out your available balance again.", "payouts");
    }
    res.json({ hold });
  }),
);

/* ---------- Who can't buy from Stayblz (a disputed payment), and letting them buy again (any admin) ---------- */

router.get(
  "/blocked-buyers",
  handle(async (_req, res) => {
    res.json({ people: await rpc(supabase, "billing_buying_blocks", {}) });
  }),
);

router.post(
  "/blocked-buyers/:id/allow",
  handle(async (req, res) => {
    if (!input.isUuid(req.params.id)) throw new BillingError(404, "not_found", "That person wasn't found.");
    const r = await rpc<{ cleared: number }>(supabase, "billing_buying_clear", { p_account: req.params.id, p_actor: me(req).id });
    if (r.cleared > 0)
      billingAlert([req.params.id], "You can buy from Stayblz again", "Stayblz support has cleared your account. If your plan is set to end, you can keep it in Billing.", "/billing", null);
    // Already allowed (two admins at once): the same good result.
    res.json({ ok: true, cleared: r.cleared });
  }),
);

/* ---------- Payments ---------- */

router.get(
  "/payments",
  handle(async (req, res) => {
    const status = typeof req.query.status === "string" && ["pending", "processing", "succeeded", "failed"].includes(req.query.status) ? req.query.status : null;
    const before = typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before)) ? req.query.before : null;
    res.json({ payments: await rpc(supabase, "billing_admin_payments", { p_status: status, p_limit: 100, p_before: before }) });
  }),
);

// Stayblz's own sales only (subscriptions, purchases). The SQL refuses stable payments here.
router.post(
  "/payments/:id/refund",
  handle(async (req, res) => {
    if (!input.isUuid(req.params.id)) throw new BillingError(404, "payment_not_found", "That payment wasn't found.");
    const b = req.body ?? {};
    const amount = b.amountCents === undefined || b.amountCents === null ? null : input.cents(b.amountCents, { min: 1 });
    res.json(
      await refundPayment({
        paymentId: req.params.id,
        stableId: null,
        amountCents: amount,
        reason: typeof b.reason === "string" ? b.reason : "requested_by_customer",
        note: input.text(b.note, 300, { label: "Note" }),
        key: input.key(b.key),
        actorId: me(req).id,
      }),
    );
  }),
);

/* ---------- Subscriptions ---------- */

router.get(
  "/subscriptions",
  handle(async (req, res) => {
    const status = typeof req.query.status === "string" && ["incomplete", "trialing", "active", "past_due", "canceled"].includes(req.query.status) ? req.query.status : null;
    res.json({ subscriptions: await rpc(supabase, "billing_admin_subscriptions", { p_status: status, p_limit: 200 }) });
  }),
);

router.post(
  "/subscriptions/:id/cancel",
  handle(async (req, res) => {
    if (!input.isUuid(req.params.id)) throw new BillingError(404, "subscription_not_found", "That plan wasn't found.");
    const now = input.bool(req.body?.now, false);
    res.json(await rpc(supabase, "billing_sub_cancel", { p_sub: req.params.id, p_account: null, p_now: now, p_actor: me(req).id, p_reason: "admin" }));
  }),
);

// Test mode: jump to the end of the period, then run billing, to try renewals and failed-payment retries.
router.post(
  "/subscriptions/:id/advance",
  handle(async (req, res) => {
    if (!input.isUuid(req.params.id)) throw new BillingError(404, "subscription_not_found", "That plan wasn't found.");
    await rpc(supabase, "billing_test_advance", { p_sub: req.params.id, p_actor: me(req).id });
    const report = await runBillingSweep();
    res.json({ report, subscription: await rpc(supabase, "billing_sub_one", { p_sub: req.params.id }) });
  }),
);

/* ---------- Plans and products ---------- */

const catalogOut = (c: Record<string, unknown>) => ({
  id: c.id,
  kind: c.kind,
  family: c.family,
  name: c.name,
  description: c.description,
  amount: c.amount_cents,
  interval: c.interval,
  trialDays: c.trial_days,
  features: c.features,
  effect: c.effect,
  effectDays: c.effect_days,
  status: c.status,
  sort: c.sort,
  updatedAt: c.updated_at,
});

router.get(
  "/catalog",
  handle(async (_req, res) => {
    const { data, error } = await supabase.from("billing_catalog").select("*").order("sort");
    if (error) throw error;
    res.json({ catalog: (data ?? []).map(catalogOut) });
  }),
);

function catalogInput(b: Record<string, unknown>, existing: Record<string, unknown> | null) {
  const kind = existing ? (existing.kind as string) : b.kind === "product" ? "product" : b.kind === "plan" ? "plan" : null;
  if (!kind) throw new BillingError(400, "invalid_input", "Choose a plan or a product.");
  const status = ["draft", "active", "retired"].includes(b.status as string) ? (b.status as string) : ((existing?.status as string) ?? "draft");
  const row: Record<string, unknown> = {
    name: input.text(b.name, 80, { required: true, label: "Name" }),
    description: input.text(b.description, 600, { label: "Description" }),
    amount_cents: input.cents(b.amount, { min: 50, max: 10_000_000, label: "Price" }),
    status,
    sort: Number.isInteger(b.sort) ? Math.max(0, Math.min(10000, b.sort as number)) : ((existing?.sort as number) ?? 100),
    updated_at: new Date().toISOString(),
  };
  if (kind === "plan") {
    const interval = existing ? existing.interval : b.interval === "year" ? "year" : b.interval === "month" ? "month" : null;
    if (!interval) throw new BillingError(400, "invalid_input", "Choose monthly or yearly.");
    const trial = b.trialDays ?? 0;
    if (!Number.isInteger(trial) || (trial as number) < 0 || (trial as number) > 90) throw new BillingError(400, "invalid_input", "A free trial is 0 to 90 days.");
    row.trial_days = trial;
    if (!existing) row.interval = interval;
  }
  if (!existing) {
    const idValue = String(b.id ?? "");
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(idValue)) throw new BillingError(400, "invalid_input", "The id is 2 to 40 lowercase letters, numbers or _.");
    const family = String(b.family ?? "");
    if (!/^[a-z][a-z0-9_]{1,29}$/.test(family)) throw new BillingError(400, "invalid_input", "The family is lowercase letters, numbers or _.");
    const features = Array.isArray(b.features) ? (b.features as unknown[]).filter((f): f is string => typeof f === "string" && /^[a-z][a-z0-9_.]{2,39}$/.test(f)).slice(0, 10) : [];
    Object.assign(row, { id: idValue, kind, family, features });
    if (kind === "product") {
      if (b.effect !== "marketplace_feature" && b.effect !== "stallion_feature") throw new BillingError(400, "invalid_input", "Choose what the product does.");
      const days = b.effectDays;
      if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 365) throw new BillingError(400, "invalid_input", "Choose 1 to 365 days.");
      Object.assign(row, { effect: b.effect, effect_days: days });
    }
  }
  return row;
}

router.post(
  "/catalog",
  handle(async (req, res) => {
    superOnly(req, "change plans and prices");
    const row = catalogInput(req.body ?? {}, null);
    const { data: clash } = await supabase.from("billing_catalog").select("id").eq("id", row.id as string).maybeSingle();
    if (clash) throw new BillingError(409, "exists", "Something with this id already exists.");
    const { data, error } = await supabase.from("billing_catalog").insert(row).select("*").single();
    if (error) throw error;
    await audit(req, "catalog.created", { id: row.id, amount: row.amount_cents, status: row.status });
    res.status(201).json({ item: catalogOut(data) });
  }),
);

// Price changes apply to new subscribers; people already subscribed keep the price they signed up at.
router.patch(
  "/catalog/:id",
  handle(async (req, res) => {
    superOnly(req, "change plans and prices");
    const { data: existing } = await supabase.from("billing_catalog").select("*").eq("id", req.params.id).maybeSingle();
    if (!existing) throw new BillingError(404, "not_found", "That plan or product wasn't found.");
    const row = catalogInput(req.body ?? {}, existing);
    const { data, error } = await supabase.from("billing_catalog").update(row).eq("id", req.params.id).select("*").single();
    if (error) throw error;
    await audit(req, "catalog.updated", { id: req.params.id, amount: row.amount_cents, status: row.status, before: { amount: existing.amount_cents, status: existing.status } });
    res.json({ item: catalogOut(data) });
  }),
);

/* ---------- Coupons ---------- */

const couponOut = (c: Record<string, unknown>) => ({
  code: c.code,
  percentOff: c.percent_off,
  amountOff: c.amount_off_cents,
  duration: c.duration,
  durationMonths: c.duration_months,
  appliesTo: c.applies_to,
  maxRedemptions: c.max_redemptions,
  redeemed: c.redeemed,
  expiresAt: c.expires_at,
  active: c.active,
  note: c.note,
  createdAt: c.created_at,
});

router.get(
  "/coupons",
  handle(async (_req, res) => {
    const { data, error } = await supabase.from("billing_coupons").select("*").order("created_at", { ascending: false }).limit(200);
    if (error) throw error;
    res.json({ coupons: (data ?? []).map(couponOut) });
  }),
);

router.post(
  "/coupons",
  handle(async (req, res) => {
    superOnly(req, "change discount codes");
    const b = req.body ?? {};
    const code = input.text(b.code, 24, { required: true, label: "Code" }).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{2,23}$/.test(code)) throw new BillingError(400, "invalid_input", "Codes are 3 to 24 letters, numbers, - or _.");
    const percent = b.percentOff === undefined || b.percentOff === null || b.percentOff === "" ? null : b.percentOff;
    const amountOff = b.amountOffCents === undefined || b.amountOffCents === null || b.amountOffCents === "" ? null : b.amountOffCents;
    if ((percent === null) === (amountOff === null)) throw new BillingError(400, "invalid_input", "Give a percentage off or an amount off (one of them).");
    if (percent !== null && (!Number.isInteger(percent) || percent < 1 || percent > 100)) throw new BillingError(400, "invalid_input", "Percentage off is 1 to 100.");
    if (amountOff !== null) input.cents(amountOff, { min: 1, max: 1_000_000, label: "Amount off" });
    const duration = ["once", "repeating", "forever"].includes(b.duration) ? b.duration : "once";
    const months = duration === "repeating" ? b.durationMonths : null;
    if (duration === "repeating" && (!Number.isInteger(months) || months < 1 || months > 36)) throw new BillingError(400, "invalid_input", "Choose 1 to 36 months.");
    const max = b.maxRedemptions === undefined || b.maxRedemptions === null || b.maxRedemptions === "" ? null : b.maxRedemptions;
    if (max !== null && (!Number.isInteger(max) || max < 1)) throw new BillingError(400, "invalid_input", "Uses must be a whole number.");
    const expires = b.expiresOn ? input.date(b.expiresOn, { label: "Expiry" }) : null;
    const appliesTo = Array.isArray(b.appliesTo) ? (b.appliesTo as unknown[]).filter((x): x is string => typeof x === "string" && /^[a-z][a-z0-9_]{1,39}$/.test(x)).slice(0, 20) : [];
    const { data: clash } = await supabase.from("billing_coupons").select("code").eq("code", code).maybeSingle();
    if (clash) throw new BillingError(409, "exists", "That code already exists.");
    const { data, error } = await supabase
      .from("billing_coupons")
      .insert({
        code,
        percent_off: percent,
        amount_off_cents: amountOff,
        duration,
        duration_months: months,
        applies_to: appliesTo,
        max_redemptions: max,
        expires_at: expires ? `${expires}T23:59:59Z` : null,
        note: input.text(b.note, 200, { label: "Note" }),
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (error) throw error;
    await audit(req, "coupon.created", { code, percent, amountOff, duration });
    res.status(201).json({ coupon: couponOut(data) });
  }),
);

router.post(
  "/coupons/:code/active",
  handle(async (req, res) => {
    superOnly(req, "change discount codes");
    const active = input.bool(req.body?.active, false);
    const { data, error } = await supabase.from("billing_coupons").update({ active }).eq("code", String(req.params.code).toUpperCase()).select("*").maybeSingle();
    if (error) throw error;
    if (!data) throw new BillingError(404, "not_found", "That code wasn't found.");
    await audit(req, active ? "coupon.activated" : "coupon.deactivated", { code: data.code });
    res.json({ coupon: couponOut(data) });
  }),
);

/* ---------- Free access (grants) ---------- */

router.get(
  "/grants",
  handle(async (_req, res) => {
    const { data, error } = await supabase.from("billing_grants").select("*").order("created_at", { ascending: false }).limit(300);
    if (error) throw error;
    const ids = [...new Set((data ?? []).map((g) => g.account_id as string))];
    const { data: accounts } = ids.length ? await supabase.from("accounts").select("id,email,first_name,last_name").in("id", ids) : { data: [] };
    const byId = new Map((accounts ?? []).map((a) => [a.id as string, a]));
    res.json({
      grants: (data ?? []).map((g) => {
        const a = byId.get(g.account_id as string);
        return {
          id: g.id,
          account: a ? { id: a.id, email: a.email, name: `${a.first_name} ${a.last_name}`.trim() } : { id: g.account_id, email: "", name: "" },
          feature: g.feature,
          reason: g.reason,
          endsAt: g.ends_at,
          revokedAt: g.revoked_at,
          createdAt: g.created_at,
        };
      }),
    });
  }),
);

router.post(
  "/grants",
  handle(async (req, res) => {
    superOnly(req, "give free access");
    const b = req.body ?? {};
    const email = input.email(b.email, { required: true });
    const feature = typeof b.feature === "string" && /^[a-z][a-z0-9_.]{2,39}$/.test(b.feature) ? b.feature : null;
    if (!feature) throw new BillingError(400, "invalid_input", "Choose what to give access to.");
    const { data: account } = await supabase.from("accounts").select("id,status").eq("email", email).maybeSingle();
    if (!account) throw new BillingError(404, "not_found", "No Stayblz account uses that email.");
    const ends = b.endsOn ? input.date(b.endsOn, { label: "End date" }) : null;
    const { data, error } = await supabase
      .from("billing_grants")
      .insert({ account_id: account.id, feature, reason: input.text(b.reason, 200, { label: "Reason" }), ends_at: ends ? `${ends}T23:59:59Z` : null, granted_by: me(req).id })
      .select("id")
      .single();
    if (error) throw error;
    await audit(req, "grant.created", { feature, endsOn: ends }, account.id);
    res.status(201).json({ id: data.id });
  }),
);

router.post(
  "/grants/:id/revoke",
  handle(async (req, res) => {
    superOnly(req, "end free access");
    if (!input.isUuid(req.params.id)) throw new BillingError(404, "not_found", "Not found.");
    const { data, error } = await supabase.from("billing_grants").update({ revoked_at: new Date().toISOString() }).eq("id", req.params.id).is("revoked_at", null).select("id,account_id,feature").maybeSingle();
    if (error) throw error;
    if (!data) throw new BillingError(404, "not_found", "That grant wasn't found or was already ended.");
    await audit(req, "grant.revoked", { feature: data.feature }, data.account_id);
    res.json({ ok: true });
  }),
);

router.get(
  "/events",
  handle(async (_req, res) => {
    const { data, error } = await supabase.from("billing_events").select("*").order("created_at", { ascending: false }).limit(100);
    if (error) throw error;
    res.json({
      events: (data ?? []).map((e) => ({ id: e.id, event: e.event, actorId: e.actor_id, accountId: e.account_id, stableId: e.stable_id, invoiceId: e.invoice_id, detail: e.detail, createdAt: e.created_at })),
    });
  }),
);

export default router;
