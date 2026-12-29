/**
 * Team-wide foaling alerts. Push, Stayblz DM, email, and SMS run independently.
 * One channel failing never blocks the others. Transient failures retry once.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { sendNotice } from "./notify";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml } from "./transactionalEmail";
import { sendAlertSms } from "./alertSms";
import { siteOrigin } from "./site";
import { cameraTimeouts, sleep, withTimeout } from "./reproCameraTimeout";
import { isUuid } from "../middleware/stable";

export type AlertRecipient = {
  userId: string | null;
  email: string | null;
  phone: string | null;
  name: string;
};

export type ChannelName = "push" | "dm" | "email" | "sms";

export type ChannelResult = {
  attempted: number;
  sent: number;
  failed: number;
  skipped: number;
  errors: string[];
};

export type FanoutResult = {
  recipients: number;
  notified: number;
  channels: Record<ChannelName, ChannelResult>;
};

export type AlertSenders = {
  push: (input: { userIds: string[]; title: string; body: string; link: string; ref: string }) => Promise<{ sent: number; error?: string }>;
  dm: (input: { stableId: string; userIds: string[]; title: string; body: string }) => Promise<{ sent: number; error?: string }>;
  email: (input: { to: string; title: string; body: string; link: string }) => Promise<{ sent: boolean; skipped?: boolean; error?: string }>;
  sms: (input: { to: string; text: string }) => Promise<{ sent: boolean; skipped?: boolean; error?: string }>;
};

const emptyChannel = (): ChannelResult => ({ attempted: 0, sent: 0, failed: 0, skipped: 0, errors: [] });

function clipError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error ?? "failed");
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}

async function defaultPush(input: { userIds: string[]; title: string; body: string; link: string; ref: string }) {
  const result = await sendNotice({
    kind: "reproduction",
    to: input.userIds,
    actor: null,
    title: input.title,
    body: input.body,
    link: input.link,
    ref: input.ref,
  });
  if (!result.saved && input.userIds.length) return { sent: 0, error: "push_not_saved" };
  return { sent: result.saved };
}

async function defaultDm(input: { stableId: string; userIds: string[]; title: string; body: string }) {
  const { data: stable } = await supabase.from("member_stables").select("owner_id").eq("id", input.stableId).maybeSingle();
  const ownerId = typeof stable?.owner_id === "string" ? stable.owner_id : null;
  if (!ownerId) return { sent: 0, error: "no_stable_owner" };
  const { data: chats } = await supabase
    .from("member_conversations")
    .select("id,title,member_ids,created_by")
    .eq("stable_id", input.stableId)
    .order("last_message_at", { ascending: false })
    .limit(20);
  const chat = (chats ?? []).find((row) => Array.isArray(row.member_ids) && row.member_ids.includes(ownerId)) ?? (chats ?? [])[0];
  if (!chat?.id) return { sent: 0, error: "no_team_chat" };
  const body = `${input.title}. ${input.body}`.slice(0, 3900);
  const { data, error } = await supabase.rpc("chat_send", {
    p_kind: "team",
    p_user: ownerId,
    p_stable: input.stableId,
    p_conversation: chat.id,
    p_display: "Stayblz Foaling Watch",
    p_body: body,
    p_client: randomUUID(),
    p_reply: null,
    p_attachment: null,
    p_forwarded: false,
  });
  if (error || !data) return { sent: 0, error: clipError(error?.message ?? "dm_failed") };
  return { sent: input.userIds.length || 1 };
}

async function defaultEmail(input: { to: string; title: string; body: string; link: string }) {
  const result = await sendTransactionalEmail({
    to: input.to,
    subject: input.title,
    text: `${input.body}\n\n${siteOrigin()}${input.link}`,
    html: stayblzEmailHtml({
      preview: input.body,
      kicker: "Foaling Watch",
      title: input.title,
      bodyHtml: `<p>${escapeHtml(input.body)}</p>`,
      buttonLabel: "Open Foaling Watch",
      buttonUrl: `${siteOrigin()}${input.link}`,
      footer: "A team member should acknowledge this alert in Stayblz when heading to the barn.",
    }),
  });
  if (result.sent) return { sent: true };
  if (result.reason === "off" || result.reason === "test") return { sent: false, skipped: true, error: result.reason };
  return { sent: false, error: result.reason ?? "email_failed" };
}

async function defaultSms(input: { to: string; text: string }) {
  const result = await sendAlertSms({ to: input.to, text: input.text });
  if (result.sent) return { sent: true };
  if (result.reason === "off" || result.reason === "test") return { sent: false, skipped: true, error: result.reason };
  return { sent: false, error: result.reason ?? "sms_failed" };
}

const defaultSenders: AlertSenders = { push: defaultPush, dm: defaultDm, email: defaultEmail, sms: defaultSms };
let senders: AlertSenders = defaultSenders;
export function useReproCameraAlertSenders(next: AlertSenders | null) {
  senders = next ?? defaultSenders;
}

async function retryOnce<T>(label: string, work: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  const timeoutMs = cameraTimeouts().channelTimeoutMs;
  try {
    const first = await withTimeout(work(), timeoutMs, label);
    if (ok(first)) return first;
  } catch {
    /* retry below */
  }
  await sleep(cameraTimeouts().retryBackoffMs);
  return withTimeout(work(), timeoutMs, label);
}

function missingAlertTable(error: { code?: string; message?: string } | null | undefined) {
  if (!error) return false;
  if (schemaMissing(error)) return true;
  return /repro_alert_recipients/i.test(String(error.message ?? ""));
}

export async function loadAlertRecipients(stableId: string, alertAllTeam: boolean): Promise<AlertRecipient[]> {
  const byKey = new Map<string, AlertRecipient>();
  const add = (row: AlertRecipient) => {
    const keys = [row.userId, row.email?.toLowerCase() ?? null, row.phone].filter(Boolean) as string[];
    if (!keys.length) return;
    const existing = keys.map((key) => byKey.get(key)).find(Boolean);
    const merged: AlertRecipient = {
      userId: row.userId ?? existing?.userId ?? null,
      email: row.email ?? existing?.email ?? null,
      phone: row.phone ?? existing?.phone ?? null,
      name: row.name || existing?.name || "Team member",
    };
    for (const key of [merged.userId, merged.email?.toLowerCase() ?? null, merged.phone].filter(Boolean) as string[]) {
      byKey.set(key, merged);
    }
  };

  const [{ data: members }, { data: stable }] = await Promise.all([
    supabase.from("stable_memberships").select("user_id,display_name,role").eq("stable_id", stableId),
    supabase.from("member_stables").select("owner_id,name").eq("id", stableId).maybeSingle(),
  ]);
  const memberRows = (members ?? []) as { user_id: string; display_name?: string; role?: string }[];
  const wanted = alertAllTeam ? memberRows : memberRows.filter((row) => row.role === "owner" || row.role === "manager");
  const userIds = [...new Set(wanted.map((row) => row.user_id).filter((id) => isUuid(id)))];
  if (stable?.owner_id && isUuid(stable.owner_id) && !userIds.includes(stable.owner_id)) userIds.push(stable.owner_id);

  if (userIds.length) {
    const { data: accounts } = await supabase.from("accounts").select("id,email,phone_e164,first_name,last_name,status").in("id", userIds);
    const accountById = new Map((accounts ?? []).map((row) => [row.id as string, row]));
    for (const id of userIds) {
      const account = accountById.get(id);
      if (account && account.status && account.status !== "active") continue;
      const member = wanted.find((row) => row.user_id === id);
      add({
        userId: id,
        email: typeof account?.email === "string" ? account.email : null,
        phone: typeof account?.phone_e164 === "string" ? account.phone_e164 : null,
        name: member?.display_name || [account?.first_name, account?.last_name].filter(Boolean).join(" ") || "Team member",
      });
    }
  }

  try {
    const extra = await supabase.from("repro_alert_recipients").select("*").eq("stable_id", stableId);
    if (extra.error) {
      if (!missingAlertTable(extra.error)) warnOnce("repro-alert-recipients", "[repro] extra foaling alert recipients could not be read.");
    } else {
      for (const row of extra.data ?? []) {
        if (row.enabled === false || row.active === false || row.is_active === false) continue;
        add({
          userId: isUuid(row.user_id) ? row.user_id : null,
          email: typeof row.backup_email === "string" ? row.backup_email : typeof row.email === "string" ? row.email : null,
          phone: typeof row.backup_phone === "string" ? row.backup_phone : typeof row.phone === "string" ? row.phone : typeof row.phone_e164 === "string" ? row.phone_e164 : null,
          name: typeof row.name === "string" ? row.name : typeof row.display_name === "string" ? row.display_name : "Alert recipient",
        });
      }
    }
  } catch (error) {
    if (!missingAlertTable(error as { message?: string })) warnOnce("repro-alert-recipients", "[repro] extra foaling alert recipients could not be read.");
  }

  const unique: AlertRecipient[] = [];
  const seen = new Set<string>();
  for (const row of byKey.values()) {
    const key = row.userId || row.email?.toLowerCase() || row.phone || "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

export async function fanoutFoalingAlert(input: {
  stableId: string;
  cameraId: string;
  eventId: string;
  title: string;
  body: string;
  alertAllTeam: boolean;
  ref: string;
  email?: boolean;
}): Promise<FanoutResult> {
  const recipients = await loadAlertRecipients(input.stableId, input.alertAllTeam);
  const userIds = recipients.map((row) => row.userId).filter((id): id is string => Boolean(id));
  const link = `/reproduction?camera=${input.cameraId}&event=${input.eventId}`;
  const channels: Record<ChannelName, ChannelResult> = {
    push: emptyChannel(),
    dm: emptyChannel(),
    email: emptyChannel(),
    sms: emptyChannel(),
  };

  const tasks = [
    (async () => {
      channels.push.attempted = userIds.length;
      if (!userIds.length) return;
      try {
        const result = await retryOnce("Push alert", () => senders.push({ userIds, title: input.title, body: input.body, link, ref: input.ref }), (value) => value.sent > 0);
        channels.push.sent = result.sent;
        channels.push.failed = Math.max(0, userIds.length - result.sent);
        if (result.error) channels.push.errors.push(result.error);
      } catch (error) {
        channels.push.failed = userIds.length;
        channels.push.errors.push(clipError(error));
      }
    })(),
    (async () => {
      channels.dm.attempted = userIds.length;
      if (!userIds.length) return;
      try {
        const result = await retryOnce("Stayblz DM", () => senders.dm({ stableId: input.stableId, userIds, title: input.title, body: input.body }), (value) => value.sent > 0);
        channels.dm.sent = result.sent;
        channels.dm.failed = result.sent > 0 ? 0 : userIds.length;
        if (result.error) channels.dm.errors.push(result.error);
      } catch (error) {
        channels.dm.failed = userIds.length;
        channels.dm.errors.push(clipError(error));
      }
    })(),
    (async () => {
      if (input.email === false) {
        channels.email.skipped = recipients.length;
        return;
      }
      for (const recipient of recipients) {
        if (!recipient.email) {
          channels.email.skipped++;
          continue;
        }
        channels.email.attempted++;
        try {
          const result = await retryOnce(
            "Email alert",
            () => senders.email({ to: recipient.email!, title: input.title, body: input.body, link }),
            (value) => value.sent || Boolean(value.skipped),
          );
          if (result.sent) channels.email.sent++;
          else if (result.skipped) channels.email.skipped++;
          else {
            channels.email.failed++;
            if (result.error) channels.email.errors.push(result.error);
          }
        } catch (error) {
          channels.email.failed++;
          channels.email.errors.push(clipError(error));
        }
      }
    })(),
    (async () => {
      for (const recipient of recipients) {
        if (!recipient.phone) {
          channels.sms.skipped++;
          continue;
        }
        channels.sms.attempted++;
        try {
          const result = await retryOnce(
            "SMS alert",
            () => senders.sms({ to: recipient.phone!, text: `${input.title}. ${input.body}` }),
            (value) => value.sent || Boolean(value.skipped),
          );
          if (result.sent) channels.sms.sent++;
          else if (result.skipped) channels.sms.skipped++;
          else {
            channels.sms.failed++;
            if (result.error) channels.sms.errors.push(result.error);
          }
        } catch (error) {
          channels.sms.failed++;
          channels.sms.errors.push(clipError(error));
        }
      }
    })(),
  ];

  await Promise.allSettled(tasks);
  const notified = Math.max(channels.push.sent, channels.dm.sent, channels.email.sent, channels.sms.sent, 0);
  return { recipients: recipients.length, notified, channels };
}

export function alertTitle(kind: "foaling" | "test" | "offline" | "obstructed" | "ai" | "repeat", mareName?: string | null) {
  const mare = mareName ? ` for ${mareName}` : "";
  if (kind === "test") return "[TEST] AI Foaling Watch Alert";
  if (kind === "offline") return `Foaling camera offline${mare}`;
  if (kind === "obstructed") return `Foaling camera blocked or dark${mare}`;
  if (kind === "ai") return `Foaling camera AI watch failed${mare}`;
  if (kind === "repeat") return `Still foaling — heading to the barn?${mare}`;
  return `Mare may be foaling${mare}`;
}
