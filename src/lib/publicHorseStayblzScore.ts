/**
 * Stayblz Score for a public horse profile.
 * Uses facts already loaded for the page. No live external calls.
 */
import { utahToday } from "./appTime";
import {
  buildClaimPickCard,
  emptyStudFee,
  stayblzPublicPayload,
  type ClaimPickScoreInput,
  type StudFeeFact,
} from "./claimPickScore";
import type { CareerStartFact } from "./claimPickStakes";
import type { ClaimValueProfile } from "./claimValueProfile";
import type { PublicHorseHistory } from "./publicHorseHistory";

type StayblzPublic = ReturnType<typeof stayblzPublicPayload>;

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function recordFrom(starts: number | null, wins: number | null, places: number | null, shows: number | null) {
  if (starts == null || starts <= 0 || wins == null || places == null) return null;
  return `${starts} sts: ${wins}-${places}-${shows ?? 0}`;
}

function saleFromClaim(value: ClaimValueProfile | null | undefined) {
  for (const entry of value?.entries ?? []) {
    const sale = num(entry.salesHistory?.maxSalePriceUsd);
    if (sale != null && sale > 0) return sale;
  }
  return null;
}

function saleFromText(value: string | null | undefined) {
  const textValue = (value ?? "").replace(/,/g, "");
  const match = textValue.match(/\$?\s*(\d+(?:\.\d+)?)\s*([kKmM])?/);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const suffix = (match[2] ?? "").toLowerCase();
  if (suffix === "m") return Math.round(amount * 1_000_000);
  if (suffix === "k") return Math.round(amount * 1_000);
  return Math.round(amount);
}

function claimingTag(history: PublicHorseHistory | null | undefined, claim: ClaimValueProfile | null | undefined) {
  const today = utahToday();
  const upcoming = (history?.races ?? [])
    .filter((race) => race.status === "entered" && race.claimingPrice != null && race.claimingPrice > 0 && race.date >= today)
    .sort((left, right) => left.date.localeCompare(right.date) || (left.raceNumber ?? 0) - (right.raceNumber ?? 0));
  if (upcoming[0]?.claimingPrice) return { price: upcoming[0].claimingPrice, date: upcoming[0].date };
  const claimUpcoming = (claim?.entries ?? [])
    .filter((entry) => entry.claimingPrice != null && entry.claimingPrice > 0 && (entry.raceDate ?? "") >= today)
    .sort((left, right) => String(left.raceDate).localeCompare(String(right.raceDate)));
  if (claimUpcoming[0]?.claimingPrice) return { price: claimUpcoming[0].claimingPrice, date: claimUpcoming[0].raceDate };
  const storedRace = (history?.races ?? [])
    .filter((race) => race.claimingPrice != null && race.claimingPrice > 0)
    .sort((left, right) => right.date.localeCompare(left.date));
  if (storedRace[0]?.claimingPrice) return { price: storedRace[0].claimingPrice, date: storedRace[0].date };
  const storedClaim = (claim?.entries ?? []).find((entry) => entry.claimingPrice != null && entry.claimingPrice > 0);
  if (storedClaim?.claimingPrice) return { price: storedClaim.claimingPrice, date: storedClaim.raceDate };
  return { price: null, date: null };
}

function startsFromHistory(history: PublicHorseHistory): CareerStartFact[] {
  return history.races
    .filter((race) => race.status === "finished")
    .map((race) => ({
      raceType: race.raceType ?? race.raceClass,
      raceName: race.race,
      finishPosition: race.finishPosition,
      raceDate: race.date,
      trackName: race.track,
      rating: race.speedFigure ?? race.rating,
    }));
}

function classDropFromHistory(history: PublicHorseHistory, tag: number | null) {
  const finished = history.races.filter((race) => race.status === "finished");
  const last = finished[0];
  if (!last || tag == null) return null;
  const lastClass = `${last.raceClass ?? ""} ${last.raceType ?? ""} ${last.race ?? ""}`;
  if (/\b(allowance|stakes|starter)\b/i.test(lastClass) && tag > 0) return true;
  if (last.claimingPrice != null && last.claimingPrice > tag) return true;
  return false;
}

export function scoreInputFromPublicFacts(input: {
  horseName: string;
  sex?: string | null;
  age?: number | null;
  history?: PublicHorseHistory | null;
  claim?: ClaimValueProfile | null;
  studFee?: StudFeeFact | null;
  starts?: number | null;
  wins?: number | null;
  places?: number | null;
  shows?: number | null;
  earningsUsd?: number | null;
}): ClaimPickScoreInput {
  const history = input.history ?? null;
  const claim = input.claim ?? null;
  const claimEntry = (claim?.entries ?? []).find((entry) => entry.record || entry.earningsUsd != null || entry.ownBlackType.text || entry.salesHistory?.maxSalePriceUsd)
    ?? claim?.entries[0]
    ?? null;
  const tag = claimingTag(history, claim);
  const career = history ? startsFromHistory(history) : [];
  const starts = input.starts ?? history?.careerStats?.starts ?? null;
  const wins = input.wins ?? history?.careerStats?.wins ?? null;
  const places = input.places ?? history?.careerStats?.places ?? null;
  const shows = input.shows ?? history?.careerStats?.shows ?? null;
  const sale = saleFromClaim(claim) ?? saleFromText(history?.profile?.sales ?? null);
  const ownText = claimEntry?.ownBlackType.text ?? null;
  const damText = claimEntry?.firstDamBlackType.text ?? history?.profile?.family.dam?.blackType?.[0] ?? null;
  const damWinner = claimEntry?.firstDamBlackType.confirmed === true && /\b(won|winner|1st)\b/i.test(damText ?? "")
    ? true
    : claimEntry?.firstDamBlackType.confirmed === false
      ? false
      : damText
        ? /\b(2nd|3rd|placed)\b/i.test(damText) ? false : true
        : null;
  const damPlaced = claimEntry?.firstDamBlackType.confirmed === true
    ? true
    : claimEntry?.firstDamBlackType.confirmed === false
      ? false
      : damText
        ? true
        : null;
  return {
    horseName: input.horseName,
    sex: input.sex ?? history?.sex ?? history?.profile?.sex ?? claim?.sex ?? null,
    age: input.age ?? history?.age ?? history?.profile?.age ?? claim?.age ?? null,
    claimingPrice: tag.price,
    optionalClaiming: false,
    record: claimEntry?.record ?? recordFrom(starts, wins, places, shows),
    earningsUsd: input.earningsUsd ?? history?.careerStats?.earnings ?? claimEntry?.earningsUsd ?? history?.profile?.career?.earnings ?? null,
    salePriceUsd: sale,
    ownBlackType: claimEntry?.ownBlackType.confirmed === true || !!ownText,
    ownBlackTypeText: ownText,
    ownStakesWinner: claimEntry?.ownBlackType.confirmed === true ? /\b(2nd|3rd|placed)\b/i.test(ownText ?? "") ? false : true : claimEntry?.ownBlackType.confirmed === false ? false : null,
    ownStakesPlaced: claimEntry?.ownBlackType.confirmed === true ? true : claimEntry?.ownBlackType.confirmed === false ? false : null,
    damStakesWinner: damWinner,
    damStakesPlaced: damPlaced,
    damBlackTypeText: damText,
    careerStarts: career.length ? career : null,
    studFee: input.studFee ?? emptyStudFee(),
    entryDate: tag.date,
    layoffDays: claimEntry?.layoffDays ?? null,
    lastStartDate: claimEntry?.lastStartDate ?? career[0]?.raceDate ?? null,
    classDrop: history ? classDropFromHistory(history, tag.price) : null,
    workouts: history?.profile?.workouts?.length ? history.profile.workouts.map((workout) => ({ date: workout.date })) : null,
    notableSiblingCount: null,
  };
}

export function stayblzScoreFromPublicFacts(input: Parameters<typeof scoreInputFromPublicFacts>[0]): StayblzPublic {
  return stayblzPublicPayload(buildClaimPickCard(scoreInputFromPublicFacts(input)));
}

export function applyStayblzScore<T extends Record<string, unknown>>(body: T, score: StayblzPublic) {
  Object.assign(body, score);
  return body;
}

export function stayblzFromHistory(history: {
  stayblzScore?: number;
  overallScore?: number;
  overallGrade?: string;
  scoreTrack?: string;
  dataConfidence?: string;
  dataCoveragePct?: number;
  valueTier?: number;
  valueTierLabel?: string;
  valueTierPhrase?: string;
  scoreBreakdown?: unknown;
  factorsAvailableCount?: number;
  factorsTotalCount?: number;
  ageAndRunway?: StayblzPublic["ageAndRunway"];
} | null | undefined): StayblzPublic | null {
  if (!history || typeof history.stayblzScore !== "number") return null;
  return {
    stayblzScore: history.stayblzScore,
    overallScore: history.overallScore ?? history.stayblzScore,
    overallGrade: (history.overallGrade ?? "caution") as StayblzPublic["overallGrade"],
    scoreTrack: (history.scoreTrack ?? "geldings") as StayblzPublic["scoreTrack"],
    dataConfidence: (history.dataConfidence ?? "low") as StayblzPublic["dataConfidence"],
    dataCoveragePct: history.dataCoveragePct ?? 0,
    valueTier: (history.valueTier ?? 1) as StayblzPublic["valueTier"],
    valueTierLabel: (history.valueTierLabel ?? "Caution") as StayblzPublic["valueTierLabel"],
    valueTierPhrase: history.valueTierPhrase ?? "",
    scoreBreakdown: history.scoreBreakdown as StayblzPublic["scoreBreakdown"],
    factorsAvailableCount: history.factorsAvailableCount ?? 0,
    factorsTotalCount: 7,
    ...(history.ageAndRunway ? { ageAndRunway: history.ageAndRunway } : {}),
  };
}
