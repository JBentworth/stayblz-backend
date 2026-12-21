/**
 * Signed-in member phone and text-alert settings. Hidden unless FEATURE_SMS is exactly "on".
 */
import { Router, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { optOutMemberSms, readMemberSmsSettings, saveMemberSmsSettings } from "../lib/smsAlerts";
import { SmsError } from "../lib/smsDelivery";

const router = Router();
router.use(requireAuth);
const me = (req: any) => (req as AuthenticatedRequest).user;

router.use((_req, res, next) => {
  if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
});

function fail(res: Response, error: unknown) {
  if (error instanceof SmsError) {
    const blocked = error;
    res.status(blocked.status).json({ error: blocked.message, message: blocked.message, code: blocked.code });
    return;
  }
  console.error("[sms] member settings failed");
  res.status(500).json({ error: "Text alert settings are unavailable right now.", code: "sms_unavailable" });
}

router.get(
  "/alerts",
  asyncRoute(async (req, res) => {
    try {
      res.json(await readMemberSmsSettings(me(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.put(
  "/alerts",
  asyncRoute(async (req, res) => {
    try {
      res.json(await saveMemberSmsSettings(me(req).id, req.body ?? {}));
    } catch (error) {
      fail(res, error);
    }
  }),
);

router.post(
  "/alerts/opt-out",
  asyncRoute(async (req, res) => {
    try {
      res.json(await optOutMemberSms(me(req).id));
    } catch (error) {
      fail(res, error);
    }
  }),
);

export default router;
