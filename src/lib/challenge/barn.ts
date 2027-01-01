import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { ChallengeUnavailable, roundPoints } from "./config";
import { rememberUser } from "../userCache";
import { loadBarnStandings } from "./ranking";

function throwIfMissing(error: { code?: string; message?: string } | null) {
  if (!error) return;
  if (schemaMissing(error)) throw new ChallengeUnavailable();
  throw error;
}

export async function loadMyBarn(userId: string, quarterId?: string) {
  const [{ data: horses, error }, standings] = await Promise.all([
    rememberUser(userId, "challenge-barn-horses", async () => {
      const owned = await supabase.from("owner_horses").select("id").eq("owner_id", userId).limit(500);
      throwIfMissing(owned.error);
      return owned;
    }, 20_000),
    loadBarnStandings(quarterId),
  ]);
  throwIfMissing(error);
  const owned = new Set((horses ?? []).map((row) => row.id));

  const divisions = standings.divisions.map(({ division, horses: rows }) => {
    const mine = rows.filter((row) => owned.has(row.horseId));
    const best = mine[0] ?? null;
    const tenth = rows[9]?.totalPoints ?? 0;
    return {
      division,
      horseId: best?.horseId ?? null,
      horseName: best?.horseName ?? null,
      rank: best?.rank ?? null,
      totalPoints: best?.totalPoints ?? 0,
      pointsNeededForTop10: best ? (best.rank <= 10 ? 0 : roundPoints(Math.max(0, tenth - best.totalPoints))) : null,
      pointsToNextTier: best?.pointsToNextTier ?? null,
    };
  });

  const ranked = divisions.filter((row) => row.rank != null).sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));
  return {
    quarter: standings.quarter,
    top: ranked[0] ?? null,
    divisions,
  };
}
