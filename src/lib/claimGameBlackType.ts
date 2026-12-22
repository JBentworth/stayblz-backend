/**
 * Stored Claim Game black type, one row per horse.
 * Filters read the booleans. Null is unknown. The text is the source line.
 * A missing table leaves the board on the source records already loaded.
 */
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { blackTypeKind, foldHorse, horseNameKey } from "./entriesEnrich";

type Row = Record<string, unknown>;

export type HorseBlackType = {
  horseKey: string;
  horseName: string;
  ownStakesWinner: boolean | null;
  ownStakesPlaced: boolean | null;
  damStakesWinner: boolean | null;
  damStakesPlaced: boolean | null;
  ownBlackTypeText: string | null;
  damBlackTypeText: string | null;
  source: string | null;
};

const TABLE = "claim_game_horse_black_type";

function horseKey(name: string) {
  return (horseNameKey(name) || foldHorse(name)).slice(0, 180);
}

function horseKeys(name: string) {
  return [...new Set([horseKey(name), foldHorse(name).slice(0, 180)].filter((key) => key.length >= 2))];
}

function flag(value: unknown): boolean | null {
  return value === true ? true : value === false ? false : null;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 400) : null;
}

function fromRow(row: Row): HorseBlackType {
  return {
    horseKey: String(row.horse_key ?? ""),
    horseName: String(row.horse_name ?? ""),
    ownStakesWinner: flag(row.own_stakes_winner),
    ownStakesPlaced: flag(row.own_stakes_placed),
    damStakesWinner: flag(row.dam_stakes_winner),
    damStakesPlaced: flag(row.dam_stakes_placed),
    ownBlackTypeText: text(row.own_black_type_text),
    damBlackTypeText: text(row.dam_black_type_text),
    source: text(row.source),
  };
}

function mergeFlag(current: boolean | null, next: boolean | null) {
  if (current === true || next === true) return true;
  if (current === false || next === false) return false;
  return null;
}

export function blackTypeFromSources(input: {
  horseName: string;
  ownText?: unknown;
  damText?: unknown;
  ownKnown?: boolean;
  damKnown?: boolean;
  source: string;
}): HorseBlackType {
  const own = blackTypeKind(input.ownText);
  const dam = blackTypeKind(input.damText);
  return {
    horseKey: horseKey(input.horseName),
    horseName: input.horseName.trim(),
    ownStakesWinner: own ? own.winner : input.ownKnown ? false : null,
    ownStakesPlaced: own ? own.placed : input.ownKnown ? false : null,
    damStakesWinner: dam ? dam.winner : input.damKnown ? false : null,
    damStakesPlaced: dam ? dam.placed : input.damKnown ? false : null,
    ownBlackTypeText: own?.text ?? null,
    damBlackTypeText: dam?.text ?? null,
    source: input.source,
  };
}

export function mergeBlackType(left: HorseBlackType, right: HorseBlackType): HorseBlackType {
  return {
    horseKey: left.horseKey,
    horseName: left.horseName || right.horseName,
    ownStakesWinner: mergeFlag(left.ownStakesWinner, right.ownStakesWinner),
    ownStakesPlaced: mergeFlag(left.ownStakesPlaced, right.ownStakesPlaced),
    damStakesWinner: mergeFlag(left.damStakesWinner, right.damStakesWinner),
    damStakesPlaced: mergeFlag(left.damStakesPlaced, right.damStakesPlaced),
    ownBlackTypeText: left.ownBlackTypeText ?? right.ownBlackTypeText,
    damBlackTypeText: left.damBlackTypeText ?? right.damBlackTypeText,
    source: left.source ?? right.source,
  };
}

async function readBlackTypePages(apply: (query: any) => any) {
  const rows: Row[] = [];
  for (let from = 0; from < 20_000; from += 1000) {
    const result = await apply(supabase.from(TABLE).select("*")).range(from, from + 999);
    if (result.error) return { rows, error: result.error };
    const page = (result.data ?? []) as unknown as Row[];
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return { rows, error: null };
}

export async function readHorseBlackType(names: string[]): Promise<Map<string, HorseBlackType> | "missing"> {
  const keys = [...new Set(names.flatMap(horseKeys))];
  const found = new Map<string, HorseBlackType>();
  if (!keys.length) return found;
  try {
    if (keys.length > 150) {
      const wanted = new Set(keys);
      const page = await readBlackTypePages((query) => query.order("horse_key"));
      if (page.error) {
        if (schemaMissing(page.error)) return "missing";
        warnOnce("claim-game-black-type-read", "[claim-game] stored black type could not be read.");
        return found;
      }
      for (const row of page.rows) {
        const item = fromRow(row);
        const compact = horseNameKey(item.horseName);
        if (item.horseKey && (wanted.has(item.horseKey) || (compact && wanted.has(compact)))) {
          found.set(item.horseKey, item);
          if (compact) found.set(compact, item);
        }
      }
      return found;
    }
    const chunks: string[][] = [];
    for (let index = 0; index < keys.length; index += 100) chunks.push(keys.slice(index, index + 100));
    for (let index = 0; index < chunks.length; index += 3) {
      const group = chunks.slice(index, index + 3);
      const pages = await Promise.all(group.map((chunk) => supabase.from(TABLE).select("*").in("horse_key", chunk).limit(100)));
      for (const result of pages) {
        if (result.error) {
          if (schemaMissing(result.error)) return "missing";
          warnOnce("claim-game-black-type-read", "[claim-game] stored black type could not be read.");
          return found;
        }
        for (const row of result.data ?? []) {
          const item = fromRow(row as Row);
          if (item.horseKey) found.set(item.horseKey, item);
          const compact = horseNameKey(item.horseName);
          if (compact) found.set(compact, item);
        }
      }
    }
    return found;
  } catch {
    return "missing";
  }
}

export async function writeHorseBlackType(rows: HorseBlackType[]) {
  const payload = rows
    .filter((row) => row.horseKey.length >= 2 && row.horseName)
    .map((row) => ({
      horse_key: row.horseKey,
      horse_name: row.horseName.slice(0, 200),
      own_stakes_winner: row.ownStakesWinner,
      own_stakes_placed: row.ownStakesPlaced,
      dam_stakes_winner: row.damStakesWinner,
      dam_stakes_placed: row.damStakesPlaced,
      own_black_type_text: row.ownBlackTypeText,
      dam_black_type_text: row.damBlackTypeText,
      source: row.source,
      updated_at: new Date().toISOString(),
    }));
  if (!payload.length) return;
  try {
    for (let index = 0; index < payload.length; index += 100) {
      const result = await supabase.from(TABLE).upsert(payload.slice(index, index + 100), { onConflict: "horse_key" });
      if (result.error && !schemaMissing(result.error)) {
        warnOnce("claim-game-black-type-write", "[claim-game] stored black type could not be saved.");
      }
    }
  } catch {
    // A missing table is the pre-migration state. The board still answers.
  }
}

function mergeKnown(current: boolean | null | undefined, stored: boolean | null) {
  if (current === true || stored === true) return true;
  if (stored === false || current === false) return false;
  return null;
}

export function applyStoredBlackType(
  entry: {
    horseName: string;
    ownBlackType?: boolean;
    ownBlackTypeText?: string | null;
    damBlackType?: boolean;
    damBlackTypeText?: string | null;
    ownStakesWinner?: boolean | null;
    ownStakesPlaced?: boolean | null;
    damStakesWinner?: boolean | null;
    damStakesPlaced?: boolean | null;
  },
  row: HorseBlackType,
) {
  const ownText = row.ownBlackTypeText ?? entry.ownBlackTypeText ?? null;
  const damText = row.damBlackTypeText ?? entry.damBlackTypeText ?? null;
  const own = blackTypeKind(ownText);
  const dam = blackTypeKind(damText);
  const ownRejected = !!ownText && !own;
  const damRejected = !!damText && !dam;
  entry.ownStakesWinner = ownRejected ? (entry.ownStakesWinner === true ? true : null) : mergeKnown(entry.ownStakesWinner, row.ownStakesWinner);
  entry.ownStakesPlaced = ownRejected ? (entry.ownStakesPlaced === true ? true : null) : mergeKnown(entry.ownStakesPlaced, row.ownStakesPlaced);
  entry.damStakesWinner = damRejected ? (entry.damStakesWinner === true ? true : null) : mergeKnown(entry.damStakesWinner, row.damStakesWinner);
  entry.damStakesPlaced = damRejected ? (entry.damStakesPlaced === true ? true : null) : mergeKnown(entry.damStakesPlaced, row.damStakesPlaced);
  if (own?.winner) entry.ownStakesWinner = true;
  if (own?.placed) entry.ownStakesPlaced = true;
  if (dam?.winner) entry.damStakesWinner = true;
  if (dam?.placed) entry.damStakesPlaced = true;
  entry.ownBlackType = entry.ownStakesWinner === true || entry.ownStakesPlaced === true || !!own || entry.ownBlackType === true;
  entry.damBlackType = entry.damStakesWinner === true || entry.damStakesPlaced === true || !!dam || entry.damBlackType === true;
  entry.ownBlackTypeText = own?.text ?? (ownRejected ? blackTypeKind(entry.ownBlackTypeText)?.text ?? null : ownText);
  entry.damBlackTypeText = dam?.text ?? (damRejected ? blackTypeKind(entry.damBlackTypeText)?.text ?? null : damText);
}
