/**
 * Barn clients must opt in before invoice or client texts. Account-alert consent is a different program.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { normalizeUsPhoneE164 } from "./sms";
export class BarnSmsError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function barnSmsConsentText(barn: string) {
  const name = barn.trim() || "this barn";
  return `I agree to receive invoice and account texts from ${name} through Stayblz. Message frequency varies. Message and data rates may apply. Reply STOP to opt out. Reply HELP for help. See the Stayblz Privacy Policy and Terms.`;
}

export const BARN_SMS_CONSENT_TEXT = barnSmsConsentText("this barn");

function missingSchema(error: { message?: string; code?: string } | null) {
  const message = String(error?.message ?? "");
  return error?.code === "42P01" || error?.code === "PGRST205" || /barn_sms_consents|does not exist|schema cache/i.test(message);
}

export async function clientHasBarnSmsConsent(stableId: string, phone: string) {
  const e164 = normalizeUsPhoneE164(phone);
  if (!e164) return false;
  const { data, error } = await supabase
    .from("barn_sms_consents")
    .select("id")
    .eq("stable_id", stableId)
    .eq("phone_e164", e164)
    .is("revoked_at", null)
    .limit(1);
  if (error) {
    if (missingSchema(error)) throw new BarnSmsError(503, "schema_pending", "Barn text consent records aren't ready yet.");
    throw new BarnSmsError(503, "sms_unavailable", "Barn text consent could not be checked.");
  }
  return (data ?? []).length > 0;
}

export async function recordBarnSmsConsent(input: { stableId: string; clientId?: string | null; phone: string; consentAccepted: boolean; barnName?: string }) {
  if (input.consentAccepted !== true) throw new BarnSmsError(400, "consent_required", "Agree to barn texts before opting in.");
  const phone = normalizeUsPhoneE164(input.phone);
  if (!phone) throw new BarnSmsError(400, "bad_phone", "Enter a US mobile number.");
  const { data: stopped } = await supabase.from("sms_opt_outs").select("opted_out").eq("stable_id", input.stableId).eq("phone_e164", phone).maybeSingle();
  if (stopped?.opted_out === true) throw new BarnSmsError(409, "opted_out", "This number replied STOP. Reply START to opt back in.");
  const existing = await clientHasBarnSmsConsent(input.stableId, phone);
  if (existing) return { phone, accepted: true };
  const { data: prior } = await supabase
    .from("barn_sms_consents")
    .select("id,revoked_at")
    .eq("stable_id", input.stableId)
    .eq("phone_e164", phone)
    .limit(20);
  if ((prior ?? []).some((row) => row.revoked_at)) throw new BarnSmsError(409, "consent_revoked", "This number's earlier text consent was revoked. The barn must send a new opt-in.");
  const consentText = barnSmsConsentText(input.barnName || "this barn");
  const { error } = await supabase.from("barn_sms_consents").insert({
    stable_id: input.stableId,
    client_id: input.clientId || null,
    phone_e164: phone,
    consent_text: consentText,
    source: "public_opt_in",
  });
  if (error) {
    if (missingSchema(error)) throw new BarnSmsError(503, "schema_pending", "Barn text consent records aren't ready yet.");
    throw new BarnSmsError(503, "sms_unavailable", "The text opt-in could not be saved.");
  }
  return { phone, accepted: true };
}

export async function optInLink(stableId: string, clientId: string) {
  const token = randomBytes(24).toString("hex");
  const { error } = await supabase.from("barn_sms_opt_in_links").insert({ token, stable_id: stableId, client_id: clientId });
  if (error) {
    if (missingSchema(error)) throw new BarnSmsError(503, "schema_pending", "Barn text consent records aren't ready yet.");
    throw new BarnSmsError(503, "sms_unavailable", "The opt-in link could not be made.");
  }
  return token;
}

export async function readOptInLink(token: string) {
  const { data, error } = await supabase.from("barn_sms_opt_in_links").select("stable_id,client_id").eq("token", token).maybeSingle();
  if (error) {
    if (missingSchema(error)) throw new BarnSmsError(503, "schema_pending", "Barn text consent records aren't ready yet.");
    throw new BarnSmsError(503, "sms_unavailable", "That opt-in link could not be read.");
  }
  if (!data) return null;
  const { data: stable } = await supabase.from("member_stables").select("name").eq("id", data.stable_id).maybeSingle();
  let phone = "";
  if (data.client_id) {
    const { data: client } = await supabase.from("billing_clients").select("phone,name").eq("id", data.client_id).eq("stable_id", data.stable_id).maybeSingle();
    phone = client?.phone ?? "";
  }
  return { stableId: data.stable_id as string, clientId: (data.client_id as string | null) ?? null, barn: stable?.name || "this barn", phone };
}
