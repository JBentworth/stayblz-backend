/**
 * Barn Office → Stayblz. A client is shown as a member when they are already linked, or when exactly one
 * active Stayblz account has the same email or the same US phone. An invite is stored and, only when the
 * barn calls the invite route, optionally emailed or texted. Listing or saving a client never sends anything.
 *
 * The member page on the website is /community/people/:id (pages/MemberProfile.tsx). Stayblz accounts have
 * an email sign-in and no public handle, so handle stays null.
 *
 * Migration 202612280001_billing_client_stayblz_invites.sql is not applied by deploy. Missing tables and
 * columns leave member and invite null and do not fail the request.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { PRODUCTION_SITE } from "./site";
import { schemaMissing, warnOnce } from "./schemaGap";
import { isUuid } from "../middleware/stable";
import { deliverText, SmsError } from "./smsDelivery";
import { normalizeUsPhoneE164, smsAvailable } from "./sms";
import { escapeHtml, sendTransactionalEmail, stayblzEmailHtml } from "./transactionalEmail";
import { allLimited } from "./limitConcurrency";

export type InviteChannel = "link" | "email" | "sms";

export type StayblzMember = {
  userId: string;
  displayName: string;
  username: string | null;
  handle: null;
  avatarUrl: string | null;
  profilePath: string;
};

export type StayblzInvite = {
  status: "pending" | "accepted";
  inviteUrl: string;
  invitedAt: string;
  channel: InviteChannel;
};

type ClientRef = { id: unknown; email?: unknown; phone?: unknown };

type Contact = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  status: string;
  phoneDigits: string;
};

type InviteRow = {
  id: string;
  client_id: string;
  stable_id?: string;
  token: string;
  channel: string;
  invited_at: string;
  accepted_at: string | null;
  accepted_user_id?: string | null;
};

const TOKEN_RE = /^[0-9a-f]{64}$/;

export function clientInviteToken(value: unknown): string | null {
  return typeof value === "string" && TOKEN_RE.test(value) ? value : null;
}

/** The website path for a member profile. Same route the Members directory and new-member alerts use. */
export function memberProfilePath(userId: string) {
  return `/community/people/${userId}`;
}

export function clientInviteUrl(token: string) {
  return `${PRODUCTION_SITE}/invite/client/${token}`;
}

/** Ten-digit US national number, or null when it is not a US phone. */
export function usPhoneDigits(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(/\D/g, "");
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9][0-9]{9}$/.test(national) ? national : null;
}

function normEmail(value: unknown): string {
  if (typeof value !== "string") return "";
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : "";
}

function firstName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const first = value.trim().split(/\s+/)[0] ?? "";
  return first ? first.slice(0, 80) : null;
}

function missingSchema(error: { code?: string; message?: string } | null | undefined) {
  if (!schemaMissing(error)) return false;
  warnOnce("client-invites", "[client-invite] stayblz invite columns are not available yet (migration not applied)");
  return true;
}

function asContacts(data: unknown): Contact[] {
  const value = typeof data === "string" ? JSON.parse(data) : data;
  if (!Array.isArray(value)) return [];
  return value.map((row) => ({
    id: String(row?.id ?? ""),
    email: normEmail(row?.email),
    firstName: String(row?.firstName ?? row?.first_name ?? ""),
    lastName: String(row?.lastName ?? row?.last_name ?? ""),
    status: String(row?.status ?? ""),
    phoneDigits: usPhoneDigits(String(row?.phoneDigits ?? "")) ?? (typeof row?.phoneDigits === "string" && /^[2-9][0-9]{9}$/.test(row.phoneDigits) ? row.phoneDigits : ""),
  })).filter((row) => isUuid(row.id));
}

/** One contact per key. Two accounts sharing an email or a phone are not a match. */
function uniqueIndex(rows: Contact[], key: (row: Contact) => string) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const value = key(row);
    if (!value) continue;
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  const out = new Map<string, Contact>();
  for (const row of rows) {
    const value = key(row);
    if (value && counts.get(value) === 1) out.set(value, row);
  }
  return out;
}

async function contactsFor(emails: string[], phones: string[]): Promise<Contact[]> {
  if (!emails.length && !phones.length) return [];
  const rpc = await supabase.rpc("billing_user_contacts_json", {
    p_emails: emails.slice(0, 1000).join(","),
    p_phones: phones.slice(0, 1000).join(","),
  });
  if (!rpc.error) return asContacts(rpc.data).filter((row) => row.status === "active");
  if (!missingSchema(rpc.error)) throw rpc.error;
  if (!emails.length) return [];
  const accounts = await supabase.from("accounts").select("id,email,first_name,last_name,status").in("email", emails).eq("status", "active");
  if (accounts.error) {
    if (missingSchema(accounts.error)) return [];
    throw accounts.error;
  }
  return asContacts(accounts.data).filter((row) => row.status === "active");
}

async function accountsById(ids: string[]): Promise<Contact[]> {
  if (!ids.length) return [];
  const { data, error } = await supabase.from("accounts").select("id,email,first_name,last_name,status").in("id", ids);
  if (error) {
    if (missingSchema(error)) return [];
    throw error;
  }
  return asContacts(data);
}

async function avatarUrls(ids: string[]) {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { data, error } = await supabase.from("account_avatars").select("account_id,path").in("account_id", ids);
  if (error) {
    if (missingSchema(error)) return out;
    throw error;
  }
  for (const row of data ?? []) {
    const id = String(row.account_id ?? "");
    const path = String(row.path ?? "");
    const version = path.slice(path.lastIndexOf("/") + 1);
    if (isUuid(id) && version) out.set(id, `/api/avatars/${id}/${version}`);
  }
  return out;
}

function toMember(account: Contact, avatars: Map<string, string>): StayblzMember {
  const username = account.email || null;
  return {
    userId: account.id,
    displayName: `${account.firstName} ${account.lastName}`.replace(/\s+/g, " ").trim() || "Stayblz member",
    username,
    handle: null,
    avatarUrl: avatars.get(account.id) ?? null,
    profilePath: memberProfilePath(account.id),
  };
}

function toInvite(row: InviteRow): StayblzInvite | null {
  if (!clientInviteToken(row.token)) return null;
  const channel: InviteChannel = row.channel === "email" || row.channel === "sms" ? row.channel : "link";
  return {
    status: row.accepted_at ? "accepted" : "pending",
    inviteUrl: clientInviteUrl(row.token),
    invitedAt: row.invited_at,
    channel,
  };
}

function pickInvite(rows: InviteRow[]): InviteRow | null {
  if (!rows.length) return null;
  const pending = rows.filter((row) => !row.accepted_at);
  const pool = pending.length ? pending : rows;
  return [...pool].sort((a, b) => String(b.invited_at).localeCompare(String(a.invited_at)))[0] ?? null;
}

function contactMatch(email: string, phone: string, byEmail: Map<string, Contact>, byPhone: Map<string, Contact>) {
  const emailHit = email ? byEmail.get(email) : undefined;
  const phoneHit = phone ? byPhone.get(phone) : undefined;
  if (emailHit && phoneHit && emailHit.id !== phoneHit.id) return null;
  return emailHit ?? phoneHit ?? null;
}

export async function decorateClients<T extends ClientRef>(stableId: string, clients: T[]) {
  const empty = clients.map((client) => ({ ...client, stayblzMember: null as StayblzMember | null, stayblzInvite: null as StayblzInvite | null }));
  if (!clients.length || !isUuid(stableId)) return empty;
  const ids = clients.map((client) => client.id).filter(isUuid);
  if (!ids.length) return empty;

  // SB-079: the stored links, the invites, and the email/phone account match do not depend on each other,
  // so they go out together instead of one after another.
  const emails = [...new Set(clients.map((client) => normEmail(client.email)).filter(Boolean))];
  const phones = [...new Set(clients.map((client) => usPhoneDigits(client.phone)).filter((phone): phone is string => !!phone))];
  const [linkedQuery, inviteQuery, found] = await allLimited(2, [
    () => supabase.from("billing_clients").select("id,linked_user_id").in("id", ids).eq("stable_id", stableId),
    () => supabase
      .from("billing_client_invites")
      .select("id,client_id,token,channel,invited_at,accepted_at,accepted_user_id")
      .in("client_id", ids)
      .eq("stable_id", stableId),
    () => contactsFor(emails, phones),
  ]);

  let links = new Map<string, string>();
  if (linkedQuery.error) {
    if (!missingSchema(linkedQuery.error)) throw linkedQuery.error;
  } else {
    links = new Map(
      (linkedQuery.data ?? [])
        .filter((row: { linked_user_id?: string | null }) => isUuid(row.linked_user_id))
        .map((row: { id: string; linked_user_id: string }) => [row.id as string, row.linked_user_id]),
    );
  }

  const invitesByClient = new Map<string, InviteRow[]>();
  if (inviteQuery.error) {
    if (!missingSchema(inviteQuery.error)) throw inviteQuery.error;
  } else {
    for (const row of (inviteQuery.data ?? []) as InviteRow[]) {
      const list = invitesByClient.get(row.client_id) ?? [];
      list.push(row);
      invitesByClient.set(row.client_id, list);
    }
  }

  const linkedIds = [...new Set([...links.values()].filter((id) => !found.some((row) => row.id === id)))];
  const linkedAccounts = await accountsById(linkedIds);
  const people = [...found, ...linkedAccounts].filter((row) => row.status === "active");
  const byId = new Map(people.map((row) => [row.id, row]));
  const byEmail = uniqueIndex(found.filter((row) => row.status === "active"), (row) => row.email);
  const byPhone = uniqueIndex(found.filter((row) => row.status === "active"), (row) => row.phoneDigits);
  const avatars = await avatarUrls([...byId.keys()]);

  return clients.map((client) => {
    const id = typeof client.id === "string" ? client.id : "";
    const linkedId = links.get(id);
    const linked = linkedId ? byId.get(linkedId) : undefined;
    // A stored link is the member. A suspended or missing account stays null instead of guessing from the email.
    const matched = linkedId ? linked ?? null : contactMatch(normEmail(client.email), usPhoneDigits(client.phone) ?? "", byEmail, byPhone);
    const invite = pickInvite(invitesByClient.get(id) ?? []);
    return {
      ...client,
      stayblzMember: matched ? toMember(matched, avatars) : null,
      stayblzInvite: invite ? toInvite(invite) : null,
    };
  });
}

async function stableName(stableId: string) {
  const { data } = await supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle();
  return String(data?.name ?? "").trim() || "Your barn";
}

/**
 * Email for a barn invite. Sent only when the barn calls the invite route with channel "email".
 * Saving a client never emails. A missing address or a mailer that is off still returns the link.
 */
async function emailInvite(input: { email: string; name: string; barn: string; inviteUrl: string }): Promise<{ delivered: boolean; deliveryNote: string }> {
  const email = normEmail(input.email);
  if (!email) return { delivered: false, deliveryNote: "This client has no email address on file. Share the link instead." };
  const who = firstName(input.name) ?? "there";
  const barn = input.barn.trim() || "Your barn";
  const subject = `${barn} invited you to Stayblz`;
  const text = [
    `Hi ${who},`,
    "",
    `${barn} invited you to Stayblz so you can see your horses and bills.`,
    "",
    `Open the invite: ${input.inviteUrl}`,
    "",
    "If you were not expecting this, you can ignore the email.",
  ].join("\n");
  const html = stayblzEmailHtml({
    preview: `${barn} invited you to Stayblz.`,
    kicker: "Invitation",
    title: `${barn} invited you to Stayblz`,
    bodyHtml: `<p style="margin:0 0 18px;font:15px/1.65 'Archivo', 'Helvetica Neue', Helvetica, Arial, sans-serif;color:#2a3332;">Hi ${escapeHtml(who)}, ${escapeHtml(barn)} invited you to Stayblz so you can see your horses and bills.</p>`,
    buttonLabel: "Open the invite",
    buttonUrl: input.inviteUrl,
    footer: "If you were not expecting this, you can ignore the email. No account is created until you accept.",
  });
  const result = await sendTransactionalEmail({ to: email, subject, text, html });
  if (result.sent) return { delivered: true, deliveryNote: "Invite emailed to the client." };
  if (result.reason === "off" || result.reason === "test")
    return { delivered: false, deliveryNote: "Email isn't set up. Share the link instead." };
  return { delivered: false, deliveryNote: "The invite email could not be sent. Share the link instead." };
}

async function deliverInvite(input: {
  channel: InviteChannel;
  stableId: string;
  clientId: string;
  invitedBy: string;
  name: string;
  email: string;
  phone: string;
  inviteUrl: string;
}) {
  if (input.channel === "link") {
    return { delivered: false, deliveryNote: "Nothing was sent. Share this link with your client." };
  }
  if (input.channel === "email") return emailInvite({ email: input.email, name: input.name, barn: await stableName(input.stableId), inviteUrl: input.inviteUrl });
  const phone = normalizeUsPhoneE164(input.phone);
  if (!phone) return { delivered: false, deliveryNote: "This client has no valid US phone number. Share the link instead." };
  if (!smsAvailable()) return { delivered: false, deliveryNote: "Texting isn't set up. Share the link instead." };
  const who = firstName(input.name) ?? "you";
  try {
    await deliverText({
      stableId: input.stableId,
      accountId: input.invitedBy,
      clientId: input.clientId,
      to: phone,
      text: `${await stableName(input.stableId)} invited ${who} to Stayblz. Join: ${input.inviteUrl}`,
    });
    return { delivered: true, deliveryNote: "Text sent." };
  } catch (error) {
    if (error instanceof SmsError) return { delivered: false, deliveryNote: error.message };
    console.error("[client-invite] text was not sent");
    return { delivered: false, deliveryNote: "The text could not be sent. Share the link instead." };
  }
}

export async function createClientInvite(input: {
  stableId: string;
  clientId: string;
  invitedBy: string;
  channel: InviteChannel;
  name: string;
  email: string;
  phone: string;
}) {
  const [decorated] = await decorateClients(input.stableId, [
    { id: input.clientId, email: input.email, phone: input.phone },
  ]);
  if (decorated?.stayblzMember) {
    return {
      ok: false as const,
      status: 409,
      code: "already_member",
      error: "This client already has a Stayblz account.",
      stayblzMember: decorated.stayblzMember,
    };
  }

  const now = new Date().toISOString();
  const pending = await supabase
    .from("billing_client_invites")
    .select("id,token,channel,invited_at,accepted_at")
    .eq("client_id", input.clientId)
    .eq("stable_id", input.stableId)
    .is("accepted_at", null)
    .maybeSingle();
  if (pending.error) {
    if (missingSchema(pending.error)) {
      return {
        ok: false as const,
        status: 503,
        code: "invites_unavailable",
        error: "Stayblz invites aren't available until the database update is applied.",
      };
    }
    throw pending.error;
  }

  let created = false;
  let row = pending.data as InviteRow | null;
  if (!row) {
    const token = randomBytes(32).toString("hex");
    const inserted = await supabase
      .from("billing_client_invites")
      .insert({
        client_id: input.clientId,
        stable_id: input.stableId,
        invited_by_user_id: input.invitedBy,
        token,
        channel: input.channel,
        invited_at: now,
      })
      .select("id,token,channel,invited_at,accepted_at")
      .maybeSingle();
    if (inserted.error) {
      if (missingSchema(inserted.error)) {
        return {
          ok: false as const,
          status: 503,
          code: "invites_unavailable",
          error: "Stayblz invites aren't available until the database update is applied.",
        };
      }
      if (inserted.error.code !== "23505") throw inserted.error;
      const again = await supabase
        .from("billing_client_invites")
        .select("id,token,channel,invited_at,accepted_at")
        .eq("client_id", input.clientId)
        .eq("stable_id", input.stableId)
        .is("accepted_at", null)
        .maybeSingle();
      if (again.error) throw again.error;
      row = again.data as InviteRow | null;
    } else {
      row = inserted.data as InviteRow | null;
      created = true;
    }
  }
  if (!row || !clientInviteToken(row.token)) {
    return {
      ok: false as const,
      status: 503,
      code: "invites_unavailable",
      error: "Stayblz invites aren't available until the database update is applied.",
    };
  }

  if (!created) {
    const updated = await supabase
      .from("billing_client_invites")
      .update({ channel: input.channel, invited_at: now, invited_by_user_id: input.invitedBy })
      .eq("id", row.id)
      .is("accepted_at", null)
      .select("id,token,channel,invited_at,accepted_at")
      .maybeSingle();
    if (updated.error) throw updated.error;
    if (updated.data) row = updated.data as InviteRow;
  }

  const inviteUrl = clientInviteUrl(row.token);
  const delivery = await deliverInvite({ ...input, inviteUrl });
  return {
    ok: true as const,
    created,
    inviteUrl,
    channel: input.channel,
    delivered: delivery.delivered,
    deliveryNote: delivery.deliveryNote,
    invitedAt: row.invited_at,
  };
}

const hiddenInvite = {
  barnName: null as string | null,
  clientFirstName: null as string | null,
  clientName: null as string | null,
  valid: false,
  alreadyAccepted: false,
  expired: false,
  status: "invalid" as const,
};

export async function previewClientInvite(token: string) {
  const clean = clientInviteToken(token);
  if (!clean) return hiddenInvite;
  const found = await supabase.from("billing_client_invites").select("client_id,stable_id,accepted_at").eq("token", clean).maybeSingle();
  if (found.error) {
    if (missingSchema(found.error)) return hiddenInvite;
    throw found.error;
  }
  if (!found.data) return hiddenInvite;
  const [client, stable] = await Promise.all([
    supabase.from("billing_clients").select("name").eq("id", found.data.client_id).maybeSingle(),
    supabase.from("member_stables").select("name").eq("id", found.data.stable_id).maybeSingle(),
  ]);
  if (client.error && !missingSchema(client.error)) throw client.error;
  if (stable.error && !missingSchema(stable.error)) throw stable.error;
  const alreadyAccepted = !!found.data.accepted_at;
  const clientFirstName = firstName(client.data?.name);
  return {
    barnName: String(stable.data?.name ?? "").trim() || null,
    clientFirstName,
    clientName: clientFirstName,
    valid: true,
    alreadyAccepted,
    expired: false,
    status: alreadyAccepted ? ("used" as const) : ("valid" as const),
  };
}

export async function claimClientInvite(userId: string, token: unknown) {
  const clean = clientInviteToken(token);
  if (!isUuid(userId) || !clean) {
    return { ok: false as const, status: 404, code: "invite_not_found", error: "That invite wasn't found." };
  }
  const found = await supabase.from("billing_client_invites").select("id,client_id,stable_id,accepted_at,accepted_user_id").eq("token", clean).maybeSingle();
  if (found.error) {
    if (missingSchema(found.error)) {
      return { ok: false as const, status: 503, code: "invites_unavailable", error: "Stayblz invites aren't available yet." };
    }
    throw found.error;
  }
  const invite = found.data as { id: string; client_id: string; stable_id: string; accepted_at: string | null; accepted_user_id: string | null } | null;
  if (!invite) return { ok: false as const, status: 404, code: "invite_not_found", error: "That invite wasn't found." };

  const client = await supabase.from("billing_clients").select("id").eq("id", invite.client_id).eq("stable_id", invite.stable_id).maybeSingle();
  if (client.error) throw client.error;
  if (!client.data) return { ok: false as const, status: 404, code: "invite_not_found", error: "That invite wasn't found." };

  let linked: string | null = null;
  const link = await supabase.from("billing_clients").select("linked_user_id").eq("id", invite.client_id).maybeSingle();
  if (link.error) {
    if (!missingSchema(link.error)) throw link.error;
  } else if (isUuid(link.data?.linked_user_id)) {
    linked = link.data.linked_user_id as string;
  }
  if (linked && linked !== userId) {
    return { ok: false as const, status: 409, code: "already_linked", error: "This client is already linked to a Stayblz account." };
  }
  if (invite.accepted_at && invite.accepted_user_id !== userId) {
    return { ok: false as const, status: 409, code: "invite_used", error: "This invite was already used." };
  }

  const now = new Date().toISOString();
  const alreadyAccepted = !!invite.accepted_at;
  if (!alreadyAccepted) {
    const updated = await supabase
      .from("billing_client_invites")
      .update({ accepted_at: now, accepted_user_id: userId })
      .eq("id", invite.id)
      .is("accepted_at", null)
      .select("id")
      .maybeSingle();
    if (updated.error) throw updated.error;
    if (!updated.data) {
      return { ok: false as const, status: 409, code: "invite_used", error: "This invite was already used." };
    }
  }
  if (!linked) {
    const saved = await supabase
      .from("billing_clients")
      .update({ linked_user_id: userId, updated_at: now })
      .eq("id", invite.client_id)
      .eq("stable_id", invite.stable_id)
      .select("id")
      .maybeSingle();
    if (saved.error) {
      if (missingSchema(saved.error)) {
        return { ok: false as const, status: 503, code: "invites_unavailable", error: "Stayblz invites aren't available yet." };
      }
      throw saved.error;
    }
  }
  await supabase
    .from("billing_invoices")
    .update({ account_id: userId })
    .eq("client_id", invite.client_id)
    .eq("stable_id", invite.stable_id)
    .is("account_id", null);
  return { ok: true as const, alreadyAccepted };
}
