import type { HorseCard } from "./horseShare";
import { horsePageHistory1223On } from "./features";
import { loadHorsePageDetail } from "./horsePageDetail";
import { careerStatsFor, loadPublicHorseHistory } from "./publicHorseHistory";
import { loadPublicHorsePhoto, type PublicHorsePhoto } from "./publicHorsePhoto";

/** Fill a race-data header from stored starts or Claim Value. Leave null when nothing is on file. */
export async function fillRaceDataHeader(card: HorseCard): Promise<{ card: HorseCard; photo: PublicHorsePhoto | null }> {
  if (card.source !== "race_data" || !card.formfavCode || !card.name) return { card, photo: null };
  const pageHistory = horsePageHistory1223On();
  const missing = card.statsWindow === "none" || card.starts == null || card.wins == null || (card.starts === 0 && (card.wins === 0 || card.wins == null));
  let next = card;
  if (pageHistory) {
    const history = await loadPublicHorseHistory(card.formfavCode, card.name).catch(() => null);
    const stats = history?.careerStats ?? null;
    const finished = history?.races.filter((race) => race.status === "finished").length ?? 0;
    if (stats && stats.starts > 0) {
      next = {
        ...card,
        starts: stats.starts,
        wins: stats.wins,
        top3: stats.wins + stats.places + stats.shows,
        earnings: stats.earnings,
        recentRaces: finished || stats.starts,
        statsWindow: "career",
        sex: history?.sex || card.sex,
      };
    } else if (history?.sex && !card.sex) {
      next = { ...card, sex: history.sex };
    }
    if (!next.sex) {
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
  const photo = await loadPublicHorsePhoto({
    name: next.name,
    code: next.formfavCode,
    breed: next.breed,
    sex: next.sex,
    foalYear: next.foalYear,
  }).catch(() => null);
  if (photo && !next.photoUrl) next = { ...next, photoUrl: photo.url };
  return { card: next, photo };
}
