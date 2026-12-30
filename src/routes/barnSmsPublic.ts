import { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { BARN_SMS_CONSENT_TEXT, readOptInLink, recordBarnSmsConsent } from "../lib/barnSmsConsent";
import { BarnSmsError } from "../lib/barnSmsConsent";

const router = Router();

function fail(res: { status: (code: number) => { json: (body: unknown) => void } }, error: unknown) {
  if (error instanceof BarnSmsError) {
    const blocked = error;
    res.status(blocked.status).json({ error: blocked.message, code: blocked.code });
    return;
  }
  res.status(500).json({ error: "Barn text opt-in is unavailable right now.", code: "sms_unavailable" });
}

router.get(
  "/barn-texting/barn/:stableId",
  asyncRoute(async (req, res) => {
    const { supabase } = await import("../lib/supabase.js");
    const { data } = await supabase.from("member_stables").select("name").eq("id", String(req.params.stableId ?? "")).maybeSingle();
    if (!data) {
      res.status(404).json({ error: "That barn wasn't found.", code: "not_found" });
      return;
    }
    res.json({ barn: data.name, consentText: BARN_SMS_CONSENT_TEXT, privacyPath: "/privacy", termsPath: "/terms" });
  }),
);

router.get("/barn-texting", (_req, res) => {
  res.json({
    title: "Barn invoice texts",
    consentText: BARN_SMS_CONSENT_TEXT,
    privacyPath: "/privacy",
    termsPath: "/terms",
    optOut: "Reply STOP to opt out. Reply HELP for help.",
  });
});

router.get(
  "/barn-texting/:token",
  asyncRoute(async (req, res) => {
    try {
      const link = await readOptInLink(String(req.params.token ?? ""));
      if (!link) {
        res.status(404).json({ error: "That opt-in link wasn't found.", code: "not_found" });
        return;
      }
      res.json({ barn: link.barn, phone: link.phone, consentText: BARN_SMS_CONSENT_TEXT, privacyPath: "/privacy", termsPath: "/terms" });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/barn-texting/:token",
  asyncRoute(async (req, res) => {
    try {
      const link = await readOptInLink(String(req.params.token ?? ""));
      if (!link) {
        res.status(404).json({ error: "That opt-in link wasn't found.", code: "not_found" });
        return;
      }
      const saved = await recordBarnSmsConsent({
        stableId: link.stableId,
        clientId: link.clientId,
        phone: String(req.body?.phone ?? link.phone ?? ""),
        consentAccepted: req.body?.consentAccepted === true,
      });
      res.status(201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
