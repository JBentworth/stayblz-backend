/**
 * Deterministic paper-ticket math. Overlay, takeout, EV, Harville exacta/trifecta,
 * and fractional Kelly live here. Nothing in this file calls a model or invents
 * a missing probability or odds price.
 */

export const PROMPT_VERSION = "paper-ticket-coach-2027-01-04";
export const ACK_VERSION = "paper-ticket-ack-2027-01-04";

export const TAKEOUT = {
  win: 0.155,
  place: 0.155,
  exacta: 0.2,
  trifecta: 0.22,
  multi: 0.2,
} as const;

export type BetType = "win" | "place" | "exacta" | "trifecta" | "multi";

export type ParsedOdds = {
  label: string;
  decimal: number;
  implied: number;
};

export type RunnerMathInput = {
  program: string;
  name: string;
  scratched: boolean;
  winProb: number | null;
  placeProb: number | null;
  morningLine: string | null;
  toteOdds: string | null;
};

export type RunnerMath = {
  program: string;
  name: string;
  scratched: boolean;
  winProb: number | null;
  placeProb: number | null;
  morningLine: string | null;
  toteOdds: string | null;
  oddsUsed: string | null;
  oddsSource: "tote" | "morning_line" | null;
  decimalOdds: number | null;
  marketImplied: number | null;
  marketNormalized: number | null;
  takeoutAdjustedMarket: number | null;
  overlay: boolean | null;
  underlay: boolean | null;
  edge: number | null;
  winEv: number | null;
  missing: string[];
};

export type FieldMath = {
  takeout: number;
  oddsSource: "tote" | "morning_line" | "mixed" | null;
  probabilitiesMissing: boolean;
  oddsMissing: boolean;
  overround: number | null;
  runners: RunnerMath[];
  notes: string[];
};

export type KellyPlan = {
  fullKelly: number | null;
  fractionalKelly: number | null;
  kellyFraction: number;
  bankrollCents: number;
  stakeCents: number | null;
  capFraction: number;
  reason: string;
};

const FRACTION = /^(\d{1,3})([/-])(\d{1,2})$/;
const DECIMAL = /^\$?(\d{1,3}(?:\.\d{1,2})?)$/;

function round4(value: number) {
  return Math.round(value * 10000) / 10000;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

/** Parse morning-line or tote text. US fractional 5-2, 5/2, or decimal 3.50. Null when unreadable. */
export function parseOdds(raw: unknown): ParsedOdds | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 1) {
    return { label: String(raw), decimal: raw, implied: 1 / raw };
  }
  if (typeof raw !== "string") return null;
  const text = raw.trim().replace(/\s+/g, "");
  if (!text) return null;
  const frac = FRACTION.exec(text);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[3]);
    if (!(num > 0) || !(den > 0)) return null;
    const decimal = 1 + num / den;
    return { label: `${num}-${den}`, decimal, implied: 1 / decimal };
  }
  const dec = DECIMAL.exec(text);
  if (dec) {
    const decimal = Number(dec[1]);
    if (!(decimal > 1)) return null;
    return { label: decimal.toFixed(2), decimal, implied: 1 / decimal };
  }
  return null;
}

export function takeoutFor(betType: BetType) {
  return TAKEOUT[betType] ?? TAKEOUT.win;
}

function liveRunners(runners: RunnerMathInput[]) {
  return runners.filter((row) => !row.scratched);
}

/**
 * Compare stored win/place model probabilities with morning-line or tote odds.
 * Tote is preferred when every live runner has a readable tote price.
 * Missing probabilities or odds stay missing.
 */
export function analyzeField(runners: RunnerMathInput[], takeout: number = TAKEOUT.win): FieldMath {
  const notes: string[] = [];
  const live = liveRunners(runners);
  const toteCount = live.filter((row) => parseOdds(row.toteOdds)).length;
  const mlCount = live.filter((row) => parseOdds(row.morningLine)).length;
  const useTote = live.length > 0 && toteCount === live.length;
  const oddsSource: FieldMath["oddsSource"] = useTote
    ? "tote"
    : toteCount > 0 && mlCount > 0
      ? "mixed"
      : mlCount === live.length && live.length > 0
        ? "morning_line"
        : toteCount > 0
          ? "tote"
          : mlCount > 0
            ? "morning_line"
            : null;

  if (!live.length) notes.push("Every runner on this card is scratched, so there is no field to compare.");
  if (live.some((row) => row.winProb == null)) notes.push("Stayblz win probabilities are missing for one or more runners. Those horses are not given a made-up chance.");
  if (!useTote && toteCount === 0) notes.push("Tote odds are not on file. Morning-line prices are used only where they were published.");
  if (toteCount > 0 && toteCount < live.length) notes.push("Tote odds are incomplete. A runner without a tote price is not filled in.");
  if (mlCount < live.length) notes.push("Morning-line odds are missing for one or more runners.");

  const priced = live.map((row) => {
    const tote = parseOdds(row.toteOdds);
    const ml = parseOdds(row.morningLine);
    const chosen = useTote ? tote : tote ?? ml;
    return { row, chosen, source: tote && (useTote || !ml) ? ("tote" as const) : chosen && ml && chosen === ml ? ("morning_line" as const) : chosen ? ("tote" as const) : null };
  });

  const implieds = priced.map((item) => item.chosen?.implied ?? null);
  const allPriced = implieds.every((value) => value != null);
  const overround = allPriced ? implieds.reduce((sum, value) => sum + (value ?? 0), 0) : null;
  if (overround != null && overround > 0) {
    notes.push(`Posted prices imply an overround of ${round4(overround)}. Takeout used for this pool is ${round4(takeout)}.`);
  }

  const winProbs = live.map((row) => row.winProb);
  const probabilitiesMissing = winProbs.some((value) => value == null);
  const oddsMissing = !allPriced;

  const mapped: RunnerMath[] = runners.map((row) => {
    const missing: string[] = [];
    if (row.scratched) {
      return {
        program: row.program,
        name: row.name,
        scratched: true,
        winProb: row.winProb,
        placeProb: row.placeProb,
        morningLine: row.morningLine,
        toteOdds: row.toteOdds,
        oddsUsed: null,
        oddsSource: null,
        decimalOdds: null,
        marketImplied: null,
        marketNormalized: null,
        takeoutAdjustedMarket: null,
        overlay: null,
        underlay: null,
        edge: null,
        winEv: null,
        missing: ["scratched"],
      };
    }
    if (row.winProb == null) missing.push("win probability");
    const tote = parseOdds(row.toteOdds);
    const ml = parseOdds(row.morningLine);
    const chosen = useTote ? tote : tote ?? ml;
    const source = chosen ? (tote && chosen === tote ? "tote" : "morning_line") : null;
    if (!chosen) missing.push("odds");
    const marketImplied = chosen?.implied ?? null;
    const marketNormalized = marketImplied != null && overround && overround > 0 ? marketImplied / overround : null;
    const takeoutAdjustedMarket = marketNormalized != null ? marketNormalized : null;
    let overlay: boolean | null = null;
    let underlay: boolean | null = null;
    let edge: number | null = null;
    let winEv: number | null = null;
    if (row.winProb != null && takeoutAdjustedMarket != null) {
      edge = round4(row.winProb - takeoutAdjustedMarket);
      overlay = edge >= 0.005;
      underlay = edge <= -0.005;
    }
    if (row.winProb != null && chosen) {
      winEv = round4(row.winProb * chosen.decimal - 1);
    }
    return {
      program: row.program,
      name: row.name,
      scratched: false,
      winProb: row.winProb,
      placeProb: row.placeProb,
      morningLine: row.morningLine,
      toteOdds: row.toteOdds,
      oddsUsed: chosen?.label ?? null,
      oddsSource: source,
      decimalOdds: chosen ? round4(chosen.decimal) : null,
      marketImplied: marketImplied != null ? round4(marketImplied) : null,
      marketNormalized: marketNormalized != null ? round4(marketNormalized) : null,
      takeoutAdjustedMarket: takeoutAdjustedMarket != null ? round4(takeoutAdjustedMarket) : null,
      overlay,
      underlay,
      edge,
      winEv,
      missing,
    };
  });

  return {
    takeout,
    oddsSource,
    probabilitiesMissing,
    oddsMissing,
    overround: overround != null ? round4(overround) : null,
    runners: mapped,
    notes,
  };
}

export function normalizeWinProbs(runners: { program: string; winProb: number | null; scratched: boolean }[]) {
  const live = runners.filter((row) => !row.scratched);
  if (!live.length || live.some((row) => row.winProb == null || !(row.winProb > 0))) return null;
  const sum = live.reduce((total, row) => total + (row.winProb ?? 0), 0);
  if (!(sum > 0)) return null;
  const map = new Map<string, number>();
  for (const row of live) map.set(row.program, (row.winProb ?? 0) / sum);
  return map;
}

/** Harville exacta: P(i then j) = p_i * p_j / (1 - p_i). Null if any needed win probability is missing. */
export function exactaProbability(probs: Map<string, number> | null, first: string, second: string) {
  if (!probs) return null;
  const p1 = probs.get(first);
  const p2 = probs.get(second);
  if (p1 == null || p2 == null || first === second || !(p1 < 1)) return null;
  return round4((p1 * p2) / (1 - p1));
}

export function trifectaProbability(probs: Map<string, number> | null, first: string, second: string, third: string) {
  if (!probs) return null;
  const p1 = probs.get(first);
  const p2 = probs.get(second);
  const p3 = probs.get(third);
  if (p1 == null || p2 == null || p3 == null) return null;
  if (new Set([first, second, third]).size !== 3) return null;
  if (!(p1 < 1) || !(1 - p1 - p2 > 0)) return null;
  return round4((p1 * p2 * p3) / ((1 - p1) * (1 - p1 - p2)));
}

export function comboEv(probability: number | null, decimalOdds: number | null) {
  if (probability == null || decimalOdds == null) return null;
  return round4(probability * decimalOdds - 1);
}

export function kellyPlan(input: {
  probability: number | null;
  decimalOdds: number | null;
  bankrollCents: number;
  kellyFraction?: number;
  capFraction?: number;
}): KellyPlan {
  const kellyFraction = input.kellyFraction ?? 0.25;
  const capFraction = input.capFraction ?? 0.05;
  const bankrollCents = Math.max(0, Math.floor(input.bankrollCents));
  if (input.probability == null || input.decimalOdds == null) {
    return {
      fullKelly: null,
      fractionalKelly: null,
      kellyFraction,
      bankrollCents,
      stakeCents: null,
      capFraction,
      reason: "Kelly sizing needs both a model probability and a price. One of those is missing, so no stake is suggested.",
    };
  }
  const b = input.decimalOdds - 1;
  const p = input.probability;
  if (!(b > 0) || !(p > 0) || !(p < 1) || !(bankrollCents > 0)) {
    return {
      fullKelly: 0,
      fractionalKelly: 0,
      kellyFraction,
      bankrollCents,
      stakeCents: 0,
      capFraction,
      reason: "The price or bankroll cannot support a Kelly stake.",
    };
  }
  const full = (b * p - (1 - p)) / b;
  const fullKelly = full > 0 ? round4(full) : 0;
  const fractional = round4(fullKelly * kellyFraction);
  const capped = Math.min(fractional, capFraction);
  const stakeCents = Math.max(0, Math.floor(bankrollCents * capped));
  const reason =
    fullKelly <= 0
      ? "The model probability does not beat this price after the stake is considered, so fractional Kelly stays at zero."
      : `Full Kelly is ${(fullKelly * 100).toFixed(2)}% of the paper bankroll. Fractional Kelly uses ${kellyFraction} of that, then caps the paper stake at ${(capFraction * 100).toFixed(0)}% of bankroll.`;
  return { fullKelly, fractionalKelly: capped, kellyFraction, bankrollCents, stakeCents, capFraction, reason };
}

export type FinishRow = { programNumber: string | null; horseName: string | null; finish: number };

export type GradeInput = {
  betType: BetType;
  selections: string[];
  stakeCents: number;
  decimalOdds: number | null;
  finish: FinishRow[];
  scratchedPrograms: string[];
  starters: number;
  officialPayoutCentsPerDollar?: number | null;
};

export type GradeResult = {
  status: "hit" | "miss" | "refund" | "void";
  hit: boolean;
  payoutCents: number;
  profitCents: number;
  roi: number | null;
  reason: string;
};

function finished(finish: FinishRow[], place: number) {
  return finish.find((row) => row.finish === place) ?? null;
}

function matches(row: FinishRow | null, program: string) {
  return !!row && !!row.programNumber && row.programNumber === program;
}

/** Grade one paper ticket against official finish order. Scratched selections refund. */
export function gradeTicket(input: GradeInput): GradeResult {
  const stake = Math.max(0, Math.floor(input.stakeCents));
  const scratched = new Set(input.scratchedPrograms);
  if (input.selections.some((program) => scratched.has(program))) {
    return {
      status: "refund",
      hit: false,
      payoutCents: stake,
      profitCents: 0,
      roi: 0,
      reason: "A selected horse was scratched, so this paper ticket is refunded.",
    };
  }
  if (!input.finish.some((row) => row.finish === 1)) {
    return { status: "void", hit: false, payoutCents: 0, profitCents: 0, roi: null, reason: "Official results are not in yet." };
  }
  if (input.betType === "place" && input.starters < 5) {
    return {
      status: "void",
      hit: false,
      payoutCents: stake,
      profitCents: 0,
      roi: 0,
      reason: "Place pools need at least five starters after scratches. This paper place ticket is voided.",
    };
  }

  const first = finished(input.finish, 1);
  const second = finished(input.finish, 2);
  const third = finished(input.finish, 3);
  let hit = false;
  if (input.betType === "win" || input.betType === "multi") hit = matches(first, input.selections[0] ?? "");
  else if (input.betType === "place") hit = matches(first, input.selections[0] ?? "") || matches(second, input.selections[0] ?? "");
  else if (input.betType === "exacta") hit = matches(first, input.selections[0] ?? "") && matches(second, input.selections[1] ?? "");
  else if (input.betType === "trifecta") {
    hit = matches(first, input.selections[0] ?? "") && matches(second, input.selections[1] ?? "") && matches(third, input.selections[2] ?? "");
  }

  let payoutCents = 0;
  if (hit) {
    if (input.officialPayoutCentsPerDollar != null && input.officialPayoutCentsPerDollar > 0) {
      payoutCents = Math.round((stake / 100) * input.officialPayoutCentsPerDollar);
    } else if (input.decimalOdds != null && input.decimalOdds > 1) {
      payoutCents = Math.round(stake * input.decimalOdds);
    } else {
      return {
        status: "hit",
        hit: true,
        payoutCents: 0,
        profitCents: 0,
        roi: null,
        reason: "The paper ticket hit, but no official payout or stored price is on file, so ROI is left blank.",
      };
    }
  }
  const profitCents = payoutCents - stake;
  return {
    status: hit ? "hit" : "miss",
    hit,
    payoutCents,
    profitCents,
    roi: stake > 0 ? round4(profitCents / stake) : null,
    reason: hit ? "The official order matched this paper ticket." : "The official order did not match this paper ticket.",
  };
}

export function multiRaceHit(legs: { hit: boolean; status: string }[]) {
  if (!legs.length) return { hit: false, status: "void" as const };
  if (legs.some((leg) => leg.status === "refund" || leg.status === "void")) return { hit: false, status: "refund" as const };
  const hit = legs.every((leg) => leg.hit);
  return { hit, status: hit ? ("hit" as const) : ("miss" as const) };
}

export function calibrationScore(predicted: number | null, hit: boolean | null) {
  if (predicted == null || hit == null) return null;
  const outcome = hit ? 1 : 0;
  return round4((predicted - outcome) ** 2);
}

export function moneyLabel(cents: number) {
  const sign = cents < 0 ? "-" : "";
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

export { round2, round4 };
