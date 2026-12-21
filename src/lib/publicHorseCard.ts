import type { HorseCard } from "./horseShare";
import { careerStatsFor, loadPublicHorseHistory } from "./publicHorseHistory";
import { loadPublicHorsePhoto, type PublicHorsePhoto } from "./publicHorsePhoto";
import { verifiedRoseBowl } from "./verifiedPedigree";

/** Fill a race-data header from stored starts or Claim Value. Leave null when nothing is on file. */
export async function fillRaceDataHeader(card: HorseCard): Promise<{ card: HorseCard; photo: PublicHorsePhoto | null }> {
  if (card.source !== "race_data" || !card.formfavCode || !card.name) return { card, photo: null };
  const missing = card.statsWindow === "none" || card.starts == null || card.wins == null || (card.starts === 0 && (card.wins === 0 || card.wins == null));
  let next = card;
  if (missing) {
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
  if (next.formfavCode) {
    const history = await loadPublicHorseHistory(next.formfavCode, next.name).catch(() => null);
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
