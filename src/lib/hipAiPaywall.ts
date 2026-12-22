import crypto from "crypto";
import { supabase } from "./supabase";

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
  arm: string;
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

type EventName = "hip_ai_paywall_shown" | "purchase_started" | "purchased" | "free_used" | "sale_pass_purchased";

const PACK_HIPS = 10;

const memory = {
  balances: new Map<string, number>(),
  arms: new Map<string, HipAiArm>(),
  freeUsed: new Map<string, number>(),
  entitlements: new Map<string, "free" | "paid" | "pass">(),
  salePasses: new Set<string>(),
  holds: new Map<string, Hold>(),
  events: [] as { userId: string; arm: string; event: EventName; hipId: string; priceCents: number }[],
  topups: new Set<string>(),
  viewers: new Map<string, HipAiViewer>(),
};

export function hipAiPaywallOn() {
  return (process.env.FEATURE_HIP_AI_PAYWALL ?? "").trim() === "on";
}

export function hipAiFreeLookups() {
  const raw = Number((process.env.HIP_AI_FREE_LOOKUPS ?? "15").trim());
  return Number.isInteger(raw) && raw >= 0 && raw <= 100 ? raw : 15;
}

export function hipAiSalePassCents() {
  const raw = Number((process.env.HIP_AI_SALE_PASS_CENTS ?? "999").trim());
  return Number.isInteger(raw) && raw > 0 ? raw : 999;
}

export function hipAiPriceArms(): HipAiArm[] {
  const raw = (process.env.HIP_AI_PRICE_ARMS ?? "60,79,99").trim();
  const prices = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((cents) => Number.isInteger(cents) && cents > 0 && cents < 100);
  const unique = [...new Set(prices.length ? prices : [60, 79, 99])];
  return unique.map((priceCents) => ({ id: `p${priceCents}`, priceCents }));
}

export function resetHipAiPaywallMemory() {
  memory.balances.clear();
  memory.arms.clear();
  memory.freeUsed.clear();
  memory.entitlements.clear();
  memory.salePasses.clear();
  memory.holds.clear();
  memory.events.length = 0;
  memory.topups.clear();
  memory.viewers.clear();
}

export function rememberHipAiViewer(viewer: HipAiViewer) {
  memory.viewers.set(viewer.id, viewer);
}

function entitlementKey(userId: string, hipId: string) {
  return `${userId}:${hipId}`;
}

function armIndex(userId: string, count: number) {
  const digest = crypto.createHash("sha256").update(userId).digest();
  return digest.readUInt32BE(0) % count;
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

export async function assignHipAiArm(userId: string): Promise<HipAiArm> {
  const saved = memory.arms.get(userId);
  if (saved) return saved;
  const stored = await readArm(userId);
  if (stored) {
    memory.arms.set(userId, stored);
    return stored;
  }
  const arms = hipAiPriceArms();
  const arm = arms[armIndex(userId, arms.length)] ?? arms[0];
  memory.arms.set(userId, arm);
  await writeArm(userId, arm);
  return arm;
}

export async function hipAiOffer(userId: string, hipId: string, saleId = ""): Promise<HipAiOffer> {
  const viewer = viewerOf(userId);
  const arm = await assignHipAiArm(userId);
  const unlocked = (await hasEntitlement(userId, hipId)) || (saleId ? memory.salePasses.has(`${userId}:${saleId}`) : false);
  const verified = verifiedOf(viewer);
  const used = verified ? memory.freeUsed.get(freeKey(viewer)) ?? 0 : hipAiFreeLookups();
  const freeLeft = verified ? Math.max(0, hipAiFreeLookups() - used) : 0;
  const freeAvailable = freeLeft > 0;
  const held = [...memory.holds.values()].some((hold) => hold.userId === userId && hold.hipId === hipId && hold.status === "held");
  const balanceCents = await balanceOf(userId);
  return {
    paywall: hipAiPaywallOn() && !unlocked && !freeAvailable && !held,
    unlocked,
    freeAvailable,
    freeLeft,
    freeLimit: hipAiFreeLookups(),
    verified,
    priceCents: arm.priceCents,
    packPriceCents: arm.priceCents * PACK_HIPS,
    packHips: PACK_HIPS,
    salePassCents: hipAiSalePassCents(),
    salePass: saleId ? memory.salePasses.has(`${userId}:${saleId}`) : false,
    arm: arm.id,
    balanceCents,
    hipId,
    saleId,
  };
}

export async function noteHipAiEvent(userId: string, event: EventName, hipId: string, armId?: string, priceCents?: number) {
  const arm = await assignHipAiArm(userId);
  const row = { userId, arm: armId ?? arm.id, event, hipId, priceCents: priceCents ?? arm.priceCents };
  memory.events.push(row);
  await writeEvent(row);
}

export async function holdHipAiPurchase(userId: string, hipId: string, saleId = "") {
  const offer = await hipAiOffer(userId, hipId, saleId);
  if (offer.unlocked) return { ok: true as const, already: true, offer };
  if (offer.freeAvailable) return { ok: false as const, status: 409, error: "You still have free AI looks. Analyze this hip to use one.", offer };
  const open = [...memory.holds.values()].find((hold) => hold.userId === userId && hold.hipId === hipId && hold.status === "held");
  if (open) return { ok: true as const, already: false, holdId: open.id, offer };
  if (offer.balanceCents < offer.priceCents) {
    return { ok: false as const, status: 402, error: "Buy a hip pack to unlock this hip.", code: "credits_required", offer };
  }
  await setBalance(userId, offer.balanceCents - offer.priceCents);
  const hold: Hold = { id: crypto.randomUUID(), userId, hipId, amountCents: offer.priceCents, status: "held" };
  memory.holds.set(hold.id, hold);
  await writeHold(hold);
  await noteHipAiEvent(userId, "purchase_started", hipId);
  return { ok: true as const, already: false, holdId: hold.id, offer: await hipAiOffer(userId, hipId, saleId) };
}

export async function settleHipAiSuccess(userId: string, hipId: string, saleId = "") {
  if (!hipId) return;
  if (await hasEntitlement(userId, hipId)) return;
  if (saleId && memory.salePasses.has(`${userId}:${saleId}`)) {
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
  if (used >= hipAiFreeLookups()) return;
  memory.freeUsed.set(key, used + 1);
  await grantEntitlement(userId, hipId, "free");
  await noteHipAiEvent(userId, "free_used", hipId);
}

export async function refundHipAiFailure(userId: string, hipId: string) {
  const hold = [...memory.holds.values()].find((item) => item.userId === userId && item.hipId === hipId && item.status === "held");
  if (!hold) return;
  hold.status = "refunded";
  await setBalance(userId, (await balanceOf(userId)) + hold.amountCents);
  await writeHold(hold);
}

export async function undoHipAiPurchase(userId: string, hipId: string) {
  if (memory.entitlements.get(entitlementKey(userId, hipId)) !== "paid") {
    return { ok: false as const, error: "That unlock can no longer be undone." };
  }
  const arm = await assignHipAiArm(userId);
  memory.entitlements.delete(entitlementKey(userId, hipId));
  await setBalance(userId, (await balanceOf(userId)) + arm.priceCents);
  return { ok: true as const, balanceCents: await balanceOf(userId) };
}

export async function buyHipAiPack(userId: string, reference: string) {
  const arm = await assignHipAiArm(userId);
  const amount = arm.priceCents * PACK_HIPS;
  if (!memory.topups.has(reference)) {
    memory.topups.add(reference);
    await setBalance(userId, (await balanceOf(userId)) + amount);
    await noteHipAiEvent(userId, "purchase_started", "pack");
  }
  return { balanceCents: await balanceOf(userId), amountCents: amount, hips: PACK_HIPS, arm: arm.id };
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
  const arms = [...hipAiPriceArms(), { id: "sale_pass", priceCents: hipAiSalePassCents() }];
  return arms.map((arm) => {
    const rows = memory.events.filter((event) => event.arm === arm.id);
    const count = (name: EventName) => rows.filter((event) => event.event === name).length;
    const purchased = arm.id === "sale_pass" ? count("sale_pass_purchased") : count("purchased");
    return {
      arm: arm.id,
      priceCents: arm.priceCents,
      shown: count("hip_ai_paywall_shown"),
      purchaseStarted: count("purchase_started"),
      purchased,
      freeUsed: count("free_used"),
      revenueCents: purchased * arm.priceCents,
    };
  });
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
