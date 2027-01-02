/**
 * Prepaid Gemini and xAI balances. Current remaining is the last admin-set
 * amount minus metered cost since that timestamp. Re-setting the balance is
 * the reconciliation path.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { loadAiSpendEvents, memoryAiSpendEvents, type AiSpendEvent } from "./aiSpendMeter";
import type { AiPriceProvider } from "./aiProviderPrices";

export type PrepaidBalance = {
  provider: AiPriceProvider;
  setUsd: number;
  setAt: string;
  spentSinceSetUsd: number;
  remainingUsd: number;
  remainingRatio: number | null;
};

const memoryBalances = new Map<AiPriceProvider, { setUsd: number; setAt: string; setBy: string | null; note: string | null }>();

export function resetAiSpendBalancesForTests() {
  if (process.env.NODE_ENV !== "test") return;
  memoryBalances.clear();
}

function spentSince(events: AiSpendEvent[], provider: AiPriceProvider, setAt: string) {
  return events
    .filter((row) => row.provider === provider && row.createdAt >= setAt)
    .reduce((sum, row) => sum + Number(row.estimatedUsd ?? 0), 0);
}

export async function setPrepaidBalance(input: {
  provider: AiPriceProvider;
  balanceUsd: number;
  setBy?: string | null;
  note?: string | null;
  setAt?: string;
}) {
  const provider = input.provider;
  const balanceUsd = Number(input.balanceUsd);
  if (provider !== "gemini" && provider !== "xai") throw new Error("provider");
  if (!Number.isFinite(balanceUsd) || balanceUsd < 0 || balanceUsd > 10_000_000) throw new Error("balance");
  const setAt = input.setAt ?? new Date().toISOString();
  const row = { setUsd: Number(balanceUsd.toFixed(4)), setAt, setBy: input.setBy ?? null, note: input.note ?? null };
  memoryBalances.set(provider, row);
  try {
    const { error } = await supabase.from("ai_provider_prepaid_balances").upsert({
      provider,
      balance_usd: row.setUsd,
      set_at: setAt,
      set_by: row.setBy,
      note: row.note,
    }, { onConflict: "provider" });
    if (error && !schemaMissing(error)) warnOnce("ai-spend-balance", "[ai-spend] prepaid balance could not be saved.");
  } catch {
    warnOnce("ai-spend-balance", "[ai-spend] prepaid balance could not be saved.");
  }
  try {
    const { clearAiSpendAlertState } = await import("./aiSpendAlerts.js");
    await clearAiSpendAlertState(provider);
  } catch {
    // A failed alert-state clear does not undo the new balance.
  }
  return currentPrepaidBalance(provider);
}

async function readSetBalances() {
  const found = new Map(memoryBalances);
  try {
    const { data, error } = await supabase.from("ai_provider_prepaid_balances").select("provider,balance_usd,set_at,set_by,note");
    if (error) {
      if (!schemaMissing(error)) warnOnce("ai-spend-balance-read", "[ai-spend] prepaid balances could not be read.");
      return found;
    }
    for (const row of data ?? []) {
      const provider = row.provider === "xai" ? "xai" : row.provider === "gemini" ? "gemini" : null;
      if (!provider) continue;
      const setAt = String(row.set_at);
      const existing = found.get(provider);
      if (!existing || existing.setAt <= setAt) {
        found.set(provider, {
          setUsd: Number(row.balance_usd ?? 0),
          setAt,
          setBy: row.set_by ? String(row.set_by) : null,
          note: row.note ? String(row.note) : null,
        });
      }
    }
  } catch {
    // Memory still answers.
  }
  return found;
}

export async function currentPrepaidBalance(provider: AiPriceProvider): Promise<PrepaidBalance | null> {
  const set = (await readSetBalances()).get(provider);
  if (!set) return null;
  const events = await loadAiSpendEvents(set.setAt);
  const spent = spentSince(events.length ? events : memoryAiSpendEvents(), provider, set.setAt);
  const remainingUsd = Number((set.setUsd - spent).toFixed(6));
  return {
    provider,
    setUsd: set.setUsd,
    setAt: set.setAt,
    spentSinceSetUsd: Number(spent.toFixed(6)),
    remainingUsd,
    remainingRatio: set.setUsd > 0 ? remainingUsd / set.setUsd : null,
  };
}

export async function currentPrepaidBalances() {
  const gemini = await currentPrepaidBalance("gemini");
  const xai = await currentPrepaidBalance("xai");
  return { gemini, xai };
}

export function burnRates(events: AiSpendEvent[], provider: AiPriceProvider, now = Date.now()) {
  const dayMs = 24 * 60 * 60 * 1000;
  const spent = (windowMs: number) =>
    events
      .filter((row) => row.provider === provider && now - Date.parse(row.createdAt) <= windowMs)
      .reduce((sum, row) => sum + Number(row.estimatedUsd ?? 0), 0);
  const spent24h = spent(dayMs);
  const spent7d = spent(7 * dayMs);
  return {
    usdPerDay24h: Number(spent24h.toFixed(6)),
    usdPerDay7d: Number((spent7d / 7).toFixed(6)),
  };
}

export function hoursUntilEmpty(remainingUsd: number, usdPerDay: number) {
  if (!(remainingUsd > 0)) return 0;
  if (!(usdPerDay > 0)) return null;
  return (remainingUsd / usdPerDay) * 24;
}
