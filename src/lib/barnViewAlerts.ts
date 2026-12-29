/**
 * Barn View alerts. Push, Stayblz message, email, and Telnyx SMS run independently.
 * Recipients are barn managers plus people granted can_receive_alerts on that camera.
 * Billing paywalls stay non-blocking.
 */
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { sendNotice } from "./notify";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml } from "./transactionalEmail";
import { sendAlertSms } from "./alertSms";
import { siteOrigin } from "./site";
import { barnViewTimeouts, sleep, withTimeout } from "./barnViewTimeout";
import { isUuid } from "../middleware/stable";
import { BARN_VIEW_DISCLAIMER } from "./barnViewFlag";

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
  email: (input: { to: string; title: string; body: string; link: string; snapshotUrl?: string | null }) => Promise<{ sent: boolean; skipped?: boolean; error?: string }>;
  sms: (input: { to: string; text: string; snapshotUrl?: string | null }) => Promise<{ sent: boolean; skipped?: boolean; error?: string }>;
};

const emptyChannel = (): ChannelResult => ({ attempted: 0, sent: 0, failed: 0, skipped: 0, errors: [] });

function clipError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error ?? "failed");
  return text.replace(/\s+/g, " ").trim().slice(0, 180);
}

/** Paywall hook stays present and non-blocking. enforce_paywalls is untouched. */
export function barnViewPaywallAllows(_stableId: string) {
  return true;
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
    p_display: "Stayblz Barn View",
    p_body: body,
    p_client: randomUUID(),
    p_reply: null,
    p_attachment: null,
    p_forwarded: false,
  });
  if (error || !data) return { sent: 0, error: clipError(error?.message ?? "dm_failed") };
  return { sent: input.userIds.length || 1 };
}

async function defaultEmail(input: { to: string; title: string; body: string; link: string; snapshotUrl?: string | null }) {
  const snap = input.snapshotUrl ? `<p><img src="${escapeHtml(input.snapshotUrl)}" alt="Barn camera snapshot" /></p>` : "";
  const result = await sendTransactionalEmail({
    to: input.to,
    subject: input.title,
    text: `${input.body}\n\n${BARN_VIEW_DISCLAIMER}\n\n${siteOrigin()}${input.link}${input.snapshotUrl ? `\nSnapshot: ${input.snapshotUrl}` : ""}`,
    html: stayblzEmailHtml({
      preview: input.body,
      kicker: "Barn View",
      title: input.title,
      bodyHtml: `<p>${escapeHtml(input.body)}</p>${snap}<p>${escapeHtml(BARN_VIEW_DISCLAIMER)}</p>`,
      buttonLabel: "Open Barn View",
      buttonUrl: `${siteOrigin()}${input.link}`,
      footer: BARN_VIEW_DISCLAIMER,
    }),
  });
  if (result.sent) return { sent: true };
  if (result.reason === "off" || result.reason === "test") return { sent: false, skipped: true, error: result.reason };
  return { sent: false, error: result.reason ?? "email_failed" };
}

async function defaultSms(input: { to: string; text: string; snapshotUrl?: string | null }) {
  const text = input.snapshotUrl ? `${input.text} Snapshot: ${input.snapshotUrl}` : input.text;
  const result = await sendAlertSms({ to: input.to, text });
  if (result.sent) return { sent: true };
  if (result.reason === "off" || result.reason === "test") return { sent: false, skipped: true, error: result.reason };
  return { sent: false, error: result.reason ?? "sms_failed" };
}

const defaultSenders: AlertSenders = { push: defaultPush, dm: defaultDm, email: defaultEmail, sms: defaultSms };
let senders: AlertSenders = defaultSenders;
export function useBarnViewAlertSenders(next: AlertSenders | null) {
  senders = next ?? defaultSenders;
}

async function retryOnce<T>(label: string, work: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  const timeoutMs = barnViewTimeouts().channelTimeoutMs;
  try {
    const first = await withTimeout(work(), timeoutMs, label);
    if (ok(first)) return first;
  } catch {
    /* retry below */
  }
  await sleep(barnViewTimeouts().retryBackoffMs);
  return withTimeout(work(), timeoutMs, label);
}

export async function loadBarnAlertRecipients(stableId: string, cameraId: string): Promise<AlertRecipient[]> {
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

  const [{ data: members }, { data: stable }, grants, links] = await Promise.all([
    supabase.from("stable_memberships").select("user_id,display_name,role").eq("stable_id", stableId),
    supabase.from("member_stables").select("owner_id,name").eq("id", stableId).maybeSingle(),
    supabase.from("camera_access_grants").select("grantee_user_id,can_receive_alerts").eq("camera_id", cameraId),
    supabase.from("barn_camera_horses").select("horse_id").eq("camera_id", cameraId),
  ]);
  const memberRows = (members ?? []) as { user_id: string; display_name?: string; role?: string }[];
  const wantedIds = new Set<string>();
  for (const row of memberRows) {
    if ((row.role === "owner" || row.role === "manager") && isUuid(row.user_id)) wantedIds.add(row.user_id);
  }
  if (stable?.owner_id && isUuid(stable.owner_id)) wantedIds.add(stable.owner_id);
  for (const grant of grants.data ?? []) {
    if (grant.can_receive_alerts !== false && isUuid(grant.grantee_user_id)) wantedIds.add(grant.grantee_user_id);
  }
  const horseIds = [...new Set((links.data ?? []).map((row) => row.horse_id).filter((id): id is string => isUuid(id)))];
  if (horseIds.length) {
    const [owners, coowners, care, membersByOwner, membersById] = await Promise.all([
      supabase.from("owner_horses").select("id,owner_id").in("id", horseIds),
      supabase.from("owner_horse_members").select("horse_id,account_id,status").in("horse_id", horseIds).eq("status", "accepted"),
      supabase.from("care_providers").select("horse_id,member_horse_id,account_id,provider_type,status").eq("status", "active").in("provider_type", ["trainer", "vet"]),
      supabase.from("member_horses").select("id,owner_horse_id").eq("stable_id", stableId).in("owner_horse_id", horseIds),
      supabase.from("member_horses").select("id,owner_horse_id").eq("stable_id", stableId).in("id", horseIds),
    ]);
    for (const row of owners.data ?? []) if (isUuid(row.owner_id)) wantedIds.add(row.owner_id);
    for (const row of coowners.data ?? []) if (isUuid(row.account_id)) wantedIds.add(row.account_id);
    const linked = new Set(horseIds);
    for (const row of membersByOwner.data ?? []) {
      if (isUuid(row.id)) linked.add(row.id);
      if (isUuid(row.owner_horse_id)) linked.add(row.owner_horse_id);
    }
    for (const row of membersById.data ?? []) {
      if (isUuid(row.owner_horse_id)) linked.add(row.owner_horse_id);
    }
    for (const row of care.data ?? []) {
      if (!isUuid(row.account_id)) continue;
      if (linked.has(String(row.horse_id)) || linked.has(String(row.member_horse_id ?? ""))) wantedIds.add(row.account_id);
    }
    const ownerHorseIds = [...linked];
    if (ownerHorseIds.length) {
      const extraOwners = await supabase.from("owner_horses").select("owner_id").in("id", ownerHorseIds);
      for (const row of extraOwners.data ?? []) if (isUuid(row.owner_id)) wantedIds.add(row.owner_id);
    }
  }
  const userIds = [...wantedIds];
  if (userIds.length) {
    const { data: accounts } = await supabase.from("accounts").select("id,email,phone_e164,first_name,last_name,status").in("id", userIds);
    const accountById = new Map((accounts ?? []).map((row) => [row.id as string, row]));
    for (const id of userIds) {
      const account = accountById.get(id);
      if (account && account.status && account.status !== "active") continue;
      const member = memberRows.find((row) => row.user_id === id);
      add({
        userId: id,
        email: typeof account?.email === "string" ? account.email : null,
        phone: typeof account?.phone_e164 === "string" ? account.phone_e164 : null,
        name: member?.display_name || [account?.first_name, account?.last_name].filter(Boolean).join(" ") || "Team member",
      });
    }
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

export async function fanoutBarnAlert(input: {
  stableId: string;
  cameraId: string;
  eventId: string;
  title: string;
  body: string;
  snapshotUrl?: string | null;
  ref: string;
  email?: boolean;
}): Promise<FanoutResult> {
  if (!barnViewPaywallAllows(input.stableId)) {
    return { recipients: 0, notified: 0, channels: { push: emptyChannel(), dm: emptyChannel(), email: emptyChannel(), sms: emptyChannel() } };
  }
  const recipients = await loadBarnAlertRecipients(input.stableId, input.cameraId);
  const userIds = recipients.map((row) => row.userId).filter((id): id is string => Boolean(id));
  const link = `/barn-view?camera=${input.cameraId}&event=${input.eventId}`;
  const body = `${input.body} ${BARN_VIEW_DISCLAIMER}`.trim();
  const channels: Record<ChannelName, ChannelResult> = {
    push: emptyChannel(),
    dm: emptyChannel(),
    email: emptyChannel(),
    sms: emptyChannel(),
  };

  await Promise.allSettled([
    (async () => {
      channels.push.attempted = userIds.length;
      if (!userIds.length) return;
      try {
        const result = await retryOnce("Push alert", () => senders.push({ userIds, title: input.title, body, link, ref: input.ref }), (value) => value.sent > 0);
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
        const result = await retryOnce("Stayblz message", () => senders.dm({ stableId: input.stableId, userIds, title: input.title, body }), (value) => value.sent > 0);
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
            () => senders.email({ to: recipient.email!, title: input.title, body, link, snapshotUrl: input.snapshotUrl }),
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
            () => senders.sms({ to: recipient.phone!, text: `${input.title}. ${body}`, snapshotUrl: input.snapshotUrl }),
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
  ]);

  const notified = Math.max(channels.push.sent, channels.dm.sent, channels.email.sent, channels.sms.sent, 0);
  return { recipients: recipients.length, notified, channels };
}

export function barnAlertTitle(kind: "watch" | "offline" | "repeat" | "ai", cameraName: string, watchMode: string) {
  if (kind === "offline") return `Barn camera offline: ${cameraName}`;
  if (kind === "ai") return `Barn View AI watch failed: ${cameraName}`;
  if (kind === "repeat") return `Still needs a check: ${cameraName}`;
  if (watchMode === "foaling") return `Foaling watch alert: ${cameraName}`;
  if (watchMode === "sick_colic") return `Sick / colic watch alert: ${cameraName}`;
  if (watchMode === "stall_safety") return `Stall safety alert: ${cameraName}`;
  return `Barn View alert: ${cameraName}`;
}
