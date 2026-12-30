import { sourceLicensed } from "../../racingFeed/licence";
import { equibaseClient, equibaseClientInjected, type EquibaseResult } from "../equibase";
import { trackCodeFor } from "../stayblz";
import {
  asIsoDate,
  boundedExternalRange,
  breedFromHint,
  eachIsoDate,
  type ChallengeResultsProvider,
  type ChallengeResultsRange,
  type NormalizedChallengeStart,
} from "../resultsProvider";

function fromEquibase(row: EquibaseResult, source: "equibase" | "fixture"): NormalizedChallengeStart {
  return {
    source,
    horseId: null,
    horseName: row.horseName,
    sireName: null,
    sireId: row.sireId,
    foalYear: row.foalYear,
    equibaseHorseId: row.equibaseHorseId,
    registrationNumber: null,
    trackCode: trackCodeFor(row.trackCode, row.trackName),
    trackName: row.trackName,
    raceDate: asIsoDate(row.raceDate) || row.raceDate,
    raceNumber: row.raceNumber,
    raceClass: row.raceClass,
    finishPosition: row.finishPosition,
    fieldSize: row.fieldSize,
    officialEarnings: row.officialEarnings,
    speedIndex: row.speedIndex,
    chartPdfUrl: row.chartPdfUrl,
    isDisqualified: row.isDisqualified,
    breed: breedFromHint(row.raceClass, row.trackName),
  };
}

export function equibaseChallengeEnabled(): { enabled: boolean; reason: string | null } {
  const key = (process.env.EQUIBASE_API_KEY ?? "").trim();
  if (!key) return { enabled: false, reason: "EQUIBASE_API_KEY is not set." };
  if (!sourceLicensed("equibase")) return { enabled: false, reason: "Equibase is not listed in RACING_FEED_LICENSED." };
  return { enabled: true, reason: null };
}

export class EquibaseResultsProvider implements ChallengeResultsProvider {
  readonly id = "equibase" as const;

  status() {
    const gate = equibaseChallengeEnabled();
    if (!gate.enabled) return gate;
    if (!equibaseClientInjected() && !(process.env.EQUIBASE_API_URL ?? "").trim()) {
      return { enabled: false, reason: "EQUIBASE_API_URL is not set." };
    }
    return gate;
  }

  async fetchStarts(range: ChallengeResultsRange): Promise<NormalizedChallengeStart[]> {
    if (!this.status().enabled) return [];
    const window = boundedExternalRange(range.from, range.to);
    const client = equibaseClient();
    const starts: NormalizedChallengeStart[] = [];
    for (const date of eachIsoDate(window.from, window.to, 31)) {
      const rows = await client.fetchResults(date);
      starts.push(...rows.map((row) => fromEquibase(row, "equibase")));
    }
    return starts;
  }
}

export class FixtureEquibaseResultsProvider implements ChallengeResultsProvider {
  readonly id = "fixture" as const;

  status() {
    return { enabled: true, reason: null };
  }

  async fetchStarts(range: ChallengeResultsRange): Promise<NormalizedChallengeStart[]> {
    const client = equibaseClient();
    const starts: NormalizedChallengeStart[] = [];
    for (const date of eachIsoDate(range.from, range.to, 31)) {
      const rows = await client.fetchResults(date);
      starts.push(...rows.map((row) => fromEquibase(row, "fixture")));
    }
    return starts;
  }
}
