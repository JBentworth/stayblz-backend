/**
 * Stayblz-owned Telnyx pool. Sticky routes keep one client's barns on different
 * pool numbers so conversations never mix. Never buys a number unless
 * SMS_POOL_AUTO_PROVISION is exactly "on".
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { SmsError } from "./smsError";
import { normalizePhoneE164, smsFetch } from "./sms";
import { billingAlert } from "./billing/alerts";

export function smsSelfServeNumbersOn() {
  return (process.env.FEATURE_SMS ?? "").trim() === "on" && (process.env.FEATURE_SMS_SELF_SERVE_NUMBERS ?? "").trim() === "on";
}

export function smsPoolAutoProvisionOn() {
  return (process.env.SMS_POOL_AUTO_PROVISION ?? "").trim() === "on";
}

type PoolRow = {
  id: string;
  from_e164: string;
  messaging_profile_id: string | null;
  status: string;
};

function envPoolNumbers() {
  const listed = (process.env.SMS_POOL_NUMBERS ?? "")
    .split(",")
    .map((item) => normalizePhoneE164(item.trim()))
    .filter((item): item is string => !!item);
  const fallback = normalizePhoneE164(process.env.TELNYX_FROM_NUMBER ?? "");
  return [...new Set([...listed, ...(fallback ? [fallback] : [])])];
}

export async function seedSmsPool() {
  const numbers = envPoolNumbers();
  if (!numbers.length) return 0;
  const profile = (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim() || null;
  let added = 0;
  for (const from of numbers) {
    const { data } = await supabase.from("sms_pool_numbers").select("id").eq("from_e164", from).maybeSingle();
    if (data) continue;
    const { error } = await supabase.from("sms_pool_numbers").insert({
      from_e164: from,
      messaging_profile_id: profile,
      status: "active",
    });
    if (error) {
      if (schemaMissing(error)) {
        warnOnce("sms-pool", "[sms] pool numbers aren't ready yet.");
        return 0;
      }
      continue;
    }
    added++;
  }
  return added;
}

export async function barnTextingOn(stableId: string) {
  const { data, error } = await supabase.from("stable_sms_addons").select("status").eq("stable_id", stableId).maybeSingle();
  if (error) {
    if (schemaMissing(error)) return false;
    return false;
  }
  return data?.status === "active";
}

export async function poolOptedOut(poolNumberId: string, phone: string) {
  const { data } = await supabase
    .from("sms_pool_opt_outs")
    .select("opted_out")
    .eq("pool_number_id", poolNumberId)
    .eq("phone_e164", phone)
    .maybeSingle();
  return data?.opted_out === true;
}

async function activePool(): Promise<PoolRow[]> {
  await seedSmsPool();
  const { data, error } = await supabase
    .from("sms_pool_numbers")
    .select("id,from_e164,messaging_profile_id,status")
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error) {
    if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "The texting pool could not be read.");
  }
  return (data ?? []) as PoolRow[];
}

async function alertAdmins(body: string) {
  console.error(`[sms] ${body}`);
  const { data } = await supabase.from("accounts").select("id").in("platform_role", ["admin", "superadmin"]).eq("status", "active");
  const ids = (data ?? []).map((row) => String(row.id)).filter(Boolean);
  if (ids.length) billingAlert(ids, "Stayblz texting pool is full", body, "/administration", "sms-pool-exhausted");
}

export async function routePoolNumber(stableId: string, clientPhone: string) {
  const existing = await supabase
    .from("sms_pool_routes")
    .select("pool_number_id")
    .eq("client_phone_e164", clientPhone)
    .eq("stable_id", stableId)
    .maybeSingle();
  if (existing.error && schemaMissing(existing.error)) throw new SmsError(503, "schema_pending", "Barn texting isn't ready yet.");
  const pool = await activePool();
  if (existing.data?.pool_number_id) {
    const kept = pool.find((row) => row.id === existing.data!.pool_number_id);
    if (kept) return { poolNumberId: kept.id, from: kept.from_e164, messagingProfileId: kept.messaging_profile_id };
  }
  const used = await supabase.from("sms_pool_routes").select("pool_number_id").eq("client_phone_e164", clientPhone);
  const taken = new Set((used.data ?? []).map((row) => String(row.pool_number_id)));
  const free = pool.find((row) => !taken.has(row.id));
  if (!free) {
    if (smsPoolAutoProvisionOn()) {
      console.error("[sms] pool auto-provision is on, but this change does not buy a number during a send.");
    }
    await alertAdmins("No free Stayblz pool number is left for a client who already talks to other barns.");
    throw new SmsError(409, "SMS_POOL_EXHAUSTED", "Stayblz has no free texting number for this client right now. Try again later.");
  }
  const saved = await supabase.from("sms_pool_routes").upsert(
    {
      client_phone_e164: clientPhone,
      stable_id: stableId,
      pool_number_id: free.id,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "client_phone_e164,stable_id" },
  );
  if (saved.error) {
    const again = await supabase
      .from("sms_pool_routes")
      .select("pool_number_id")
      .eq("client_phone_e164", clientPhone)
      .eq("stable_id", stableId)
      .maybeSingle();
    const kept = pool.find((row) => row.id === again.data?.pool_number_id);
    if (kept) return { poolNumberId: kept.id, from: kept.from_e164, messagingProfileId: kept.messaging_profile_id };
    throw new SmsError(503, "sms_unavailable", "The texting route could not be saved.");
  }
  return { poolNumberId: free.id, from: free.from_e164, messagingProfileId: free.messaging_profile_id };
}

export async function poolNumberByE164(from: string) {
  await seedSmsPool();
  const { data } = await supabase
    .from("sms_pool_numbers")
    .select("id,from_e164,messaging_profile_id,status")
    .eq("from_e164", from)
    .eq("status", "active")
    .maybeSingle();
  return (data as PoolRow | null) ?? null;
}

export async function routeForInbound(clientPhone: string, poolNumberId: string) {
  const { data } = await supabase
    .from("sms_pool_routes")
    .select("stable_id,pool_number_id")
    .eq("client_phone_e164", clientPhone)
    .eq("pool_number_id", poolNumberId)
    .maybeSingle();
  return data as { stable_id: string; pool_number_id: string } | null;
}

export async function recordPoolStop(poolNumberId: string, phone: string, stop: boolean) {
  await supabase.from("sms_pool_opt_outs").upsert(
    { pool_number_id: poolNumberId, phone_e164: phone, opted_out: stop, updated_at: new Date().toISOString() },
    { onConflict: "pool_number_id,phone_e164" },
  );
}

export async function listPoolNumbers() {
  await seedSmsPool();
  const { data, error } = await supabase
    .from("sms_pool_numbers")
    .select("id,from_e164,telnyx_phone_number_id,messaging_profile_id,status,created_at")
    .order("created_at", { ascending: true });
  if (error) {
    if (schemaMissing(error)) throw new SmsError(503, "schema_pending", "Barn texting isn't ready yet.");
    throw new SmsError(503, "sms_unavailable", "The texting pool could not be read.");
  }
  return (data ?? []).map((row) => ({
    id: row.id,
    from: row.from_e164,
    telnyxPhoneNumberId: row.telnyx_phone_number_id,
    messagingProfileId: row.messaging_profile_id,
    status: row.status,
  }));
}

export async function addPoolNumber(from: string, telnyxPhoneNumberId: string | null, messagingProfileId: string | null) {
  const phone = normalizePhoneE164(from);
  if (!phone) throw new SmsError(400, "bad_phone", "Enter the pool number in international form.");
  const { data: existing } = await supabase.from("sms_pool_numbers").select("id,status").eq("from_e164", phone).maybeSingle();
  if (existing) {
    const { error } = await supabase
      .from("sms_pool_numbers")
      .update({
        status: "active",
        telnyx_phone_number_id: telnyxPhoneNumberId || null,
        messaging_profile_id: messagingProfileId || (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim() || null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id);
    if (error) throw new SmsError(503, "sms_unavailable", "The pool number could not be saved.");
    return { id: existing.id as string, from: phone, status: "active" };
  }
  const { data, error } = await supabase
    .from("sms_pool_numbers")
    .insert({
      from_e164: phone,
      telnyx_phone_number_id: telnyxPhoneNumberId || null,
      messaging_profile_id: messagingProfileId || (process.env.TELNYX_MESSAGING_PROFILE_ID ?? "").trim() || null,
      status: "active",
    })
    .select("id")
    .single();
  if (error || !data) throw new SmsError(503, "sms_unavailable", "The pool number could not be saved.");
  return { id: data.id as string, from: phone, status: "active" };
}

export async function deactivatePoolNumber(id: string) {
  const { data, error } = await supabase
    .from("sms_pool_numbers")
    .update({ status: "inactive", updated_at: new Date().toISOString() })
    .eq("id", id)
    .select("id,from_e164,status")
    .maybeSingle();
  if (error) throw new SmsError(503, "sms_unavailable", "The pool number could not be turned off.");
  if (!data) throw new SmsError(404, "not_found", "That pool number wasn't found.");
  return { id: data.id as string, from: data.from_e164 as string, status: "inactive" };
}

/** Auto-buy stays off unless SMS_POOL_AUTO_PROVISION is exactly "on". This change never places an order. */
export async function maybeAutoProvisionPool() {
  if (!smsPoolAutoProvisionOn()) return { ordered: false };
  console.error("[sms] SMS_POOL_AUTO_PROVISION is on, but automatic number purchase is not run from this path.");
  void smsFetch;
  return { ordered: false };
}
