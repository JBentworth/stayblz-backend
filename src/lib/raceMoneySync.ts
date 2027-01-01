/**
 * Keeps purse and claiming prices on races the feed already imported, and fills them again on each card.
 * A database that has not had migrations/202612260012_race_purse_and_claiming.sql applied is left alone.
 */
import { supabase } from "./supabase";
import { isClaimingRace, isMissingRaceMoneySchema, claimingFromText } from "./raceMoney";
import { isDatabaseBusy } from "./dbBusy";
import { yieldLoop } from "./yieldLoop";

const BACKFILL_DAYS = 45;
const BACKFILL_LIMIT = 400;

/** After racing_feed_import. Never throws: a missing function means the migration is not applied yet. */
export async function applyCardMoney(card: unknown) {
  const { error } = await supabase.rpc("racing_feed_apply_money", { p_card: card });
  if (!error || isMissingRaceMoneySchema(error)) return;
  console.error("[race-money] card update failed:", error.message ?? "no detail");
  if (isDatabaseBusy(error)) return;
}

function rowMoney(row: { name?: string | null; race_type?: string | null; conditions?: string | null; race_name?: string | null; race_class?: string | null }) {
  const texts = [row.name, row.race_name, row.race_type, row.race_class, row.conditions];
  if (!isClaimingRace(...texts)) return null;
  return claimingFromText(...texts);
}

/** Fills claiming prices already written in condition text on recent rows. Idempotent: only null cells, and only a clear price. */
export async function backfillStoredClaiming() {
  const since = new Date(Date.now() - BACKFILL_DAYS * 86_400_000).toISOString().slice(0, 10);
  const racing = await supabase
    .from("racing_races")
    .select("id,name,race_type,conditions,claiming_price,racing_days!inner(race_date)")
    .is("claiming_price", null)
    .gte("racing_days.race_date", since)
    .limit(BACKFILL_LIMIT);
  if (racing.error) {
    if (!isMissingRaceMoneySchema(racing.error)) console.error("[race-money] racing backfill skipped:", racing.error.message ?? "no detail");
  } else {
    for (const row of racing.data ?? []) {
      const found = rowMoney(row);
      if (!found?.min) continue;
      const { error } = await supabase
        .from("racing_races")
        .update({ claiming_price: found.price, claiming_price_min: found.min, claiming_price_max: found.max })
        .eq("id", row.id)
        .is("claiming_price", null);
      if (error && !isMissingRaceMoneySchema(error)) console.error("[race-money] racing row skipped:", error.message ?? "no detail");
      if (error && isDatabaseBusy(error)) return;
      await yieldLoop();
    }
  }

  const history = await supabase
    .from("formfav_races")
    .select("id,race_name,race_class,claiming_price,race_date")
    .is("claiming_price", null)
    .gte("race_date", since)
    .limit(BACKFILL_LIMIT);
  if (history.error) {
    if (!isMissingRaceMoneySchema(history.error)) console.error("[race-money] history backfill skipped:", history.error.message ?? "no detail");
    return;
  }
  for (const row of history.data ?? []) {
    const found = rowMoney({ race_name: row.race_name, race_class: row.race_class });
    if (!found?.min) continue;
    const { error } = await supabase
      .from("formfav_races")
      .update({
        claiming_price: found.price,
        claiming_price_min: found.min,
        claiming_price_max: found.max,
      })
      .eq("id", row.id)
      .is("claiming_price", null);
    if (error && !isMissingRaceMoneySchema(error)) console.error("[race-money] history row skipped:", error.message ?? "no detail");
    if (error && isDatabaseBusy(error)) return;
    await yieldLoop();
  }
}

let started = false;
/** Once after boot. Tests and a second call do nothing. */
export function startRaceMoneyBackfill() {
  if (started || process.env.NODE_ENV === "test") return false;
  started = true;
  setTimeout(() => {
    void import("./bootQueue.js").then(({ enqueueWarmJob }) => enqueueWarmJob("race-money", () => backfillStoredClaiming()));
  }, 20_000).unref();
  return true;
}
