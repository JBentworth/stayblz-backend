import { EquibaseResultsProvider, FixtureEquibaseResultsProvider } from "./providers/equibaseResults";
import { RacingApiResultsProvider } from "./providers/racingApiResults";
import { StayblzResultsProvider } from "./providers/stayblzResults";
import {
  configuredChallengeSources,
  type ChallengeResultsProvider,
  type ChallengeResultSource,
  type ChallengeSourceOutcome,
  type NormalizedChallengeStart,
} from "./resultsProvider";
import type { NominatedHorse } from "./stayblz";

const stayblzProvider = new StayblzResultsProvider();
const racingApiProvider = new RacingApiResultsProvider();
const equibaseProvider = new EquibaseResultsProvider();
const fixtureProvider = new FixtureEquibaseResultsProvider();

let override: ChallengeResultsProvider[] | null = null;

export function setChallengeResultsProviders(next: ChallengeResultsProvider[] | null) {
  override = next;
}

export function challengeResultsProviders(): ChallengeResultsProvider[] {
  if (override) return override;
  return [stayblzProvider, racingApiProvider, equibaseProvider, fixtureProvider];
}

export function providersForSources(sources: ChallengeResultSource[]): ChallengeResultsProvider[] {
  const byId = new Map(challengeResultsProviders().map((provider) => [provider.id, provider]));
  return sources.flatMap((source) => {
    const provider = byId.get(source);
    return provider ? [provider] : [];
  });
}

export async function fetchChallengeSourceStarts(input: {
  sources: ChallengeResultSource[];
  from: string;
  to: string;
  nominated: NominatedHorse[];
}): Promise<{ starts: NormalizedChallengeStart[]; outcomes: ChallengeSourceOutcome[] }> {
  const starts: NormalizedChallengeStart[] = [];
  const outcomes: ChallengeSourceOutcome[] = [];
  for (const provider of providersForSources(input.sources)) {
    const gate = provider.status();
    if (!gate.enabled) {
      outcomes.push({
        source: provider.id,
        status: "skipped",
        fetched: 0,
        matched: 0,
        upserted: 0,
        unmatched: 0,
        reason: gate.reason,
      });
      continue;
    }
    try {
      const rows = await provider.fetchStarts({ from: input.from, to: input.to, nominated: input.nominated });
      starts.push(...rows);
      outcomes.push({
        source: provider.id,
        status: "ok",
        fetched: rows.length,
        matched: 0,
        upserted: 0,
        unmatched: 0,
        reason: null,
      });
    } catch (error) {
      outcomes.push({
        source: provider.id,
        status: "failed",
        fetched: 0,
        matched: 0,
        upserted: 0,
        unmatched: 0,
        reason: error instanceof Error ? error.message : "source failed",
      });
    }
  }
  return { starts, outcomes };
}

export function defaultGatherSources(): ChallengeResultSource[] {
  return configuredChallengeSources();
}
