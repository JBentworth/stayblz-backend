import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, loadChallengeConfig, roundPoints } from "./config";
import { CHALLENGE_DIVISIONS } from "./types";
import { parseChallengePeriod } from "./period";
import { loadDivisionStandings } from "./ranking";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export async function loadMyBarn(userId: string, quarterId?: string) {
  const config = await loadChallengeConfig();
  const period = parseChallengePeriod({ quarter: quarterId }, config.activeQuarter);
  const quarter = period?.id ?? config.activeQuarter;
  const { data: horses, error } = await supabase.from("owner_horses").select("id").eq("owner_id", userId).limit(500);
  throwIfMissing(error);
  const owned = new Set((horses ?? []).map((row) => row.id));

  const divisions = [];
  for (const division of CHALLENGE_DIVISIONS) {
    const standings = await loadDivisionStandings(quarter, division, period?.kind === "ytd" ? "ytd" : undefined);
    const mine = standings.horses.filter((row) => owned.has(row.horseId));
    const best = mine[0] ?? null;
    const tenth = standings.horses[9]?.totalPoints ?? 0;
    divisions.push({
      division,
      horseId: best?.horseId ?? null,
      horseName: best?.horseName ?? null,
      rank: best?.rank ?? null,
      totalPoints: best?.totalPoints ?? 0,
      pointsNeededForTop10: best ? (best.rank <= 10 ? 0 : roundPoints(Math.max(0, tenth - best.totalPoints))) : null,
      pointsToNextTier: best?.pointsToNextTier ?? null,
    });
  }

  const ranked = divisions.filter((row) => row.rank != null).sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));
  return {
    quarter,
    top: ranked[0] ?? null,
    divisions,
  };
}
