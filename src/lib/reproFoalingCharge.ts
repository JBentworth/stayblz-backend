/**
 * Recording a foaling writes one Barn Office foaling-fee charge.
 * Recipient mares bill the donor/foal client's horse when that link exists.
 */
import { supabase } from "./supabase";
import { BILLING_PRESETS, horseName, resolveBillingClient } from "./repro";
import { foalingAutoBillingOn } from "./features";

export async function billFoalingRecord(input: {
  stableId: string;
  userId: string;
  foalingId: string;
  pregnancy: { carrying_horse_id: string; donor_horse_id?: string | null };
  foaledAt: string;
}) {
  if (!foalingAutoBillingOn()) return null;
  const foaling = await supabase
    .from("repro_foaling_records")
    .select("id,billing_charge_id,foaled_at")
    .eq("id", input.foalingId)
    .eq("stable_id", input.stableId)
    .maybeSingle();
  if (foaling.error || !foaling.data) return null;
  if (foaling.data.billing_charge_id) return { chargeId: foaling.data.billing_charge_id as string, created: false };

  const billHorseId =
    input.pregnancy.donor_horse_id && input.pregnancy.donor_horse_id !== input.pregnancy.carrying_horse_id
      ? input.pregnancy.donor_horse_id
      : input.pregnancy.carrying_horse_id;
  const horse = await supabase.from("member_horses").select("id,inventory").eq("id", billHorseId).eq("stable_id", input.stableId).maybeSingle();
  if (!horse.data) return null;
  const preset = BILLING_PRESETS.find((item) => item.id === "foaling");
  if (!preset) return null;
  const client = await resolveBillingClient(input.stableId, billHorseId, null);
  const carrying = await supabase
    .from("member_horses")
    .select("inventory")
    .eq("id", input.pregnancy.carrying_horse_id)
    .eq("stable_id", input.stableId)
    .maybeSingle();
  const carryingName = horseName(carrying.data?.inventory);
  const billedName = horseName(horse.data.inventory);
  const recip = billHorseId !== input.pregnancy.carrying_horse_id;
  const description = recip ? `Foaling attendance · ${carryingName} for ${billedName}` : "Foaling attendance";
  const inserted = await supabase
    .from("billing_charges")
    .insert({
      stable_id: input.stableId,
      horse_id: billHorseId,
      horse_name: billedName.slice(0, 120),
      client_id: client?.id ?? null,
      category: "breeding",
      description,
      quantity: 1,
      unit_cents: preset.unitCents,
      amount_cents: preset.unitCents,
      service_on: String(input.foaledAt).slice(0, 10),
      status: "unbilled",
      created_by: input.userId,
    })
    .select("id")
    .single();
  if (inserted.error || !inserted.data) return null;
  const chargeId = inserted.data.id as string;
  const stamped = await supabase
    .from("repro_foaling_records")
    .update({ billing_charge_id: chargeId, auto_billed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", input.foalingId)
    .eq("stable_id", input.stableId);
  if (stamped.error) {
    await supabase
      .from("repro_foaling_records")
      .update({ billing_charge_id: chargeId, updated_at: new Date().toISOString() })
      .eq("id", input.foalingId)
      .eq("stable_id", input.stableId);
  }
  return { chargeId, created: true };
}
