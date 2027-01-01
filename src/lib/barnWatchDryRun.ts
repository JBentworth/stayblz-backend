/**
 * Barn Watch alert pipeline dry-run. Walks ingest, severity, recipients, and
 * Telnyx/push payload construction, then stubs the provider send.
 * Never places a real SMS, call, or push.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { normalizePhoneE164 } from "./sms";
import {
  barnWatchIsCurrentMember,
  barnWatchMemberIds,
  barnWatchViewerIds,
  cameraForBarn,
  getAlertPrefs,
  getOnCallList,
  liveViewPath,
} from "./barnWatch";
import { applySeverityOverride } from "./barnWatchMonitor";
import { parseDeviceEvent, startsEscalation } from "./barnWatchIngest";
import {
  barnWatchCallRecipients,
  barnWatchCallWebhookUrl,
  callsConfigured,
  voiceApiKey,
  voiceFromNumber,
} from "./barnWatchCalls";
import { barnWatchVapid } from "./barnWatchPush";
import { telnyxSmsConfigured } from "./barnWatchEscalation";

export type DryRunStep = {
  name: string;
  ok: boolean;
  detail: string;
};

export type DryRunRecipient = {
  userId: string;
  inApp: boolean;
  sms: boolean;
  call: boolean;
  phone: string | null;
};

export type DryRunResult = {
  ok: boolean;
  dryRun: true;
  sent: false;
  barnId: string;
  cameraId: string;
  type: string;
  severity: string;
  steps: DryRunStep[];
  recipients: DryRunRecipient[];
  onCall: string[];
  payloads: {
    push: Record<string, unknown> | null;
    sms: Record<string, unknown> | null;
    call: Record<string, unknown> | null;
  };
};

async function phoneFor(userId: string) {
  const full = await supabase.from("accounts").select("phone_e164,sms_opt_out_at,status").eq("id", userId).maybeSingle();
  if (full.error || !full.data || full.data.status !== "active" || full.data.sms_opt_out_at) return null;
  return normalizePhoneE164(full.data.phone_e164 ?? "");
}

async function audience(barnId: string) {
  const ids = new Set<string>(await barnWatchMemberIds(barnId));
  for (const id of await barnWatchViewerIds(barnId)) ids.add(id);
  const kept: string[] = [];
  for (const id of ids) {
    if (await barnWatchIsCurrentMember(id, barnId)) kept.push(id);
  }
  return kept;
}

async function onCallAudience(barnId: string) {
  const listed = await getOnCallList(barnId);
  const source = listed.length ? listed : await barnWatchMemberIds(barnId);
  const kept: string[] = [];
  for (const id of source) {
    if (await barnWatchIsCurrentMember(id, barnId)) kept.push(id);
  }
  return kept;
}

function step(name: string, ok: boolean, detail: string): DryRunStep {
  return { name, ok, detail };
}

export async function runBarnWatchDryRun(input: {
  barnId: string;
  cameraId?: string;
  type?: string;
  severity?: string;
  eventBody?: unknown;
}) {
  const steps: DryRunStep[] = [];
  const cameraId = input.cameraId || cameraForBarn(input.barnId, "foalingstall1")?.id || "stall-1";
  const camera = cameraForBarn(input.barnId, cameraId);
  const type = input.type || "down_long";
  const requestedSeverity = input.severity || "critical";
  const eventBody = input.eventBody ?? {
    id: `dry-run-${randomUUID()}`,
    ts: new Date().toISOString(),
    camera: cameraId,
    type,
    severity: requestedSeverity,
    details: { dryRun: true },
  };

  const parsed = parseDeviceEvent(eventBody);
  steps.push(step("ingest", parsed.ok && Boolean(camera), parsed.ok ? `accepted ${parsed.event.type} for ${parsed.event.camera}` : parsed.error));
  if (!parsed.ok || !camera) {
    return finish(input.barnId, cameraId, type, requestedSeverity, steps, [], [], { push: null, sms: null, call: null });
  }

  const severity = applySeverityOverride(input.barnId, parsed.event.camera, parsed.event.type, parsed.event.severity);
  const escalate = startsEscalation(parsed.event.type, severity) || severity === "critical";
  steps.push(step("severity", true, `${parsed.event.type} -> ${severity}${escalate ? " escalate" : " no escalate"}`));

  const members = await audience(input.barnId);
  const onCall = await onCallAudience(input.barnId);
  const callRecipients = await barnWatchCallRecipients(input.barnId);
  const recipients: DryRunRecipient[] = [];
  for (const userId of onCall.length ? onCall : members) {
    const prefs = await getAlertPrefs(input.barnId, userId);
    recipients.push({
      userId,
      inApp: prefs.inApp,
      sms: prefs.sms,
      call: prefs.call,
      phone: await phoneFor(userId),
    });
  }
  steps.push(step(
    "recipients",
    members.length > 0,
    `${members.length} viewers, on-call ${onCall.join(",") || "barn members"}, call ${callRecipients.join(",") || "none"}`,
  ));

  const title = `Barn Watch dry-run ${parsed.event.type} at ${camera.name}`;
  const link = liveViewPath(input.barnId, parsed.event.camera);
  const pushPayload = {
    title,
    body: `${camera.name} reported ${parsed.event.type}.`,
    tag: `barn-watch-dry-run-${input.barnId}`,
    url: link,
    kind: "alert",
    dryRun: true,
  };
  const pushTargets = recipients.filter((row) => row.inApp);
  steps.push(step(
    "push_payload",
    true,
    barnWatchVapid()
      ? `built push for ${pushTargets.length} opted-in recipients`
      : `built push for ${pushTargets.length} opted-in recipients; VAPID not configured`,
  ));

  const smsTo = recipients.filter((row) => row.sms && row.phone);
  const smsPayload = smsTo[0]
    ? {
        to: smsTo[0].phone,
        from: normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "") ?? process.env.TELNYX_FROM_NUMBER ?? null,
        text: `${title}. Reply SEEN or 1.`.slice(0, 320),
        messaging_profile_id: (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim() || null,
        dryRun: true,
      }
    : null;
  steps.push(step(
    "sms_payload",
    true,
    smsPayload
      ? `built SMS for ${smsTo.length} opted-in on-call recipients`
      : "no SMS recipient with a phone and sms alerts on",
  ));

  const callTo: DryRunRecipient[] = [];
  for (const userId of callRecipients) {
    const prefs = await getAlertPrefs(input.barnId, userId);
    const phone = await phoneFor(userId);
    if (prefs.call && phone) callTo.push({ userId, inApp: prefs.inApp, sms: prefs.sms, call: prefs.call, phone });
  }
  const callPayload = callTo[0]
    ? {
        connection_id: (process.env.TELNYX_VOICE_CONNECTION_ID || process.env.TELNYX_CONNECTION_ID || "").trim() || null,
        to: callTo[0].phone,
        from: normalizePhoneE164(voiceFromNumber()) ?? voiceFromNumber() ?? null,
        webhook_url: barnWatchCallWebhookUrl(),
        webhook_url_method: "POST",
        dryRun: true,
      }
    : null;
  steps.push(step(
    "call_payload",
    true,
    callPayload
      ? `built call for ${callTo.length} opted-in call recipients from live recipient resolution`
      : "no call recipient with a phone and call alerts on",
  ));

  const smsRequest = smsPayload
    ? {
        url: "https://api.telnyx.com/v2/messages",
        method: "POST",
        headers: { Authorization: telnyxSmsConfigured() ? "Bearer [redacted]" : "Bearer [missing]", "Content-Type": "application/json" },
        body: smsPayload,
      }
    : null;
  const callRequest = callPayload
    ? {
        url: "https://api.telnyx.com/v2/calls",
        method: "POST",
        headers: { Authorization: voiceApiKey() ? "Bearer [redacted]" : "Bearer [missing]", "Content-Type": "application/json" },
        body: callPayload,
      }
    : null;
  steps.push(step(
    "telnyx_request",
    true,
    `constructed ${smsRequest ? "SMS" : "no SMS"} and ${callRequest ? "call" : "no call"} requests; provider send stubbed`,
  ));
  steps.push(step("provider_send", true, "stubbed; no SMS, call, or push was sent"));
  steps.push(step("calls_configured", true, callsConfigured() ? "voice settings present" : "voice settings incomplete; live calls would skip"));

  return finish(input.barnId, parsed.event.camera, parsed.event.type, severity, steps, recipients, onCall, {
    push: pushPayload,
    sms: smsPayload,
    call: callPayload,
  });
}

function finish(
  barnId: string,
  cameraId: string,
  type: string,
  severity: string,
  steps: DryRunStep[],
  recipients: DryRunRecipient[],
  onCall: string[],
  payloads: DryRunResult["payloads"],
): DryRunResult {
  return {
    ok: steps.every((row) => row.ok),
    dryRun: true,
    sent: false,
    barnId,
    cameraId,
    type,
    severity,
    steps,
    recipients,
    onCall,
    payloads,
  };
}
