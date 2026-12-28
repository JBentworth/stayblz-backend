/**
 * Stakes-grade credentials for Claim Game cards.
 * Grades come only from stored career starts and stored black-type text.
 * A missing source stays unknown. Nothing here invents a stakes finish.
 */
import { blackTypeRace } from "./entriesEnrich";

export type StakesGrade = "G1" | "G2" | "G3" | "Listed" | "Black-Type";

export type StakesCount = {
  g1: number;
  g2: number;
  g3: number;
  listed: number;
  blackType: number;
  total: number;
};

export type StakesCredentials = {
  highestStakesGrade: StakesGrade | null;
  stakesWins: StakesCount;
  stakesPlaced: StakesCount;
  stakesGradeRespectLabel: string | null;
  ownStakesWinner: boolean | null;
  ownStakesPlaced: boolean | null;
};

export type CareerStartFact = {
  raceType?: string | null;
  raceName?: string | null;
  finishPosition?: number | null;
  raceDate?: string | null;
  trackName?: string | null;
  rating?: number | null;
};

const GRADE_RANK: Record<StakesGrade, number> = {
  G1: 5,
  G2: 4,
  G3: 3,
  Listed: 2,
  "Black-Type": 1,
};

export function emptyStakesCount(): StakesCount {
  return { g1: 0, g2: 0, g3: 0, listed: 0, blackType: 0, total: 0 };
}

function bump(count: StakesCount, grade: StakesGrade) {
  if (grade === "G1") count.g1 += 1;
  else if (grade === "G2") count.g2 += 1;
  else if (grade === "G3") count.g3 += 1;
  else if (grade === "Listed") count.listed += 1;
  else count.blackType += 1;
  count.total += 1;
}

function higher(left: StakesGrade | null, right: StakesGrade | null): StakesGrade | null {
  if (!left) return right;
  if (!right) return left;
  return GRADE_RANK[right] > GRADE_RANK[left] ? right : left;
}

/** Highest grade named in a race title, class, or black-type line. */
export function gradeFromText(value: unknown): StakesGrade | null {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return null;
  if (/\b(?:G(?:rade|roup)?\s*(?:3|III)|GIII|\[G3\])\b/i.test(text)) return "G3";
  if (/\b(?:G(?:rade|roup)?\s*(?:2|II)|GII|\[G2\])\b/i.test(text)) return "G2";
  if (/\b(?:G(?:rade|roup)?\s*(?:1|I)|GI|\[G1\])\b/i.test(text)) return "G1";
  if (/\bListed\b|\[L(?:R)?\]/i.test(text)) return "Listed";
  return null;
}

function finishKind(text: string): "win" | "place" | null {
  if (/\b(?:1st|won|wins|winner)\b/i.test(text)) return "win";
  if (/\b(?:2nd|3rd|second|third|placed)\b/i.test(text)) return "place";
  if (/\bS\.(?:\s|$|\[)/.test(text) || /\b(?:stakes|handicap)\b/i.test(text) || gradeFromText(text)) return "win";
  return null;
}

function isStakesLine(text: string, trackName?: string | null) {
  if (gradeFromText(text) || /\bListed\b/i.test(text)) return true;
  const kind = blackTypeRace({ raceName: text, raceClass: text, track: trackName ?? null, country: "us" });
  if (kind === "yes") return true;
  return /\b(?:stakes|S\.|H\.)\b/i.test(text) && !/\b(?:maiden|claiming|starter|allowance)\b/i.test(text);
}

function gradeForLine(text: string): StakesGrade {
  return gradeFromText(text) ?? "Black-Type";
}

function splitCredentials(text: string) {
  return text
    .split(/\n+|;(?=\s)|(?=\bAt\s+\d{1,2}\b)/i)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function applyLine(wins: StakesCount, placed: StakesCount, line: string, trackName?: string | null) {
  if (!isStakesLine(line, trackName)) return null;
  const kind = finishKind(line);
  if (!kind) return null;
  const grade = gradeForLine(line);
  if (kind === "win") bump(wins, grade);
  else bump(placed, grade);
  return grade;
}

export function respectLabel(wins: StakesCount, placed: StakesCount): string | null {
  if (wins.g1) return "Grade 1 Winner";
  if (placed.g1) return "Grade 1 Placed";
  if (wins.g2) return "Grade 2 Winner";
  if (placed.g2) return "Grade 2 Placed";
  if (wins.g3) return "Grade 3 Winner";
  if (placed.g3) return "Grade 3 Placed";
  if (wins.listed) return "Listed Stakes Winner";
  if (placed.listed) return "Listed Stakes Placed";
  if (wins.blackType) return "Black-Type Winner";
  if (placed.blackType) return "Black-Type Placed";
  return null;
}

export function aggregateStakesCredentials(input: {
  starts?: CareerStartFact[] | null;
  ownBlackTypeText?: string | null;
  ownStakesWinner?: boolean | null;
  ownStakesPlaced?: boolean | null;
}): StakesCredentials {
  const wins = emptyStakesCount();
  const placed = emptyStakesCount();
  let highest: StakesGrade | null = null;
  const seen = new Set<string>();

  for (const start of input.starts ?? []) {
    const finish = start.finishPosition;
    if (finish !== 1 && finish !== 2 && finish !== 3) continue;
    const labels = [start.raceName, start.raceType]
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .map((part) => part.trim());
    const text = [...new Set(labels)].join(" ");
    if (!text) continue;
    const key = `${start.raceDate ?? ""}|${start.trackName ?? ""}|${text}|${finish}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const line = `${finish === 1 ? "1st" : finish === 2 ? "2nd" : "3rd"} ${text}`;
    const grade = applyLine(wins, placed, line, start.trackName);
    highest = higher(highest, grade);
  }

  const ownText = typeof input.ownBlackTypeText === "string" ? input.ownBlackTypeText.trim() : "";
  if (ownText) {
    for (const line of splitCredentials(ownText)) {
      const grade = applyLine(wins, placed, line);
      highest = higher(highest, grade);
    }
  }

  const provenWin = wins.total > 0;
  const provenPlace = placed.total > 0;
  return {
    highestStakesGrade: highest,
    stakesWins: wins,
    stakesPlaced: placed,
    stakesGradeRespectLabel: respectLabel(wins, placed),
    ownStakesWinner: provenWin ? true : input.ownStakesWinner ?? (ownText || (input.starts && input.starts.length) ? false : null),
    ownStakesPlaced: provenPlace ? true : input.ownStakesPlaced ?? (ownText || (input.starts && input.starts.length) ? false : null),
  };
}

export function stakesKnown(credentials: StakesCredentials, input: {
  starts?: CareerStartFact[] | null;
  ownBlackTypeText?: string | null;
  ownStakesWinner?: boolean | null;
  ownStakesPlaced?: boolean | null;
}) {
  if (credentials.stakesWins.total > 0 || credentials.stakesPlaced.total > 0) return true;
  if (input.ownBlackTypeText) return true;
  if (input.ownStakesWinner === true || input.ownStakesWinner === false) return true;
  if (input.ownStakesPlaced === true || input.ownStakesPlaced === false) return true;
  if (input.starts && input.starts.length > 0) return true;
  return false;
}
