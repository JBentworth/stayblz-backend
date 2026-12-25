import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { roundMoney } from "./config";
import { foldHorseName } from "./equibase";
import type { ChallengePeriod } from "./period";

export type HorseConnectionFields = {
  ownerName: string | null;
  breederName: string | null;
  stallionFarmName: string | null;
  trainerName: string | null;
  jockeyName: string | null;
  earnedPayout: number;
};

export type ConnectionHorse = {
  id: string;
  name: string;
  owner_id: string;
  trainer?: string | null;
  formfav_key?: string | null;
  sire?: string | null;
};

export type ConnectionNomination = {
  horse_id: string;
  sire_slot_id: string;
  breeder_user_id?: string | null;
};

export type ConnectionSlot = {
  id: string;
  stallion_name: string;
};

export type ConnectionLastRace = {
  horseId: string;
  date: string;
};

type QueryResult<T> = { data: T[] | null; error: { code?: string; message?: string } | null };

const EMPTY: HorseConnectionFields = {
  ownerName: null,
  breederName: null,
  stallionFarmName: null,
  trainerName: null,
  jockeyName: null,
  earnedPayout: 0,
};

export function firstConnectionName(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (text) return text;
  }
  return null;
}

export function accountDisplayName(account: { first_name?: string | null; last_name?: string | null } | null | undefined): string | null {
  if (!account) return null;
  return firstConnectionName(`${account.first_name ?? ""} ${account.last_name ?? ""}`);
}

export function emptyHorseConnections(): HorseConnectionFields {
  return { ...EMPTY };
}

function asDate(value: unknown): string {
  return String(value ?? "").slice(0, 10);
}

function asNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

type StallionLite = { id: string; name: string; farm: string; farm_id: string | null; status: string };
let stallionDirectory: { at: number; rows: StallionLite[] } | null = null;
const STALLION_DIRECTORY_MS = 60_000;

async function loadStallionDirectory(): Promise<StallionLite[]> {
  if (stallionDirectory && Date.now() - stallionDirectory.at < STALLION_DIRECTORY_MS && process.env.NODE_ENV !== "test") {
    return stallionDirectory.rows;
  }
  const rows = await readOptional<StallionLite>(() => supabase.from("stallions").select("id,name,farm,farm_id,status").limit(5000));
  if (process.env.NODE_ENV !== "test") stallionDirectory = { at: Date.now(), rows };
  return rows;
}

async function readOptional<T>(run: () => PromiseLike<QueryResult<T>>): Promise<T[]> {
  const { data, error } = await run();
  if (error && schemaMissing(error)) return [];
  if (error) throw error;
  return data ?? [];
}

function latestByDate<T extends { date: string }>(rows: T[], preferredDate?: string | null): T | null {
  if (!rows.length) return null;
  const preferred = preferredDate ? rows.filter((row) => row.date === preferredDate) : [];
  const pool = preferred.length ? preferred : rows;
  return pool.slice().sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;
}

function verifiedName(
  rows: Array<{
    horse_id: string | null;
    stallion_slot_id: string | null;
    role: string;
    legal_entity_name: string | null;
    verification_status: string;
    updated_at?: string | null;
  }>,
  role: string,
  horseId: string,
  slotId: string | null,
): string | null {
  const matches = rows
    .filter(
      (row) =>
        row.verification_status === "verified" &&
        row.role === role &&
        firstConnectionName(row.legal_entity_name) &&
        (row.horse_id === horseId || (slotId != null && row.stallion_slot_id === slotId)),
    )
    .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
  return firstConnectionName(matches[0]?.legal_entity_name);
}

export async function loadHorseConnections(input: {
  horses: ConnectionHorse[];
  nominations: ConnectionNomination[];
  slots: ConnectionSlot[];
  period: ChallengePeriod;
  lastRaces?: ConnectionLastRace[];
}): Promise<Map<string, HorseConnectionFields>> {
  const result = new Map<string, HorseConnectionFields>();
  const horses = input.horses.filter((horse) => horse.id);
  if (!horses.length) return result;

  const horseIds = horses.map((horse) => horse.id);
  const ownerIds = [...new Set(horses.map((horse) => horse.owner_id).filter(Boolean))];
  const nominationByHorse = new Map(input.nominations.map((row) => [row.horse_id, row]));
  const slotById = new Map(input.slots.map((slot) => [slot.id, slot]));
  const lastRaceByHorse = new Map((input.lastRaces ?? []).map((row) => [row.horseId, row.date]));
  const breederIds = [
    ...new Set(input.nominations.map((row) => row.breeder_user_id).filter((id): id is string => !!id)),
  ];
  const slotIds = [...new Set(input.nominations.map((row) => row.sire_slot_id).filter(Boolean))];
  const accountIds = [...new Set([...ownerIds, ...breederIds])];
  const horseNames = [...new Set(horses.map((horse) => horse.name).filter(Boolean))];
  const formfavKeys = [...new Set(horses.map((horse) => horse.formfav_key).filter((key): key is string => !!key))];
  const stallionNames = [
    ...new Set(
      horses
        .map((horse) => slotById.get(nominationByHorse.get(horse.id)?.sire_slot_id ?? "")?.stallion_name || horse.sire || "")
        .filter(Boolean),
    ),
  ];

  const [accounts, stables, verifications, payouts, stallions, racingHorses, formfavHorses] = await Promise.all([
    accountIds.length
      ? readOptional<{ id: string; first_name: string; last_name: string }>(() =>
          supabase.from("accounts").select("id,first_name,last_name").in("id", accountIds).limit(5000),
        )
      : Promise.resolve([]),
    ownerIds.length
      ? readOptional<{ owner_id: string; name: string }>(() =>
          supabase.from("member_stables").select("owner_id,name").in("owner_id", ownerIds).limit(5000),
        )
      : Promise.resolve([]),
    horseIds.length
      ? Promise.all([
          readOptional<{
            horse_id: string | null;
            stallion_slot_id: string | null;
            role: string;
            legal_entity_name: string | null;
            verification_status: string;
            updated_at: string | null;
          }>(() =>
            supabase
              .from("challenge_ownership_verifications")
              .select("horse_id,stallion_slot_id,role,legal_entity_name,verification_status,updated_at")
              .eq("verification_status", "verified")
              .in("horse_id", horseIds)
              .limit(5000),
          ),
          slotIds.length
            ? readOptional<{
                horse_id: string | null;
                stallion_slot_id: string | null;
                role: string;
                legal_entity_name: string | null;
                verification_status: string;
                updated_at: string | null;
              }>(() =>
                supabase
                  .from("challenge_ownership_verifications")
                  .select("horse_id,stallion_slot_id,role,legal_entity_name,verification_status,updated_at")
                  .eq("verification_status", "verified")
                  .in("stallion_slot_id", slotIds)
                  .limit(5000),
              )
            : Promise.resolve([]),
        ]).then(([byHorse, bySlot]) => {
          const seen = new Set<string>();
          return [...byHorse, ...bySlot].filter((row) => {
            const key = `${row.horse_id ?? ""}|${row.stallion_slot_id ?? ""}|${row.role}|${row.legal_entity_name ?? ""}|${row.updated_at ?? ""}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        })
      : Promise.resolve([]),
    horseIds.length
      ? readOptional<{ horse_id: string; quarter_id: string; total_award: number | string; payout_status: string }>(() =>
          supabase
            .from("challenge_quarterly_payouts")
            .select("horse_id,quarter_id,total_award,payout_status")
            .in("horse_id", horseIds)
            .in("quarter_id", input.period.quarters)
            .in("payout_status", ["locked", "disbursed"])
            .limit(5000),
        )
      : Promise.resolve([]),
    stallionNames.length ? loadStallionDirectory() : Promise.resolve([]),
    horseNames.length
      ? readOptional<{ id: string; name: string; sire: string; foaled_year: number | null; breeder: string }>(() =>
          supabase.from("racing_horses").select("id,name,sire,foaled_year,breeder").in("name", horseNames).limit(5000),
        )
      : Promise.resolve([]),
    formfavKeys.length || horseNames.length
      ? Promise.all([
          formfavKeys.length
            ? readOptional<{ id: number; horse_key: string; horse_name: string }>(() =>
                supabase.from("formfav_horses").select("id,horse_key,horse_name").in("horse_key", formfavKeys).limit(5000),
              )
            : Promise.resolve([]),
          horseNames.length
            ? readOptional<{ id: number; horse_key: string; horse_name: string }>(() =>
                supabase.from("formfav_horses").select("id,horse_key,horse_name").in("horse_name", horseNames).limit(5000),
              )
            : Promise.resolve([]),
        ]).then(([byKey, byName]) => {
          const seen = new Set<number>();
          return [...byKey, ...byName].filter((row) => {
            if (seen.has(row.id)) return false;
            seen.add(row.id);
            return true;
          });
        })
      : Promise.resolve([]),
  ]);

  const farmIds = [...new Set(stallions.map((row) => row.farm_id).filter((id): id is string => !!id))];
  const racingHorseIds = racingHorses.map((row) => row.id);
  const formfavByKey = new Map(formfavHorses.map((row) => [row.horse_key, row]));
  const formfavByName = new Map<string, (typeof formfavHorses)[number]>();
  for (const row of formfavHorses) {
    const key = foldHorseName(row.horse_name);
    if (key && !formfavByName.has(key)) formfavByName.set(key, row);
  }
  const matchedFormfav = horses
    .map((horse) => (horse.formfav_key ? formfavByKey.get(horse.formfav_key) : undefined) ?? formfavByName.get(foldHorseName(horse.name)))
    .filter((row): row is (typeof formfavHorses)[number] => !!row);
  const formfavHorseIds = [...new Set(matchedFormfav.map((row) => row.id))];

  const [farms, racingRunners, historyRows, formfavStarts] = await Promise.all([
    farmIds.length
      ? readOptional<{ id: string; name: string }>(() => supabase.from("stallion_farms").select("id,name").in("id", farmIds).limit(5000))
      : Promise.resolve([]),
    racingHorseIds.length
      ? readOptional<{
          race_id: string;
          horse_id: string;
          jockey_id: string | null;
          trainer_id: string | null;
          owner_id: string | null;
          scratched: boolean;
        }>(() =>
          supabase
            .from("racing_runners")
            .select("race_id,horse_id,jockey_id,trainer_id,owner_id,scratched")
            .in("horse_id", racingHorseIds)
            .limit(5000),
        )
      : Promise.resolve([]),
    racingHorseIds.length
      ? readOptional<{ horse_id: string; race_date: string; rider: string }>(() =>
          supabase.from("racing_horse_history").select("horse_id,race_date,rider").in("horse_id", racingHorseIds).limit(5000),
        )
      : Promise.resolve([]),
    formfavHorseIds.length
      ? readOptional<{ race_id: number; horse_id: number; jockey_id: number | null; trainer_id: number | null }>(() =>
          supabase.from("formfav_starts").select("race_id,horse_id,jockey_id,trainer_id").in("horse_id", formfavHorseIds).limit(5000),
        )
      : Promise.resolve([]),
  ]);

  const raceIds = [...new Set(racingRunners.map((row) => row.race_id))];
  const peopleIds = [
    ...new Set(racingRunners.flatMap((row) => [row.jockey_id, row.trainer_id, row.owner_id]).filter((id): id is string => !!id)),
  ];
  const formfavRaceIds = [...new Set(formfavStarts.map((row) => row.race_id))];
  const formfavPeopleIds = [
    ...new Set(formfavStarts.flatMap((row) => [row.jockey_id, row.trainer_id]).filter((id): id is number => id != null)),
  ];

  const [racingRaces, racingPeople, formfavRaces, formfavPeople] = await Promise.all([
    raceIds.length
      ? readOptional<{ id: string; day_id: string }>(() => supabase.from("racing_races").select("id,day_id").in("id", raceIds).limit(5000))
      : Promise.resolve([]),
    peopleIds.length
      ? readOptional<{ id: string; name: string }>(() => supabase.from("racing_people").select("id,name").in("id", peopleIds).limit(5000))
      : Promise.resolve([]),
    formfavRaceIds.length
      ? readOptional<{ id: number; race_date: string }>(() =>
          supabase.from("formfav_races").select("id,race_date").in("id", formfavRaceIds).limit(5000),
        )
      : Promise.resolve([]),
    formfavPeopleIds.length
      ? readOptional<{ id: number; name: string }>(() =>
          supabase.from("formfav_people").select("id,name").in("id", formfavPeopleIds).limit(5000),
        )
      : Promise.resolve([]),
  ]);

  const dayIds = [...new Set(racingRaces.map((row) => row.day_id))];
  const racingDays = dayIds.length
    ? await readOptional<{ id: string; race_date: string }>(() =>
        supabase.from("racing_days").select("id,race_date").in("id", dayIds).limit(5000),
      )
    : [];

  const accountById = new Map(accounts.map((row) => [row.id, row]));
  const stablesByOwner = new Map<string, string[]>();
  for (const stable of stables) {
    const list = stablesByOwner.get(stable.owner_id) ?? [];
    const name = firstConnectionName(stable.name);
    if (name) list.push(name);
    stablesByOwner.set(stable.owner_id, list);
  }
  const farmById = new Map(farms.map((row) => [row.id, firstConnectionName(row.name)]));
  const stallionByFold = new Map<string, (typeof stallions)[number]>();
  for (const stallion of stallions) {
    const key = foldHorseName(stallion.name);
    if (!key) continue;
    const current = stallionByFold.get(key);
    const farmName = firstConnectionName(stallion.farm_id ? farmById.get(stallion.farm_id) : null, stallion.farm);
    const currentFarm = current ? firstConnectionName(current.farm_id ? farmById.get(current.farm_id) : null, current.farm) : null;
    if (!current || (!currentFarm && farmName) || (stallion.status === "published" && current.status !== "published")) {
      stallionByFold.set(key, stallion);
    }
  }
  const racingHorseByFold = new Map<string, (typeof racingHorses)[number]>();
  for (const racing of racingHorses) {
    const key = foldHorseName(racing.name);
    if (key && !racingHorseByFold.has(key)) racingHorseByFold.set(key, racing);
  }
  const raceById = new Map(racingRaces.map((row) => [row.id, row]));
  const dayById = new Map(racingDays.map((row) => [row.id, row]));
  const personById = new Map(racingPeople.map((row) => [row.id, firstConnectionName(row.name)]));
  const formfavRaceById = new Map(formfavRaces.map((row) => [row.id, asDate(row.race_date)]));
  const formfavPersonById = new Map(formfavPeople.map((row) => [row.id, firstConnectionName(row.name)]));
  const earnedByHorse = new Map<string, number>();
  for (const payout of payouts) {
    earnedByHorse.set(payout.horse_id, roundMoney((earnedByHorse.get(payout.horse_id) ?? 0) + asNumber(payout.total_award)));
  }

  const racingStartsByHorse = new Map<string, Array<{ date: string; trainer: string | null; jockey: string | null; owner: string | null }>>();
  for (const runner of racingRunners) {
    if (runner.scratched) continue;
    const race = raceById.get(runner.race_id);
    const day = race ? dayById.get(race.day_id) : undefined;
    if (!day) continue;
    const list = racingStartsByHorse.get(runner.horse_id) ?? [];
    list.push({
      date: asDate(day.race_date),
      trainer: runner.trainer_id ? personById.get(runner.trainer_id) ?? null : null,
      jockey: runner.jockey_id ? personById.get(runner.jockey_id) ?? null : null,
      owner: runner.owner_id ? personById.get(runner.owner_id) ?? null : null,
    });
    racingStartsByHorse.set(runner.horse_id, list);
  }

  const formfavStartsByHorse = new Map<number, Array<{ date: string; trainer: string | null; jockey: string | null }>>();
  for (const start of formfavStarts) {
    const date = formfavRaceById.get(start.race_id);
    if (!date) continue;
    const list = formfavStartsByHorse.get(start.horse_id) ?? [];
    list.push({
      date,
      trainer: start.trainer_id != null ? formfavPersonById.get(start.trainer_id) ?? null : null,
      jockey: start.jockey_id != null ? formfavPersonById.get(start.jockey_id) ?? null : null,
    });
    formfavStartsByHorse.set(start.horse_id, list);
  }

  const historyByHorse = new Map<string, Array<{ date: string; rider: string | null }>>();
  for (const row of historyRows) {
    const list = historyByHorse.get(row.horse_id) ?? [];
    list.push({ date: asDate(row.race_date), rider: firstConnectionName(row.rider) });
    historyByHorse.set(row.horse_id, list);
  }

  for (const horse of horses) {
    const nomination = nominationByHorse.get(horse.id);
    const slot = nomination ? slotById.get(nomination.sire_slot_id) : undefined;
    const stallionName = slot?.stallion_name || horse.sire || "";
    const stallion = stallionName ? stallionByFold.get(foldHorseName(stallionName)) : undefined;
    const racingHorse = racingHorseByFold.get(foldHorseName(horse.name));
    const formfavHorse =
      (horse.formfav_key ? formfavByKey.get(horse.formfav_key) : undefined) ?? formfavByName.get(foldHorseName(horse.name));
    const preferredDate = lastRaceByHorse.get(horse.id) ?? null;
    const racingStart = racingHorse ? latestByDate(racingStartsByHorse.get(racingHorse.id) ?? [], preferredDate) : null;
    const formfavStart = formfavHorse ? latestByDate(formfavStartsByHorse.get(formfavHorse.id) ?? [], preferredDate) : null;
    const historyStart = racingHorse ? latestByDate(historyByHorse.get(racingHorse.id) ?? [], preferredDate) : null;
    const stableNames = (stablesByOwner.get(horse.owner_id) ?? []).slice().sort((a, b) => a.localeCompare(b));
    const ownerStable = stableNames.length === 1 ? stableNames[0] : null;

    result.set(horse.id, {
      ownerName: firstConnectionName(
        verifiedName(verifications, "owner", horse.id, nomination?.sire_slot_id ?? null),
        accountDisplayName(accountById.get(horse.owner_id)),
        ownerStable,
        racingStart?.owner,
      ),
      breederName: firstConnectionName(
        verifiedName(verifications, "breeder", horse.id, nomination?.sire_slot_id ?? null),
        nomination?.breeder_user_id ? accountDisplayName(accountById.get(nomination.breeder_user_id)) : null,
        racingHorse?.breeder,
      ),
      stallionFarmName: firstConnectionName(
        verifiedName(verifications, "stallion_farm", horse.id, nomination?.sire_slot_id ?? null),
        stallion?.farm_id ? farmById.get(stallion.farm_id) : null,
        stallion?.farm,
      ),
      trainerName: firstConnectionName(
        racingStart?.trainer,
        formfavStart?.trainer,
        horse.trainer,
        verifiedName(verifications, "trainer", horse.id, nomination?.sire_slot_id ?? null),
      ),
      jockeyName: firstConnectionName(
        racingStart?.jockey,
        formfavStart?.jockey,
        historyStart?.rider,
        verifiedName(verifications, "jockey", horse.id, nomination?.sire_slot_id ?? null),
      ),
      earnedPayout: earnedByHorse.get(horse.id) ?? 0,
    });
  }

  return result;
}

export function connectionsFor(map: Map<string, HorseConnectionFields>, horseId: string): HorseConnectionFields {
  return map.get(horseId) ?? emptyHorseConnections();
}
