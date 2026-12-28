import { supabase } from "./supabase";

export type OwnerContact = {
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  address: string;
  address2: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
  country: string;
  memberId: string;
};

const emptyContact = (): OwnerContact => ({
  name: "",
  firstName: "",
  lastName: "",
  email: "",
  address: "",
  address2: "",
  city: "",
  state: "",
  zip: "",
  phone: "",
  country: "",
  memberId: "",
});

function text(value: unknown) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, " ").trim() : "";
}

function missingRelation(error: { code?: string; message?: string } | null) {
  const message = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return /42p01|42703|pgrst204|pgrst205|does not exist|schema cache|could not find/.test(message);
}

/** Account columns that exist on every Stayblz database. phone_e164 is optional. */
const ACCOUNT_CORE = "first_name,last_name,email,city,country";

async function accountRow(id: string) {
  const core = await supabase.from("accounts").select(ACCOUNT_CORE).eq("id", id).maybeSingle();
  if (core.error || !core.data) return { ...(core.data ?? {}), phone_e164: "" };
  const phone = await supabase.from("accounts").select("phone_e164").eq("id", id).maybeSingle();
  if (phone.error && missingRelation(phone.error)) return { ...core.data, phone_e164: "" };
  return { ...core.data, phone_e164: phone.data?.phone_e164 ?? "" };
}

async function billingRow(id: string) {
  const { data, error } = await supabase
    .from("billing_profiles")
    .select("name,email,line1,line2,city,region,postal,country")
    .eq("account_id", id)
    .maybeSingle();
  if (error && missingRelation(error)) return null;
  return data;
}

/**
 * Owner contact for AQHA forms. Street, state, and ZIP live on billing_profiles
 * (line1, line2, region, postal). accounts has first_name, last_name, email, city,
 * country, and phone_e164 when that column is present. AQHA ID is registry_memberships.member_id.
 */
export async function loadOwnerContact(accountId: string, registry: string | null): Promise<OwnerContact> {
  const contact = emptyContact();
  if (!accountId) return contact;
  const [account, billing, membership] = await Promise.all([
    accountRow(accountId),
    billingRow(accountId),
    registry
      ? supabase.from("registry_memberships").select("member_id").eq("account_id", accountId).eq("registry", registry).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  contact.firstName = text(account.first_name);
  contact.lastName = text(account.last_name);
  contact.name = `${contact.firstName} ${contact.lastName}`.replace(/\s+/g, " ").trim() || text(billing?.name);
  contact.email = text(account.email) || text(billing?.email);
  contact.address = text(billing?.line1);
  contact.address2 = text(billing?.line2);
  contact.city = text(billing?.city) || text(account.city);
  contact.state = text(billing?.region);
  contact.zip = text(billing?.postal);
  contact.phone = text(account.phone_e164);
  contact.country = text(billing?.country) || text(account.country);
  contact.memberId = text(membership.data?.member_id);
  return contact;
}

export function cityState(contact: { city?: string; state?: string }) {
  return [contact.city, contact.state].filter(Boolean).join(", ");
}

export function cityStateZip(contact: { city?: string; state?: string; zip?: string }) {
  return [cityState(contact), contact.zip].filter(Boolean).join(" ");
}

export function streetAddress(contact: { address?: string; address2?: string }) {
  return [contact.address, contact.address2].filter(Boolean).join(", ");
}
