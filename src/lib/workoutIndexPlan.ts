import { breedCode } from "./careNetwork";
import { normalizeHorseName } from "./workoutMatch";

export function displayHorseName(name: string) {
  return name.replace(/\s+/g, " ").trim();
}

/** One clip line can name two horses: "Seperate Foosie & Smashin Diamonds". */
export function splitHorseNames(name: string) {
  return name.split(/\s+&\s+/).map(displayHorseName).filter((part) => normalizeHorseName(part).length > 1);
}

/** Los Alamitos workouts are Quarter Horse. YouTube uses the clip breed when it is QH or TB. */
export function indexBreed(source: string, clipBreed: string) {
  if (source === "losalamitos") return "quarter_horse" as const;
  return breedCode(clipBreed) ?? "";
}

export interface IndexName {
  name: string;
  breed: string;
}

export interface IndexPlan {
  create: IndexName[];
  suggest: { name: string; breed: string; ownerHorseId: string }[];
  collapsed: number;
}

export function planWorkoutIndex(input: {
  names: IndexName[];
  owners: { id: string; name: string; breed: string }[];
  stubs: { nameKey: string; breed: string }[];
}): IndexPlan {
  const owners = new Map(
    input.owners.map((horse) => [`${normalizeHorseName(horse.name)}|${breedCode(horse.breed) ?? ""}`, horse.id]),
  );
  const seen = new Set(input.stubs.map((stub) => `${stub.nameKey}|${stub.breed}`));
  const create: IndexName[] = [];
  const suggest: IndexPlan["suggest"] = [];
  let collapsed = 0;
  for (const raw of input.names) {
    for (const name of splitHorseNames(raw.name)) {
      const nameKey = normalizeHorseName(name);
      const key = `${nameKey}|${raw.breed}`;
      if (seen.has(key)) {
        collapsed += 1;
        continue;
      }
      seen.add(key);
      const ownerHorseId = owners.get(key);
      if (ownerHorseId) suggest.push({ name, breed: raw.breed, ownerHorseId });
      else create.push({ name, breed: raw.breed });
    }
  }
  return { create, suggest, collapsed };
}
