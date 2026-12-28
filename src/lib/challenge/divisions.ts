import { racingYear } from "./quarters";
import type { ChallengeDivision } from "./types";

export function horseAge(foalYear: number, quarterId: string): number {
  return racingYear(quarterId) - foalYear;
}

export function divisionForHorse(input: {
  foalYear: number;
  sex: string | null | undefined;
  quarterId: string;
}): ChallengeDivision | null {
  const age = horseAge(input.foalYear, input.quarterId);
  const sex = String(input.sex ?? "").toLowerCase();
  if (age === 2) {
    if (sex === "filly" || sex === "mare") return "2YO_F";
    return "2YO_CG";
  }
  if (age === 3) return "3YO_OPEN";
  if (age >= 4) return "OLDER_3PLUS";
  return null;
}

export function isChallengeDivision(value: string): value is ChallengeDivision {
  return value === "2YO_CG" || value === "2YO_F" || value === "3YO_OPEN" || value === "OLDER_3PLUS";
}
