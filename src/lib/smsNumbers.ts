/**
 * Gives a barn one dedicated Telnyx number on the Stayblz messaging profile.
 * An owned, unassigned number is reused before a new number is bought.
 */
import { supabase } from "./supabase";
import { normalizePhoneE164, smsAvailable, telnyxAuthHeaders, telnyxFetch } from "./sms";
import { assignNumber, assignedNumber, SmsError } from "./smsDelivery";

type OwnedNumber = { id: string; phone: string; profileId: string | null };

function profileId() {
  return (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim();
}

async function barnCampaignId(stableId: string) {
  const { data, error } = await supabase.from("barn_sms_registrations").select("campaign_id,status,cancelled_at").eq("stable_id", stableId).maybeSingle();
  if (error) {
    if (missingSchema(error) || /barn_sms_registrations/i.test(String(error.message ?? ""))) {
      throw new SmsError(503, "schema_pending", "Barn texting registration isn't ready yet.");
    }
    throw new SmsError(503, "sms_unavailable", "Barn texting registration could not be read.");
  }
  if (!data?.campaign_id || data.cancelled_at || !["approved", "number_pending", "live", "past_due"].includes(String(data.status))) {
    throw new SmsError(409, "campaign_pending", "This barn's texting campaign is not approved yet.");
  }
  return String(data.campaign_id);
}

function reservedPhones() {
  const reserved = new Set<string>();
  const platform = normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "");
  if (platform) reserved.add(platform);
  for (const part of (process.env.SMS_RESERVED_NUMBERS ?? "").split(",")) {
    const phone = normalizePhoneE164(part.trim());
    if (phone) reserved.add(phone);
  }
  return reserved;
}

function missingSchema(error: { message?: string; code?: string } | null) {
  const message = String(error?.message ?? "");
  return error?.code === "42P01" || error?.code === "PGRST205" || /sms_number_purchases|barn_sms_registrations|does not exist|schema cache/i.test(message);
}

const APPROVED_CAMPAIGN = new Set(["MNO_PROVISIONED"]);

export async function barnCampaignState(stableId?: string) {
  if (!stableId) return { configured: false, approved: false, campaignStatus: "not_configured", campaignId: null as string | null };
  const { data } = await supabase.from("barn_sms_registrations").select("campaign_id,status").eq("stable_id", stableId).maybeSingle();
  const id = data?.campaign_id ? String(data.campaign_id) : "";
  if (!id) return { configured: false, approved: false, campaignStatus: String(data?.status ?? "not_configured"), campaignId: null as string | null };
  const body = await telnyxJson(`/10dlc/campaign/${encodeURIComponent(id)}`);
  const status = String((body as { campaignStatus?: string; data?: { campaignStatus?: string } }).campaignStatus
    ?? (body as { data?: { campaignStatus?: string } }).data?.campaignStatus
    ?? "");
  return { configured: true, approved: APPROVED_CAMPAIGN.has(status), campaignStatus: status || "unknown", campaignId: id };
}

export async function numberCampaignAssignment(phone: string) {
  try {
    const body = await telnyxJson(`/10dlc/phone_number_campaigns/${encodeURIComponent(phone)}`);
    const row = ((body as { data?: Record<string, unknown> }).data ?? body) as {
      assignmentStatus?: string;
      campaignId?: string;
      tcrCampaignId?: string;
      telnyxCampaignId?: string;
      tmobileNumberMappingStatus?: string;
      attNumberMappingStatus?: string;
    };
    const assigned = row.assignmentStatus === "ASSIGNED";
    const carriersReady = [row.tmobileNumberMappingStatus, row.attNumberMappingStatus].every((status) => !status || status === "ADDED");
    return { assignmentStatus: row.assignmentStatus ?? "unknown", active: assigned && carriersReady, campaignId: row.telnyxCampaignId || row.campaignId || row.tcrCampaignId || null };
  } catch {
    return { assignmentStatus: "unassigned", active: false, campaignId: null as string | null };
  }
}

async function requireApprovedBarnCampaign(stableId: string) {
  const id = await barnCampaignId(stableId);
  const state = await barnCampaignState(stableId);
  if (!state.approved) {
    throw new SmsError(409, "campaign_pending", "This barn's texting campaign is pending carrier approval. A number is assigned only after approval.");
  }
  return { ...state, campaignId: id };
}

function purchaseCap() {
  const raw = Number(process.env.SMS_NUMBER_PURCHASE_CAP ?? 25);
  return Number.isInteger(raw) && raw >= 0 && raw <= 500 ? raw : 25;
}

async function telnyxJson(path: string, init?: RequestInit) {
  const response = await telnyxFetch(`https://api.telnyx.com/v2${path}`, {
    ...init,
    headers: { ...telnyxAuthHeaders(), ...(init?.headers ?? {}) },
  });
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok) {
    const errors = Array.isArray(body?.errors) ? body?.errors : [];
    const first = errors[0] as { detail?: string; title?: string } | undefined;
    throw new SmsError(502, "telnyx_failed", first?.detail || first?.title || "Telnyx could not finish that texting setup.");
  }
  return body ?? {};
}

async function ownedOnProfile(): Promise<OwnedNumber[]> {
  const profile = profileId();
  const found: OwnedNumber[] = [];
  for (let page = 1; page <= 5; page++) {
    const body = await telnyxJson(`/phone_numbers?filter[messaging_profile_id]=${encodeURIComponent(profile)}&page[size]=250&page[number]=${page}`);
    const rows = Array.isArray(body.data) ? body.data : [];
    for (const row of rows) {
      const item = row as { id?: string; phone_number?: string; messaging_profile_id?: string };
      const phone = normalizePhoneE164(item.phone_number ?? "");
      if (item.id && phone) found.push({ id: item.id, phone, profileId: item.messaging_profile_id ?? profile });
    }
    if (rows.length < 250) break;
  }
  return found;
}

async function assignedPhones() {
  const { data, error } = await supabase.from("stable_sms_numbers").select("from_e164,stable_id,status");
  if (error) throw new SmsError(503, "sms_unavailable", "Texting numbers could not be read.");
  return new Set((data ?? []).filter((row) => row.from_e164 && row.status === "active").map((row) => String(row.from_e164)));
}

async function attachCampaign(phone: string, campaign: string) {
  if (!campaign) return { campaignId: null as string | null, campaignStatus: "not_configured", sendingReady: false };
  try {
    await telnyxJson("/10dlc/phone_number_campaigns", {
      method: "POST",
      body: JSON.stringify({ phoneNumber: phone, campaignId: campaign }),
    });
  } catch (error) {
    const message = error instanceof SmsError ? error.message : "The number could not be added to the 10DLC campaign.";
    return { campaignId: campaign, campaignStatus: "failed", campaignError: message, sendingReady: false };
  }
  const assignment = await numberCampaignAssignment(phone);
  return {
    campaignId: campaign,
    campaignStatus: assignment.active ? "assigned" : "pending",
    sendingReady: assignment.active,
  };
}

async function recordMeta(stableId: string, source: string, accountId: string, campaign: { campaignId: string | null; campaignStatus: string }) {
  const { error } = await supabase
    .from("stable_sms_numbers")
    .update({
      provision_source: source,
      campaign_id: campaign.campaignId,
      campaign_status: campaign.campaignStatus,
      assigned_by: accountId || null,
      updated_at: new Date().toISOString(),
    })
    .eq("stable_id", stableId);
  // The number is already saved. A missing migration column must not undo that assignment.
  if (error && !/column|schema cache|provision_source/i.test(String(error.message ?? ""))) {
    throw new SmsError(503, "sms_unavailable", "The texting number was saved, but its setup details could not be recorded.");
  }
}

async function buyNumber() {
  const cap = purchaseCap();
  const { count, error } = await supabase.from("sms_number_purchases").select("id", { count: "exact", head: true }).eq("status", "completed");
  if (error) {
    if (missingSchema(error)) throw new SmsError(503, "schema_pending", "Barn texting setup isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "Texting number purchases could not be checked.");
  }
  if ((count ?? 0) >= cap) throw new SmsError(409, "purchase_cap", "Stayblz has reached its texting-number purchase limit. Ask Stayblz to assign a number.");
  const search = await telnyxJson("/available_phone_numbers?filter[country_code]=US&filter[features][]=sms&filter[limit]=5");
  const choices = Array.isArray(search.data) ? search.data : [];
  const phone = normalizePhoneE164((choices[0] as { phone_number?: string } | undefined)?.phone_number ?? "");
  if (!phone) throw new SmsError(409, "no_numbers", "No texting number is available to buy right now. Try again later.");
  const order = await telnyxJson("/number_orders", {
    method: "POST",
    body: JSON.stringify({ phone_numbers: [{ phone_number: phone }], messaging_profile_id: profileId() }),
  });
  const data = (order.data ?? {}) as { id?: string; phone_numbers?: { phone_number?: string; id?: string }[] };
  const bought = normalizePhoneE164(data.phone_numbers?.[0]?.phone_number ?? phone) ?? phone;
  return { phone: bought, orderId: data.id ?? null, telnyxId: data.phone_numbers?.[0]?.id ?? null };
}

export async function provisionBarnNumber(input: { stableId: string; accountId: string; campaignId?: string }) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const approved = await requireApprovedBarnCampaign(input.stableId);
  const campaignForBarn = input.campaignId || approved.campaignId;
  const existing = await assignedNumber(input.stableId);
  if (existing) {
    let assignment = await numberCampaignAssignment(existing.from_e164);
    if (!assignment.active) {
      const campaign = await attachCampaign(existing.from_e164, String(campaignForBarn));
      await recordMeta(input.stableId, "retry", input.accountId, campaign);
      assignment = { assignmentStatus: campaign.campaignStatus, active: campaign.sendingReady === true, campaignId: campaign.campaignId };
      return {
        from: existing.from_e164,
        reused: true,
        purchased: false,
        campaignStatus: campaign.campaignStatus,
        sendingReady: campaign.sendingReady === true,
        campaignError: "campaignError" in campaign ? campaign.campaignError : undefined,
      };
    }
    return { from: existing.from_e164, reused: true, purchased: false, campaignStatus: assignment.active ? "assigned" : "pending", sendingReady: assignment.active };
  }

  const pending = await supabase.from("sms_number_purchases").insert({
    stable_id: input.stableId,
    account_id: input.accountId,
    status: "pending",
  }).select("id").single();
  if (pending.error) {
    if (missingSchema(pending.error)) throw new SmsError(503, "schema_pending", "Barn texting setup isn't ready yet.");
    const again = await assignedNumber(input.stableId);
    if (again) return { from: again.from_e164, reused: true, purchased: false, campaignStatus: "pending", sendingReady: false };
    throw new SmsError(409, "provision_in_progress", "This barn's texting number is already being set up.");
  }

  try {
    const owned = await ownedOnProfile();
    const taken = await assignedPhones();
    const reserved = reservedPhones();
    const free = owned.find((row) => !taken.has(row.phone) && !reserved.has(row.phone));
    let phone = free?.phone ?? "";
    let telnyxId = free?.id ?? null;
    let source = "reused";
    let purchased = false;
    if (!phone) {
      const bought = await buyNumber();
      phone = bought.phone;
      telnyxId = bought.telnyxId;
      source = "purchased";
      purchased = true;
      await supabase.from("sms_number_purchases").update({
        phone_e164: phone,
        telnyx_order_id: bought.orderId,
        status: "completed",
        updated_at: new Date().toISOString(),
      }).eq("id", pending.data.id);
    } else {
      await supabase.from("sms_number_purchases").update({
        phone_e164: phone,
        status: "failed",
        error_message: "Reused an owned number; no purchase.",
        updated_at: new Date().toISOString(),
      }).eq("id", pending.data.id);
    }
    const saved = await assignNumber(input.stableId, phone, telnyxId, profileId());
    const campaign = await attachCampaign(phone, String(campaignForBarn));
    await recordMeta(input.stableId, source, input.accountId, campaign);
    return {
      from: saved.from,
      reused: !purchased,
      purchased,
      campaignStatus: campaign.campaignStatus,
      sendingReady: campaign.sendingReady === true,
      campaignError: "campaignError" in campaign ? campaign.campaignError : undefined,
    };
  } catch (error) {
    await supabase.from("sms_number_purchases").update({
      status: "failed",
      error_message: error instanceof Error ? error.message.slice(0, 300) : "Setup failed.",
      updated_at: new Date().toISOString(),
    }).eq("id", pending.data.id);
    throw error;
  }
}

export async function ensureNumberCapacity(stableId: string) {
  const existing = await assignedNumber(stableId);
  if (existing) return;
  const owned = await ownedOnProfile();
  const taken = await assignedPhones();
  const reserved = reservedPhones();
  if (owned.some((row) => !taken.has(row.phone) && !reserved.has(row.phone))) return;
  const cap = purchaseCap();
  const { count, error } = await supabase.from("sms_number_purchases").select("id", { count: "exact", head: true }).eq("status", "completed");
  if (error) {
    if (missingSchema(error)) throw new SmsError(503, "schema_pending", "Barn texting setup isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "Texting number purchases could not be checked.");
  }
  if ((count ?? 0) >= cap) throw new SmsError(409, "purchase_cap", "Stayblz has reached its texting-number purchase limit. Ask Stayblz to assign a number.");
  const search = await telnyxJson("/available_phone_numbers?filter[country_code]=US&filter[features][]=sms&filter[limit]=5");
  const choices = Array.isArray(search.data) ? search.data : [];
  const phone = normalizePhoneE164((choices[0] as { phone_number?: string } | undefined)?.phone_number ?? "");
  if (!phone) throw new SmsError(409, "no_numbers", "No texting number is available to buy right now. Try again later.");
}

export function isReservedBarnPhone(phone: string) {
  return reservedPhones().has(phone);
}

async function resolvePhoneNumberId(phone: string) {
  const body = await telnyxJson(`/phone_numbers?filter[phone_number]=${encodeURIComponent(phone)}`);
  const rows = Array.isArray(body?.data) ? body.data : [];
  const match = rows.find((row) => normalizePhoneE164((row as { phone_number?: string }).phone_number ?? "") === phone) as { id?: string } | undefined;
  return match?.id ?? null;
}

export async function releaseBarnNumber(stableId: string, phone: string | null, _storedId: string | null) {
  if (!phone) {
    await supabase.from("stable_sms_numbers").update({ status: "released", updated_at: new Date().toISOString() }).eq("stable_id", stableId);
    return;
  }
  if (reservedPhones().has(phone)) {
    throw new SmsError(409, "platform_number", "That number sends Stayblz account alerts and cannot be released.");
  }
  const telnyxId = await resolvePhoneNumberId(phone);
  if (telnyxId) {
    const response = await telnyxFetch(`https://api.telnyx.com/v2/phone_numbers/${encodeURIComponent(telnyxId)}`, {
      method: "DELETE",
      headers: telnyxAuthHeaders(),
    });
    if (!response.ok && response.status !== 404) {
      const body = (await response.json().catch(() => null)) as { errors?: { detail?: string; title?: string }[] } | null;
      const first = body?.errors?.[0];
      throw new SmsError(502, "telnyx_failed", first?.detail || first?.title || "The barn texting number could not be released.");
    }
  }
  await supabase.from("stable_sms_numbers").update({ status: "released", updated_at: new Date().toISOString() }).eq("stable_id", stableId);
}

export async function assignOwnedNumber(stableId: string, from: string, accountId: string | null) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const approved = await requireApprovedBarnCampaign(stableId);
  const phone = normalizePhoneE164(from);
  if (!phone) throw new SmsError(400, "bad_phone", "Enter the barn's texting number in international form.");
  if (reservedPhones().has(phone)) throw new SmsError(409, "platform_number", "That number sends Stayblz account alerts and cannot be given to a barn.");
  const owned = await ownedOnProfile();
  const match = owned.find((row) => row.phone === phone);
  if (!match) throw new SmsError(409, "number_not_owned", "That number is not on the Stayblz messaging profile.");
  const saved = await assignNumber(stableId, phone, match.id, profileId());
  const campaign = await attachCampaign(phone, String(approved.campaignId));
  await recordMeta(stableId, "admin", accountId ?? "", campaign);
  return { from: saved.from, campaignStatus: campaign.campaignStatus, sendingReady: campaign.sendingReady === true, campaignError: "campaignError" in campaign ? campaign.campaignError : undefined };
}

export async function listOwnedNumbers() {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const owned = await ownedOnProfile();
  const { data } = await supabase.from("stable_sms_numbers").select("stable_id,from_e164,status");
  const byPhone = new Map((data ?? []).map((row) => [String(row.from_e164), row]));
  const reserved = reservedPhones();
  return owned.map((row) => ({
    from: row.phone,
    telnyxPhoneNumberId: row.id,
    stableId: byPhone.get(row.phone)?.stable_id ?? null,
    assigned: byPhone.get(row.phone)?.status === "active",
    reserved: reserved.has(row.phone),
  }));
}
