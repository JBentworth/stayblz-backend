import { randomUUID } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { isUuid } from "../../middleware/stable";
import { utahToday } from "../appTime";
import { ChallengeUnavailable, loadChallengeConfig, nominationFeeFor } from "./config";
import { esignProvider } from "./esign";
import { claimedFoundingSlotCount, nextSlotNumber } from "./slots";
import { challengeStripe, challengeStripeLiveRefused, challengeStripeSettings, createChallengeCheckout } from "./stripe";
import { evaluateNominationCompliance } from "./compliance";
import {
  breedColumnMissing,
  insertWithBreedFallback,
  normalizeStoredBreed,
  parseBreedInput,
  selectOneWithBreedFallback,
  type ChallengeBreed,
} from "./breed";
import { recordHorseNominated, recordStallionEnrolled } from "./activity";
import { readProvidedSireId, readStallionName, resolveEquibaseSireId } from "./sireId";
import {
  parseMaresBred,
  quoteStallionPrice,
  stallionAnnualFee,
  waveColumnMissing,
  waveTierForSlot,
} from "./waves";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

function feeKind(ageCategory: string): "weanling" | "yearling" | "two_yo_entry" {
  if (ageCategory === "weanling") return "weanling";
  if (ageCategory === "yearling") return "yearling";
  return "two_yo_entry";
}

async function insertStallionSlot(row: Record<string, unknown>, breed: "QH" | "TB") {
  const withWave = await supabase
    .from("challenge_stallion_slots")
    .insert({ ...row, breed })
    .select("id")
    .single();
  if (!withWave.error && withWave.data) return withWave.data as { id: string };
  if (waveColumnMissing(withWave.error) || schemaMissing(withWave.error)) {
    const legacy = { ...row };
    delete legacy.wave_tier;
    delete legacy.is_founding_slot;
    delete legacy.locked_renewal_fee;
    delete legacy.mares_bred_per_year;
    delete legacy.swaps_used_this_season;
    delete legacy.transferable;
    return insertWithBreedFallback("challenge_stallion_slots", legacy, breed, "id");
  }
  throwIfMissing(withWave.error);
  throw withWave.error ?? new ChallengeUnavailable();
}

async function insertPayment(row: Record<string, unknown>) {
  const { data, error } = await supabase.from("challenge_payments").insert(row).select("*").single();
  throwIfMissing(error);
  return data;
}

async function startCheckout(payment: { id: string; user_id: string; kind: string; amount: number }, productName: string, subscription: boolean) {
  if (challengeStripeLiveRefused()) {
    return { error: "Supreme Q checkout stays in Stripe test mode.", status: 503, code: "live_keys_refused" };
  }
  if (!challengeStripe()) {
    return {
      stub: true,
      checkoutUrl: null,
      paymentIntentId: `pi_stub_${payment.id.replace(/-/g, "").slice(0, 16)}`,
      checkoutId: null,
    };
  }
  const checkout = await createChallengeCheckout({
    paymentId: payment.id,
    userId: payment.user_id,
    kind: payment.kind,
    amount: Number(payment.amount),
    productName,
    subscription,
  });
  const { error } = await supabase
    .from("challenge_payments")
    .update({
      stripe_checkout_id: checkout.checkoutId,
      stripe_payment_intent_id: checkout.paymentIntentId,
    })
    .eq("id", payment.id);
  throwIfMissing(error);
  return { stub: false, checkoutUrl: checkout.checkoutUrl, paymentIntentId: checkout.paymentIntentId, checkoutId: checkout.checkoutId };
}

export async function nominateChallenge(userId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const config = await loadChallengeConfig();
  const compliance = await evaluateNominationCompliance(body, config);
  if ("error" in compliance) return compliance;
  const kind = body.kind === "stallion_slot" ? "stallion_slot" : body.kind === "sustaining" ? "sustaining" : "offspring";

  if (kind === "stallion_slot") {
    const stallionName = readStallionName(body);
    if (!stallionName) {
      return { error: "stallionName is required.", status: 400, code: "invalid_slot" };
    }
    const equibaseSireId = await resolveEquibaseSireId(stallionName, readProvidedSireId(body));
    const breed = parseBreedInput(body.breed);
    if (!breed) return { error: "breed must be QH or TB.", status: 400, code: "invalid_breed" };
    const maresBred = parseMaresBred(body.maresBredPerYear ?? body.maresBred);
    if (maresBred == null) {
      return { error: "maresBredPerYear must be a whole number of 1 or more.", status: 400, code: "invalid_mares_bred" };
    }
    const slotNumber = await nextSlotNumber(breed);
    const foundingClaimed = await claimedFoundingSlotCount(config.foundingWaveSlots, breed);
    const quote = quoteStallionPrice({
      nextSlotNumber: slotNumber,
      claimedFoundingSlots: foundingClaimed,
      maresBred,
      config,
    });
    const annualFee = stallionAnnualFee(slotNumber, maresBred, config);
    const waveTier = waveTierForSlot(slotNumber, config);
    const isFoundingSlot = waveTier === "founding_1" || waveTier === "founding_2" || waveTier === "founding_3";
    const slot = await insertStallionSlot(
      {
        slot_number: slotNumber,
        stallion_name: stallionName,
        equibase_sire_id: equibaseSireId,
        owner_user_id: userId,
        status: "pending",
        enrollment_year: Number(config.activeQuarter.slice(0, 4)),
        annual_fee_paid: false,
        wave_tier: waveTier,
        is_founding_slot: isFoundingSlot,
        locked_renewal_fee: isFoundingSlot ? annualFee : null,
        mares_bred_per_year: maresBred,
        swaps_used_this_season: 0,
        transferable: true,
      },
      breed,
    );
    if (!slot?.id) throw new ChallengeUnavailable();
    const envelope = await esignProvider().createEnvelope({ userId, kind, stallionSlotId: slot.id });
    const payment = await insertPayment({
      user_id: userId,
      kind: "stallion_annual",
      amount: annualFee,
      quarter_id: config.activeQuarter,
      stallion_slot_id: slot.id,
      status: challengeStripe() ? "pending" : "stub",
      stub: !challengeStripe(),
    });
    const checkout = await startCheckout(payment, `Supreme Q stallion program slot — ${stallionName}`, false);
    if ("error" in checkout) return checkout;
    await recordStallionEnrolled({
      userId,
      breed,
      slotNumber,
      stallionName,
      annualFee,
      isFoundingSlot,
    });
    return {
      stub: checkout.stub,
      kind,
      slotId: slot.id,
      applicationId: slot.id,
      stallionName,
      equibaseSireId,
      breed,
      paymentId: payment.id,
      paymentIntentId: checkout.paymentIntentId ?? `pi_stub_${String(payment.id).replace(/-/g, "").slice(0, 16)}`,
      checkoutUrl: checkout.checkoutUrl,
      eSignUrl: envelope.signUrl,
      envelopeId: envelope.envelopeId,
      amount: annualFee,
      maresBredPerYear: maresBred,
      waveTier,
      isFoundingSlot,
      lockedRenewalFee: isFoundingSlot ? annualFee : null,
      foundingSlotsRemaining: quote.foundingSlotsRemaining,
      currentWave: quote.currentWave,
      uncappedStallions: true,
      maxStallionSlots: config.foundingWaveSlots,
      status: "pending_payment",
    };
  }

  if (kind === "sustaining") {
    const nominationId = String(body.nominationId ?? "");
    const horseId = String(body.horseId ?? "");
    let query = supabase.from("challenge_nominations").select("id,horse_id,status");
    if (isUuid(nominationId)) query = query.eq("id", nominationId);
    else if (isUuid(horseId)) query = query.eq("horse_id", horseId);
    else return { error: "nominationId or horseId is required.", status: 400, code: "invalid_sustaining" };
    const { data: nomination, error } = await query.maybeSingle();
    throwIfMissing(error);
    if (!nomination) return { error: "That nomination was not found.", status: 404, code: "not_found" };
    const { data: horse, error: horseError } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", nomination.horse_id).maybeSingle();
    throwIfMissing(horseError);
    if (!horse || horse.owner_id !== userId) return { error: "That horse was not found.", status: 404, code: "not_found" };
    if (compliance.participantState || compliance.rulesVersion || compliance.rulesAcceptedAt) {
      const { error: complianceError } = await supabase
        .from("challenge_nominations")
        .update({
          participant_state: compliance.participantState,
          rules_version: compliance.rulesVersion,
          rules_accepted_at: compliance.rulesAcceptedAt,
          updated_at: new Date().toISOString(),
        })
        .eq("id", nomination.id);
      throwIfMissing(complianceError);
    }
    const envelope = await esignProvider().createEnvelope({ userId, kind, nominationId: nomination.id });
    const payment = await insertPayment({
      user_id: userId,
      kind: "quarterly_sustaining",
      amount: config.quarterlySustainingFee,
      quarter_id: config.activeQuarter,
      nomination_id: nomination.id,
      status: challengeStripe() ? "pending" : "stub",
      stub: !challengeStripe(),
    });
    const checkout = await startCheckout(payment, `Supreme Q quarterly sustaining — ${horse.name}`, true);
    if ("error" in checkout) return checkout;
    return {
      stub: checkout.stub,
      kind,
      nominationId: nomination.id,
      paymentId: payment.id,
      paymentIntentId: checkout.paymentIntentId ?? `pi_stub_${String(payment.id).replace(/-/g, "").slice(0, 16)}`,
      checkoutUrl: checkout.checkoutUrl,
      eSignUrl: envelope.signUrl,
      envelopeId: envelope.envelopeId,
      amount: config.quarterlySustainingFee,
      subscription: true,
      status: "pending_payment",
    };
  }

  const horseId = String(body.horseId ?? "");
  const sireSlotId = String(body.sireSlotId ?? "");
  const damName = String(body.damName ?? "").trim();
  const foalYear = Number(body.foalYear);
  const ageCategory = String(body.ageCategory ?? "2yo");
  const registrationNumber = body.registrationNumber ? String(body.registrationNumber).trim() : null;
  if (!isUuid(horseId) || !isUuid(sireSlotId) || !damName || !Number.isInteger(foalYear)) {
    return { error: "horseId, sireSlotId, damName, and foalYear are required.", status: 400, code: "invalid_nomination" };
  }
  if (!["weanling", "yearling", "2yo", "3yo", "4yo_plus"].includes(ageCategory)) {
    return { error: "ageCategory is not valid.", status: 400, code: "invalid_nomination" };
  }
  const requestedBreed = parseBreedInput(body.breed);
  if (!requestedBreed) return { error: "breed must be QH or TB.", status: 400, code: "invalid_breed" };

  const { data: horse, error: horseError } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", horseId).maybeSingle();
  throwIfMissing(horseError);
  if (!horse || horse.owner_id !== userId) return { error: "That horse was not found.", status: 404, code: "not_found" };

  const sireSlot = await selectOneWithBreedFallback<{ id: string; stallion_name: string; slot_number: number; breed?: string }>(
    "challenge_stallion_slots",
    "id,stallion_name,slot_number,breed",
    "id,stallion_name,slot_number",
    (query) => query.eq("id", sireSlotId),
  );
  if (!sireSlot) return { error: "That stallion program slot was not found.", status: 404, code: "not_found" };
  const breed: ChallengeBreed = normalizeStoredBreed(sireSlot.breed);
  if (body.breed != null && body.breed !== "" && requestedBreed !== breed) {
    return { error: "Offspring follow the sire's Challenge breed.", status: 409, code: "breed_mismatch" };
  }

  const { data: existing } = await supabase.from("challenge_nominations").select("id").eq("horse_id", horseId).maybeSingle();
  if (existing) return { error: "That horse is already nominated.", status: 409, code: "already_nominated" };

  const nomination = await insertWithBreedFallback(
    "challenge_nominations",
    {
      horse_id: horseId,
      sire_slot_id: sireSlotId,
      dam_name: damName,
      foal_year: foalYear,
      registration_number: registrationNumber,
      age_category: ageCategory,
      status: "pending_reg",
      qtr_sustaining_paid: false,
      active_quarter: config.activeQuarter,
      nomination_fee_paid: false,
      equibase_horse_id: body.equibaseHorseId ? String(body.equibaseHorseId).trim() : null,
      breeder_user_id: isUuid(body.breederUserId) ? body.breederUserId : userId,
      participant_state: compliance.participantState,
      rules_version: compliance.rulesVersion,
      rules_accepted_at: compliance.rulesAcceptedAt,
    },
    breed,
    "id",
  );
  if (!nomination?.id) throw new ChallengeUnavailable();

  const envelope = await esignProvider().createEnvelope({ userId, kind: "offspring", nominationId: nomination.id });
  await supabase.from("challenge_nominations").update({ esign_envelope_id: envelope.envelopeId }).eq("id", nomination.id);

  const amount = nominationFeeFor(config, ageCategory);
  const payment = await insertPayment({
    user_id: userId,
    kind: feeKind(ageCategory),
    amount,
    quarter_id: config.activeQuarter,
    nomination_id: nomination.id,
    status: challengeStripe() ? "pending" : "stub",
    stub: !challengeStripe(),
  });
  const checkout = await startCheckout(payment, `Supreme Q ${ageCategory} nomination — ${horse.name}`, false);
  if ("error" in checkout) return checkout;

  await recordHorseNominated({
    userId,
    breed,
    horseName: horse.name,
    stallionName: sireSlot.stallion_name ?? null,
    slotNumber: sireSlot.slot_number ?? null,
    amount,
  });

  let sustaining = null;
  if (body.autoPaySustaining === true) {
    sustaining = await nominateChallenge(userId, { kind: "sustaining", nominationId: nomination.id });
  }

  return {
    stub: checkout.stub,
    kind: "offspring",
    nominationId: nomination.id,
    breed,
    paymentId: payment.id,
    paymentIntentId: checkout.paymentIntentId ?? `pi_stub_${String(payment.id).replace(/-/g, "").slice(0, 16)}`,
    checkoutUrl: checkout.checkoutUrl,
    eSignUrl: envelope.signUrl,
    envelopeId: envelope.envelopeId,
    amount,
    sustainingFee: config.quarterlySustainingFee,
    sustaining,
    pendingRegistration: !registrationNumber,
    status: registrationNumber ? "pending_payment" : "pending_reg",
    participantState: compliance.participantState,
    rulesVersion: compliance.rulesVersion,
    rulesAcceptedAt: compliance.rulesAcceptedAt,
  };
}

export async function applyChallengePayment(paymentId: string, extras?: { checkoutId?: string | null; paymentIntentId?: string | null; subscriptionId?: string | null }) {
  const { data: payment, error } = await supabase.from("challenge_payments").select("*").eq("id", paymentId).maybeSingle();
  throwIfMissing(error);
  if (!payment) return { applied: false, reason: "missing_payment" };
  if (payment.status === "paid") return { applied: false, reason: "already_paid", paymentId };

  const paidOn = utahToday();
  const { error: payError } = await supabase
    .from("challenge_payments")
    .update({
      status: "paid",
      paid_at: new Date().toISOString(),
      stripe_checkout_id: extras?.checkoutId ?? payment.stripe_checkout_id,
      stripe_payment_intent_id: extras?.paymentIntentId ?? payment.stripe_payment_intent_id,
      stripe_subscription_id: extras?.subscriptionId ?? payment.stripe_subscription_id,
    })
    .eq("id", paymentId)
    .eq("status", payment.status);
  throwIfMissing(payError);

  if (payment.kind === "stallion_annual" && payment.stallion_slot_id) {
    const { error: slotError } = await supabase
      .from("challenge_stallion_slots")
      .update({ annual_fee_paid: true, status: "active" })
      .eq("id", payment.stallion_slot_id);
    throwIfMissing(slotError);
  }

  if (payment.nomination_id && payment.kind !== "quarterly_sustaining") {
    const { data: nomination } = await supabase
      .from("challenge_nominations")
      .select("id,registration_number,status")
      .eq("id", payment.nomination_id)
      .maybeSingle();
    const nextStatus = nomination?.registration_number ? "eligible" : "pending_reg";
    const { error: nomError } = await supabase
      .from("challenge_nominations")
      .update({ nomination_fee_paid: true, status: nextStatus, updated_at: new Date().toISOString() })
      .eq("id", payment.nomination_id);
    throwIfMissing(nomError);
  }

  if (payment.kind === "quarterly_sustaining" && payment.nomination_id) {
    const { data: nomination } = await supabase
      .from("challenge_nominations")
      .select("id,registration_number,nomination_fee_paid")
      .eq("id", payment.nomination_id)
      .maybeSingle();
    const nextStatus = nomination?.nomination_fee_paid && nomination?.registration_number ? "eligible" : nomination?.registration_number ? "eligible" : "pending_reg";
    const { error: susError } = await supabase
      .from("challenge_nominations")
      .update({
        qtr_sustaining_paid: true,
        sustaining_paid_on: paidOn,
        status: nomination?.registration_number ? "eligible" : nextStatus,
        active_quarter: payment.quarter_id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", payment.nomination_id);
    throwIfMissing(susError);
  }

  let breed: ChallengeBreed = "QH";
  if (payment.stallion_slot_id) {
    const slot = await selectOneWithBreedFallback<{ id: string; breed?: string }>(
      "challenge_stallion_slots",
      "id,breed",
      "id",
      (query) => query.eq("id", payment.stallion_slot_id),
    );
    breed = normalizeStoredBreed(slot?.breed);
  } else if (payment.nomination_id) {
    const nomination = await selectOneWithBreedFallback<{ id: string; breed?: string }>(
      "challenge_nominations",
      "id,breed",
      "id",
      (query) => query.eq("id", payment.nomination_id),
    );
    breed = normalizeStoredBreed(nomination?.breed);
  }
  const ledgerRow = {
    quarter_id: payment.quarter_id,
    kind: payment.kind,
    amount: payment.amount,
    stallion_slot_id: payment.stallion_slot_id,
    nomination_id: payment.nomination_id,
    paid_on: paidOn,
    breed,
  };
  const withBreed = await supabase.from("challenge_fee_ledger").insert(ledgerRow);
  if (withBreed.error) {
    if (!breedColumnMissing(withBreed.error)) throwIfMissing(withBreed.error);
    const { breed: _breed, ...legacy } = ledgerRow;
    const { error: ledgerError } = await supabase.from("challenge_fee_ledger").insert(legacy);
    throwIfMissing(ledgerError);
  }
  return { applied: true, paymentId };
}

export async function handleChallengeStripeEvent(raw: Buffer, signature: string) {
  const settings = challengeStripeSettings();
  const stripe = challengeStripe();
  if (challengeStripeLiveRefused()) return { ok: false as const, status: 400 };
  if (!settings || !stripe || !settings.webhookSecret) return { ok: false as const, status: 400 };
  let event: ChallengeStripeEvent;
  try {
    event = stripe.webhooks.constructEvent(raw, signature, settings.webhookSecret) as unknown as ChallengeStripeEvent;
  } catch {
    return { ok: false as const, status: 400 };
  }
  return applyChallengeStripeEvent(event);
}

export type ChallengeStripeEvent = {
  id: string;
  type: string;
  livemode?: boolean;
  data: { object: Record<string, unknown> };
};

export async function applyChallengeStripeEvent(event: ChallengeStripeEvent) {
  if (event.livemode) return { ok: true as const, ignored: "live" };
  const { data: seen } = await supabase.from("challenge_stripe_events").select("event_id").eq("event_id", event.id).maybeSingle();
  if (seen) return { ok: true as const, ignored: "duplicate" };

  const object = event.data.object ?? {};
  const metadata = (object.metadata ?? {}) as Record<string, string>;
  let paymentId = metadata.paymentId || (typeof object.client_reference_id === "string" ? object.client_reference_id : "");
  if (!paymentId && typeof object.id === "string") {
    const { data } = await supabase.from("challenge_payments").select("id").eq("stripe_checkout_id", object.id).maybeSingle();
    paymentId = data?.id ?? "";
  }

  if (
    paymentId &&
    (event.type === "checkout.session.completed" ||
      event.type === "payment_intent.succeeded" ||
      event.type === "invoice.paid")
  ) {
    await applyChallengePayment(paymentId, {
      checkoutId: event.type === "checkout.session.completed" && typeof object.id === "string" ? object.id : null,
      paymentIntentId: typeof object.payment_intent === "string" ? object.payment_intent : typeof object.id === "string" && event.type === "payment_intent.succeeded" ? object.id : null,
      subscriptionId: typeof object.subscription === "string" ? object.subscription : null,
    });
  }

  const { error } = await supabase.from("challenge_stripe_events").insert({ event_id: event.id, event_type: event.type });
  if (error && !/duplicate|unique/i.test(String(error.message ?? ""))) throwIfMissing(error);
  return { ok: true as const, paymentId: paymentId || null };
}

export { stubNominate } from "./nominate";
