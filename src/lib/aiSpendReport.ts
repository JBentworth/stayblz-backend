/**
 * Admin AI spend and margin report.
 * Revenue uses ai_credit_ledger when that table exists. Otherwise the Stayblz AI
 * plan allocation and overage prices are the hook, and the report says so.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { stayblzAiPricing } from "./stayblzAiEngine";
import { AI_PRICE_LAST_VERIFIED, AI_PRICE_SOURCES, listedModelPrices } from "./aiProviderPrices";
import { loadAiSpendEvents, type AiSpendEvent } from "./aiSpendMeter";
import { burnRates, currentPrepaidBalances, hoursUntilEmpty } from "./aiSpendBalances";

type MarkupRow = { scope: "default" | "feature" | "pack" | "plan"; key: string; multiplier: number };

const memoryMarkups = new Map<string, MarkupRow>();

export function resetAiSpendMarkupsForTests() {
  if (process.env.NODE_ENV !== "test") return;
  memoryMarkups.clear();
}

function markupId(scope: string, key: string) {
  return `${scope}:${key}`;
}

export function defaultMarkupMultiplier() {
  const raw = Number(process.env.AI_SPEND_MARKUP_DEFAULT ?? 1);
  return Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : 1;
}

export async function setAiSpendMarkup(input: { scope: MarkupRow["scope"]; key: string; multiplier: number; updatedBy?: string | null }) {
  const key = String(input.key ?? "").trim().slice(0, 80);
  const multiplier = Number(input.multiplier);
  if (!key) throw new Error("key");
  if (!Number.isFinite(multiplier) || multiplier < 0 || multiplier > 100) throw new Error("multiplier");
  const row: MarkupRow = { scope: input.scope, key, multiplier };
  memoryMarkups.set(markupId(row.scope, row.key), row);
  try {
    const { error } = await supabase.from("ai_spend_markups").upsert({
      scope: row.scope,
      key: row.key,
      multiplier: row.multiplier,
      updated_at: new Date().toISOString(),
      updated_by: input.updatedBy ?? null,
    }, { onConflict: "scope,key" });
    if (error && !schemaMissing(error)) throw error;
  } catch (error) {
    if (!(error && typeof error === "object" && schemaMissing(error as { code?: string; message?: string }))) {
      // Memory still holds the markup for this process.
    }
  }
  return row;
}

async function loadMarkups() {
  const found = new Map(memoryMarkups);
  try {
    const { data, error } = await supabase.from("ai_spend_markups").select("scope,key,multiplier");
    if (!error) {
      for (const row of data ?? []) {
        const scope = row.scope as MarkupRow["scope"];
        found.set(markupId(scope, String(row.key)), { scope, key: String(row.key), multiplier: Number(row.multiplier) });
      }
    }
  } catch {
    // Memory markups still apply.
  }
  return found;
}

function markupFor(markups: Map<string, MarkupRow>, feature: string, pack?: string | null, plan?: string | null) {
  const found =
    (pack ? markups.get(markupId("pack", pack))?.multiplier : undefined) ??
    (plan ? markups.get(markupId("plan", plan))?.multiplier : undefined) ??
    markups.get(markupId("feature", feature))?.multiplier ??
    markups.get(markupId("default", "default"))?.multiplier ??
    defaultMarkupMultiplier();
  return Number(found);
}

function add(
  map: Map<string, { key: string; costUsd: number; calls: number; inputTokens?: number; outputTokens?: number }>,
  key: string,
  event: AiSpendEvent,
) {
  const row = map.get(key) ?? { key, costUsd: 0, calls: 0, inputTokens: 0, outputTokens: 0 };
  row.costUsd += event.estimatedUsd;
  row.calls += 1;
  row.inputTokens = (row.inputTokens ?? 0) + event.inputTokens;
  row.outputTokens = (row.outputTokens ?? 0) + event.outputTokens;
  map.set(key, row);
}

function top(map: Map<string, { key: string; costUsd: number; calls: number }>, limit = 10) {
  return [...map.values()]
    .sort((a, b) => b.costUsd - a.costUsd)
    .slice(0, limit)
    .map((row) => ({ ...row, costUsd: Number(row.costUsd.toFixed(6)) }));
}

async function tableExists(name: string) {
  try {
    const { error } = await supabase.from(name).select("*").limit(1);
    if (!error) return true;
    return !schemaMissing(error);
  } catch {
    return false;
  }
}

async function revenueSnapshot() {
  const pricing = stayblzAiPricing();
  const includedRevenuePerRun = pricing.includedCredits > 0 ? pricing.priceCents / 100 / pricing.includedCredits : 0;
  const overageRevenuePerRun = pricing.overageCents / 100;
  if (await tableExists("ai_credit_ledger")) {
    try {
      const { data } = await supabase.from("ai_credit_ledger").select("member_id,delta,reason,source,pack_id,amount_cents,feature,created_at").limit(5_000);
      if ((data ?? []).length) {
        return {
          source: "ai_credit_ledger" as const,
          hook: null as string | null,
          rows: data ?? [],
          includedRevenuePerRun,
          overageRevenuePerRun,
          planPriceUsd: pricing.priceCents / 100,
          includedRuns: pricing.includedCredits,
        };
      }
    } catch {
      // Fall through to the Stayblz AI plan hook.
    }
  }
  let usage: { feature?: string; credits_used?: number; overage_cents?: number; user_id?: string }[] = [];
  try {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from("stayblz_ai_usage_logs")
      .select("feature,credits_used,overage_cents,user_id")
      .gte("created_at", since)
      .limit(20_000);
    if (!error) usage = data ?? [];
  } catch {
    usage = [];
  }
  return {
    source: "stayblz_ai_plan_hook" as const,
    hook: "ai_credit_ledger is not on this database. Revenue uses the Stayblz AI plan included-run allocation and overage price until the credits ledger lands.",
    rows: usage,
    includedRevenuePerRun,
    overageRevenuePerRun,
    planPriceUsd: pricing.priceCents / 100,
    includedRuns: pricing.includedCredits,
  };
}

export async function buildAiSpendReport() {
  const events = await loadAiSpendEvents();
  const balances = await currentPrepaidBalances();
  const markups = await loadMarkups();
  const revenue = await revenueSnapshot();
  const byProvider = new Map<string, { key: string; costUsd: number; calls: number; inputTokens: number; outputTokens: number }>();
  const byModel = new Map<string, { key: string; costUsd: number; calls: number; inputTokens: number; outputTokens: number }>();
  const byFeature = new Map<string, { key: string; costUsd: number; calls: number; inputTokens: number; outputTokens: number }>();
  const byUser = new Map<string, { key: string; costUsd: number; calls: number }>();
  const byWorkspace = new Map<string, { key: string; costUsd: number; calls: number }>();
  for (const event of events) {
    add(byProvider, event.provider, event);
    add(byModel, `${event.provider}:${event.model}`, event);
    add(byFeature, event.feature, event);
    if (event.userId) add(byUser, event.userId, event);
    if (event.workspaceId) add(byWorkspace, event.workspaceId, event);
  }

  const costPerRunByFeature = [...byFeature.values()].map((row) => {
    const markup = markupFor(markups, row.key);
    const costPerRun = row.calls ? row.costUsd / row.calls : 0;
    return {
      feature: row.key,
      runs: row.calls,
      costUsd: Number(row.costUsd.toFixed(6)),
      costPerRun: Number(costPerRun.toFixed(6)),
      markup: Number(markup),
      markedUpCostPerRun: Number((costPerRun * Number(markup)).toFixed(6)),
    };
  });

  const usageByFeature = new Map<string, { runs: number; overageUsd: number }>();
  if (revenue.source === "stayblz_ai_plan_hook") {
    for (const row of revenue.rows as { feature?: string; credits_used?: number; overage_cents?: number }[]) {
      const feature = String(row.feature ?? "unknown");
      const current = usageByFeature.get(feature) ?? { runs: 0, overageUsd: 0 };
      current.runs += Number(row.credits_used ?? 0);
      current.overageUsd += Number(row.overage_cents ?? 0) / 100;
      usageByFeature.set(feature, current);
    }
  } else {
    for (const row of revenue.rows as { feature?: string | null; delta?: number; reason?: string }[]) {
      if (row.reason !== "usage") continue;
      const feature = String(row.feature ?? "unknown");
      const current = usageByFeature.get(feature) ?? { runs: 0, overageUsd: 0 };
      current.runs += Math.abs(Number(row.delta ?? 0));
      usageByFeature.set(feature, current);
    }
  }

  const ledgerPurchaseUsd =
    revenue.source === "ai_credit_ledger"
      ? (revenue.rows as { reason?: string; amount_cents?: number | null }[]).reduce((sum, row) => {
          const cents = Number(row.amount_cents ?? 0) / 100;
          if (row.reason === "purchase") return sum + cents;
          if (row.reason === "refund") return sum - cents;
          return sum;
        }, 0)
      : 0;
  const ledgerUsageRuns = [...usageByFeature.values()].reduce((sum, row) => sum + row.runs, 0);

  const marginByFeature = costPerRunByFeature.map((row) => {
    const usage = usageByFeature.get(row.feature);
    const runs = usage?.runs || row.runs;
    const includedRuns = Math.max(0, runs - Math.round((usage?.overageUsd ?? 0) / (revenue.overageRevenuePerRun || 1)));
    const revenueUsd =
      revenue.source === "ai_credit_ledger"
        ? (ledgerUsageRuns ? (ledgerPurchaseUsd + revenue.planPriceUsd) * (runs / ledgerUsageRuns) : 0)
        : includedRuns * revenue.includedRevenuePerRun + (usage?.overageUsd ?? 0);
    const revenuePerRun = runs ? revenueUsd / runs : revenue.includedRevenuePerRun;
    return {
      feature: row.feature,
      runs,
      revenueUsd: Number(revenueUsd.toFixed(6)),
      costUsd: row.costUsd,
      marginUsd: Number((revenueUsd - row.costUsd).toFixed(6)),
      revenuePerRun: Number(revenuePerRun.toFixed(6)),
      costPerRun: row.costPerRun,
      markup: row.markup,
      markedUpCostPerRun: row.markedUpCostPerRun,
      belowCost: row.costPerRun >= revenuePerRun && runs > 0,
    };
  });

  const packs: { pack: string; revenueUsd: number; runs: number; costUsd: number; markup: number; belowCost: boolean }[] = [];
  if (revenue.source === "ai_credit_ledger") {
    const packMap = new Map<string, { revenueUsd: number; runs: number }>();
    for (const row of revenue.rows as { pack_id?: string | null; amount_cents?: number | null; delta?: number; reason?: string }[]) {
      if (row.reason !== "purchase" && row.reason !== "refund") continue;
      const pack = String(row.pack_id ?? "unknown");
      const current = packMap.get(pack) ?? { revenueUsd: 0, runs: 0 };
      const cents = Number(row.amount_cents ?? 0) / 100;
      current.revenueUsd += row.reason === "refund" ? -cents : cents;
      current.runs += row.reason === "purchase" ? Math.max(0, Number(row.delta ?? 0)) : 0;
      packMap.set(pack, current);
    }
    const totalCost = events.reduce((sum, event) => sum + event.estimatedUsd, 0);
    const totalRuns = [...packMap.values()].reduce((sum, row) => sum + row.runs, 0) || 1;
    for (const [pack, row] of packMap) {
      const costUsd = totalCost * (row.runs / totalRuns);
      const markup = markupFor(markups, "pack", pack);
      packs.push({
        pack,
        revenueUsd: Number(row.revenueUsd.toFixed(6)),
        runs: row.runs,
        costUsd: Number(costUsd.toFixed(6)),
        markup: Number(markup),
        belowCost: row.runs > 0 && costUsd / row.runs >= row.revenueUsd / row.runs,
      });
    }
  }

  const totalCost = events.reduce((sum, event) => sum + event.estimatedUsd, 0);
  const totalRevenue = marginByFeature.reduce((sum, row) => sum + row.revenueUsd, 0) + packs.reduce((sum, row) => sum + row.revenueUsd, 0);
  const configuredPriceFlags = [];
  if (revenue.includedRevenuePerRun > 0) {
    const avgCost = events.length ? totalCost / events.length : 0;
    if (avgCost > 0 && revenue.includedRevenuePerRun <= avgCost) {
      configuredPriceFlags.push({
        price: "included_run_allocation",
        revenuePerRun: Number(revenue.includedRevenuePerRun.toFixed(6)),
        costPerRun: Number(avgCost.toFixed(6)),
      });
    }
    if (avgCost > 0 && revenue.overageRevenuePerRun <= avgCost) {
      configuredPriceFlags.push({
        price: "overage_run",
        revenuePerRun: Number(revenue.overageRevenuePerRun.toFixed(6)),
        costPerRun: Number(avgCost.toFixed(6)),
      });
    }
  }

  const providers = (["gemini", "xai"] as const).map((provider) => {
    const balance = balances[provider];
    const burn = burnRates(events, provider);
    const remaining = balance?.remainingUsd ?? null;
    const hours24 = remaining == null ? null : hoursUntilEmpty(remaining, burn.usdPerDay24h);
    const hours7 = remaining == null ? null : hoursUntilEmpty(remaining, burn.usdPerDay7d);
    const daysLeft =
      hours24 == null && hours7 == null
        ? null
        : Number((Math.min(hours24 ?? Number.POSITIVE_INFINITY, hours7 ?? Number.POSITIVE_INFINITY) / 24).toFixed(3));
    return {
      provider,
      balanceUsd: remaining,
      setUsd: balance?.setUsd ?? null,
      setAt: balance?.setAt ?? null,
      burnUsdPerDay24h: burn.usdPerDay24h,
      burnUsdPerDay7d: burn.usdPerDay7d,
      daysLeft: daysLeft === Number.POSITIVE_INFINITY ? null : daysLeft,
    };
  });

  return {
    lastVerified: AI_PRICE_LAST_VERIFIED,
    priceSources: AI_PRICE_SOURCES,
    prices: listedModelPrices(),
    balances: providers,
    costByProvider: top(byProvider, 10),
    costByModel: top(byModel, 20),
    costByFeature: top(byFeature, 30),
    topUsers: top(byUser, 10),
    topWorkspaces: top(byWorkspace, 10),
    costPerRunByFeature,
    margin: {
      revenueSource: revenue.source,
      revenueHook: revenue.hook,
      byFeature: marginByFeature,
      byPlan: [
        {
          plan: "stayblz_ai",
          priceUsd: revenue.planPriceUsd,
          includedRuns: revenue.includedRuns,
          includedRevenuePerRun: Number(revenue.includedRevenuePerRun.toFixed(6)),
          overageRevenuePerRun: Number(revenue.overageRevenuePerRun.toFixed(6)),
          markup: markupFor(markups, "stayblz_ai", null, "stayblz_ai"),
        },
      ],
      byPack: packs,
      overall: {
        revenueUsd: Number(totalRevenue.toFixed(6)),
        costUsd: Number(totalCost.toFixed(6)),
        marginUsd: Number((totalRevenue - totalCost).toFixed(6)),
      },
    },
    flags: {
      belowCost: [
        ...marginByFeature.filter((row) => row.belowCost).map((row) => ({ kind: "feature", key: row.feature, costPerRun: row.costPerRun, revenuePerRun: row.revenuePerRun })),
        ...packs.filter((row) => row.belowCost).map((row) => ({ kind: "pack", key: row.pack, costPerRun: row.runs ? row.costUsd / row.runs : 0, revenuePerRun: row.runs ? row.revenueUsd / row.runs : 0 })),
      ],
      configuredPriceBelowCost: configuredPriceFlags,
      unknownModelPrice: events.filter((event) => !event.priceKnown).slice(0, 20).map((event) => ({ provider: event.provider, model: event.model })),
    },
    markups: [...markups.values()],
  };
}
