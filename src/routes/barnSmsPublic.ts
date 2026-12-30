import { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { barnSmsConsentText, readOptInLink, recordBarnSmsConsent } from "../lib/barnSmsConsent";
import { BarnSmsError } from "../lib/barnSmsConsent";
import { supabase } from "../lib/supabase";

const router = Router();
const optInLimit = authLimit("barn-sms-opt-in", 20, 15 * 60_000);

function fail(res: { status: (code: number) => { json: (body: unknown) => void } }, error: unknown) {
  if (error instanceof BarnSmsError) {
    const blocked = error;
    res.status(blocked.status).json({ error: blocked.message, code: blocked.code });
    return;
  }
  res.status(500).json({ error: "Barn text opt-in is unavailable right now.", code: "sms_unavailable" });
}

async function registeredBarn(stableId: string) {
  const { data: registration, error } = await supabase
    .from("barn_sms_registrations")
    .select("stable_id,display_name,legal_name,cancelled_at,status,setup_paid_at,brand_id")
    .eq("stable_id", stableId)
    .maybeSingle();
  if (error) {
    if (error.code === "42P01" || /barn_sms_registrations|schema cache|does not exist/i.test(String(error.message ?? ""))) {
      throw new BarnSmsError(503, "schema_pending", "Barn text consent records aren't ready yet.");
    }
    throw new BarnSmsError(503, "sms_unavailable", "That barn opt-in page could not be read.");
  }
  if (!registration || registration.cancelled_at) return null;
  if (!registration.setup_paid_at && !registration.brand_id && registration.status === "draft") return null;
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  const barn = String(registration.display_name || registration.legal_name || stable?.name || "this barn");
  return { stableId, barn, consentText: barnSmsConsentText(barn) };
}

router.get(
  "/barn-texting/barn/:stableId",
  optInLimit,
  asyncRoute(async (req, res) => {
    try {
      const barn = await registeredBarn(String(req.params.stableId ?? ""));
      if (!barn) {
        res.status(404).json({ error: "That barn wasn't found.", code: "not_found" });
        return;
      }
      res.json({ barn: barn.barn, consentText: barn.consentText, privacyPath: "/privacy", termsPath: "/terms" });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/barn-texting/barn/:stableId",
  optInLimit,
  asyncRoute(async (req, res) => {
    try {
      const barn = await registeredBarn(String(req.params.stableId ?? ""));
      if (!barn) {
        res.status(404).json({ error: "That barn wasn't found.", code: "not_found" });
        return;
      }
      const saved = await recordBarnSmsConsent({
        stableId: barn.stableId,
        phone: String(req.body?.phone ?? ""),
        consentAccepted: req.body?.consentAccepted === true,
        barnName: barn.barn,
      });
      res.status(201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.get("/barn-texting", (_req, res) => {
  res.json({
    title: "Barn invoice texts",
    consentText: barnSmsConsentText("this barn"),
    privacyPath: "/privacy",
    termsPath: "/terms",
    optOut: "Reply STOP to opt out. Reply HELP for help.",
  });
});

router.get(
  "/barn-texting/:token",
  optInLimit,
  asyncRoute(async (req, res) => {
    try {
      const link = await readOptInLink(String(req.params.token ?? ""));
      if (!link) {
        res.status(404).json({ error: "That opt-in link wasn't found.", code: "not_found" });
        return;
      }
      res.json({ barn: link.barn, phone: link.phone, consentText: barnSmsConsentText(link.barn), privacyPath: "/privacy", termsPath: "/terms" });
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/barn-texting/:token",
  optInLimit,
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
        barnName: link.barn,
      });
      res.status(201).json(saved);
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
