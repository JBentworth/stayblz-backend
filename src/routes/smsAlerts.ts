/**
 * Member text-alert settings. The website reads and writes /api/sms/alerts.
 * Hidden with 404 while FEATURE_SMS is not exactly "on".
 */
import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { smsOn } from "../lib/features";
import { normalizePhoneE164, smsAvailable } from "../lib/sms";
import { schemaMissing } from "../lib/schemaGap";
import { supabase } from "../lib/supabase";

const router = Router();

export const SMS_CONSENT_TEXT =
  "I agree to receive Stayblz alert texts at this mobile number, including racing alerts. Message frequency varies. Message and data rates may apply. Reply STOP to opt out. Reply HELP for help. Reply START to opt back in. We will not share mobile information with third parties for promotional or marketing purposes.";

const hidden = (res: Response) => res.status(404).json({ error: "Route not found.", code: "route_not_found" });

function me(req: Request) {
  return (req as AuthenticatedRequest).user;
}

type AccountSms = {
  phone_e164: string | null;
  phone_verified_at: string | null;
  sms_opt_in_at: string | null;
  sms_opt_out_at: string | null;
};

async function loadAccount(userId: string) {
  return supabase
    .from("accounts")
    .select("phone_e164,phone_verified_at,sms_opt_in_at,sms_opt_out_at,status")
    .eq("id", userId)
    .maybeSingle();
}

function payload(row: AccountSms | null) {
  const phone = typeof row?.phone_e164 === "string" && row.phone_e164 ? row.phone_e164 : null;
  const carrierOptedOut = !!row?.sms_opt_out_at;
  const alertsOptedIn = !!phone && !!row?.sms_opt_in_at && !carrierOptedOut;
  return {
    sms: true,
    phone,
    alertsOptedIn,
    carrierOptedOut,
    consentText: SMS_CONSENT_TEXT,
    consentAcceptedAt: row?.sms_opt_in_at ?? null,
    sendingReady: smsAvailable(),
  };
}

router.use((req, res, next) => {
  // This router shares /api/sms with the Telnyx webhook. Leave every other path alone.
  if (req.path !== "/alerts" && req.path !== "/alerts/opt-out") return next("router");
  next();
});
router.use(requireAuth);
router.use((req, res, next) => {
  if (!smsOn()) return hidden(res);
  next();
});

router.get(
  "/alerts",
  asyncRoute(async (req, res) => {
    const found = await loadAccount(me(req).id);
    if (found.error) {
      return res.status(schemaMissing(found.error) ? 503 : 503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
    }
    res.json(payload(found.data as AccountSms | null));
  }),
);

router.put(
  "/alerts",
  asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const userId = me(req).id;
    const current = await loadAccount(userId);
    if (current.error) {
      return res.status(503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
    }
    let phone = typeof current.data?.phone_e164 === "string" ? current.data.phone_e164 : null;
    if ("phone" in body) {
      if (body.phone == null || body.phone === "") phone = null;
      else {
        const normalized = normalizePhoneE164(body.phone);
        if (!normalized) return res.status(400).json({ error: "Enter a valid mobile number.", code: "bad_phone" });
        phone = normalized;
      }
      const saved = await supabase.rpc("alert_set_phone", {
        p_user: userId,
        p_phone: phone,
        p_verified: !!phone && phone === current.data?.phone_e164 && !!current.data?.phone_verified_at,
      });
      if (saved.error) {
        if (/unique|duplicate|already/i.test(String(saved.error.message ?? ""))) {
          return res.status(409).json({ error: "That mobile number is already on another Stayblz account.", code: "phone_taken" });
        }
        return res.status(schemaMissing(saved.error) ? 503 : 400).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
      }
    }
    if (body.alertsOptedIn === true) {
      if (!phone) return res.status(400).json({ error: "Add a mobile number before turning on text alerts.", code: "phone_required" });
      if (body.consentAccepted !== true && !current.data?.sms_opt_in_at) {
        return res.status(400).json({ error: "Accept the text-alert consent before turning alerts on.", code: "consent_required" });
      }
      const opted = await supabase.rpc("alert_set_sms_opt_in", { p_user: userId, p_on: true, p_source: "settings" });
      if (opted.error) return res.status(503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
      if (opted.data !== true && opted.data !== "t" && opted.data !== "true") {
        return res.status(400).json({ error: "Verify a phone number before turning on SMS alerts.", code: "phone_required" });
      }
    } else if (body.alertsOptedIn === false) {
      const opted = await supabase.rpc("alert_set_sms_opt_in", { p_user: userId, p_on: false, p_source: "settings" });
      if (opted.error) return res.status(503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
    }
    const fresh = await loadAccount(userId);
    if (fresh.error) return res.status(503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
    res.json(payload(fresh.data as AccountSms | null));
  }),
);

router.post(
  "/alerts/opt-out",
  asyncRoute(async (req, res) => {
    const opted = await supabase.rpc("alert_set_sms_opt_in", { p_user: me(req).id, p_on: false, p_source: "settings" });
    if (opted.error) return res.status(503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
    const fresh = await loadAccount(me(req).id);
    if (fresh.error) return res.status(503).json({ error: "Text alerts aren't available yet.", code: "sms_unavailable" });
    res.json(payload(fresh.data as AccountSms | null));
  }),
);

export default router;
