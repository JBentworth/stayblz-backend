import { racingApiGet, racingApiLogin, RacingApiError, trackCode as racingApiTrackCode } from "../../racingFeed/theRacingApi";
import { looksDisqualified, raceClassFromStayblz, trackCodeFor } from "../stayblz";
import {
  asIsoDate,
  asPositiveInt,
  boundedExternalRange,
  breedFromHint,
  eachIsoDate,
  type ChallengeResultsProvider,
  type ChallengeResultsRange,
  type NormalizedChallengeStart,
} from "../resultsProvider";

type RacingApiGet = (path: string, params?: Record<string, string | number>) => Promise<any>;

let injectedGet: RacingApiGet | null = null;

export function setChallengeRacingApiGet(next: RacingApiGet | null) {
  injectedGet = next;
}

function racingGet(): RacingApiGet {
  return injectedGet ?? ((path, params) => racingApiGet(path, params ?? {}));
}

function finishOf(runner: Record<string, unknown>, index: number, ordered: boolean): number {
  const raw = runner.finish_position ?? runner.finishPosition ?? runner.position ?? runner.official_position ?? runner.place ?? runner.finish;
  const finish = asPositiveInt(raw, 0);
  if (finish >= 1) return finish;
  return ordered ? index + 1 : 0;
}

function horseNameOf(runner: Record<string, unknown>): string {
  return String(runner.horse_name ?? runner.horseName ?? runner.horse ?? runner.name ?? "").trim();
}

function scratched(runner: Record<string, unknown>, scratches: unknown): boolean {
  if (runner.scratched === true || String(runner.scratch_indicator ?? "").trim()) return true;
  const name = horseNameOf(runner).toLowerCase();
  return Array.isArray(scratches) && scratches.some((item) => String(item ?? "").trim().toLowerCase() === name);
}

export function startsFromNorthAmericaMeet(meet: Record<string, unknown>): NormalizedChallengeStart[] {
  const raceDate = asIsoDate(meet.date);
  const trackName = String(meet.track_name ?? meet.trackName ?? "").trim();
  const trackCode = trackCodeFor(String(meet.track_id ?? meet.track_code ?? ""), trackName);
  const races = Array.isArray(meet.races) ? meet.races : [];
  const starts: NormalizedChallengeStart[] = [];
  for (const race of races) {
    const row = race && typeof race === "object" ? (race as Record<string, unknown>) : {};
    const raceKey = row.race_key && typeof row.race_key === "object" ? (row.race_key as Record<string, unknown>) : {};
    const raceNumber = Math.min(20, Math.max(1, asPositiveInt(raceKey.race_number ?? row.race_number, 1)));
    const runners = Array.isArray(row.runners) ? row.runners : [];
    const fieldSize = Math.max(
      1,
      runners.filter((item) => item && typeof item === "object" && !scratched(item as Record<string, unknown>, row.scratches)).length,
    );
    const ordered = runners.every((item, index) => {
      if (!item || typeof item !== "object") return true;
      return finishOf(item as Record<string, unknown>, index, false) < 1;
    });
    runners.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const runner = item as Record<string, unknown>;
      if (scratched(runner, row.scratches)) return;
      const finish = finishOf(runner, index, ordered);
      const horseName = horseNameOf(runner);
      if (finish < 1 || !horseName || !raceDate) return;
      starts.push({
        source: "racing_api",
        horseId: null,
        horseName,
        sireName: String(runner.sire_name ?? runner.sire ?? "").trim() || null,
        sireId: String(runner.sire_id ?? "").trim() || null,
        foalYear: asPositiveInt(String(runner.dob ?? "").slice(0, 4), 0) || null,
        equibaseHorseId: String(runner.horse_id ?? runner.equibase_horse_id ?? "").trim() || null,
        registrationNumber: String(runner.registration_number ?? "").trim() || null,
        trackCode,
        trackName: trackName || trackCode,
        raceDate,
        raceNumber,
        raceClass: raceClassFromStayblz({
          raceType: String(row.race_type ?? row.race_type_description ?? ""),
          raceClass: String(row.race_class ?? ""),
          raceName: String(row.race_name ?? ""),
          grade: asPositiveInt(row.grade, 0) || null,
        }),
        finishPosition: finish,
        fieldSize: Math.max(finish, fieldSize),
        officialEarnings: Math.max(0, asPositiveInt(runner.win_payoff ?? runner.earnings ?? runner.prize, 0)),
        speedIndex: null,
        chartPdfUrl: null,
        isDisqualified: looksDisqualified(String(runner.comment ?? ""), String(runner.dq ?? ""), String(row.footnotes ?? "")),
        breed: breedFromHint(String(row.breed ?? ""), String(meet.breed ?? "")),
      });
    });
  }
  return starts;
}

export function startsFromRacingApiResults(results: unknown[]): NormalizedChallengeStart[] {
  const starts: NormalizedChallengeStart[] = [];
  for (const item of results) {
    const race = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const raceDate = asIsoDate(race.date);
    const trackName = String(race.course ?? race.track_name ?? "").trim();
    const trackCode = trackCodeFor(racingApiTrackCode(trackName), trackName);
    const runners = Array.isArray(race.runners) ? race.runners : [];
    const fieldSize = Math.max(1, runners.length);
    const raceNumber = Math.min(20, Math.max(1, asPositiveInt(race.race_number ?? race.number, 1)));
    runners.forEach((entry, index) => {
      if (!entry || typeof entry !== "object") return;
      const runner = entry as Record<string, unknown>;
      const finish = finishOf(runner, index, false);
      const horseName = horseNameOf(runner);
      if (finish < 1 || !horseName || !raceDate) return;
      starts.push({
        source: "racing_api",
        horseId: null,
        horseName,
        sireName: String(runner.sire ?? runner.sire_name ?? "").trim() || null,
        sireId: String(runner.sire_id ?? "").trim() || null,
        foalYear: asPositiveInt(String(runner.dob ?? "").slice(0, 4), 0) || null,
        equibaseHorseId: String(runner.horse_id ?? "").trim() || null,
        registrationNumber: null,
        trackCode,
        trackName: trackName || trackCode,
        raceDate,
        raceNumber,
        raceClass: raceClassFromStayblz({
          raceClass: String(race.class ?? race.race_class ?? ""),
          raceName: String(race.race_name ?? ""),
          raceType: String(race.type ?? ""),
        }),
        finishPosition: finish,
        fieldSize: Math.max(finish, fieldSize),
        officialEarnings: Math.max(0, asPositiveInt(runner.prize ?? runner.earnings, 0)),
        speedIndex: null,
        chartPdfUrl: null,
        isDisqualified: looksDisqualified(String(runner.comment ?? ""), String(runner.position ?? "")),
        breed: breedFromHint(String(race.breed ?? ""), "TB"),
      });
    });
  }
  return starts;
}

async function fetchNorthAmericaDay(date: string): Promise<NormalizedChallengeStart[]> {
  const get = racingGet();
  const listed = await get("/v1/north-america/meets", { start_date: date, end_date: date, limit: 50 });
  const meets = Array.isArray(listed?.meets) ? listed.meets : [];
  const starts: NormalizedChallengeStart[] = [];
  for (const meet of meets) {
    const meetId = String(meet?.meet_id ?? "").trim();
    if (!meetId) continue;
    const results = await get(`/v1/north-america/meets/${encodeURIComponent(meetId)}/results`);
    starts.push(...startsFromNorthAmericaMeet({ ...meet, ...(results && typeof results === "object" ? results : {}) }));
  }
  return starts;
}

async function fetchWorldDay(date: string): Promise<NormalizedChallengeStart[]> {
  const get = racingGet();
  const data = await get("/v1/results", { start_date: date, end_date: date, limit: 50 });
  const results = Array.isArray(data?.results) ? data.results : Array.isArray(data) ? data : [];
  return startsFromRacingApiResults(results);
}

export class RacingApiResultsProvider implements ChallengeResultsProvider {
  readonly id = "racing_api" as const;

  status() {
    if (injectedGet) return { enabled: true, reason: null };
    if (!racingApiLogin()) return { enabled: false, reason: "RACING_API_USERNAME and RACING_API_PASSWORD are not set." };
    return { enabled: true, reason: null };
  }

  async fetchStarts(range: ChallengeResultsRange): Promise<NormalizedChallengeStart[]> {
    if (!this.status().enabled) return [];
    const window = boundedExternalRange(range.from, range.to);
    const starts: NormalizedChallengeStart[] = [];
    for (const date of eachIsoDate(window.from, window.to, 31)) {
      try {
        starts.push(...(await fetchNorthAmericaDay(date)));
      } catch (error) {
        const status = error instanceof RacingApiError ? error.status : 0;
        if (status !== 401 && status !== 403 && status !== 404) throw error;
        starts.push(...(await fetchWorldDay(date)));
      }
    }
    return starts;
  }
}
