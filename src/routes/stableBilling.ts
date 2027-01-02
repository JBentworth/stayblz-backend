import { Router, type NextFunction, type Request, type Response } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import type { StableRequest } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { BillingError, rpc, sendBillingError } from "../lib/billing/errors";
import { paymentProvider } from "../lib/billing/provider";
import { billingErrorFromStripeSetup, logStripeSetupFailure } from "../lib/billing/stripeSetupError";
import { payInvoice, payout, refundPayment, withFeeFields, type InvoiceJson } from "../lib/billing/engine";
import { addPaymentPayoutFields, mergeOverviewBalance, paid30NetCents, paymentDetail, payoutDetail, presentPayoutsPage, presentStableBalance } from "../lib/billing/payoutBalance";
import { MERCHANT_TERMS_VERSION, recordUserBillingConsent, revokeUserBillingConsent } from "../lib/billing/consents";
import { feeRequestMeta, inspectQuoteMethod, quoteInvoiceFee, requireFeeAcceptance, storeFeeAcceptance } from "../lib/billing/feeAcceptance";
import { consentRequestMeta } from "../lib/paidFeatures";
import { siteOrigin } from "../lib/site";
import { billingPushSaved } from "../lib/billing/alerts";
import * as input from "../lib/billing/input";
import {
  issuePayToken,
  payPreviewMessageColumnReady,
  preferShortPayToken,
  readPayPreviewMessage,
  sanitizePayPreviewMessage,
} from "../lib/billing/payToken";
import collectionsRoutes from "./collections";
import barnAssistantRoutes from "./barnAssistant";
import quickbooksImportRoutes from "./quickbooksImport";
import barnDayRateRoutes from "./barnDayRates";
import barnPassThroughRoutes from "./barnPassThrough";
import barnLateFeeRoutes from "./barnLateFees";
import barnStatementRoutes from "./barnStatements";
import barnClaimHandoffRoutes from "./barnClaimHandoff";
import barnPurseLedgerRoutes from "./barnPurseLedger";
import barnRaceRecapRoutes from "./barnRaceRecap";
import barnCareApprovalRoutes from "./barnCareApproval";
import barnBillCheckRoutes from "./barnBillCheck";
import barnSplitRuleRoutes from "./barnSplitRules";
import barnHorsePnlRoutes from "./barnHorsePnl";
import smsBillingRoutes from "./smsBilling";
import { createClientInvite, decorateClients, type InviteChannel } from "../lib/clientInvites";
import { sanitizeStatementName, statementNameProblem } from "../lib/billing/statementName";
import { merchantRefreshAnswer, merchantStatusFresh, refreshMerchantFromProcessor, refreshMerchantIfStale } from "../lib/billing/merchantRefresh";
import { forgetUserKey, rememberUser } from "../lib/userCache";
import { withDatabaseDeadline } from "../lib/dbGate";
import { deliverInvoiceEmail } from "../lib/invoiceEmail";
import { emailActionsFor, sendInvoiceMailAction } from "../lib/invoiceMailActions";
import { textInvoice, SmsError } from "../lib/smsDelivery";
import { expectedUpdatedAt, invoiceEditReady, invoiceEditState, requireInvoiceEditConfirm, schemaPendingEdit } from "../lib/billing/invoiceEdit";
import { isGeneratedBoardCharge } from "../lib/reproFoalingBilling";
import { schemaMissing } from "../lib/schemaGap";
import { agingReport } from "../lib/barnAging";
import {
  INVOICE_HEAD,
  PAYMENT_HEAD,
  agingXlsx,
  barnName,
  csvBody,
  denverToday,
  exportFileName,
  invoiceCsvRows,
  invoicesXlsx,
  loadInvoiceExport,
  loadPaymentExport,
  paymentCsvRows,
  paymentsXlsx,
} from "../lib/barnBillingExport";

/**
 * Stable billing ("Barn office"), mounted at /api/workspace/billing behind requireAuth + requireStable.
 * Owners and managers run it; other members can't see the stable's money. Setting up payments and paying out
 * are for the owner only. Stayblz takes its fee from each card/bank payment (Billing settings); cash and cheques
 * the stable records itself carry no fee.
 *
 * Taking card/bank payments needs the stable's account at the payment processor (billing_merchants.account_ref):
 * the test processor makes one at once; a real one (e.g. Stripe Connect) needs the owner to finish the processor's
 * own onboarding (POST /setup/onboarding → a link), and its webhook (or POST /setup/refresh) switches payments on.
 */
const router = Router();

const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;
const perUser = (req: Request) => (req as Partial<StableRequest>).user?.id ?? null;
const takeLimit = authLimit("billing-stable-take", 30, 10 * 60_000, perUser);
const sendLimit = authLimit("billing-stable-send", 60, 10 * 60_000, perUser);

router.use((req, res, next) => {
  if (!["owner", "manager"].includes(st(req).role)) {
    res.status(403).json({ error: "Only this stable's owner and managers can see its billing.", code: "billing_staff_only" });
    return;
  }
  if (req.method !== "GET" && me(req).passwordSetupRequired) {
    res.status(403).json({ error: "Complete password setup before changing billing." });
    return;
  }
  next();
});
router.use("/collections", collectionsRoutes);
router.use("/assistant", barnAssistantRoutes);
router.use("/quickbooks", quickbooksImportRoutes);
router.use("/day-rates", barnDayRateRoutes);
router.use("/pass-through", barnPassThroughRoutes);
router.use("/late-fees", barnLateFeeRoutes);
router.use("/statements", barnStatementRoutes);
router.use("/claim-handoffs", barnClaimHandoffRoutes);
router.use("/purses", barnPurseLedgerRoutes);
router.use("/race-recaps", barnRaceRecapRoutes);
router.use("/care-approvals", barnCareApprovalRoutes);
router.use("/bill-check", barnBillCheckRoutes);
router.use("/split-rules", barnSplitRuleRoutes);
router.use("/horse-pnl", barnHorsePnlRoutes);
router.use(smsBillingRoutes);
const ownerOnly = (req: Request, res: Response, next: NextFunction) => {
  if (st(req).role !== "owner") {
    res.status(403).json({ error: "Only the stable's owner can do this.", code: "owner_only" });
    return;
  }
  next();
};

const handle =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  asyncRoute(async (req, res) => {
    try {
      await fn(req, res);
    } catch (error) {
      sendBillingError(res, error);
    }
  });
const id = (req: Request) => {
  if (!input.isUuid(req.params.id)) throw new BillingError(404, "not_found", "Not found.");
  return req.params.id;
};
/** Integer cents for quantity x unit price, rounded half away from zero (same as the SQL). */
const lineCents = (quantity: number, unit: number) => {
  const n = Math.round(quantity * 100) * unit;
  return Math.sign(n) * Math.floor((Math.abs(n) + 50) / 100);
};

/* ---------- Overview and setup ---------- */

router.get(
  "/overview",
  handle(async (req, res) => {
    const stableId = st(req).id;
    const from = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const body = await rememberBarn(stableId, "overview", async () => {
      const [data, name, presented, paidRows] = await Promise.all([
        rpc<Record<string, unknown>>(supabase, "billing_stable_overview", { p_stable: stableId }),
        stableName(stableId),
        presentStableBalance(stableId).catch(() => null),
        rpc<Array<Record<string, unknown>>>(supabase, "billing_stable_payments", {
          p_stable: stableId,
          p_limit: 5000,
          p_from: from,
          p_to: null,
        }).catch(() => null),
      ]);
      const original = (data.balance ?? {}) as Record<string, unknown>;
      const balance = presented ? mergeOverviewBalance(original as never, presented) as unknown as Record<string, unknown> : original;
      const invoices = data.invoices && typeof data.invoices === "object" ? { ...(data.invoices as Record<string, unknown>) } : null;
      if (invoices) {
        if (Array.isArray(paidRows)) invoices.paid30 = paid30NetCents(paidRows as never, from);
        else {
          const recent = Array.isArray(data.recentPayments) ? (data.recentPayments as never[]) : [];
          invoices.paid30 = paid30NetCents(recent, from);
        }
      }
      return { ...data, invoices: invoices ?? data.invoices, balance, role: st(req).role, stableName: name };
    });
    res.json(body);
  }),
);

async function stableName(stableId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  return (data?.name as string) ?? "";
}

const barnReads = new Map<string, { at: number; value: unknown }>();
const barnInflight = new Map<string, Promise<unknown>>();
const BARN_READ_MS = 8_000;

async function rememberBarn<T>(stableId: string, key: string, load: () => Promise<T>): Promise<T> {
  if (process.env.NODE_ENV === "test" && process.env.BARN_CACHE !== "on") return load();
  const slotKey = `${stableId}|${key}`;
  const hit = barnReads.get(slotKey);
  if (hit && Date.now() - hit.at < BARN_READ_MS) return hit.value as T;
  const running = barnInflight.get(slotKey) as Promise<T> | undefined;
  if (running) return running;
  const work = load().then((value) => {
    barnReads.set(slotKey, { at: Date.now(), value });
    return value;
  }).finally(() => {
    if (barnInflight.get(slotKey) === work) barnInflight.delete(slotKey);
  });
  barnInflight.set(slotKey, work);
  return work;
}

router.get(
  "/setup",
  handle(async (req, res) => {
    const started = Date.now();
    const stableId = st(req).id;
    const body = await rememberUser(me(req).id, `billing-setup:${stableId}`, () =>
      withDatabaseDeadline(2_500, async () => {
        const [merchantRead, name] = await Promise.all([
          supabase.from("billing_merchants").select("*").eq("stable_id", stableId).maybeSingle(),
          stableName(stableId),
        ]);
        if (merchantRead.error) throw merchantRead.error;
        const data = merchantRead.data;
        refreshMerchantIfStale(data);
        // The processor's ids stay on the server.
        const merchant = data
          ? (({ payout_ref: _hidden, account_ref: _account, ...rest }) => ({
              ...rest,
              passCardFees: typeof rest.pass_card_fees === "boolean" ? rest.pass_card_fees : true,
            }))(data as Record<string, unknown>)
          : null;
        const p = paymentProvider();
        return {
          merchant,
          payPreviewMessage: await readPayPreviewMessage(stableId),
          suggested: { legalName: name, statementName: sanitizeStatementName(name).slice(0, 22), invoicePrefix: input.prefixFrom(name) },
          processor: p.publicConfig(),
          // Set up with another processor or mode (e.g. before billing went live): it must be set up again.
          needsNewSetup: !!data && (data.provider !== p.name || data.test !== !p.live),
        };
      }),
    );
    res.set("Server-Timing", `billing-setup;dur=${Date.now() - started}`);
    res.json(body);
  }),
);

router.put(
  "/setup",
  ownerOnly,
  handle(async (req, res) => {
    const b = req.body ?? {};
    const provider = paymentProvider();
    const currentRead = await supabase.from("billing_merchants").select("stable_id,payout,payout_ref,account_ref,provider,test,pass_card_fees").eq("stable_id", st(req).id).maybeSingle();
    const current = currentRead.error
      ? (await supabase.from("billing_merchants").select("stable_id,payout,payout_ref,account_ref,provider,test").eq("stable_id", st(req).id).maybeSingle()).data
      : currentRead.data;
    if (!current && b.acceptTerms !== true)
      throw new BillingError(400, "terms_required", "Agree to the Stayblz payments terms to start taking payments.");
    const businessType = b.businessType === "company" ? "company" : b.businessType === "individual" ? "individual" : null;
    if (!businessType) throw new BillingError(400, "invalid_input", "Choose individual or company.");
    const prefix = input.text(b.invoicePrefix, 8, { required: true, label: "Invoice prefix" }).toUpperCase();
    if (!/^[A-Z0-9]{2,8}$/.test(prefix)) throw new BillingError(400, "invalid_input", "The invoice prefix is 2 to 8 letters or numbers.");
    const termsDays = b.termsDays ?? 15;
    if (typeof termsDays !== "number" || !Number.isInteger(termsDays) || termsDays < 0 || termsDays > 120)
      throw new BillingError(400, "invalid_input", "Payment terms are 0 to 120 days.");
    let payout = (current?.payout as Record<string, unknown>) ?? {};
    let payoutRef = (current?.payout_ref as string | null) ?? null;
    // Real processors collect the payout bank in their own onboarding; the test processor takes a test bank here.
    if (provider.payoutBankInStayblz && b.payoutToken !== undefined && b.payoutToken !== null && b.payoutToken !== "") {
      const bank = typeof b.payoutToken === "string" && b.payoutToken.length <= 200 ? await provider.describe({ token: b.payoutToken, type: "bank" }).catch(() => null) : null;
      if (!bank) throw new BillingError(400, "invalid_method", "Use the Stayblz test bank for payouts while billing is in test mode.");
      payout = { bankName: bank.bankName, last4: bank.last4, holder: input.text(b.payoutHolder, 120, { label: "Account holder" }) };
      payoutRef = b.payoutToken;
    }
    const acceptCard = input.bool(b.acceptCard, true);
    const acceptBank = input.bool(b.acceptBank, true);
    if (!acceptCard && !acceptBank) throw new BillingError(400, "invalid_input", "Accept cards, bank transfers, or both.");
    const now = new Date().toISOString();
    const meta = consentRequestMeta(req);
    const previousPass = typeof (current as unknown as { pass_card_fees?: boolean } | null)?.pass_card_fees === "boolean" ? (current as unknown as { pass_card_fees: boolean }).pass_card_fees : true;
    const passCardFees = typeof b.passCardFees === "boolean" ? b.passCardFees : previousPass;
    const payPreviewMessage = b.payPreviewMessage === undefined ? undefined : sanitizePayPreviewMessage(b.payPreviewMessage);
    if (payPreviewMessage !== undefined && !(await payPreviewMessageColumnReady()))
      throw new BillingError(503, "schema_pending", "Invoice preview messages are not available until the preview message migration is applied.");
    const row = {
      stable_id: st(req).id,
      legal_name: input.text(b.legalName, 120, { required: true, label: "Business name" }),
      business_type: businessType,
      email: input.email(b.email),
      phone: input.text(b.phone, 40, { label: "Phone" }),
      statement_name: sanitizeStatementName(input.text(b.statementName, 40, { required: true, label: "Statement name" })),
      invoice_prefix: prefix,
      terms_days: termsDays,
      default_memo: input.text(b.defaultMemo, 1000, { label: "Invoice note" }),
      accept_card: acceptCard,
      accept_bank: acceptBank,
      pass_card_fees: passCardFees,
      payout,
      payout_ref: payoutRef,
      updated_at: now,
      ...(payPreviewMessage !== undefined ? { pay_preview_message: payPreviewMessage } : {}),
    };
    if (row.legal_name.length < 2) throw new BillingError(400, "invalid_input", "Enter the business name.");
    const statementProblem = statementNameProblem(row.statement_name);
    if (statementProblem) throw new BillingError(400, "invalid_input", statementProblem);
    // Stripe recipient accounts require a contact email. The form still labels it optional for invoices.
    if (!provider.payoutBankInStayblz && !row.email)
      throw new BillingError(400, "billing_email_required", "Enter an email address. Stripe needs it to set up this stable's payments account.");
    // Save the business details first. A Stripe refusal must not throw the email and statement name away.
    const sameProcessor = !!current && current.provider === provider.name && current.test === !provider.live;
    const pending = {
      ...row,
      ...(!sameProcessor || !current?.account_ref
        ? { status: "pending", charges_enabled: false, payouts_enabled: false, provider: provider.name, test: !provider.live }
        : {}),
    };
    const saved = current
      ? await supabase.from("billing_merchants").update(pending).eq("stable_id", st(req).id)
      : await supabase.from("billing_merchants").insert({
          ...pending,
          terms_accepted_at: now,
          terms_accepted_by: me(req).id,
          terms_version: MERCHANT_TERMS_VERSION,
          terms_accepted_ip: meta.ip && meta.ip !== "unknown" ? meta.ip.slice(0, 80) : null,
          terms_accepted_user_agent: meta.userAgent,
        });
    if (saved.error) {
      if (/pass_card_fees|pay_preview_message|terms_version|schema cache|does not exist/i.test(String(saved.error.message ?? ""))) {
        const { pass_card_fees: _pass, pay_preview_message: _preview, ...withoutNew } = pending as Record<string, unknown>;
        const retry = current
          ? await supabase.from("billing_merchants").update(withoutNew).eq("stable_id", st(req).id)
          : await supabase.from("billing_merchants").insert({ ...withoutNew, terms_accepted_at: now, terms_accepted_by: me(req).id });
        if (retry.error) throw retry.error;
      } else throw saved.error;
    }
    if (!current || b.acceptTerms === true) {
      if (current) {
        await supabase
          .from("billing_merchants")
          .update({
            terms_accepted_at: now,
            terms_accepted_by: me(req).id,
            terms_version: MERCHANT_TERMS_VERSION,
            terms_accepted_ip: meta.ip && meta.ip !== "unknown" ? meta.ip.slice(0, 80) : null,
            terms_accepted_user_agent: meta.userAgent,
          })
          .eq("stable_id", st(req).id);
      }
      await recordUserBillingConsent({
        userId: me(req).id,
        stableId: st(req).id,
        consentKind: "merchant_terms",
        termsVersion: MERCHANT_TERMS_VERSION,
        disclosureSummary: "Stayblz payments terms accepted for this barn.",
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
    }
    if (previousPass !== passCardFees) {
      await rpc(supabase, "billing_event", {
        p_actor: me(req).id,
        p_account: null,
        p_stable: st(req).id,
        p_invoice: null,
        p_payment: null,
        p_event: "merchant.pass_card_fees",
        p_detail: { passCardFees, previous: previousPass, actor: me(req).id, ip: meta.ip },
      }).catch(() => undefined);
      if (passCardFees) {
        await recordUserBillingConsent({
          userId: me(req).id,
          stableId: st(req).id,
          consentKind: "pass_card_fees",
          termsVersion: MERCHANT_TERMS_VERSION,
          disclosureSummary: "Pass credit-card processing fees to clients.",
          ip: meta.ip,
          userAgent: meta.userAgent,
        });
      } else {
        await revokeUserBillingConsent({
          userId: me(req).id,
          consentKind: "pass_card_fees",
          stableId: st(req).id,
          revokedBy: me(req).id,
        });
      }
    }
    // The stable's account at the processor: made once per processor and mode (again after billing goes live).
    let account: { account_ref: string; charges_enabled: boolean; payouts_enabled: boolean; requirements: string[]; status: string; provider: string; test: boolean } | null = null;
    if (!sameProcessor || !current?.account_ref) {
      let made;
      try {
        made = await provider.createMerchant({ stableId: st(req).id, legalName: row.legal_name, businessType, email: row.email, statementName: row.statement_name });
      } catch (error) {
        logStripeSetupFailure("createMerchant", error);
        throw billingErrorFromStripeSetup(error);
      }
      account = {
        account_ref: made.ref,
        charges_enabled: made.state.chargesEnabled,
        payouts_enabled: made.state.payoutsEnabled,
        requirements: made.state.requirements.slice(0, 20),
        status: made.state.chargesEnabled ? "active" : "pending",
        provider: provider.name,
        test: !provider.live,
      };
      // A real processor keeps the payout bank in its own account (collected during its onboarding).
      if (!provider.payoutBankInStayblz) {
        row.payout = made.state.payout ?? {};
        row.payout_ref = null;
      }
      const updated = await supabase.from("billing_merchants").update({ ...row, ...account }).eq("stable_id", st(req).id);
      if (updated.error) throw updated.error;
    }
    await rpc(supabase, "billing_event", {
      p_actor: me(req).id,
      p_account: null,
      p_stable: st(req).id,
      p_invoice: null,
      p_payment: null,
      p_event: current ? "merchant.updated" : "merchant.created",
      p_detail: {},
    });
    forgetUserKey(me(req).id, `billing-setup:${st(req).id}`);
    res.json({ ok: true });
  }),
);

// Owner or manager. Payment setup stays owner-only on PUT /setup.
router.patch(
  "/setup",
  handle(async (req, res) => {
    if (!("payPreviewMessage" in (req.body ?? {})))
      throw new BillingError(400, "invalid_input", "Send payPreviewMessage.");
    const payPreviewMessage = sanitizePayPreviewMessage(req.body.payPreviewMessage);
    if (!(await payPreviewMessageColumnReady()))
      throw new BillingError(503, "schema_pending", "Invoice preview messages are not available until the preview message migration is applied.");
    const current = await supabase.from("billing_merchants").select("stable_id").eq("stable_id", st(req).id).maybeSingle();
    if (current.error) throw current.error;
    if (!current.data) throw new BillingError(409, "payments_not_set_up", "Save the payment settings first.");
    const saved = await supabase
      .from("billing_merchants")
      .update({ pay_preview_message: payPreviewMessage, updated_at: new Date().toISOString() })
      .eq("stable_id", st(req).id);
    if (saved.error) throw saved.error;
    forgetUserKey(me(req).id, `billing-setup:${st(req).id}`);
    res.json({ ok: true, payPreviewMessage });
  }),
);

/** The stable's account with the processor in use, made from its saved business details if it has none yet
 *  (e.g. right after billing went live, when every stable sets up again). */
async function merchantAccount(stableId: string, { create }: { create: boolean }) {
  const provider = paymentProvider();
  const { data: m } = await supabase.from("billing_merchants").select("account_ref,provider,test,legal_name,business_type,email,statement_name").eq("stable_id", stableId).maybeSingle();
  if (!m) throw new BillingError(409, "payments_not_set_up", "Save the payment settings first.");
  if (m.account_ref && m.provider === provider.name && m.test === !provider.live) return m.account_ref as string;
  // Only the owner's onboarding step opens an account at the processor.
  if (!create) throw new BillingError(409, "payments_not_set_up", "The stable's owner needs to finish setting up payments first.");
  if (!provider.payoutBankInStayblz && !m.email)
    throw new BillingError(400, "billing_email_required", "Enter an email address. Stripe needs it to set up this stable's payments account.");
  let made;
  try {
    made = await provider.createMerchant({ stableId, legalName: m.legal_name, businessType: m.business_type, email: m.email, statementName: m.statement_name });
  } catch (error) {
    logStripeSetupFailure("createMerchant", error);
    throw billingErrorFromStripeSetup(error);
  }
  const { error } = await supabase
    .from("billing_merchants")
    .update({
      account_ref: made.ref,
      provider: provider.name,
      test: !provider.live,
      charges_enabled: made.state.chargesEnabled,
      payouts_enabled: made.state.payoutsEnabled,
      requirements: made.state.requirements.slice(0, 20),
      status: made.state.chargesEnabled ? "active" : "pending",
      ...(provider.payoutBankInStayblz ? {} : { payout: made.state.payout ?? {}, payout_ref: null }),
      updated_at: new Date().toISOString(),
    })
    .eq("stable_id", stableId);
  if (error) throw error;
  return made.ref;
}

// The processor's own onboarding (identity, bank) for the owner. null url = nothing to do (test processor).
router.post(
  "/setup/onboarding",
  ownerOnly,
  handle(async (req, res) => {
    const provider = paymentProvider();
    const m = { account_ref: await merchantAccount(st(req).id, { create: true }) };
    const back = `${siteOrigin()}/workspace/billing/settings?stable=${st(req).id}`;
    let url: string | null;
    try {
      url = await provider.onboardingLink({ merchantRef: m.account_ref as string, returnUrl: `${back}&onboarding=done`, refreshUrl: `${back}&onboarding=again` });
    } catch (error) {
      logStripeSetupFailure("onboardingLink", error);
      throw billingErrorFromStripeSetup(error);
    }
    // Only ever send the owner to the processor's own https pages.
    if (url !== null && !/^https:\/\//.test(url)) throw new BillingError(503, "billing_unavailable", "The payment processor isn't answering. Try again in a minute.");
    res.json({ url });
  }),
);

// Ask the processor whether this stable can take payments now (after onboarding; the webhook normally tells us).
router.post(
  "/setup/refresh",
  takeLimit,
  handle(async (req, res) => {
    const started = Date.now();
    const stableId = st(req).id;
    const { data: row, error } = await supabase
      .from("billing_merchants")
      .select("stable_id,account_ref,provider,test,status,charges_enabled,payouts_enabled,status_checked_at")
      .eq("stable_id", stableId)
      .maybeSingle();
    if (error) throw error;
    const accountRef = await merchantAccount(stableId, { create: false });
    // A recent processor check is already on the merchant row. Serve that instead of another live Stripe round trip.
    if (row && merchantStatusFresh(row.status_checked_at) && row.account_ref === accountRef) {
      res.set("Server-Timing", `billing-setup-refresh;dur=${Date.now() - started}`);
      res.json(merchantRefreshAnswer(row));
      return;
    }
    try {
      const r = await refreshMerchantFromProcessor(accountRef);
      forgetUserKey(me(req).id, `billing-setup:${stableId}`);
      res.set("Server-Timing", `billing-setup-refresh;dur=${Date.now() - started}`);
      res.json(r);
    } catch (error) {
      // A bounded timeout must not hide a barn that already has a saved Connect state.
      const unavailable = error instanceof BillingError && error.code === "billing_unavailable";
      if (row?.status && unavailable) {
        logStripeSetupFailure("merchantStatus", error);
        res.set("Server-Timing", `billing-setup-refresh;dur=${Date.now() - started}`);
        res.json(merchantRefreshAnswer(row));
        return;
      }
      throw error;
    }
  }),
);

/* ---------- Clients ---------- */

const CLIENT_COLUMNS = "id,stable_id,name,email,phone,company,notes,archived,created_at,updated_at";
const clientOut = (c: Record<string, unknown>) => ({
  id: c.id,
  name: c.name,
  email: c.email,
  phone: c.phone,
  company: c.company,
  notes: c.notes,
  archived: c.archived,
  createdAt: c.created_at,
});
function clientInput(b: Record<string, unknown>) {
  return {
    name: input.text(b.name, 120, { required: true, label: "Name" }),
    email: input.email(b.email),
    phone: input.text(b.phone, 40, { label: "Phone" }),
    company: input.text(b.company, 120, { label: "Company" }),
    notes: input.text(b.notes, 1000, { label: "Notes" }),
  };
}
async function ownClient(stableId: string, clientId: string) {
  const { data } = await supabase.from("billing_clients").select(CLIENT_COLUMNS).eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  if (!data) throw new BillingError(404, "client_not_found", "That client wasn't found.");
  return data as Record<string, unknown>;
}

router.get(
  "/clients",
  handle(async (req, res) => {
    let q = supabase.from("billing_clients").select(CLIENT_COLUMNS).eq("stable_id", st(req).id);
    if (req.query.archived !== "1") q = q.eq("archived", false);
    // SB-079: the client rows and the open invoices they owe on do not depend on each other.
    const [{ data, error }, { data: open }] = await Promise.all([
      q.order("name").limit(1000),
      supabase.from("billing_invoices").select("client_id,total_cents,amount_paid_cents,due_on").eq("stable_id", st(req).id).eq("status", "open"),
    ]);
    if (error) throw error;
    const owed = new Map<string, { owed: number; overdue: number }>();
    const today = new Date().toISOString().slice(0, 10);
    for (const inv of open ?? []) {
      const o = owed.get(inv.client_id) ?? { owed: 0, overdue: 0 };
      o.owed += inv.total_cents - inv.amount_paid_cents;
      if (inv.due_on && inv.due_on < today) o.overdue += inv.total_cents - inv.amount_paid_cents;
      owed.set(inv.client_id, o);
    }
    const rows = (data ?? []).map((c) => ({ ...clientOut(c), ...(owed.get(c.id as string) ?? { owed: 0, overdue: 0 }) }));
    res.json({ clients: await decorateClients(st(req).id, rows) });
  }),
);

router.post(
  "/clients",
  handle(async (req, res) => {
    const row = clientInput(req.body ?? {});
    const { data, error } = await supabase.from("billing_clients").insert({ ...row, stable_id: st(req).id, created_by: me(req).id }).select(CLIENT_COLUMNS).single();
    if (error) throw error;
    const [client] = await decorateClients(st(req).id, [clientOut(data)]);
    res.status(201).json({ client });
  }),
);

router.get(
  "/clients/:id",
  handle(async (req, res) => {
    // The customer's page: who they are, their horses and shares, every invoice, totals, and charges waiting to be billed.
    const client = await ownClient(st(req).id, id(req));
    // SB-079: the horse names and the Stayblz member/invite decoration used to run one after the other
    // once the shares, invoices, and charges were back. Both now run beside those reads.
    const [{ data: shares }, invoices, { data: charges }, horses, [shown]] = await Promise.all([
      supabase.from("billing_horse_owners").select("horse_id,share_bps").eq("client_id", client.id as string).eq("stable_id", st(req).id),
      rpc<InvoiceJson[]>(supabase, "billing_stable_invoices", { p_stable: st(req).id, p_status: null, p_client: client.id, p_limit: 200, p_before: null }),
      supabase.from("billing_charges").select(CHARGE_COLUMNS).eq("stable_id", st(req).id).eq("client_id", client.id as string).eq("status", "unbilled"),
      horseNames(st(req).id),
      decorateClients(st(req).id, [clientOut(client)]),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const issued = invoices.filter((i) => i.status !== "draft" && i.status !== "void");
    const open = invoices.filter((i) => i.status === "open");
    res.json({
      client: shown,
      horses: (shares ?? []).map((s) => ({ horseId: s.horse_id, name: horses.get(s.horse_id) ?? "Horse", shareBps: s.share_bps })),
      invoices,
      charges: (charges ?? []).map(chargeOut),
      totals: {
        billed: issued.reduce((n, i) => n + i.total, 0),
        paid: issued.reduce((n, i) => n + i.paid - Number(i.refunded ?? 0), 0),
        owed: open.reduce((n, i) => n + i.due, 0),
        overdue: open.filter((i) => i.dueOn && i.dueOn < today).reduce((n, i) => n + i.due, 0),
        lastPaidAt: issued.map((i) => (i.paidAt as string | null) ?? "").sort().pop() || null,
      },
    });
  }),
);

router.patch(
  "/clients/:id",
  handle(async (req, res) => {
    await ownClient(st(req).id, id(req));
    const row = clientInput(req.body ?? {});
    const { data, error } = await supabase.from("billing_clients").update({ ...row, updated_at: new Date().toISOString() }).eq("id", id(req)).eq("stable_id", st(req).id).select(CLIENT_COLUMNS).single();
    if (error) throw error;
    const [client] = await decorateClients(st(req).id, [clientOut(data)]);
    res.json({ client });
  }),
);

router.post(
  "/clients/:id/archive",
  handle(async (req, res) => {
    await ownClient(st(req).id, id(req));
    const archived = input.bool(req.body?.archived, true);
    const { error } = await supabase.from("billing_clients").update({ archived, updated_at: new Date().toISOString() }).eq("id", id(req)).eq("stable_id", st(req).id);
    if (error) throw error;
    res.json({ ok: true });
  }),
);

function inviteChannel(body: Record<string, unknown>): InviteChannel {
  const value = body.channel;
  if (value === undefined || value === null || value === "") return "link";
  if (value === "link" || value === "email" || value === "sms") return value;
  throw new BillingError(400, "invalid_invite_channel", "Choose a link, an email, or a text.");
}

// The only place a barn client is invited. Saving a client never sends this.
router.post(
  "/clients/:id/invite",
  sendLimit,
  handle(async (req, res) => {
    const client = await ownClient(st(req).id, id(req));
    const channel = inviteChannel(req.body ?? {});
    const result = await createClientInvite({
      stableId: st(req).id,
      clientId: client.id as string,
      invitedBy: me(req).id,
      channel,
      name: String(client.name ?? ""),
      email: String(client.email ?? ""),
      phone: String(client.phone ?? ""),
    });
    if (!result.ok) {
      const member = "stayblzMember" in result ? result.stayblzMember : null;
      throw new BillingError(result.status, result.code, result.error, member ? { stayblzMember: member } : {});
    }
    res.status(result.created ? 201 : 200).json({
      inviteUrl: result.inviteUrl,
      channel: result.channel,
      delivered: result.delivered,
      deliveryNote: result.deliveryNote,
      invitedAt: result.invitedAt,
    });
  }),
);

/* ---------- Horses and who pays for them ---------- */

async function horseNames(stableId: string, onlyIds?: string[]) {
  let q = supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId);
  if (onlyIds) q = q.in("id", onlyIds);
  const { data } = await q.limit(2000);
  return new Map((data ?? []).map((h) => [h.id as string, String((h.inventory as { horseName?: string })?.horseName ?? "Horse")]));
}

router.get(
  "/horses",
  handle(async (req, res) => {
    const [names, { data: owners }, { data: clients }] = await Promise.all([
      horseNames(st(req).id),
      supabase.from("billing_horse_owners").select("horse_id,client_id,share_bps").eq("stable_id", st(req).id),
      supabase.from("billing_clients").select("id,name,archived").eq("stable_id", st(req).id),
    ]);
    const clientName = new Map((clients ?? []).map((c) => [c.id as string, c.name as string]));
    const horses = [...names.entries()]
      .map(([horseId, name]) => {
        const list = (owners ?? []).filter((o) => o.horse_id === horseId).map((o) => ({ clientId: o.client_id, name: clientName.get(o.client_id) ?? "Client", shareBps: o.share_bps }));
        return { id: horseId, name, owners: list, billedBps: list.reduce((n, o) => n + o.shareBps, 0) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ horses });
  }),
);

router.put(
  "/horses/:id/owners",
  handle(async (req, res) => {
    const owners = req.body?.owners;
    if (!Array.isArray(owners) || owners.length > 20) throw new BillingError(400, "invalid_owners", "Check the owners: up to 20 per horse.");
    const clean = owners.map((o: Record<string, unknown>) => {
      if (!input.isUuid(o?.clientId)) throw new BillingError(400, "invalid_owners", "Choose a client for each owner.");
      return { clientId: o.clientId, shareBps: input.bps(o.shareBps, { min: 1, max: 10_000, label: "Share" }) };
    });
    if (new Set(clean.map((o) => o.clientId)).size !== clean.length) throw new BillingError(400, "invalid_owners", "Each client can be listed once per horse.");
    res.json(await rpc(supabase, "billing_set_owners", { p_stable: st(req).id, p_horse: id(req), p_owners: clean }));
  }),
);

/* ---------- Charges (work waiting to be billed) ---------- */

const CHARGE_COLUMNS = "id,stable_id,horse_id,horse_name,client_id,category,description,quantity,unit_cents,amount_cents,service_on,status,billed_at,created_at";
const chargeOut = (c: Record<string, unknown>) => ({
  id: c.id,
  horseId: c.horse_id,
  horseName: c.horse_name,
  clientId: c.client_id,
  category: c.category,
  description: c.description,
  quantity: Number(c.quantity),
  unit: Number(c.unit_cents),
  amount: Number(c.amount_cents),
  serviceOn: c.service_on,
  status: c.status,
  billedAt: c.billed_at,
});
async function chargeInput(stableId: string, b: Record<string, unknown>) {
  const l = input.line({ ...b, shareBps: null, chargeId: null });
  const horseId = l.horseId;
  const clientId = b.clientId ? (input.isUuid(b.clientId) ? b.clientId : null) : null;
  if (b.clientId && !clientId) throw new BillingError(404, "client_not_found", "Choose one of this stable's clients.");
  if (!horseId && !clientId) throw new BillingError(400, "invalid_input", "Choose the horse (billed to its owners) or the client to bill.");
  let horseName = "";
  if (horseId) {
    const names = await horseNames(stableId);
    if (!names.has(horseId)) throw new BillingError(404, "horse_not_found", "Choose one of this stable's horses.");
    horseName = names.get(horseId)!;
  }
  if (clientId) await ownClient(stableId, clientId);
  const serviceOn = input.date(b.serviceOn, { required: true, label: "Date" })!;
  return {
    horse_id: horseId,
    horse_name: horseName.slice(0, 120),
    client_id: clientId,
    category: l.category,
    description: l.description,
    quantity: l.quantity,
    unit_cents: l.unitCents,
    amount_cents: lineCents(l.quantity, l.unitCents),
    service_on: serviceOn,
  };
}
async function unbilledCharge(stableId: string, chargeId: string) {
  const { data } = await supabase.from("billing_charges").select(CHARGE_COLUMNS).eq("id", chargeId).eq("stable_id", stableId).maybeSingle();
  if (!data) throw new BillingError(404, "not_found", "That charge wasn't found.");
  if (data.status !== "unbilled") throw new BillingError(409, "charge_billed", "This charge is already on an invoice. Change it there, or cancel that invoice first.");
  return data;
}

function chargeDay(value: unknown) {
  return value == null || value === "" ? null : String(value).slice(0, 10);
}

async function generatedBoardCharge(stableId: string, chargeId: string) {
  const found = await supabase
    .from("billing_charges")
    .select("id,category,description,quantity,unit_cents,service_on,horse_id,boarding_stay_id,status")
    .eq("id", chargeId)
    .eq("stable_id", stableId)
    .maybeSingle();
  if (found.error) {
    if (schemaMissing(found.error)) return null;
    throw found.error;
  }
  if (!found.data || found.data.status !== "unbilled") return null;
  return isGeneratedBoardCharge(found.data as Record<string, unknown>) ? found.data : null;
}

function boardChargeEditProblem(current: Record<string, unknown>, next: Record<string, unknown>) {
  if (String(next.category ?? "") !== "board") return true;
  if (chargeDay(next.service_on) !== chargeDay(current.service_on)) return true;
  return !isGeneratedBoardCharge({
    boarding_stay_id: current.boarding_stay_id,
    category: next.category,
    description: next.description,
  });
}

router.get(
  "/charges",
  handle(async (req, res) => {
    let q = supabase.from("billing_charges").select(CHARGE_COLUMNS).eq("stable_id", st(req).id);
    const status = req.query.status === "billed" ? "billed" : req.query.status === "all" ? null : "unbilled";
    if (status) q = q.eq("status", status);
    const { data, error } = await q.order("service_on", { ascending: false }).limit(500);
    if (error) throw error;
    res.json({ charges: (data ?? []).map(chargeOut) });
  }),
);

router.post(
  "/charges",
  handle(async (req, res) => {
    const row = await chargeInput(st(req).id, req.body ?? {});
    const { data, error } = await supabase.from("billing_charges").insert({ ...row, stable_id: st(req).id, created_by: me(req).id }).select(CHARGE_COLUMNS).single();
    if (error) throw error;
    res.status(201).json({ charge: chargeOut(data) });
  }),
);

router.patch(
  "/charges/:id",
  handle(async (req, res) => {
    await unbilledCharge(st(req).id, id(req));
    const row = await chargeInput(st(req).id, req.body ?? {});
    const boardCharge = await generatedBoardCharge(st(req).id, id(req));
    if (boardCharge && boardChargeEditProblem(boardCharge as Record<string, unknown>, row)) {
      throw new BillingError(409, "board_charge_locked", "This charge came from Foaling Billing, so its date and type can't be changed. Remove it and bill again instead.");
    }
    const { data, error } = await supabase.from("billing_charges").update({ ...row, updated_at: new Date().toISOString() }).eq("id", id(req)).eq("stable_id", st(req).id).eq("status", "unbilled").select(CHARGE_COLUMNS).single();
    if (error || !data) throw error ?? new BillingError(409, "charge_billed", "This charge is already on an invoice.");
    res.json({ charge: chargeOut(data) });
  }),
);

router.post(
  "/charges/:id/remove",
  handle(async (req, res) => {
    await unbilledCharge(st(req).id, id(req));
    const { error } = await supabase.from("billing_charges").delete().eq("id", id(req)).eq("stable_id", st(req).id).eq("status", "unbilled");
    if (error) throw error;
    res.json({ ok: true });
  }),
);

// Turn unbilled charges into one draft invoice per client (split by owner shares).
router.post(
  "/bill-owners",
  handle(async (req, res) => {
    const b = req.body ?? {};
    const through = input.date(b.through, { label: "Bill through" });
    const horses = Array.isArray(b.horseIds) ? b.horseIds.filter(input.isUuid).slice(0, 500) : [];
    res.json(await rpc(supabase, "billing_bill_owners", { p_stable: st(req).id, p_actor: me(req).id, p_through: through, p_horses: horses }));
  }),
);

/* ---------- Invoices ---------- */

function invoiceBody(b: Record<string, unknown>) {
  if (!input.isUuid(b.clientId)) throw new BillingError(400, "client_not_found", "Choose who the invoice is for.");
  const taxRate = b.taxRateBps === undefined || b.taxRateBps === null ? 0 : input.bps(b.taxRateBps, { min: 0, max: 2500, label: "Tax rate" });
  return {
    p_client: b.clientId,
    p_lines: input.lines(b.lines),
    p_memo: input.text(b.memo, 1000, { label: "Note" }),
    p_due_on: input.date(b.dueOn, { label: "Due date" }),
    p_tax_bps: taxRate,
    p_allow_card: input.bool(b.allowCard, true),
    p_allow_bank: input.bool(b.allowBank, true),
  };
}

router.get(
  "/invoices",
  handle(async (req, res) => {
    const status = typeof req.query.status === "string" && ["draft", "open", "paid", "void", "uncollectible", "overdue"].includes(req.query.status) ? req.query.status : null;
    const client = input.isUuid(req.query.clientId) ? req.query.clientId : null;
    const before = typeof req.query.before === "string" && !Number.isNaN(Date.parse(req.query.before)) ? req.query.before : null;
    const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 100;
    const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 100;
    const rows = await rpc<InvoiceJson[]>(supabase, "billing_stable_invoices", { p_stable: st(req).id, p_status: status, p_client: client, p_limit: limit + 1, p_before: before });
    const invoices = (rows ?? []).slice(0, limit);
    const hasMore = (rows ?? []).length > limit;
    const nextBefore = hasMore ? invoices[invoices.length - 1]?.createdAt ?? null : null;
    res.json({ invoices, hasMore, nextBefore, limit });
  }),
);

router.post(
  "/invoices",
  handle(async (req, res) => {
    const body = invoiceBody(req.body ?? {});
    const invoice = await rpc(supabase, "billing_invoice_save", { p_stable: st(req).id, p_actor: me(req).id, p_invoice: null, ...body });
    res.status(201).json({ invoice });
  }),
);

router.get(
  "/invoices/:id",
  handle(async (req, res) => {
    const invoice = await rpc<{ test?: boolean } | null>(supabase, "billing_stable_invoice", { p_stable: st(req).id, p_invoice: id(req) });
    if (!invoice) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
    const payments = Array.isArray((invoice as { payments?: { dispute?: { status?: string; respondBy?: string | null } }[] }).payments)
      ? (invoice as { payments: { dispute?: { status?: string; respondBy?: string | null } }[] }).payments
      : [];
    const openDispute = payments.map((p) => p.dispute).find((d) => d && (d.status === "needs_response" || d.status === "under_review"));
    const originalPayments = Array.isArray((invoice as { payments?: { id?: string; channel?: string; status?: string; dispute?: { status?: string } | null }[] }).payments)
      ? ((invoice as { payments: { id?: string; channel?: string; status?: string; dispute?: { status?: string } | null }[] }).payments)
      : [];
    let invoicePayments: typeof originalPayments = originalPayments;
    try {
      const online = originalPayments.some((payment) => payment.channel !== "offline" && payment.status === "succeeded");
      const page = await presentPayoutsPage(st(req).id, { skipProcessor: !online });
      const decorated = new Map(page.payments.map((payment) => [payment.id, payment]));
      invoicePayments = originalPayments.map((payment) => addPaymentPayoutFields(payment as Record<string, unknown>, decorated.get(String(payment.id)))) as typeof originalPayments;
    } catch {
      invoicePayments = originalPayments;
    }
    const emailActions = await emailActionsFor(st(req).id, invoice as InvoiceJson);
    const view = {
      ...invoice,
      payments: invoicePayments,
      livemode: invoice.test === false,
      displayStatus: openDispute ? "Disputed" : (invoice as { status?: string }).status,
      disputeRespondBy: openDispute?.respondBy ?? null,
      emailActions,
    };
    const edit = invoiceEditState(view, await invoiceEditReady());
    res.json({
      invoice: {
        ...view,
        canEdit: edit.canEdit,
        editBlockedReason: edit.editBlockedReason,
      },
    });
  }),
);

router.put(
  "/invoices/:id",
  handle(async (req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const current = await rpc<{ status?: string; clientId?: string | null } | null>(supabase, "billing_stable_invoice", { p_stable: st(req).id, p_invoice: id(req) });
    if (!current) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
    if (current.status === "draft") {
      const body = invoiceBody(raw);
      const invoice = await rpc(supabase, "billing_invoice_save", { p_stable: st(req).id, p_actor: me(req).id, p_invoice: id(req), ...body });
      res.json({ invoice });
      return;
    }
    requireInvoiceEditConfirm(raw);
    if (!(await invoiceEditReady())) throw schemaPendingEdit();
    if (raw.clientId !== undefined && current.clientId && raw.clientId !== current.clientId) {
      throw new BillingError(400, "client_locked", "The client on a sent invoice can't be changed.");
    }
    const invoice = await rpc<Record<string, unknown>>(supabase, "billing_invoice_edit", {
      p_stable: st(req).id,
      p_actor: me(req).id,
      p_invoice: id(req),
      p_lines: input.lines(raw.lines),
      p_memo: input.text(raw.memo, 1000, { label: "Note" }),
      p_due_on: input.date(raw.dueOn, { label: "Due date" }),
      p_updated_at: expectedUpdatedAt(raw),
    });
    const edit = invoiceEditState(invoice, true);
    res.json({ invoice: { ...invoice, canEdit: edit.canEdit, editBlockedReason: edit.editBlockedReason } });
  }),
);

router.post(
  "/invoices/:id/send",
  sendLimit,
  handle(async (req, res) => {
    const current = await rpc<(InvoiceJson & { payToken?: string }) | null>(supabase, "billing_stable_invoice", { p_stable: st(req).id, p_invoice: id(req) });
    if (!current) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
    // Open invoices, including QuickBooks imports, are emailed without issuing a new number or changing status.
    // email:false or sms keeps the old draft-only refusal so a text or a skipped email never mails the client.
    if (current.status === "open") {
      if (req.body?.email === false || req.body?.sms === true) {
        throw new BillingError(409, "invoice_not_draft", "Only draft invoices can be changed. This one has already been sent.");
      }
      const sent = await sendInvoiceMailAction({
        stableId: st(req).id,
        actorId: me(req).id,
        invoiceId: current.id,
        action: "email",
        confirm: req.body?.confirm,
      });
      res.json({ invoice: sent.invoice, delivered: sent.delivered, deliveryNote: sent.deliveryNote, emailActions: sent.emailActions });
      return;
    }
    const result = await rpc<{ invoice: InvoiceJson & { payToken?: string }; notify: unknown }>(supabase, "billing_invoice_send", { p_stable: st(req).id, p_invoice: id(req), p_actor: me(req).id });
    result.invoice.payToken = await preferShortPayToken(result.invoice.id, result.invoice.payToken);
    billingPushSaved(result.notify as never);
    // Email only on this explicit Send. Saving a draft never emails. `{ email: false }` skips mail so the owner can text instead.
    const wantsEmail = req.body?.email !== false;
    const delivery = wantsEmail
      ? await deliverInvoiceEmail(result.invoice)
      : { delivered: false, deliveryNote: "Email was not requested. Share the pay link, or send a text if texting is on." };
    // Text only when the owner asks. Saving or sending without sms: true never texts.
    let sms: { delivered: boolean; deliveryNote: string } | undefined;
    if (req.body?.sms === true) {
      try {
        await textInvoice({ stableId: st(req).id, accountId: me(req).id, invoiceId: result.invoice.id });
        sms = { delivered: true, deliveryNote: "Invoice texted to the client." };
      } catch (error) {
        const note = error instanceof SmsError ? error.message : "The text could not be sent. Share the pay link instead.";
        sms = { delivered: false, deliveryNote: note };
      }
    }
    res.json({
      invoice: result.invoice,
      delivered: delivery.delivered,
      deliveryNote: delivery.deliveryNote,
      emailActions: await emailActionsFor(st(req).id, result.invoice),
      ...(sms ? { sms } : {}),
    });
  }),
);

router.post(
  "/invoices/:id/email",
  sendLimit,
  handle(async (req, res) => {
    const sent = await sendInvoiceMailAction({
      stableId: st(req).id,
      actorId: me(req).id,
      invoiceId: id(req),
      action: "email",
      confirm: req.body?.confirm,
    });
    res.json(sent);
  }),
);

router.post(
  "/invoices/:id/remind",
  sendLimit,
  handle(async (req, res) => {
    const sent = await sendInvoiceMailAction({
      stableId: st(req).id,
      actorId: me(req).id,
      invoiceId: id(req),
      action: "remind",
      confirm: req.body?.confirm,
    });
    res.json(sent);
  }),
);

router.post(
  "/invoices/:id/receipt",
  sendLimit,
  handle(async (req, res) => {
    const sent = await sendInvoiceMailAction({
      stableId: st(req).id,
      actorId: me(req).id,
      invoiceId: id(req),
      action: "receipt",
      confirm: req.body?.confirm,
    });
    res.json(sent);
  }),
);

router.post(
  "/invoices/:id/void",
  handle(async (req, res) => {
    res.json(await rpc(supabase, "billing_invoice_void", { p_stable: st(req).id, p_invoice: id(req), p_actor: me(req).id }));
  }),
);

// New pay link (the old one stops working).
router.post(
  "/invoices/:id/link",
  handle(async (req, res) => {
    const token = await issuePayToken();
    const { data, error } = await supabase.from("billing_invoices").update({ pay_token: token, updated_at: new Date().toISOString() }).eq("id", id(req)).eq("stable_id", st(req).id).eq("status", "open").select("id").maybeSingle();
    if (error) throw error;
    if (!data) throw new BillingError(409, "invoice_not_payable", "Only unpaid invoices have a pay link.");
    res.json({ payToken: token });
  }),
);

router.post(
  "/invoices/:id/quote",
  takeLimit,
  handle(async (req, res) => {
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_stable_invoice", { p_stable: st(req).id, p_invoice: id(req) });
    if (!invoice) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
    const channel = req.body?.channel === "reader" ? "reader" : "keyed";
    const facts = await inspectQuoteMethod({
      paymentMethod: req.body?.paymentMethod,
      token: req.body?.token,
      type: req.body?.type ?? "card",
    });
    res.json(await quoteInvoiceFee({
      invoiceId: invoice.id,
      due: invoice.due,
      stableId: invoice.stableId,
      issuer: invoice.issuer,
      channel,
      funding: facts.funding,
      billingState: facts.billingState,
    }));
  }),
);

// Take a payment for an invoice: a card typed in (phone), the card reader, or money received outside Stayblz.
router.post(
  "/invoices/:id/payments",
  takeLimit,
  handle(async (req, res) => {
    const b = req.body ?? {};
    const invoice = await rpc<InvoiceJson | null>(supabase, "billing_stable_invoice", { p_stable: st(req).id, p_invoice: id(req) });
    if (!invoice) throw new BillingError(404, "invoice_not_found", "That invoice wasn't found.");
    const channel = b.channel;
    if (!["keyed", "reader", "offline"].includes(channel)) throw new BillingError(400, "invalid_channel", "Choose how the payment was taken.");
    let method;
    if (channel === "offline") {
      const kind = ["cash", "check", "bank_transfer", "other"].includes(b.offlineKind) ? b.offlineKind : null;
      if (!kind) throw new BillingError(400, "invalid_channel", "Choose cash, cheque, bank transfer or other.");
      method = { kind: "offline" as const, offlineKind: kind, reference: input.text(b.reference, 80, { label: "Reference" }), amountCents: input.cents(b.amountCents, { min: 1, max: 100_000_000 }) };
    } else {
      if (typeof b.token !== "string") throw new BillingError(400, "invalid_method", "Enter the card.");
      method = { kind: "token" as const, token: b.token, type: "card" as const };
    }
    let quote = { invoiceCents: invoice.due, cardFeeCents: 0, totalCents: invoice.due };
    let last4: string | null = null;
    if (channel !== "offline") {
      const facts = await inspectQuoteMethod({ paymentMethod: b.token, token: b.token, type: "card" });
      last4 = facts.last4;
      quote = await requireFeeAcceptance({
        invoiceId: invoice.id,
        due: invoice.due,
        stableId: invoice.stableId,
        issuer: invoice.issuer,
        channel,
        funding: facts.funding,
        billingState: facts.billingState,
        body: b,
      });
    }
    const result = await payInvoice({ invoiceId: invoice.id, payerId: invoice.accountId, actorId: me(req).id, channel, method, key: input.key(b.key) });
    if (channel !== "offline") {
      const meta = feeRequestMeta(req);
      await storeFeeAcceptance({
        paymentId: result.payment.id,
        userId: invoice.accountId,
        stableId: invoice.stableId,
        quote,
        last4,
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
    }
    if (result.payment.status === "failed")
      return res.status(402).json({ code: result.payment.failureCode, error: result.payment.failureMessage ?? "The payment didn't go through.", ...result });
    // Phone (keyed) and reader payments don't ask the card holder for a bank check; if a processor ever does, say so.
    res.status(result.action ? 202 : 200).json(result);
  }),
);

router.post(
  "/payments/:id/refund",
  takeLimit,
  handle(async (req, res) => {
    const b = req.body ?? {};
    const amount = b.amountCents === undefined || b.amountCents === null ? null : input.cents(b.amountCents, { min: 1 });
    res.json(
      await refundPayment({
        paymentId: id(req),
        stableId: st(req).id,
        amountCents: amount,
        reason: typeof b.reason === "string" ? b.reason : "requested_by_customer",
        note: input.text(b.note, 300, { label: "Note" }),
        key: input.key(b.key),
        actorId: me(req).id,
      }),
    );
  }),
);

/* ---------- Payments, payouts, export ---------- */

router.get(
  "/payments",
  handle(async (req, res) => {
    const from = input.date(req.query.from, { label: "From" });
    const to = input.date(req.query.to, { label: "To" });
    const stableId = st(req).id;
    const cacheKey = `payments:${from ?? ""}:${to ?? ""}`;
    const body = await rememberBarn(stableId, cacheKey, async () => {
      const [payments, page] = await Promise.all([
        rpc<{ id: string; fee: number; net: number; createdAt?: string }[]>(supabase, "billing_stable_payments", { p_stable: stableId, p_limit: 200, p_from: from, p_to: to }),
        presentPayoutsPage(stableId).catch(() => null),
      ]);
      const decorated = new Map((page?.payments ?? []).map((payment) => [payment.id, payment]));
      return {
        payments: payments.map((payment) => {
          const extra = addPaymentPayoutFields(payment as Record<string, unknown>, decorated.get(payment.id));
          const breakdown = extra.breakdown;
          return withFeeFields({
            ...payment,
            ...extra,
            fee: payment.fee,
            net: payment.net,
            cardFee: breakdown?.cardFeePaid,
            invoiceAmount: breakdown?.invoiceAmount,
          });
        }),
      };
    });
    res.json(body);
  }),
);

router.get(
  "/payments/:id",
  handle(async (req, res) => {
    res.json({ payment: await paymentDetail(st(req).id, id(req)) });
  }),
);

router.get(
  "/payouts",
  handle(async (req, res) => {
    const page = await presentPayoutsPage(st(req).id);
    res.json({
      balance: page.balance,
      payments: page.payments,
      payouts: page.payouts,
    });
  }),
);

router.get(
  "/payouts/:id",
  handle(async (req, res) => {
    res.json({ payout: await payoutDetail(st(req).id, id(req)) });
  }),
);

router.post(
  "/payouts",
  ownerOnly,
  handle(async (req, res) => {
    const b = req.body ?? {};
    const amount = b.amountCents === undefined || b.amountCents === null ? null : input.cents(b.amountCents, { min: 100 });
    res.json(await payout({ stableId: st(req).id, amountCents: amount, key: input.key(b.key), actorId: me(req).id }));
  }),
);

router.get(
  "/aging",
  handle(async (req, res) => {
    res.json(await agingReport(st(req).id));
  }),
);

// For an accountant or QuickBooks: payments (default) or invoices, as CSV.
router.get(
  "/export.csv",
  handle(async (req, res) => {
    const from = input.date(req.query.from, { label: "From" });
    const to = input.date(req.query.to, { label: "To" });
    const invoices = req.query.kind === "invoices";
    const head = invoices ? INVOICE_HEAD : PAYMENT_HEAD;
    const rows = invoices
      ? invoiceCsvRows(await loadInvoiceExport(st(req).id, from, to))
      : paymentCsvRows(await loadPaymentExport(st(req).id, from, to));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="stayblz-${invoices ? "invoices" : "payments"}.csv"`);
    res.send(csvBody(head, rows));
  }),
);

router.get(
  "/export.xlsx",
  handle(async (req, res) => {
    const from = input.date(req.query.from, { label: "From" });
    const to = input.date(req.query.to, { label: "To" });
    const kind = req.query.kind === "invoices" || req.query.kind === "aging" ? req.query.kind : "payments";
    const file =
      kind === "aging" ? await agingXlsx(st(req).id) : kind === "invoices" ? await invoicesXlsx(st(req).id, from, to) : await paymentsXlsx(st(req).id, from, to);
    const name = exportFileName(await barnName(st(req).id), kind, denverToday(), "xlsx");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.send(file);
  }),
);

export default router;
