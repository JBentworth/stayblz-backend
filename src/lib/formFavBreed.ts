/**
 * Thoroughbred or Quarter Horse? FormFav has no breed: its "gallops" code holds both, so it is worked out here
 * (boss, 2026-12-03: Xs Nme, a Quarter Horse, was shown as a Thoroughbred).
 *
 * For each start, the first of these that gives an answer:
 *   runs    it ran more than 1,010 yards: a Thoroughbred. (In a shorter start a Quarter Horse sire is asked first, because
 *           two horses can share a name; then another long start under that name counts.)
 *   sire    its sire's other runners (formFavSireBreeds.ts, a generated list) are at least 75% Quarter Horses: so is it,
 *           because a Thoroughbred's parents are both Thoroughbreds. A Thoroughbred sire only settles it in a race of
 *           Thoroughbreds: with a Quarter Horse dam the foal is an "Appendix" Quarter Horse and runs in Quarter Horse races.
 *   field   what the sires of the other runners say the race is. Under 860 yards a race with any number of Quarter Horse
 *           sires is a Quarter Horse race (348 races in 30 days: 3 had none, the 440-yard ones at Mountaineer); 870-yard
 *           fields can be either (Los Alamitos: Thoroughbreds) or both (Zia Park).
 *   likely  no evidence but the distance, or a Thoroughbred sire in a Quarter Horse race: shown as "Likely …".
 *
 * Checked 2026-12-03 on 19,205 horses: all 627 whose registry we have (data/horse-racing: 570 Thoroughbreds, 57 Quarter
 * Horses, the latter from Evangeline Downs) were right. None of those is an Appendix horse, so that step rests on the
 * rules of the breed, not on registry records.
 * FormFav can't tell Paints, Appaloosas or Arabians apart, so one of those would be shown as one of these two.
 */
import { SIRE_RUNNERS } from "./formFavSireBreeds";

export type FlatBreed = "thoroughbred" | "quarter_horse";
export type Breed = FlatBreed | "standardbred";
export type BreedBy = "runs" | "sire" | "field" | "likely";
export interface BreedCall {
  breed: FlatBreed;
  by: BreedBy;
}

/** Over this many yards: Thoroughbreds only (Quarter Horses race up to 870, now and then 1,000). */
export const LONG_YARDS = 1010;
/** Under this many yards: a Quarter Horse distance (Thoroughbreds run the 870s too). */
export const SHORT_YARDS = 875;
/** Under this many yards a race is for one breed. */
const ONE_BREED_YARDS = 860;
const SIRE_SHARE = 0.75;
const SIRE_MIN = 2;
const FIELD_MIN = 3;

/** FormFav's "1207m" → yards; null when it isn't a metre figure. */
export function yards(distance: string | null | undefined): number | null {
  const m = /^\s*(\d{2,5})\s*m\s*$/i.exec(distance ?? "");
  return m ? Number(m[1]) / 0.9144 : null;
}
/** "Into Mischief", "INTO MISCHIEF (USA)" → "intomischief". */
export const sireKey = (name: string | null | undefined) =>
  (name ?? "")
    .replace(/\([A-Z]{2,3}\)\s*$/, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

let sires: Map<string, [number, number]> | null = null;
function table() {
  if (!sires) {
    sires = new Map();
    for (const row of SIRE_RUNNERS.split("\n")) {
      const [key, short, long] = row.split("|");
      if (key) sires.set(key, [Number(short) || 0, Number(long) || 0]);
    }
  }
  return sires;
}
/** For tests: stand in for the generated list ({ sire: [short-distance runners, long-distance runners] }). */
export function setSires(rows: Record<string, [number, number]> | null) {
  sires = rows ? new Map(Object.entries(rows).map(([name, counts]) => [sireKey(name), counts])) : null;
}

/**
 * The breed a sire's runners are, or null without enough of them. `self`: the horse asked about runs short distances,
 * so one short runner is left out (it may be in the list itself, and a horse is no evidence about itself).
 */
export function sireBreed(sire: string | null | undefined, self: "short" | null = null): FlatBreed | null {
  const counts = sire ? table().get(sireKey(sire)) : undefined;
  if (!counts) return null;
  const short = Math.max(0, counts[0] - (self ? 1 : 0));
  const total = short + counts[1];
  if (total < SIRE_MIN) return null;
  if (short / total >= SIRE_SHARE) return "quarter_horse";
  return counts[1] / total >= SIRE_SHARE ? "thoroughbred" : null;
}

const likely = (breed: FlatBreed): BreedCall => ({ breed, by: "likely" });
const byDistance = (y: number) => likely(y < SHORT_YARDS ? "quarter_horse" : "thoroughbred");

/** What a race up to LONG_YARDS is for, going by the runners already known (null: too few of them, or both breeds). */
function raceKind(y: number, known: FlatBreed[]): FlatBreed | null {
  if (known.length < FIELD_MIN) return null;
  const share = known.filter((k) => k === "quarter_horse").length / known.length;
  if (share >= 0.75) return "quarter_horse";
  if (share < 0.25) return "thoroughbred";
  return y < ONE_BREED_YARDS ? "quarter_horse" : null;
}

/**
 * One race's runners. `ranLong(name)`: that name also has a start over LONG_YARDS. Null for a race without a distance
 * unless something else is known about the horse.
 */
export function fieldBreeds(
  distance: string | null | undefined,
  runners: { name: string; sire?: string | null }[],
  ranLong: (name: string) => boolean,
): (BreedCall | null)[] {
  const y = yards(distance);
  if (y !== null && y > LONG_YARDS) return runners.map(() => ({ breed: "thoroughbred", by: "runs" }));
  const sires = runners.map((r) => sireBreed(r.sire, "short"));
  const long = runners.map((r, i) => sires[i] !== "quarter_horse" && ranLong(r.name));
  const known = runners.map((_, i): FlatBreed | null => (long[i] ? "thoroughbred" : sires[i]));
  return runners.map((_, i): BreedCall | null => {
    if (sires[i] === "quarter_horse") return { breed: "quarter_horse", by: "sire" };
    if (long[i]) return { breed: "thoroughbred", by: "runs" };
    if (y === null) return sires[i] && { breed: sires[i], by: "sire" };
    const kind = raceKind(y, known.filter((k, j): k is FlatBreed => k !== null && j !== i));
    if (!sires[i]) return kind ? { breed: kind, by: "field" } : byDistance(y);
    if (kind === "thoroughbred" || y >= SHORT_YARDS) return { breed: "thoroughbred", by: "sire" };
    return likely(kind ?? (y < ONE_BREED_YARDS ? "quarter_horse" : "thoroughbred"));
  });
}

/** A race's breed from its runners': one breed when at least three quarters are, else "mixed". */
export function raceBreed(calls: (BreedCall | null)[]): FlatBreed | "mixed" | null {
  const known = calls.filter((c): c is BreedCall => c !== null);
  if (!known.length) return null;
  const share = known.filter((c) => c.breed === "quarter_horse").length / known.length;
  return share >= 0.75 ? "quarter_horse" : share <= 0.25 ? "thoroughbred" : "mixed";
}
/** A race's breed from its distance alone (a race the index doesn't have). */
export function raceBreedByDistance(distance: string | null | undefined): FlatBreed | null {
  const y = yards(distance);
  return y === null ? null : byDistance(y).breed;
}

const STRENGTH: Record<BreedBy, number> = { runs: 3, sire: 2, field: 1, likely: 0 };
/**
 * One horse from its starts' answers, newest first. Two horses can share a name (a Quarter Horse by its sire, and a
 * long-distance runner): then the newest start decides. Otherwise the strongest answer does, a Quarter Horse one first
 * (Quarter Horses also run 1,000 yards against Thoroughbreds; Thoroughbreds hardly ever run 400).
 */
export function horseBreed(calls: (BreedCall | null)[]): BreedCall | null {
  const known = calls.filter((c): c is BreedCall => c !== null);
  if (!known.length) return null;
  const twoHorses = known.some((c) => c.by === "runs") && known.some((c) => c.by === "sire" && c.breed === "quarter_horse");
  if (twoHorses) return known[0];
  return [...known].sort(
    (a, b) => STRENGTH[b.by] - STRENGTH[a.by] || Number(b.breed === "quarter_horse") - Number(a.breed === "quarter_horse"),
  )[0];
}

/** An older horse (not in the index): its sire when known, else the distances it ran. Null with nothing to go on. */
export function breedFromRecord(sire: string | null | undefined, distances: (string | null | undefined)[]): BreedCall | null {
  const run = distances.map(yards).filter((y): y is number => y !== null);
  if (run.some((y) => y > LONG_YARDS)) return { breed: "thoroughbred", by: "runs" };
  const bySire = sireBreed(sire);
  const short = run.filter((y) => y < SHORT_YARDS).length * 2 > run.length;
  // A Thoroughbred sire with mostly short races: perhaps an Appendix Quarter Horse (see the top).
  if (bySire && !(bySire === "thoroughbred" && short)) return { breed: bySire, by: "sire" };
  return run.length ? likely(short ? "quarter_horse" : "thoroughbred") : null;
}

/** How the API shows it: `breedSure` false = "Likely Quarter Horse". */
export const breedView = (call: BreedCall | null): { breed: Breed | null; breedSure: boolean } => ({
  breed: call?.breed ?? null,
  breedSure: !!call && call.by !== "likely",
});
export const BREED_NAMES: Record<Breed, string> = { thoroughbred: "Thoroughbred", quarter_horse: "Quarter Horse", standardbred: "Standardbred" };
