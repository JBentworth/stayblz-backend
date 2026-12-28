import type { HorseCard } from "./horseShare";
import { horsePageHistory1223On } from "./features";
import { loadHorsePageDetail } from "./horsePageDetail";
import { careerStatsFor, loadPublicHorseHistory, type PublicHorseHistory } from "./publicHorseHistory";
import { loadPublicHorsePhoto, type PublicHorsePhoto } from "./publicHorsePhoto";
import { loadStoredPublicHorseFacts, ratesFromRecord } from "./publicHorseFacts";
import { verifiedRoseBowl } from "./verifiedPedigree";

/** Fill a race-data header from stored starts or Claim Value. Leave null when nothing is on file. */
export async function fillRaceDataHeader(
  card: HorseCard,
  historyHint?: PublicHorseHistory | null,
): Promise<{ card: HorseCard; photo: PublicHorsePhoto | null }> {
  if (card.source !== "race_data" || !card.formfavCode || !card.name) return { card, photo: null };
  const pageHistory = horsePageHistory1223On();
  const missing = card.statsWindow === "none" || card.starts == null || card.wins == null || (card.starts === 0 && (card.wins === 0 || card.wins == null));
  let next = card;
  if (pageHistory) {
    const history = historyHint !== undefined ? historyHint : await loadPublicHorseHistory(card.formfavCode, card.name).catch(() => null);
    const stats = history?.careerStats ?? null;
    const finished = history?.races.filter((race) => race.status === "finished").length ?? 0;
    if (stats && stats.starts > 0) {
      const rates = ratesFromRecord(stats.starts, stats.wins, stats.places, stats.shows);
      next = {
        ...card,
        starts: stats.starts,
        wins: stats.wins,
        shows: stats.shows,
        top3: stats.wins + stats.places + stats.shows,
        earnings: stats.earnings,
        recentRaces: finished || stats.starts,
        statsWindow: "career",
        sex: history?.sex || card.sex,
        winRate: rates.winRate,
        inTheMoneyPct: rates.inTheMoneyPct,
      };
    } else if (history?.sex && !card.sex) {
      next = { ...card, sex: history.sex };
    }
    if (history) {
      next = {
        ...next,
        breed: next.breed || history.breed || "",
        sex: next.sex || history.sex || "",
        age: next.age ?? history.age ?? null,
        foalYear: next.foalYear ?? history.foalYear ?? null,
        color: next.color || history.color || "",
        sire: next.sire || history.sire || "",
        dam: next.dam || history.dam || "",
        damSire: next.damSire || history.damSire || "",
        trainer: next.trainer || history.trainer || null,
        about: history.about ?? next.about ?? null,
      };
    }
    if (!next.sex && historyHint === undefined) {
      const detail = await loadHorsePageDetail(card.formfavCode, card.name).catch(() => null);
      if (detail?.sex) next = { ...next, sex: detail.sex };
    }
  } else if (missing) {
    const stats = await careerStatsFor(card.formfavCode, card.name).catch(() => null);
    if (stats && stats.starts > 0) {
      next = {
        ...card,
        starts: stats.starts,
        wins: stats.wins,
        top3: stats.wins + stats.places + stats.shows,
        earnings: stats.earnings,
        recentRaces: stats.starts,
        statsWindow: "career",
      };
    } else if (card.statsWindow === "none" || card.starts === 0) {
      next = { ...card, starts: null, wins: null, top3: null };
    }
  }
  if (next.formfavCode && next.name && (!next.sire || !next.dam || !next.color || next.about == null)) {
    const facts = await loadStoredPublicHorseFacts(next.formfavCode, next.name).catch(() => null);
    if (facts) {
      next = {
        ...next,
        breed: next.breed || facts.breed || "",
        sex: next.sex || facts.sex || "",
        age: next.age ?? facts.age,
        foalYear: next.foalYear ?? facts.foalYear,
        color: next.color || facts.color || "",
        sire: next.sire || facts.sire || "",
        dam: next.dam || facts.dam || "",
        damSire: next.damSire || facts.damSire || "",
        trainer: next.trainer || facts.trainer || null,
        about: next.about ?? facts.about,
      };
    }
  }
  if (next.formfavCode) {
    const history = historyHint !== undefined ? historyHint : await loadPublicHorseHistory(next.formfavCode, next.name).catch(() => null);
    const latest = history?.races?.[0];
    const verified = verifiedRoseBowl({
      name: next.name,
      trainer: next.trainer || latest?.trainer,
      track: latest?.track,
      sex: next.sex,
    });
    if (verified) {
      next = { ...next, sire: verified.sire, dam: verified.dam, damSire: verified.damSire, breed: verified.breed };
    }
  }
  if (next.starts && next.winRate == null) {
    const places = next.top3 != null && next.wins != null ? Math.max(0, next.top3 - next.wins - (next.shows ?? 0)) : 0;
    const rates = ratesFromRecord(next.starts, next.wins, places, next.shows ?? 0);
    next = { ...next, winRate: rates.winRate, inTheMoneyPct: rates.inTheMoneyPct };
  }
  const photo =
    historyHint?.photo ??
    (await loadPublicHorsePhoto({
      name: next.name,
      code: next.formfavCode,
      breed: next.breed,
      sex: next.sex,
      foalYear: next.foalYear,
    }).catch(() => null));
  if (photo && !next.photoUrl) next = { ...next, photoUrl: photo.url };
  return { card: next, photo };
}
