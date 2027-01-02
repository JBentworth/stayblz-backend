import { notify } from "./notify";
import { aiAutoRefillDebounceMs, aiAutoRefillMonthlyCapCents, aiCreditPackById, aiPaidRunsOn } from "./aiPaidRunsConfig";
import { loadCreditSettings, monthPurchaseSpendCents, saveCreditSettings } from "./aiCreditLedger";
import { purchaseAiCreditPack } from "./aiCreditsStripe";

const inFlight = new Set<string>();

export async function setAutoRefill(memberId: string, input: { enabled: boolean; packId: string | null; threshold: number }) {
  if (input.enabled) {
    if (!input.packId || !aiCreditPackById(input.packId)) {
      throw Object.assign(new Error("Choose a Stayblz AI run pack."), { status: 400, code: "unknown_pack" });
    }
  }
  await saveCreditSettings(memberId, {
    auto_refill_enabled: input.enabled,
    auto_refill_pack_id: input.packId,
    auto_refill_threshold: input.threshold,
  });
  return loadCreditSettings(memberId);
}

export async function maybeAutoRefill(memberId: string, balance: number) {
  if (!aiPaidRunsOn()) return { started: false };
  const settings = await loadCreditSettings(memberId);
  if (settings.auto_refill_enabled !== true) return { started: false };
  const threshold = Number(settings.auto_refill_threshold ?? 10);
  if (balance >= threshold) return { started: false };
  const packId = settings.auto_refill_pack_id ?? "";
  const pack = aiCreditPackById(packId);
  if (!pack) return { started: false };
  if (settings.refill_in_flight || inFlight.has(memberId)) return { started: false, debounced: true };
  const last = settings.last_refill_at ? Date.parse(settings.last_refill_at) : 0;
  if (last && Date.now() - last < aiAutoRefillDebounceMs()) return { started: false, debounced: true };
  const cap = settings.monthly_spend_cap_cents ?? aiAutoRefillMonthlyCapCents();
  if (cap > 0) {
    const spent = await monthPurchaseSpendCents(memberId);
    if (spent + pack.priceCents > cap) {
      await disableAutoRefill(memberId, "Auto-refill stopped because this month's Stayblz AI spend cap was reached.");
      return { started: false, capped: true };
    }
  }
  inFlight.add(memberId);
  await saveCreditSettings(memberId, { refill_in_flight: true, last_refill_at: new Date().toISOString() });
  try {
    const result = await purchaseAiCreditPack(memberId, pack.id, {
      offSession: true,
      idempotencyKey: `ai-credits-refill:${memberId}:${pack.id}:${new Date().toISOString().slice(0, 16)}`,
    });
    if (result.status !== "succeeded") {
      await disableAutoRefill(memberId, "Auto-refill needs you to confirm the card. Auto-refill is off until you turn it back on.");
      return { started: true, failed: true };
    }
    await saveCreditSettings(memberId, { refill_in_flight: false, last_refill_at: new Date().toISOString() });
    return { started: true, failed: false };
  } catch {
    await disableAutoRefill(memberId, "Auto-refill could not charge the saved card. Auto-refill is off until you turn it back on.");
    return { started: true, failed: true };
  } finally {
    inFlight.delete(memberId);
  }
}

async function disableAutoRefill(memberId: string, body: string) {
  await saveCreditSettings(memberId, { auto_refill_enabled: false, refill_in_flight: false });
  notify({
    kind: "billing",
    to: [memberId],
    actor: null,
    title: "Stayblz AI auto-refill stopped",
    body,
    link: "/ai",
    ref: `ai-credits-refill-failed:${memberId}:${new Date().toISOString().slice(0, 13)}`,
  });
}

export function resetAutoRefillForTests() {
  inFlight.clear();
}
