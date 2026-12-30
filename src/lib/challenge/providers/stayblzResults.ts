import { loadStayblzStarts } from "../stayblz";
import type { ChallengeResultsProvider, ChallengeResultsRange, NormalizedChallengeStart } from "../resultsProvider";

export class StayblzResultsProvider implements ChallengeResultsProvider {
  readonly id = "stayblz" as const;

  status() {
    return { enabled: true, reason: null };
  }

  async fetchStarts(range: ChallengeResultsRange): Promise<NormalizedChallengeStart[]> {
    const starts = await loadStayblzStarts(range.nominated, range.from, range.to);
    return starts.map((start) => ({
      source: "stayblz" as const,
      horseId: start.horseId,
      horseName: start.horseName,
      sireName: start.sireName,
      sireId: null,
      foalYear: start.foalYear,
      equibaseHorseId: start.equibaseHorseId,
      registrationNumber: start.registrationNumber,
      trackCode: start.trackCode,
      trackName: start.trackName,
      raceDate: start.raceDate,
      raceNumber: start.raceNumber,
      raceClass: start.raceClass,
      finishPosition: start.finishPosition,
      fieldSize: start.fieldSize,
      officialEarnings: start.officialEarnings,
      speedIndex: null,
      chartPdfUrl: null,
      isDisqualified: start.isDisqualified,
      breed: null,
    }));
  }
}
