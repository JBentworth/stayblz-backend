import { randomUUID } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { isUuid } from "../../middleware/stable";
import { ChallengeUnavailable, loadChallengeConfig, nominationFeeFor } from "./config";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export async function stubNominate(userId: string, body: Record<string, unknown>) {
  const config = await loadChallengeConfig();
  const kind = body.kind === "stallion_slot" ? "stallion_slot" : "offspring";
  const stubId = randomUUID();
  const paymentIntentId = `pi_stub_${stubId.replace(/-/g, "").slice(0, 16)}`;
  const eSignUrl = `https://stayblz-app.com/challenge/esign/stub/${stubId}`;

  if (kind === "stallion_slot") {
    const stallionName = String(body.stallionName ?? "").trim();
    const equibaseSireId = String(body.equibaseSireId ?? "").trim();
    if (!stallionName || !equibaseSireId) {
      return { error: "stallionName and equibaseSireId are required.", status: 400, code: "invalid_slot" };
    }
    const { count, error } = await supabase
      .from("challenge_stallion_slots")
      .select("id", { count: "exact" })
      .in("status", ["active", "grace_period"]);
    throwIfMissing(error);
    if ((count ?? 0) >= config.maxStallionSlots) {
      return { error: "Every stallion slot is filled.", status: 409, code: "slots_full" };
    }
    return {
      stub: true,
      kind,
      applicationId: stubId,
      paymentIntentId,
      eSignUrl,
      amount: config.stallionAnnualFee,
      maxStallionSlots: config.maxStallionSlots,
      status: "pending_payment",
    };
  }

  const horseId = String(body.horseId ?? "");
  const sireSlotId = String(body.sireSlotId ?? "");
  const damName = String(body.damName ?? "").trim();
  const foalYear = Number(body.foalYear);
  const ageCategory = String(body.ageCategory ?? "2yo");
  if (!isUuid(horseId) || !isUuid(sireSlotId) || !damName || !Number.isInteger(foalYear)) {
    return { error: "horseId, sireSlotId, damName, and foalYear are required.", status: 400, code: "invalid_nomination" };
  }

  const { data: horse, error: horseError } = await supabase
    .from("owner_horses")
    .select("id,owner_id")
    .eq("id", horseId)
    .maybeSingle();
  throwIfMissing(horseError);
  if (!horse || horse.owner_id !== userId) {
    return { error: "That horse was not found.", status: 404, code: "not_found" };
  }

  return {
    stub: true,
    kind,
    nominationId: stubId,
    paymentIntentId,
    eSignUrl,
    amount: nominationFeeFor(config, ageCategory),
    sustainingFee: config.quarterlySustainingFee,
    pendingRegistration: !body.registrationNumber,
    status: body.registrationNumber ? "pending_payment" : "pending_reg",
  };
}
