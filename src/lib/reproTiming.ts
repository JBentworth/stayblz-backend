/**
 * Deterministic equine breeding-timing helper. Follicle size, edema, method, and
 * induction preference in; Deslorelin / natural windows and next-check interval out.
 * Decision support only — a veterinarian still makes the call.
 */

export const BREEDING_METHODS = ["live_cover", "cooled_ai", "frozen_ai", "embryo_transfer"] as const;
export type BreedingMethod = (typeof BREEDING_METHODS)[number];

export const INDUCTION_PREFS = ["deslorelin", "natural", "hcg"] as const;
export type InductionPref = (typeof INDUCTION_PREFS)[number];

export type TimingInput = {
  leftFollicleMm?: number | null;
  rightFollicleMm?: number | null;
  follicleMm?: number | null;
  uterineEdemaGrade?: number | null;
  breedingMethod: BreedingMethod;
  inductionPreference: InductionPref;
};

export type TimingRecommendation = {
  dominantFollicleMm: number | null;
  uterineEdemaGrade: number | null;
  breedingMethod: BreedingMethod;
  inductionPreference: InductionPref;
  deslorelin: {
    administerNow: boolean;
    reason: string;
    expectedOvulationHours: [number, number] | null;
  };
  naturalWindow: {
    open: boolean;
    reason: string;
    coverEveryHours: number | null;
  };
  breedingWindow: {
    summary: string;
    hoursAfterInduction: [number, number] | null;
    hoursAroundOvulation: [number, number] | null;
  };
  nextCheckHours: number;
  nextCheckReason: string;
};

export type MilestoneKind =
  | "deslorelin"
  | "breeding"
  | "ovulation"
  | "flush"
  | "pregnancy";

export type MilestoneReminder = {
  reminderType:
    | "mare_check"
    | "deslorelin_window"
    | "breed_window"
    | "ovulation_check"
    | "flush_day"
    | "preg_check_14"
    | "preg_check_25"
    | "preg_check_45"
    | "foal_watch"
    | "custom";
  title: string;
  dueAt: string;
  notes: string;
};

const DISCLAIMER =
  "Stayblz timing is decision support for barn staff. Confirm with the attending veterinarian before inducing or breeding.";

export function timingDisclaimer() {
  return DISCLAIMER;
}

function num(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

export function dominantFollicleMm(input: Pick<TimingInput, "leftFollicleMm" | "rightFollicleMm" | "follicleMm">) {
  const values = [num(input.follicleMm), num(input.leftFollicleMm), num(input.rightFollicleMm)].filter(
    (v): v is number => v != null,
  );
  if (!values.length) return null;
  return Math.max(...values);
}

function edemaOf(value: unknown): number | null {
  const n = num(value);
  if (n == null) return null;
  if (n < 0 || n > 5) return null;
  return Math.round(n);
}

function addHours(from: Date, hours: number) {
  return new Date(from.getTime() + hours * 3_600_000).toISOString();
}

function addDays(from: Date, days: number) {
  return new Date(from.getTime() + days * 86_400_000).toISOString();
}

export function recommendTiming(input: TimingInput): TimingRecommendation {
  const follicle = dominantFollicleMm(input);
  const edema = edemaOf(input.uterineEdemaGrade);
  const method = input.breedingMethod;
  const pref = input.inductionPreference;
  const edemaReady = edema != null && edema >= 2 && edema <= 3;
  const follicleReady = follicle != null && follicle >= 35;
  const approaching = follicle != null && follicle >= 30 && follicle < 35;

  let administerNow = false;
  let desReason = "Need a dominant follicle measurement before inducing.";
  let expectedOvulation: [number, number] | null = null;

  if (pref === "deslorelin" || pref === "hcg") {
    const agent = pref === "hcg" ? "hCG" : "Deslorelin";
    if (follicleReady && edemaReady) {
      administerNow = true;
      expectedOvulation = pref === "hcg" ? [36, 48] : [36, 42];
      desReason = `Dominant follicle ${follicle} mm with edema grade ${edema}: administer ${agent} now. Expected ovulation about ${expectedOvulation[0]}–${expectedOvulation[1]} hours later.`;
    } else if (follicleReady && edema != null && edema < 2) {
      desReason = `Follicle is ${follicle} mm but edema is only grade ${edema}. Recheck in 12–24 hours; induce when edema is grade 2–3.`;
    } else if (follicleReady && edema != null && edema > 3) {
      desReason = `Follicle is ${follicle} mm with heavy edema (grade ${edema}). Recheck; edema often peaks then falls as ovulation nears.`;
    } else if (approaching) {
      desReason = `Dominant follicle is ${follicle} mm. Recheck in 12–24 hours; ${agent} is typically given at ≥35 mm with edema grade 2–3.`;
    } else if (follicle != null) {
      desReason = `Dominant follicle is ${follicle} mm. Continue routine checks until it reaches 35 mm with edema grade 2–3.`;
    }
  } else {
    desReason = "Natural preference: skip induction unless the veterinarian changes the plan.";
  }

  const liveCover = method === "live_cover";
  let naturalOpen = false;
  let naturalReason = "Natural breeding window is not open yet.";
  let coverEvery: number | null = null;
  if (liveCover && follicleReady && (edema == null || edema >= 2)) {
    naturalOpen = true;
    coverEvery = 48;
    naturalReason = `Live cover every 48 hours once the dominant follicle is ≥35 mm with estrus edema, until ovulation is confirmed.`;
  } else if (!liveCover && follicleReady && edemaReady) {
    naturalOpen = pref === "natural";
    naturalReason = naturalOpen
      ? "Natural window: breed on the veterinarian's timed schedule and confirm ovulation within 24 hours."
      : "Follicle and edema support a timed breeding after induction.";
  } else if (follicle != null) {
    naturalReason = `Follicle ${follicle} mm${edema != null ? `, edema grade ${edema}` : ""}. Keep checking until the mare is ready.`;
  }

  let breedingSummary = "No breeding window yet.";
  let hoursAfterInduction: [number, number] | null = null;
  let hoursAroundOvulation: [number, number] | null = null;
  if (method === "live_cover") {
    hoursAfterInduction = [24, 36];
    breedingSummary = administerNow
      ? "Live cover about 24–36 hours after Deslorelin, or sooner if the stallion book requires it; confirm ovulation the next day."
      : "Live cover every 48 hours in standing heat once the follicle is ≥35 mm, until ovulation.";
  } else if (method === "cooled_ai") {
    hoursAfterInduction = [24, 36];
    breedingSummary = "Cooled AI about 24–36 hours after Deslorelin, then confirm ovulation within 12–24 hours.";
  } else if (method === "frozen_ai") {
    hoursAfterInduction = [30, 42];
    hoursAroundOvulation = [-12, 6];
    breedingSummary =
      "Frozen AI is tightly timed: breed within about 12 hours before to 6 hours after ovulation, typically 30–42 hours after Deslorelin, with checks every 6–8 hours near ovulation.";
  } else {
    hoursAfterInduction = [24, 36];
    breedingSummary =
      "Embryo-transfer donor: breed on the cooled/live plan, confirm ovulation, then flush 7–8 days after ovulation.";
  }

  let nextCheckHours = 48;
  let nextCheckReason = "Routine tease / palpation interval while the follicle is still growing.";
  if (follicle == null) {
    nextCheckHours = 24;
    nextCheckReason = "No follicle measurement yet. Scan within 24 hours.";
  } else if (follicle < 30) {
    nextCheckHours = 48;
    nextCheckReason = "Follicle under 30 mm. Recheck in about 48 hours.";
  } else if (follicle < 35) {
    nextCheckHours = 24;
    nextCheckReason = "Follicle 30–34 mm. Recheck in 12–24 hours.";
  } else if (administerNow) {
    nextCheckHours = method === "frozen_ai" ? 24 : 24;
    nextCheckReason = "After induction, recheck in about 24 hours and again near expected ovulation.";
  } else if (follicle >= 35) {
    nextCheckHours = method === "frozen_ai" ? 12 : 24;
    nextCheckReason = "Dominant follicle ≥35 mm. Recheck within 12–24 hours until ovulation.";
  }

  return {
    dominantFollicleMm: follicle,
    uterineEdemaGrade: edema,
    breedingMethod: method,
    inductionPreference: pref,
    deslorelin: { administerNow, reason: desReason, expectedOvulationHours: expectedOvulation },
    naturalWindow: { open: naturalOpen, reason: naturalReason, coverEveryHours: coverEvery },
    breedingWindow: { summary: breedingSummary, hoursAfterInduction, hoursAroundOvulation },
    nextCheckHours,
    nextCheckReason,
  };
}

export function milestoneReminders(kind: MilestoneKind, at: Date, horseName = "Mare"): MilestoneReminder[] {
  const name = horseName.trim() || "Mare";
  if (kind === "deslorelin") {
    return [
      {
        reminderType: "breed_window",
        title: `${name}: breeding window`,
        dueAt: addHours(at, 24),
        notes: "Breed about 24–36 hours after Deslorelin unless the veterinarian timed it otherwise.",
      },
      {
        reminderType: "ovulation_check",
        title: `${name}: ovulation check`,
        dueAt: addHours(at, 36),
        notes: "Confirm ovulation about 36–42 hours after Deslorelin.",
      },
    ];
  }
  if (kind === "breeding") {
    return [
      {
        reminderType: "ovulation_check",
        title: `${name}: post-breeding ovulation check`,
        dueAt: addHours(at, 24),
        notes: "Confirm ovulation within 24 hours of breeding.",
      },
    ];
  }
  if (kind === "ovulation") {
    return [
      {
        reminderType: "mare_check",
        title: `${name}: post-ovulation check`,
        dueAt: addDays(at, 1),
        notes: "Confirm the CL and that the mare is out of heat.",
      },
      {
        reminderType: "flush_day",
        title: `${name}: embryo flush window`,
        dueAt: addDays(at, 7),
        notes: "Donor flush is typically 7–8 days after ovulation.",
      },
      {
        reminderType: "preg_check_14",
        title: `${name}: 14-day pregnancy / twin check`,
        dueAt: addDays(at, 14),
        notes: "Ultrasound for pregnancy and twins around day 14.",
      },
    ];
  }
  if (kind === "flush") {
    return [
      {
        reminderType: "preg_check_14",
        title: `${name}: recipient 14-day check`,
        dueAt: addDays(at, 7),
        notes: "Recipient pregnancy check about 7 days after transfer (day 14 of the embryo).",
      },
    ];
  }
  return [
    {
      reminderType: "preg_check_25",
      title: `${name}: 25-day heartbeat check`,
      dueAt: addDays(at, 11),
      notes: "Heartbeat check around day 25 of gestation.",
    },
    {
      reminderType: "preg_check_45",
      title: `${name}: 45-day pregnancy recheck`,
      dueAt: addDays(at, 31),
      notes: "Recheck around day 45.",
    },
    {
      reminderType: "foal_watch",
      title: `${name}: foal watch starts`,
      dueAt: addDays(at, 320),
      notes: "Begin foal-watch checks around day 320. Expected foaling is about day 340.",
    },
  ];
}

export function pregnancyDates(conceptionDate: string) {
  const start = new Date(`${conceptionDate}T12:00:00Z`);
  const expected = new Date(start.getTime() + 340 * 86_400_000).toISOString().slice(0, 10);
  const watch = new Date(start.getTime() + 320 * 86_400_000).toISOString().slice(0, 10);
  return { expectedFoalingDate: expected, foalWatchStartDate: watch };
}
