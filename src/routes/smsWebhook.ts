/**
 * Telnyx delivery and replies. The signature is checked before any row is written.
 * A STOP on one barn's number never changes another barn.
 */
import express, { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { helpKeyword, normalizePhoneE164, optKeyword, verifyTelnyxSignature } from "../lib/sms";
import { replyHelp } from "../lib/smsDelivery";
import { applyAlertSmsEvent } from "../lib/alertSms";
import { applyStayblzOptKeyword, recordStayblzInbound, stayblzSender } from "../lib/smsAlerts";

const router = Router();

function phoneOf(value: unknown): string | null {
  if (typeof value === "string") return normalizePhoneE164(value);
  if (value && typeof value === "object" && "phone_number" in value) return normalizePhoneE164((value as { phone_number?: string }).phone_number);
  return null;
}

export const telnyxWebhook = [
  express.raw({ type: () => true, limit: "64kb" }),
  asyncRoute(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
    const signature = String(req.header("telnyx-signature-ed25519") ?? "");
    const timestamp = String(req.header("telnyx-timestamp") ?? "");
    const key = process.env.TELNYX_PUBLIC_KEY ?? "";
    if (!verifyTelnyxSignature(raw, signature, timestamp, key)) {
      res.status(401).json({ error: "That text update could not be verified.", code: "bad_signature" });
      return;
    }
    let event: { data?: { event_type?: string; payload?: Record<string, unknown> } };
    try {
      event = JSON.parse(raw.toString("utf8"));
    } catch {
      res.status(400).json({ error: "That text update could not be read." });
      return;
    }
    const type = event.data?.event_type ?? "";
    const payload = event.data?.payload ?? {};
    const alert = await applyAlertSmsEvent(type, payload).catch(() => ({ keyword: null as "stop" | "help" | "start" | null }));
    if ((process.env.FEATURE_SMS ?? "").trim() !== "on") {
      if (alert.keyword === "help") {
        res.json({ ok: true, reply: "Stayblz alerts: reply STOP to opt out. Help: https://stayblz-app.com" });
        return;
      }
      res.json({ ok: true });
      return;
    }
    const providerId = typeof payload.id === "string" ? payload.id : "";
    if (type === "message.sent" || type === "message.finalized") {
      const errors = Array.isArray(payload.errors) ? payload.errors : [];
      const first = errors[0] as { detail?: string; title?: string } | undefined;
      const toList = Array.isArray(payload.to) ? payload.to : [];
      const toStatus = String((toList[0] as { status?: string } | undefined)?.status ?? "").toLowerCase();
      const failed = errors.length > 0 || toStatus === "sending_failed" || toStatus === "delivery_failed";
      if (providerId) {
        await supabase
          .from("sms_messages")
          .update({
            status: failed ? "failed" : type === "message.sent" && toStatus !== "delivered" ? "sent" : "delivered",
            error_message: first?.detail || first?.title || (failed ? "The text was not delivered." : null),
            updated_at: new Date().toISOString(),
          })
          .eq("provider_message_id", providerId);
      }
      res.json({ ok: true });
      return;
    }
    if (type === "message.received") {
      const toList = Array.isArray(payload.to) ? payload.to : [payload.to];
      const to = phoneOf(toList[0]);
      const from = phoneOf(payload.from);
      const body = typeof payload.text === "string" ? payload.text : "";
      const { data: owner } = to
        ? await supabase.from("stable_sms_numbers").select("stable_id,from_e164").eq("from_e164", to).eq("status", "active").maybeSingle()
        : { data: null };
      if (!owner || !from) {
        if (alert.keyword === "help") {
          res.json({ ok: true, reply: "Stayblz alerts: reply STOP to opt out. Help: https://stayblz-app.com" });
          return;
        }
        const sender = to ? await stayblzSender() : null;
        if (sender && from && sender.from_e164 === to) {
          const word = optKeyword(body);
          if (word) await applyStayblzOptKeyword(from, word);
          await recordStayblzInbound({ from, to: sender.from_e164, body, providerId: providerId || null });
        }
        res.json({ ok: true });
        return;
      }
      const word = optKeyword(body);
      if (word) {
        await supabase.from("sms_opt_outs").upsert(
          { stable_id: owner.stable_id, phone_e164: from, opted_out: word === "stop", source: "inbound", updated_at: new Date().toISOString() },
          { onConflict: "stable_id,phone_e164" },
        );
      } else if (helpKeyword(body)) {
        await replyHelp(owner.stable_id, from).catch(() => undefined);
      }
      await supabase.from("sms_messages").insert({
        stable_id: owner.stable_id,
        direction: "inbound",
        to_e164: owner.from_e164,
        from_e164: from,
        body: body.slice(0, 1600),
        provider: "telnyx",
        provider_message_id: providerId || null,
        status: "received",
        segment_count: 1,
        billed_cents: 0,
      });
      res.json({ ok: true });
      return;
    }
    res.json({ ok: true });
  }),
];

router.post("/webhook", ...telnyxWebhook);

export default router;
