import crypto from "crypto";
import { supabase } from "./supabase";
import { hipAiBonusLookOpen } from "./paywallWinback";

export type HipAiArm = { id: string; priceCents: number };

export type HipAiViewer = {
  id: string;
  emailVerified?: boolean;
  phone?: string | null;
  phoneVerified?: boolean;
};

export type HipAiOffer = {
  paywall: boolean;
  unlocked: boolean;
  freeAvailable: boolean;
  freeLeft: number;
  freeLimit: number;
  verified: boolean;
  priceCents: number;
  packPriceCents: number;
  packHips: number;
  salePassCents: number;
  salePass: boolean;
  monthPass: boolean;
  monthPassCents: number;
  savedCard: { brand: string; last4: string; wallet: string } | null;
  cardPrompt: "after_third" | "near_end" | null;
  hipCredits: number;
  balanceCents: number;
  hipId: string;
  saleId: string;
};

type Hold = {
  id: string;
  userId: string;
  hipId: string;
  amountCents: number;
  status: "held" | "captured" | "refunded";
};

type EventName =
  | "hip_ai_paywall_shown"
  | "purchase_started"
  | "purchased"
  | "free_used"
  | "sale_pass_purchased"
  | "month_pass_purchased"
  | "card_saved"
  | "card_prompt_shown"
  | "card_prompt_dismissed";

const PACK_HIPS = 10;

const memory = {
  balances: new Map<string, number>(),
  hipCredits: new Map<string, number>(),
  prices: null as { priceCents: number; packPriceCents: number; monthPassCents: number } | null,
  freeUsed: new Map<string, number>(),
  entitlements: new Map<string, "free" | "paid" | "pass">(),
  salePasses: new Set<string>(),
  monthPasses: new Map<string, number>(),
  holds: new Map<string, Hold>(),
  events: [] as { userId: string; arm: string; event: EventName; hipId: string; priceCents: number }[],
  topups: new Set<string>(),
  viewers: new Map<string, HipAiViewer>(),
  promises: new Map<string, number>(),
  configuredFree: null as number | null,
  cards: new Map<string, { customerId: string; paymentMethodId: string; brand: string; last4: string; wallet: string; savedWhere: string }>(),
  prompts: new Map<string, { afterThird: boolean; nearEnd: boolean }>(),
  checkouts: new Map<string, { userId: string; kind: "pack" | "month_pass" | "setup"; amountCents: number; status: "open" | "fulfilled" | "failed" }>(),
};

export function hipAiPaywallOn() {
  return (process.env.FEATURE_HIP_AI_PAYWALL ?? "").trim() === "on";
}

export function hipAiFreeLookups() {
  const raw = Number((process.env.HIP_AI_FREE_LOOKUPS ?? "15").trim());
  return Number.isInteger(raw) && raw >= 0 && raw <= 100 ? raw : 15;
}

/** Billing admin override, or the env default. Null in billing_settings means the env value. */
export async function configuredHipAiFreeLookups() {
  if (memory.configuredFree != null) return memory.configuredFree;
  const { data } = await supabase.from("billing_settings").select("hip_ai_free_lookups").eq("id", true).maybeSingle();
  const stored = data?.hip_ai_free_lookups;
  const next = Number.isInteger(stored) ? Number(stored) : hipAiFreeLookups();
  memory.configuredFree = next;
  return next;
}

export async function setConfiguredHipAiFreeLookups(count: number) {
  if (!Number.isInteger(count) || count < 0 || count > 100) return { ok: false as const, error: "Free looks must be a whole number from 0 to 100." };
  memory.configuredFree = count;
  await supabase.from("billing_settings").update({ hip_ai_free_lookups: count, updated_at: new Date().toISOString() }).eq("id", true);
  return { ok: true as const, freeLookups: count };
}

/** A user keeps the allowance they were first promised. A later admin change applies only to new allowances. */
export async function promisedHipAiFreeLookups(userId: string) {
  const saved = memory.promises.get(userId);
  if (saved != null) return saved;
  const { data } = await supabase.from("hip_ai_free_promises").select("free_lookups").eq("user_id", userId).maybeSingle();
  if (data && Number.isInteger(data.free_lookups)) {
    memory.promises.set(userId, Number(data.free_lookups));
    return Number(data.free_lookups);
  }
  const promised = await configuredHipAiFreeLookups();
  memory.promises.set(userId, promised);
  await supabase.from("hip_ai_free_promises").upsert({ user_id: userId, free_lookups: promised }, { onConflict: "user_id" });
  return promised;
}

export function hipAiSalePassCents() {
  return 999;
}

function envCents(name: string, fallback: number, max = 100_000) {
  const raw = Number((process.env[name] ?? String(fallback)).trim());
  return Number.isInteger(raw) && raw > 0 && raw <= max ? raw : fallback;
}

/** One price set for every user. Billing admin can change it; a change applies to everyone. */
export async function hipAiPrices() {
  if (memory.prices) return memory.prices;
  const { data } = await supabase
    .from("billing_settings")
    .select("hip_ai_price_cents,hip_ai_pack_cents,hip_ai_month_pass_cents")
    .eq("id", true)
    .maybeSingle();
  memory.prices = {
    priceCents: Number.isInteger(data?.hip_ai_price_cents) ? Number(data?.hip_ai_price_cents) : envCents("HIP_AI_PRICE_CENTS", 99, 99),
    packPriceCents: Number.isInteger(data?.hip_ai_pack_cents) ? Number(data?.hip_ai_pack_cents) : envCents("HIP_AI_PACK_CENTS", 799),
    monthPassCents: Number.isInteger(data?.hip_ai_month_pass_cents) ? Number(data?.hip_ai_month_pass_cents) : envCents("HIP_AI_MONTH_PASS_CENTS", 999),
  };
  return memory.prices;
}

export async function setHipAiPrices(input: { priceCents: number; packPriceCents: number; monthPassCents: number }) {
  if (!Number.isInteger(input.priceCents) || input.priceCents <= 0 || input.priceCents >= 100) {
    return { ok: false as const, error: "The hip price must be under $1." };
  }
  if (!Number.isInteger(input.packPriceCents) || input.packPriceCents <= 0 || !Number.isInteger(input.monthPassCents) || input.monthPassCents <= 0) {
    return { ok: false as const, error: "Pack and monthly pass prices must be whole cents." };
  }
  memory.prices = { ...input };
  await supabase
    .from("billing_settings")
    .update({
      hip_ai_price_cents: input.priceCents,
      hip_ai_pack_cents: input.packPriceCents,
      hip_ai_month_pass_cents: input.monthPassCents,
      updated_at: new Date().toISOString(),
    })
    .eq("id", true);
  return { ok: true as const, prices: memory.prices };
}

/** Kept so older callers compile. There is no per-user price arm. */
export function hipAiPriceArms(): HipAiArm[] {
  return [{ id: "hip", priceCents: 99 }];
}

export function resetHipAiPaywallMemory() {
  memory.balances.clear();
  memory.hipCredits.clear();
  memory.prices = null;
  memory.freeUsed.clear();
  memory.entitlements.clear();
  memory.salePasses.clear();
  memory.monthPasses.clear();
  memory.holds.clear();
  memory.events.length = 0;
  memory.topups.clear();
  memory.viewers.clear();
  memory.promises.clear();
  memory.configuredFree = null;
  memory.cards.clear();
  memory.prompts.clear();
  memory.checkouts.clear();
}

export function rememberHipAiViewer(viewer: HipAiViewer) {
  memory.viewers.set(viewer.id, viewer);
}

function entitlementKey(userId: string, hipId: string) {
  return `${userId}:${hipId}`;
}


function viewerOf(userId: string): HipAiViewer {
  return memory.viewers.get(userId) ?? { id: userId, emailVerified: false };
}

function verifiedOf(viewer: HipAiViewer) {
  return viewer.emailVerified === true || viewer.phoneVerified === true;
}

function freeKey(viewer: HipAiViewer) {
  if (viewer.phoneVerified && viewer.phone) return `phone:${viewer.phone}`;
  return `user:${viewer.id}`;
}

function savedCardOf(userId: string) {
  const card = memory.cards.get(userId);
  if (!card?.paymentMethodId || !card.last4) return null;
  return { brand: card.brand, last4: card.last4, wallet: card.wallet };
}

function cardPromptOf(userId: string, used: number, freeLeft: number): "after_third" | "near_end" | null {
  if (savedCardOf(userId)) return null;
  const prompt = memory.prompts.get(userId) ?? { afterThird: false, nearEnd: false };
  if (used >= 3 && !prompt.afterThird) return "after_third";
  if (freeLeft > 0 && freeLeft <= 3 && prompt.afterThird && !prompt.nearEnd) return "near_end";
  return null;
}

export function noteHipAiCardPrompt(userId: string, which: "after_third" | "near_end", dismissed: boolean) {
  const prompt = memory.prompts.get(userId) ?? { afterThird: false, nearEnd: false };
  if (which === "after_third") prompt.afterThird = true;
  if (which === "near_end") prompt.nearEnd = true;
  memory.prompts.set(userId, prompt);
  return dismissed;
}

export function rememberHipAiCard(userId: string, card: { customerId: string; paymentMethodId: string; brand: string; last4: string; wallet: string; savedWhere: string }) {
  memory.cards.set(userId, card);
}

export function hipAiCard(userId: string) {
  return memory.cards.get(userId) ?? null;
}

export function forgetHipAiCard(userId: string) {
  const card = memory.cards.get(userId);
  if (!card) return;
  memory.cards.set(userId, { ...card, paymentMethodId: "", brand: "", last4: "", wallet: "" });
}

export function rememberHipAiCheckout(stripeRef: string, row: { userId: string; kind: "pack" | "month_pass" | "setup"; amountCents: number; status: "open" | "fulfilled" | "failed" }) {
  memory.checkouts.set(stripeRef, row);
}

export function hipAiCheckout(stripeRef: string) {
  return memory.checkouts.get(stripeRef) ?? null;
}

export async function fulfillHipAiCheckout(stripeRef: string) {
  const row = memory.checkouts.get(stripeRef);
  if (!row) return { ok: false as const, error: "That checkout is not on file." };
  if (row.status === "fulfilled") return { ok: true as const, already: true, kind: row.kind };
  if (row.kind === "pack") await buyHipAiPack(row.userId, stripeRef);
  if (row.kind === "month_pass") {
    memory.monthPasses.set(row.userId, Date.now() + 30 * 24 * 60 * 60 * 1000);
    await noteHipAiEvent(row.userId, "month_pass_purchased", "month", "month_pass", (await hipAiPrices()).monthPassCents);
  }
  row.status = "fulfilled";
  memory.checkouts.set(stripeRef, row);
  return { ok: true as const, already: false, kind: row.kind };
}

export function hipAiCardSavedReport() {
  const saved = [...memory.cards.values()].filter((card) => card.paymentMethodId);
  const where: Record<string, number> = {};
  for (const card of saved) where[card.savedWhere || "unknown"] = (where[card.savedWhere || "unknown"] ?? 0) + 1;
  const prompted = [...memory.prompts.values()].filter((prompt) => prompt.afterThird || prompt.nearEnd).length;
  return { saved: saved.length, prompted, rate: prompted ? Number((saved.length / prompted).toFixed(4)) : 0, where };
}

export async function assignHipAiArm(_userId: string): Promise<HipAiArm> {
  const prices = await hipAiPrices();
  return { id: "hip", priceCents: prices.priceCents };
}

function hipCreditsOf(userId: string) {
  return memory.hipCredits.get(userId) ?? 0;
}

async function setHipCredits(userId: string, credits: number) {
  memory.hipCredits.set(userId, Math.max(0, credits));
}

export async function hipAiOffer(userId: string, hipId: string, saleId = ""): Promise<HipAiOffer> {
  const viewer = viewerOf(userId);
  const prices = await hipAiPrices();
  const monthPass = (memory.monthPasses.get(userId) ?? 0) > Date.now() || (await appleHipMonth(userId));
  const unlocked = (await hasEntitlement(userId, hipId)) || monthPass || (saleId ? memory.salePasses.has(`${userId}:${saleId}`) : false);
  const verified = verifiedOf(viewer);
  const limit = await promisedHipAiFreeLookups(userId);
  const used = verified ? memory.freeUsed.get(freeKey(viewer)) ?? 0 : limit;
  const freeLeft = verified ? Math.max(0, limit - used) : 0;
  const freeAvailable = freeLeft > 0;
  const held = [...memory.holds.values()].some((hold) => hold.userId === userId && hold.hipId === hipId && hold.status === "held");
  const hipCredits = hipCreditsOf(userId);
  return {
    paywall: hipAiPaywallOn() && !unlocked && !freeAvailable && !held,
    unlocked,
    freeAvailable,
    freeLeft,
    freeLimit: limit,
    verified,
    priceCents: prices.priceCents,
    packPriceCents: prices.packPriceCents,
    packHips: PACK_HIPS,
    salePassCents: prices.monthPassCents,
    salePass: monthPass,
    monthPass,
    monthPassCents: prices.monthPassCents,
    savedCard: savedCardOf(userId),
    cardPrompt: cardPromptOf(userId, used, freeLeft),
    hipCredits,
    balanceCents: hipCredits * prices.priceCents,
    hipId,
    saleId,
  };
}

export async function noteHipAiEvent(userId: string, event: EventName, hipId: string, armId?: string, priceCents?: number) {
  const prices = await hipAiPrices();
  const row = { userId, arm: armId ?? "all", event, hipId, priceCents: priceCents ?? prices.priceCents };
  memory.events.push(row);
  await writeEvent(row);
}

export async function holdHipAiPurchase(userId: string, hipId: string, saleId = "") {
  const offer = await hipAiOffer(userId, hipId, saleId);
  if (offer.unlocked) return { ok: true as const, already: true, offer };
  if (offer.freeAvailable) return { ok: false as const, status: 409, error: "You still have free AI looks. Analyze this hip to use one.", offer };
  const open = [...memory.holds.values()].find((hold) => hold.userId === userId && hold.hipId === hipId && hold.status === "held");
  if (open) return { ok: true as const, already: false, holdId: open.id, offer };
  if (offer.hipCredits < 1) {
    return { ok: false as const, status: 402, error: "Buy a hip pack to unlock this hip.", code: "credits_required", offer };
  }
  await setHipCredits(userId, offer.hipCredits - 1);
  const hold: Hold = { id: crypto.randomUUID(), userId, hipId, amountCents: offer.priceCents, status: "held" };
  memory.holds.set(hold.id, hold);
  await writeHold(hold);
  await noteHipAiEvent(userId, "purchase_started", hipId);
  return { ok: true as const, already: false, holdId: hold.id, offer: await hipAiOffer(userId, hipId, saleId) };
}

export async function settleHipAiSuccess(userId: string, hipId: string, saleId = "") {
  if (!hipId) return;
  if (await hasEntitlement(userId, hipId)) return;
  if ((memory.monthPasses.get(userId) ?? 0) > Date.now() || (saleId && memory.salePasses.has(`${userId}:${saleId}`))) {
    await grantEntitlement(userId, hipId, "pass");
    return;
  }
  const hold = [...memory.holds.values()].find((item) => item.userId === userId && item.hipId === hipId && item.status === "held");
  if (hold) {
    hold.status = "captured";
    await writeHold(hold);
    await grantEntitlement(userId, hipId, "paid");
    await noteHipAiEvent(userId, "purchased", hipId);
    return;
  }
  const viewer = viewerOf(userId);
  if (!verifiedOf(viewer)) return;
  const key = freeKey(viewer);
  const used = memory.freeUsed.get(key) ?? 0;
  if (used >= (await promisedHipAiFreeLookups(userId))) {
    if (!hipAiBonusLookOpen(userId)) return;
  }
  memory.freeUsed.set(key, used + 1);
  await supabase.from("hip_ai_free_uses").upsert({ free_key: key, used_count: used + 1, updated_at: new Date().toISOString() }, { onConflict: "free_key" });
  await grantEntitlement(userId, hipId, "free");
  await noteHipAiEvent(userId, "free_used", hipId);
}

export async function refundHipAiFailure(userId: string, hipId: string) {
  const hold = [...memory.holds.values()].find((item) => item.userId === userId && item.hipId === hipId && item.status === "held");
  if (!hold) return;
  hold.status = "refunded";
  await setHipCredits(userId, hipCreditsOf(userId) + 1);
  await writeHold(hold);
}

export async function undoHipAiPurchase(userId: string, hipId: string) {
  if (memory.entitlements.get(entitlementKey(userId, hipId)) !== "paid") {
    return { ok: false as const, error: "That unlock can no longer be undone." };
  }
  memory.entitlements.delete(entitlementKey(userId, hipId));
  await setHipCredits(userId, hipCreditsOf(userId) + 1);
  const offer = await hipAiOffer(userId, hipId);
  return { ok: true as const, balanceCents: offer.balanceCents, hipCredits: offer.hipCredits };
}

async function appleHipMonth(userId: string) {
  try {
    const { appleEntitlementActive } = await import("./appleIap.js");
    return appleEntitlementActive(userId, "hip.month");
  } catch {
    return false;
  }
}

/** Apple in-app purchase: unlock one hip without a Stripe charge. */
export async function grantHipAiPaidLook(userId: string, hipId: string) {
  if (!userId || !hipId) return;
  await grantEntitlement(userId, hipId, "paid");
}

/** Apple in-app purchase: monthly Analyze Hip pass. */
export function grantHipAiMonthPass(userId: string, untilMs: number) {
  memory.monthPasses.set(userId, untilMs);
}

export async function buyHipAiPack(userId: string, reference: string) {
  const prices = await hipAiPrices();
  if (!memory.topups.has(reference)) {
    memory.topups.add(reference);
    await setHipCredits(userId, hipCreditsOf(userId) + PACK_HIPS);
    await noteHipAiEvent(userId, "purchased", "pack", "pack", prices.packPriceCents);
  }
  return { balanceCents: hipCreditsOf(userId) * prices.priceCents, hipCredits: hipCreditsOf(userId), amountCents: prices.packPriceCents, hips: PACK_HIPS };
}

export async function buyHipAiSalePass(userId: string, saleId: string, reference: string) {
  if (!saleId) return { ok: false as const, error: "Choose a sale." };
  if (!memory.topups.has(reference)) {
    memory.topups.add(reference);
    memory.salePasses.add(`${userId}:${saleId}`);
    await noteHipAiEvent(userId, "sale_pass_purchased", saleId, "sale_pass", hipAiSalePassCents());
  }
  return { ok: true as const, saleId, salePassCents: hipAiSalePassCents() };
}

export async function creditWallet(userId: string, amountCents: number, reference: string) {
  if (memory.topups.has(reference)) return balanceOf(userId);
  memory.topups.add(reference);
  await setBalance(userId, (await balanceOf(userId)) + amountCents);
  return balanceOf(userId);
}

export async function walletBalance(userId: string) {
  return balanceOf(userId);
}

export function hipAiPaywallReport() {
  const prices = memory.prices ?? { priceCents: 99, packPriceCents: 799, monthPassCents: 999 };
  const count = (name: EventName, plan?: string) =>
    memory.events.filter((event) => event.event === name && (!plan || event.arm === plan)).length;
  const shown = count("hip_ai_paywall_shown");
  const pack = count("purchased", "pack");
  const month = count("month_pass_purchased");
  const hips = count("purchased", "all") + count("purchased", "hip");
  const purchased = pack + month;
  return {
    overall: {
      shown,
      purchaseStarted: count("purchase_started"),
      purchased,
      conversion: shown ? Number((purchased / shown).toFixed(4)) : 0,
      freeUsed: count("free_used"),
      revenueCents: pack * prices.packPriceCents + month * prices.monthPassCents,
    },
    plans: [
      { plan: "pack", priceCents: prices.packPriceCents, purchased: pack, revenueCents: pack * prices.packPriceCents },
      { plan: "month_pass", priceCents: prices.monthPassCents, purchased: month, revenueCents: month * prices.monthPassCents },
      { plan: "hip", priceCents: prices.priceCents, purchased: hips, revenueCents: 0 },
    ],
  };
}

export function redactHipAiBody<T extends Record<string, unknown>>(body: T): T {
  return {
    ...body,
    estimatedValue: "",
    estimatedValueRange: "",
    estimatedValueWhy: [],
    estimatedValueConfidence: "",
    familySalesHistory: [],
    saleComps: [],
    sources: [],
    paywalled: true,
  };
}

async function balanceOf(userId: string) {
  if (memory.balances.has(userId)) return memory.balances.get(userId) ?? 0;
  const stored = await readBalance(userId);
  memory.balances.set(userId, stored);
  return stored;
}

async function setBalance(userId: string, cents: number) {
  memory.balances.set(userId, cents);
  await writeBalance(userId, cents);
}

async function hasEntitlement(userId: string, hipId: string) {
  const key = entitlementKey(userId, hipId);
  if (memory.entitlements.has(key)) return true;
  const stored = await readEntitlement(userId, hipId);
  if (stored) memory.entitlements.set(key, "paid");
  return stored;
}

async function grantEntitlement(userId: string, hipId: string, kind: "free" | "paid" | "pass") {
  memory.entitlements.set(entitlementKey(userId, hipId), kind);
  await writeEntitlement(userId, hipId, kind === "pass" ? "paid" : kind);
}

async function readBalance(userId: string) {
  const { data, error } = await supabase.from("stayblz_credit_wallets").select("balance_cents").eq("user_id", userId).maybeSingle();
  if (error || !data) return 0;
  return Number(data.balance_cents) || 0;
}

async function writeBalance(userId: string, cents: number) {
  await supabase.from("stayblz_credit_wallets").upsert({ user_id: userId, balance_cents: cents, updated_at: new Date().toISOString() });
}

async function readArm(userId: string): Promise<HipAiArm | null> {
  const { data, error } = await supabase.from("hip_ai_price_arms").select("arm,price_cents").eq("user_id", userId).maybeSingle();
  if (error || !data) return null;
  return { id: String(data.arm), priceCents: Number(data.price_cents) };
}

async function writeArm(userId: string, arm: HipAiArm) {
  await supabase.from("hip_ai_price_arms").upsert({ user_id: userId, arm: arm.id, price_cents: arm.priceCents });
}

async function readEntitlement(userId: string, hipId: string) {
  const { data, error } = await supabase.from("hip_ai_entitlements").select("hip_id").eq("user_id", userId).eq("hip_id", hipId).maybeSingle();
  return !error && !!data;
}

async function writeEntitlement(userId: string, hipId: string, kind: "free" | "paid") {
  await supabase.from("hip_ai_entitlements").upsert({ user_id: userId, hip_id: hipId, kind });
}

async function writeHold(hold: Hold) {
  await supabase.from("hip_ai_credit_holds").upsert({
    id: hold.id,
    user_id: hold.userId,
    hip_id: hold.hipId,
    amount_cents: hold.amountCents,
    status: hold.status,
  });
}

async function writeEvent(row: { userId: string; arm: string; event: EventName; hipId: string; priceCents: number }) {
  await supabase.from("hip_ai_paywall_events").insert({
    user_id: row.userId,
    arm: row.arm,
    event: row.event,
    hip_id: row.hipId,
    price_cents: row.priceCents,
  });
}
