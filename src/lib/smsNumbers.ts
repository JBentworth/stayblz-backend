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

function campaignId() {
  return (process.env.TELNYX_10DLC_CAMPAIGN_ID ?? "").trim();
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
  return new Set((data ?? []).filter((row) => row.status === "active" && row.from_e164).map((row) => String(row.from_e164)));
}

async function attachCampaign(phone: string) {
  const campaign = campaignId();
  if (!campaign) return { campaignId: null as string | null, campaignStatus: "not_configured" };
  try {
    await telnyxJson("/10dlc/phone_number_campaigns", {
      method: "POST",
      body: JSON.stringify({ phoneNumber: phone, campaignId: campaign }),
    });
    return { campaignId: campaign, campaignStatus: "assigned" };
  } catch (error) {
    const message = error instanceof SmsError ? error.message : "The number could not be added to the 10DLC campaign.";
    return { campaignId: campaign, campaignStatus: "failed", campaignError: message };
  }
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
  if (error) throw new SmsError(503, "sms_unavailable", "Texting number purchases could not be checked.");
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

export async function provisionBarnNumber(input: { stableId: string; accountId: string }) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const existing = await assignedNumber(input.stableId);
  if (existing) return { from: existing.from_e164, reused: true, purchased: false, campaignStatus: null as string | null };

  const pending = await supabase.from("sms_number_purchases").insert({
    stable_id: input.stableId,
    account_id: input.accountId,
    status: "pending",
  }).select("id").single();
  if (pending.error) {
    const again = await assignedNumber(input.stableId);
    if (again) return { from: again.from_e164, reused: true, purchased: false, campaignStatus: null };
    throw new SmsError(409, "provision_in_progress", "This barn's texting number is already being set up.");
  }

  try {
    const owned = await ownedOnProfile();
    const taken = await assignedPhones();
    const free = owned.find((row) => !taken.has(row.phone));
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
    const campaign = await attachCampaign(phone);
    await recordMeta(input.stableId, source, input.accountId, campaign);
    return {
      from: saved.from,
      reused: !purchased,
      purchased,
      campaignStatus: campaign.campaignStatus,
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

export async function assignOwnedNumber(stableId: string, from: string, accountId: string | null) {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const phone = normalizePhoneE164(from);
  if (!phone) throw new SmsError(400, "bad_phone", "Enter the barn's texting number in international form.");
  const owned = await ownedOnProfile();
  const match = owned.find((row) => row.phone === phone);
  if (!match) throw new SmsError(409, "number_not_owned", "That number is not on the Stayblz messaging profile.");
  const saved = await assignNumber(stableId, phone, match.id, profileId());
  const campaign = await attachCampaign(phone);
  await recordMeta(stableId, "admin", accountId ?? "", campaign);
  return { from: saved.from, campaignStatus: campaign.campaignStatus, campaignError: "campaignError" in campaign ? campaign.campaignError : undefined };
}

export async function listOwnedNumbers() {
  if (!smsAvailable()) throw new SmsError(404, "sms_off", "Texting is off.");
  const owned = await ownedOnProfile();
  const { data } = await supabase.from("stable_sms_numbers").select("stable_id,from_e164,status");
  const byPhone = new Map((data ?? []).map((row) => [String(row.from_e164), row]));
  return owned.map((row) => ({
    from: row.phone,
    telnyxPhoneNumberId: row.id,
    stableId: byPhone.get(row.phone)?.stable_id ?? null,
    assigned: byPhone.get(row.phone)?.status === "active",
  }));
}
