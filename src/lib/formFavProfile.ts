/**
 * What Stayblz adds to FormFav's race and horse details: a race's conditions and breed, each runner's last claiming
 * price and drop in class, and what a race card says about a horse (sex, age, pedigree, earnings, record), which
 * FormFav's meeting results don't have. The card lookup also serves linked horses (lib/formFavSync.ts).
 */
import * as ff from "./formFav";
import * as idx from "./formFavIndex";
import type { Start } from "./formFavIndex";
import { breedFromRecord, fieldBreeds, raceBreed, raceBreedByDistance, type Breed } from "./formFavBreed";
import { raceConditions } from "./formFavConditions";
import { ensureRates, inUsd, isLower } from "./cadRate";
import { lastClaimsBefore } from "./formFavHistory";

const fold = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();

/** The horse's line on the card of one of its starts, or null (no such card, or FormFav can't say now). */
export async function cardRunner(name: string, s: Start) {
  if (!s.raceNumber) return null;
  try {
    const card = await ff.raceCard({
      date: s.date,
      track: s.slug,
      race: s.raceNumber,
      raceCode: s.code,
      country: s.country,
      timezone: s.timezone,
    });
    return card.runners.find((r) => r.name && fold(r.name) === fold(name)) ?? null;
  } catch {
    return null;
  }
}

export interface HorseProfile {
  /** The race whose card this is. The record and earnings are from before it was run. */
  date: string;
  track: string | null;
  sex: string | null;
  age: number | null;
  sire: string | null;
  dam: string | null;
  earnings: number | null;
  record: { starts: number; wins: number; seconds: number | null; thirds: number | null } | null;
  /** The horse has earlier starts that FormFav doesn't have. */
  incomplete: boolean;
}

/** From the card of its latest start or entry (`starts`: newest first). One FormFav call, cached like every race card. */
export async function horseProfile(name: string, starts: Start[]): Promise<HorseProfile | null> {
  const latest = starts.find((s) => !s.scratched && s.raceNumber);
  const r = latest ? await cardRunner(name, latest) : null;
  if (!latest || !r) return null;
  const o = r.stats?.overall;
  const n = (v: unknown) => (typeof v === "number" ? v : null);
  const total = n(o?.starts);
  return {
    date: latest.date,
    track: latest.track,
    sex: r.sex,
    age: r.age,
    sire: r.sire,
    dam: r.dam,
    earnings: r.earnings,
    record: total ? { starts: total, wins: n(o?.wins) ?? 0, seconds: n(o?.seconds), thirds: n(o?.thirds) } : null,
    incomplete: r.missingStarts,
  };
}

/** A race's breed: from the index, else from the runners on its card, else from its distance. Null for greyhounds. */
export function breedOfRace(
  race: { code: string; date: string; slug: string; number: number | null; distance: string | null },
  runners: { name: string | null; sire: string | null }[] = [],
): Breed | "mixed" | null {
  if (race.code === "harness") return "standardbred";
  if (race.code !== "gallops") return null;
  const known = idx.raceBreedAt(race.code, race.date, race.slug, race.number);
  if (known) return known;
  const field = runners.flatMap((r) => (r.name ? [{ name: r.name, sire: r.sire }] : []));
  return raceBreed(fieldBreeds(race.distance, field, () => false)) ?? raceBreedByDistance(race.distance);
}

/** The job's answer, or null when it takes longer. */
export function atMost<T>(ms: number, job: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  return Promise.race([job, late]).finally(() => clearTimeout(timer));
}
/** Older prices are an extra: a slow database doesn't hold up the race. */
const OLDER_WAIT_MS = 1500;

/**
 * GET /race: FormFav's answer with the conditions, the breed, what each runner can be claimed for and last ran for. All
 * money is in US dollars (a Canadian track's amounts carry the original, lib/cadRate.ts).
 */
export async function raceView(w: ff.RaceWhere, data: Awaited<ReturnType<typeof ff.race>>) {
  await ensureRates();
  const { form } = data;
  const names = form.runners.flatMap((r) => (r.name ? [r.name] : []));
  const code = w.raceCode === "greyhounds" ? null : w.raceCode;
  const sheet = code && idx.sheetAt(code, w.date, w.track, names);
  const read = raceConditions(form, form.runners, w.raceCode, sheet?.race);
  const last = new Map<string, idx.LastClaim>();
  if (code) {
    for (const name of names) {
      const known = idx.lastClaim(name, code, w.date);
      if (known) last.set(idx.horseKey(name, code), known);
    }
    const unknown = names.filter((n) => !last.has(idx.horseKey(n, code)));
    for (const [key, claim] of (await atMost(OLDER_WAIT_MS, lastClaimsBefore(code, unknown))) ?? []) last.set(key, claim);
  }
  const usd = <T extends Parameters<typeof inUsd>[0]>(m: T) => inUsd(m, w.country, w.date) as T;
  const conditions = { ...read, claim: usd(read.claim), purse: usd(read.purse), starterLimit: usd(read.starterLimit) };
  return {
    ...data,
    conditions,
    breed: breedOfRace({ code: w.raceCode, date: w.date, slug: w.track, number: w.race, distance: form.distance }, form.runners),
    form: {
      ...form,
      runners: form.runners.map((r) => {
        const before = (r.name && code && last.get(idx.horseKey(r.name, code))) || null;
        const own = r.name && sheet?.race.claim ? sheet.horse(r.name) : null;
        // What this horse can be bought for: its own price, or the race's when every horse runs for the same one.
        const price = own ? usd(idx.ownClaim(sheet!, r.name!)) : conditions.claim?.kind === "claiming" ? conditions.claim : null;
        const fit = r.classFit;
        return {
          ...r,
          claimPrice: own ? price : null,
          /** In a claiming race, but it can't be claimed this time (the "waived" rule). */
          claimWaived: !!own?.waived,
          lastClaim: before,
          /**
           * Dropping in class. price: today's claiming price is under the last one (`lastClaim`, see isLower). class:
           * FormFav's rating of this race is under its rating of the horse's current level (it rates every claiming race
           * the same, whatever the price).
           */
          drop: {
            price: !!price && before?.kind === "claiming" && isLower(price, before),
            class:
              fit?.assessment === "slight_drop" || fit?.assessment === "big_drop"
                ? { big: fit.assessment === "big_drop", from: ff.num(r.classProfile?.currentRating), to: ff.num(fit.raceClassRating) }
                : null,
          },
        };
      }),
    },
  };
}

/** A horse's breed once its older runs and its card's sire are known too (they can settle a "likely" one). */
export function settledBreed(
  code: string,
  inWindow: { breed: Breed | null; breedSure: boolean } | null,
  sire: string | null,
  distances: (string | null)[],
): { breed: Breed | null; breedSure: boolean } {
  if (code === "harness") return { breed: "standardbred", breedSure: true };
  if (inWindow?.breedSure) return { breed: inWindow.breed, breedSure: true };
  const call = breedFromRecord(sire, distances);
  if (call && call.by !== "likely") return { breed: call.breed, breedSure: true };
  return { breed: inWindow?.breed ?? call?.breed ?? null, breedSure: false };
}
