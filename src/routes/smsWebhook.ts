/**
 * Telnyx delivery and replies. The signature is checked before any row is written.
 * A STOP on one barn's number never changes another barn.
 */
import express, { Router } from "express";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { HELP_REPLY, POOL_UNKNOWN_REPLY, helpKeyword, normalizePhoneE164, optKeyword, sendSms, verifyTelnyxSignature } from "../lib/sms";
import { replyHelp } from "../lib/smsDelivery";
import { applyAlertSmsEvent } from "../lib/alertSms";
import { poolNumberByE164, recordPoolStop, routeForInbound, smsSelfServeNumbersOn } from "../lib/smsPool";

const router = Router();

function phoneOf(value: unknown): string | null {
  if (typeof value === "string") return normalizePhoneE164(value);
  if (value && typeof value === "object" && "phone_number" in value) return normalizePhoneE164((value as { phone_number?: string }).phone_number);
  return null;
}

/** Look up one barn client by the stored phone forms. Uses stable_id + phone, not a capped scan. */
async function clientIdForPhone(stableId: string, phone: string) {
  const digits = phone.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  const variants = [...new Set([phone, national, digits, digits ? `+${digits}` : ""].filter(Boolean))];
  const { data } = await supabase
    .from("billing_clients")
    .select("id")
    .eq("stable_id", stableId)
    .in("phone", variants)
    .limit(1);
  return (data?.[0]?.id as string | undefined) ?? null;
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
    if (type === "message.received") {
      const from = phoneOf(payload.from);
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (from && text && !alert.keyword) {
        const { barnWatchOn } = await import("../lib/barnWatch.js");
        if (barnWatchOn()) {
          const { acknowledgeByPhone } = await import("../lib/barnWatchCalls.js");
          await acknowledgeByPhone(from, "sms", text).catch(() => undefined);
        }
      }
    }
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
      if ((!owner || !from) && smsSelfServeNumbersOn() && to && from) {
        const pool = await poolNumberByE164(to);
        if (pool) {
          const route = await routeForInbound(from, pool.id);
          const word = optKeyword(body);
          if (word === "stop") {
            await recordPoolStop(pool.id, from, true);
            if (route) {
              await supabase.from("sms_opt_outs").upsert(
                { stable_id: route.stable_id, phone_e164: from, opted_out: true, source: "inbound", updated_at: new Date().toISOString() },
                { onConflict: "stable_id,phone_e164" },
              );
            }
          } else if (word === "start" && route) {
            await recordPoolStop(pool.id, from, false);
            await supabase.from("sms_opt_outs").upsert(
              { stable_id: route.stable_id, phone_e164: from, opted_out: false, source: "inbound", updated_at: new Date().toISOString() },
              { onConflict: "stable_id,phone_e164" },
            );
          } else if (helpKeyword(body)) {
            await sendSms({ to: from, from: pool.from_e164, text: HELP_REPLY, profileId: pool.messaging_profile_id }).catch(() => undefined);
          } else if (!route) {
            await sendSms({ to: from, from: pool.from_e164, text: POOL_UNKNOWN_REPLY, profileId: pool.messaging_profile_id }).catch(() => undefined);
          }
          if (route) {
            const clientId = await clientIdForPhone(route.stable_id, from);
            await supabase.from("sms_messages").insert({
              stable_id: route.stable_id,
              client_id: clientId,
              direction: "inbound",
              to_e164: pool.from_e164,
              from_e164: from,
              body: body.slice(0, 1600),
              provider: "telnyx",
              provider_message_id: providerId || null,
              status: "received",
              segment_count: 1,
              billed_cents: 0,
            });
          }
          res.json({ ok: true });
          return;
        }
      }
      if (!owner || !from) {
        if (alert.keyword === "help") {
          res.json({ ok: true, reply: "Stayblz alerts: reply STOP to opt out. Help: https://stayblz-app.com" });
          return;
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
