import { supabase } from "../supabase";
import { loadChallengeConfig, nominationFeeFor } from "./config";
import { stallionAnnualFee, waveTierForSlot } from "./waves";
import { divisionForHorse } from "./divisions";
import { computeRacePoints } from "./points";
import { resolveStudFeeHandicap } from "./studFee";
import { nudgeSustainingFee } from "./notify";
import { persistProvisionalPayouts } from "./ranking";
import type { ChallengeDivision } from "./types";

export const CHALLENGE_SEED_QUARTER = "2027-Q1";

export const CHALLENGE_DEMO_OWNERS = [
  { id: "c0a10001-1111-4111-8111-111111111111", email: "challenge.owner1@example.test", first: "Riley", last: "Hart" },
  { id: "c0a10002-1111-4111-8111-111111111111", email: "challenge.owner2@example.test", first: "Morgan", last: "Vega" },
  { id: "c0a10003-1111-4111-8111-111111111111", email: "challenge.owner3@example.test", first: "Casey", last: "Boone" },
  { id: "c0a10004-1111-4111-8111-111111111111", email: "challenge.owner4@example.test", first: "Quinn", last: "Adler" },
  { id: "c0a10005-1111-4111-8111-111111111111", email: "challenge.owner5@example.test", first: "Avery", last: "Sloan" },
  { id: "c0a10006-1111-4111-8111-111111111111", email: "challenge.owner6@example.test", first: "Jamie", last: "Cross" },
  { id: "c0a10007-1111-4111-8111-111111111111", email: "challenge.owner7@example.test", first: "Reese", last: "Dalton" },
  { id: "c0a10008-1111-4111-8111-111111111111", email: "challenge.owner8@example.test", first: "Parker", last: "Nguyen" },
] as const;

const STALLIONS = [
  "First Down Dash", "Corona Cartel", "Ocean Runaway", "FDD Dynasty", "One Famous Eagle", "Apollitical Jess",
  "Jess Zoomin", "Tempting Dash", "Freighttrain B", "Valiant Hero", "Walk Thru Fire", "Mr Jess Perry",
  "Separatist", "This Snow Is Royal", "PYC Paint Your Wagon", "Ivory James", "Tac It Like A Man", "Foose",
  "Louisiana Senator", "First Moonflash", "Heza Fast Dash", "Tres Seis", "Jet Black Patriot", "Teller Cartel",
  "Carters Cartel", "Favorite Cartel", "Eyesa Special", "Stel Corona", "Jumpn", "Azoom",
  "Royal Quick Dash", "Dash Ta Fame", "Holland Ease", "Special Leader", "Chicks Beduino", "Sixarun",
  "Strawfly Special", "Leaving Memories", "Game Patriot", "Wave Carver", "Country Quick Dash", "Okey Dokey Dale",
  "Hawkinson", "Dean Miracle", "Mighty Invictus", "Kiss My Hocks", "Duponte", "Fantastic Corona Jr",
  "Hes Relentless", "Jess Good Candy",
];

const DAMS = [
  "Dashin Follies", "Corona Kool", "Eyesa Special Gal", "Jess Sass Me", "First Prize Perry", "Separatist Gal",
  "This Snows Royal", "Tac A Little Time", "Painted Wagon", "Ivory On Fire", "Famous Silk", "Cartel Queen",
];

const TRACKS = [
  { code: "LA", name: "Los Alamitos" },
  { code: "RP", name: "Remington Park" },
  { code: "LS", name: "Lone Star Park" },
  { code: "DED", name: "Delta Downs" },
  { code: "EVD", name: "Evangeline Downs" },
  { code: "HOU", name: "Sam Houston Race Park" },
  { code: "RUI", name: "Ruidoso Downs" },
  { code: "SUN", name: "Sunland Park" },
  { code: "FMT", name: "Fair Meadows" },
  { code: "PRM", name: "Prairie Meadows" },
  { code: "LAD", name: "Louisiana Downs" },
  { code: "WRD", name: "Will Rogers Downs" },
  { code: "ALB", name: "Albuquerque Downs" },
  { code: "SRP", name: "SunRay Park" },
];

const CLASSES = ["Maiden", "Claiming", "Allowance", "Trial", "Stakes", "Graded"];

type HorseSeed = {
  name: string;
  sex: "colt" | "filly" | "gelding";
  foalYear: number;
  division: ChallengeDivision;
  status: "pending_reg" | "eligible" | "lapsed" | "late_buy_in";
  sustainingPaid: boolean;
  sustainingPaidOn: string | null;
  ageCategory: "2yo" | "3yo" | "4yo_plus";
};

function horseSeeds(): HorseSeed[] {
  const rows: HorseSeed[] = [];
  const prefixes = ["Jess", "Corona", "First", "Famous", "Tempting", "Valiant", "Ocean", "Royal", "Dash", "Fire"];
  const suffixes = ["Flash", "Cartel", "Zoomer", "Eagle", "Hero", "Dash", "Fire", "Run", "Star", "Moon", "Perry", "James"];
  let n = 0;
  const push = (division: ChallengeDivision, sex: HorseSeed["sex"], foalYear: number, ageCategory: HorseSeed["ageCategory"], count: number) => {
    for (let i = 0; i < count; i += 1) {
      n += 1;
      rows.push({
        name: `${prefixes[n % prefixes.length]} ${suffixes[n % suffixes.length]} ${n}`,
        sex,
        foalYear,
        division,
        status: "eligible",
        sustainingPaid: true,
        sustainingPaidOn: "2026-12-15",
        ageCategory,
      });
    }
  };
  push("2YO_CG", "colt", 2025, "2yo", 8);
  push("2YO_CG", "gelding", 2025, "2yo", 4);
  push("2YO_F", "filly", 2025, "2yo", 12);
  push("3YO_OPEN", "colt", 2024, "3yo", 6);
  push("3YO_OPEN", "filly", 2024, "3yo", 6);
  push("OLDER_3PLUS", "gelding", 2022, "4yo_plus", 6);
  push("OLDER_3PLUS", "filly", 2021, "4yo_plus", 6);

  // Unpaid / ineligible cases still get race logs, with 0 challenge points.
  rows[1] = { ...rows[1], sustainingPaid: false, sustainingPaidOn: null };
  rows[13] = { ...rows[13], status: "pending_reg", sustainingPaid: false, sustainingPaidOn: null };
  rows[25] = { ...rows[25], status: "lapsed", sustainingPaid: false, sustainingPaidOn: null };
  rows[37] = { ...rows[37], status: "late_buy_in", sustainingPaid: true, sustainingPaidOn: "2027-02-20" };
  rows[40] = { ...rows[40], sustainingPaid: true, sustainingPaidOn: "2027-03-10" };
  return rows;
}

function raceDates(): string[] {
  return ["2027-01-09", "2027-01-23", "2027-02-06", "2027-02-20", "2027-03-06", "2027-03-20"];
}

async function insertRows(table: string, rows: Record<string, unknown>[]) {
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await supabase.from(table).insert(rows.slice(i, i + 100));
    if (error) throw error;
  }
}

export async function ensureChallengeDemoOwners(
  createUser: (owner: (typeof CHALLENGE_DEMO_OWNERS)[number]) => Promise<void>,
) {
  for (const owner of CHALLENGE_DEMO_OWNERS) await createUser(owner);
}

export async function seedChallenge(options?: { ownerIds?: string[] }) {
  const config = await loadChallengeConfig();
  const quarter = config.activeQuarter || CHALLENGE_SEED_QUARTER;
  const ownerIds = options?.ownerIds?.length ? options.ownerIds : CHALLENGE_DEMO_OWNERS.map((owner) => owner.id);

  const { data: existingSlots, error: existingError } = await supabase.from("challenge_stallion_slots").select("id").limit(100);
  if (existingError) throw existingError;
  if ((existingSlots ?? []).length >= 50) {
    return { skipped: true, stallions: existingSlots.length, horses: 0, races: 0 };
  }

  const slotRows = STALLIONS.map((name, index) => ({
    slot_number: index + 1,
    stallion_name: name,
    equibase_sire_id: `QH-SIRE-${String(index + 1).padStart(3, "0")}`,
    owner_user_id: ownerIds[index % ownerIds.length],
    status: index === 48 ? "grace_period" : index === 49 ? "inactive" : "active",
    enrollment_year: 2026,
    annual_fee_paid: index !== 49,
    wave_tier: waveTierForSlot(index + 1, config),
    is_founding_slot: true,
    locked_renewal_fee: stallionAnnualFee(index + 1, 25, config),
    mares_bred_per_year: 25,
    swaps_used_this_season: 0,
    transferable: true,
  }));
  try {
    await insertRows("challenge_stallion_slots", slotRows);
  } catch {
    await insertRows(
      "challenge_stallion_slots",
      slotRows.map(({ wave_tier: _wave, is_founding_slot: _founding, locked_renewal_fee: _fee, mares_bred_per_year: _mares, swaps_used_this_season: _swaps, transferable: _transfer, ...row }) => row),
    );
  }
  const { data: slots, error: slotError } = await supabase
    .from("challenge_stallion_slots")
    .select("id,slot_number,stallion_name,annual_fee_paid")
    .order("slot_number")
    .limit(100);
  if (slotError) throw slotError;

  const horses = horseSeeds();
  const horseRows = horses.map((horse, index) => ({
    owner_id: ownerIds[index % ownerIds.length],
    name: horse.name,
    breed: "Quarter Horse",
    sex: horse.sex,
    foaled_year: horse.foalYear,
    sire: STALLIONS[index % STALLIONS.length],
    dam: DAMS[index % DAMS.length],
    status: "racing",
  }));
  const { data: insertedHorses, error: horseError } = await supabase.from("owner_horses").insert(horseRows).select("id,name");
  if (horseError) throw horseError;
  const horseByName = new Map((insertedHorses ?? []).map((row: { id: string; name: string }) => [row.name, row.id]));

  const nominationRows = horses.map((horse, index) => ({
    horse_id: horseByName.get(horse.name),
    sire_slot_id: slots![index % slots!.length].id,
    dam_name: DAMS[index % DAMS.length],
    foal_year: horse.foalYear,
    registration_number: horse.status === "pending_reg" ? null : `QH${2020000 + index}`,
    age_category: horse.ageCategory,
    status: horse.status,
    qtr_sustaining_paid: horse.sustainingPaid,
    sustaining_paid_on: horse.sustainingPaidOn,
    active_quarter: quarter,
    nomination_fee_paid: horse.status !== "pending_reg",
    equibase_horse_id: `QH-HORSE-${String(index + 1).padStart(3, "0")}`,
    breeder_user_id: ownerIds[index % ownerIds.length],
  }));
  await insertRows("challenge_nominations", nominationRows);
  const { data: nominations, error: nomError } = await supabase
    .from("challenge_nominations")
    .select("id,horse_id,sire_slot_id,status,qtr_sustaining_paid,sustaining_paid_on,age_category")
    .limit(200);
  if (nomError) throw nomError;
  const nomByHorse = new Map((nominations ?? []).map((row: any) => [row.horse_id, row]));

  const dates = raceDates();
  const raceRows: Record<string, unknown>[] = [];
  for (const [horseIndex, horse] of horses.entries()) {
    const horseId = horseByName.get(horse.name)!;
    const nomination = nomByHorse.get(horseId);
    const startCount = 3 + (horseIndex % 3);
    const handicap = await resolveStudFeeHandicap({
      horseId,
      foalYear: horse.foalYear,
      breed: "QH",
      sireSlotId: nomination?.sire_slot_id,
      rules: config.rules,
    });
    for (let start = 0; start < startCount; start += 1) {
      const track = TRACKS[(horseIndex + start) % TRACKS.length];
      const raceClass = CLASSES[(horseIndex + start) % CLASSES.length];
      const finish = ((horseIndex + start) % 8) + 1;
      const fieldSize = 8 + ((horseIndex + start) % 4);
      const raceDate = dates[start % dates.length];
      const dq = horseIndex === 5 && start === 1;
      const breakdown = computeRacePoints(
        {
          finishPosition: finish,
          fieldSize,
          raceClass,
          isDisqualified: dq,
          studFeeMultiplier: handicap.studFeeMultiplier,
          conceptionYear: handicap.conceptionYear,
          advertisedStudFee: handicap.advertisedStudFee,
          studFeeNeeded: handicap.studFeeNeeded,
        },
        config.rules,
        nomination
          ? {
              status: nomination.status,
              qtrSustainingPaid: nomination.qtr_sustaining_paid,
              sustainingPaidOn: nomination.sustaining_paid_on,
            }
          : null,
        raceDate,
      );
      if (!breakdown.eligible && breakdown.reason !== "disqualified" && nomination) {
        const ownerId = ownerIds[horseIndex % ownerIds.length];
        nudgeSustainingFee({
          ownerUserId: ownerId,
          horseId,
          horseName: horse.name,
          raceDate,
          reason: breakdown.reason ?? "ineligible",
        });
      }
      raceRows.push({
        horse_id: horseId,
        quarter_id: quarter,
        track_code: track.code,
        track_name: track.name,
        race_date: raceDate,
        race_number: start + 1,
        race_class: raceClass,
        finish_position: finish,
        field_size: fieldSize,
        official_earnings: finish === 1 ? 18000 : finish === 2 ? 7000 : finish === 3 ? 3500 : 800,
        speed_index: 80 + ((horseIndex + start) % 20),
        points_awarded: breakdown.pointsAwarded,
        chart_pdf_url: null,
        is_disqualified: dq,
        stud_fee_multiplier: breakdown.studFeeMultiplier,
        conception_year: breakdown.conceptionYear,
        advertised_stud_fee: breakdown.advertisedStudFee,
        stud_fee_needed: breakdown.studFeeNeeded,
      });
    }
  }
  await insertRows("challenge_race_results", raceRows);

  const ledger: Record<string, unknown>[] = [];
  for (const slot of slots ?? []) {
    if (!slot.annual_fee_paid) continue;
    ledger.push({
      quarter_id: quarter,
      kind: "stallion_annual",
      amount: stallionAnnualFee(slot.slot_number, 25, config),
      stallion_slot_id: slot.id,
      paid_on: "2026-12-01",
    });
  }
  for (const nomination of nominations ?? []) {
    if (nomination.status === "pending_reg") continue;
    const fee = nominationFeeFor(config, nomination.age_category);
    ledger.push({
      quarter_id: quarter,
      kind: nomination.age_category === "2yo" ? "two_yo_entry" : nomination.age_category === "3yo" ? "yearling" : "weanling",
      amount: fee,
      nomination_id: nomination.id,
      paid_on: "2026-12-10",
    });
    if (nomination.qtr_sustaining_paid) {
      ledger.push({
        quarter_id: quarter,
        kind: "quarterly_sustaining",
        amount: config.quarterlySustainingFee,
        nomination_id: nomination.id,
        paid_on: nomination.sustaining_paid_on ?? "2026-12-15",
      });
    }
  }
  await insertRows("challenge_fee_ledger", ledger);

  await persistProvisionalPayouts(quarter);

  // Give the demo board visible rank movement without changing current points.
  const { data: snapshots } = await supabase
    .from("challenge_rank_snapshots")
    .select("quarter_id,division,horse_id,current_rank")
    .eq("quarter_id", quarter)
    .limit(500);
  for (const row of snapshots ?? []) {
    const previous = row.current_rank === 1 ? 3 : row.current_rank === 2 ? 1 : row.current_rank + (row.current_rank % 2 === 0 ? 1 : -1);
    await supabase
      .from("challenge_rank_snapshots")
      .update({ previous_rank: Math.max(1, previous) })
      .eq("quarter_id", row.quarter_id)
      .eq("division", row.division)
      .eq("horse_id", row.horse_id);
  }

  const divisions = new Set(
    horses.map((horse) => divisionForHorse({ foalYear: horse.foalYear, sex: horse.sex, quarterId: quarter })),
  );

  return {
    skipped: false,
    stallions: slotRows.length,
    horses: horses.length,
    races: raceRows.length,
    divisions: [...divisions],
    quarter,
  };
}
