/**
 * Foaling watch alerts for live-cover mares and recipient mares.
 * Recipients: barn staff, designated foaling contacts, the donor mare owner,
 * the foal/billing client when linked, and client Foaling Tracker shares.
 */
import { supabase } from "./supabase";
import { notify, notifySettled } from "./notify";
import { schemaMissing } from "./schemaGap";
import { horseName } from "./repro";
import { recipFoalingAlertsOn } from "./features";
import { isUuid } from "../middleware/stable";

type PregnancyBits = {
  id: string;
  stable_id: string;
  carrying_horse_id: string;
  donor_horse_id: string | null;
};

async function horseLabel(stableId: string, horseId: string | null) {
  if (!horseId) return "";
  const { data } = await supabase.from("member_horses").select("inventory,owner_horse_id").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  return data ? horseName(data.inventory) : "";
}

async function ownerUserId(stableId: string, horseId: string | null) {
  if (!horseId) return null;
  const { data } = await supabase.from("member_horses").select("owner_horse_id,inventory").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  if (data?.owner_horse_id) {
    const owner = await supabase.from("owner_horses").select("owner_id").eq("id", data.owner_horse_id).maybeSingle();
    if (owner.data?.owner_id) return String(owner.data.owner_id);
  }
  const inventory = data?.inventory && typeof data.inventory === "object" ? (data.inventory as { clientUserId?: unknown }) : {};
  return typeof inventory.clientUserId === "string" && isUuid(inventory.clientUserId) ? inventory.clientUserId : null;
}

async function billingClientUser(stableId: string, horseId: string | null) {
  if (!horseId) return null;
  const { data: mare } = await supabase.from("repro_mares").select("billing_client_id").eq("stable_id", stableId).eq("member_horse_id", horseId).maybeSingle();
  const clientId = mare?.billing_client_id as string | undefined;
  if (!clientId) return null;
  const { data } = await supabase.from("billing_clients").select("linked_user_id").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  return typeof data?.linked_user_id === "string" ? data.linked_user_id : null;
}

async function shareUsers(stableId: string, horseIds: string[]) {
  const users = new Set<string>();
  if (!horseIds.length) return users;
  const { data: mares, error } = await supabase.from("repro_mares").select("id,member_horse_id").eq("stable_id", stableId).in("member_horse_id", horseIds);
  if (error) {
    if (schemaMissing(error)) return users;
    return users;
  }
  const mareIds = (mares ?? []).map((row) => String(row.id));
  if (!mareIds.length) return users;
  const links = await supabase.from("repro_client_foaling_share_mares").select("share_id,mare_id").in("mare_id", mareIds);
  if (links.error) return users;
  const shareIds = [...new Set((links.data ?? []).map((row) => String(row.share_id)))];
  if (!shareIds.length) return users;
  const shares = await supabase
    .from("repro_client_foaling_shares")
    .select("id,client_user_id,notify_on_foaling_alerts,active")
    .in("id", shareIds)
    .eq("active", true);
  if (shares.error) return users;
  for (const share of shares.data ?? []) {
    if (share.notify_on_foaling_alerts === false) continue;
    if (typeof share.client_user_id === "string") users.add(share.client_user_id);
  }
  return users;
}

export async function foalingAlertPeople(pregnancy: PregnancyBits) {
  const people = new Set<string>();
  const { data: members } = await supabase.from("stable_memberships").select("user_id").eq("stable_id", pregnancy.stable_id);
  for (const row of members ?? []) if (row.user_id) people.add(String(row.user_id));

  const recipients = await supabase
    .from("repro_alert_recipients")
    .select("user_id,enabled,push_reminders")
    .eq("stable_id", pregnancy.stable_id)
    .eq("enabled", true);
  if (!recipients.error) {
    for (const row of recipients.data ?? []) {
      if (row.push_reminders === false) continue;
      if (row.user_id) people.add(String(row.user_id));
    }
  }

  const horseIds = [pregnancy.carrying_horse_id, pregnancy.donor_horse_id].filter((id): id is string => !!id);
  for (const horseId of horseIds) {
    const owner = await ownerUserId(pregnancy.stable_id, horseId);
    if (owner) people.add(owner);
    const client = await billingClientUser(pregnancy.stable_id, horseId);
    if (client) people.add(client);
  }
  for (const userId of await shareUsers(pregnancy.stable_id, horseIds)) people.add(userId);
  return [...people];
}

export async function notifyFoalingWatch(input: {
  pregnancy: PregnancyBits;
  kind: "watch" | "imminent" | "foaled";
  actorId?: string | null;
  detail?: string;
}) {
  if (!recipFoalingAlertsOn()) return 0;
  const carrying = await horseLabel(input.pregnancy.stable_id, input.pregnancy.carrying_horse_id);
  const donor = input.pregnancy.donor_horse_id && input.pregnancy.donor_horse_id !== input.pregnancy.carrying_horse_id
    ? await horseLabel(input.pregnancy.stable_id, input.pregnancy.donor_horse_id)
    : "";
  const mare = carrying || "A mare";
  const ofFoal = donor ? ` carrying ${donor}'s foal` : "";
  const title =
    input.kind === "foaled" ? `${mare} has foaled` : input.kind === "imminent" ? `${mare} is foaling` : `${mare} is on foal watch`;
  const body =
    input.kind === "foaled"
      ? `${mare}${ofFoal} has foaled.${input.detail ? ` ${input.detail}` : ""}`
      : input.kind === "imminent"
        ? `${mare}${ofFoal} looks ready to foal. Barn staff should check her now.`
        : `${mare}${ofFoal} is on foal watch.`;
  const to = await foalingAlertPeople(input.pregnancy);
  if (!to.length) return 0;
  notify({
    kind: "reproduction",
    to,
    actor: input.actorId ?? null,
    title,
    body,
    link: `/reproduction?horse=${input.pregnancy.carrying_horse_id}`,
    ref: `foaling-watch:${input.pregnancy.id}:${input.kind}`,
  });
  await notifySettled();
  return to.length;
}

export async function pregnancyForAlert(stableId: string, pregnancyId: string) {
  const { data } = await supabase
    .from("repro_pregnancies")
    .select("id,stable_id,carrying_horse_id,donor_horse_id")
    .eq("id", pregnancyId)
    .eq("stable_id", stableId)
    .maybeSingle();
  return (data as PregnancyBits | null) ?? null;
}
