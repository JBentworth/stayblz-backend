import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { forgetUserKey, rememberUser } from "./userCache";
import type { BoardEntry } from "./claimGame";

type Row = Record<string, any>;

export const SCOUT_SEXES = ["colt_horse", "filly_mare", "gelding"] as const;
export type ScoutSex = (typeof SCOUT_SEXES)[number];

export const BLACK_TYPE_RULES = ["any", "own_or_dam", "own_only"] as const;
export type BlackTypeRule = (typeof BLACK_TYPE_RULES)[number];

export type ScoutRules = {
  allowedSexes: ScoutSex[];
  blackType: BlackTypeRule;
  maxStarts: number | null;
  maxAge: number | null;
  minClaimPrice: number | null;
  maxClaimPrice: number | null;
  minPicks: number;
};

export const TARGET_PICKS = 20;

export const DEFAULT_SCOUT_RULES: ScoutRules = {
  allowedSexes: [...SCOUT_SEXES],
  blackType: "any",
  maxStarts: null,
  maxAge: null,
  minClaimPrice: null,
  maxClaimPrice: null,
  minPicks: 10,
};

export type RuleKey = "allowedSexes" | "blackType" | "maxStarts" | "maxAge" | "minClaimPrice" | "maxClaimPrice";

export type RuleBreakdown = {
  key: RuleKey;
  label: string;
  blockedCount: number;
};

export type MostRestrictiveRule = RuleBreakdown & {
  suggestion: string;
};

export type RulesSummary = {
  activeRules: ScoutRules;
  hasActiveRules: boolean;
  exactMatchCount: number;
  closestMatchCount: number;
  totalPoolCount: number;
  minPicks: number;
  needsAdjustment: boolean;
  mostRestrictiveRule: MostRestrictiveRule | null;
  ruleBreakdown: RuleBreakdown[];
};

export type ScoutMatchFacts = {
  ownConfirmed: boolean;
  damConfirmed: boolean;
  record: string | null;
  earningsToTag: number | null;
  score: number;
  signal: boolean;
};

export type ScoutMatchRow = {
  entry: BoardEntry;
  facts: ScoutMatchFacts;
  sex: ScoutSex | null;
  starts: number | null;
  claimingPrice: number | null;
  age: number | null;
  missedRules: string[];
  violatedKeys: RuleKey[];
};

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function money(value: unknown) {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function claimingAmount(entry: BoardEntry) {
  const direct = money(entry.claimingPrice);
  if (direct != null && direct > 0) return direct;
  const race = money(entry.value?.race?.claimingPrice);
  if (race != null && race > 0) return race;
  return null;
}

function horseAge(entry: BoardEntry) {
  const age = entry.age ?? entry.value?.age ?? null;
  return typeof age === "number" && age >= 1 && age <= 30 ? age : null;
}

/** Normalize stored sex labels into the three scout buckets. Never invents a sex. */
export function normalizeHorseSex(raw: unknown): ScoutSex | null {
  if (raw == null) return null;
  const value = String(raw).trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (!value) return null;
  if (value === "g" || value === "gelding" || /\bgelding\b/.test(value)) return "gelding";
  if (
    value === "f" ||
    value === "m" ||
    value === "filly" ||
    value === "mare" ||
    value === "filly mare" ||
    /\bfilly\b/.test(value) ||
    /\bmare\b/.test(value)
  ) {
    return "filly_mare";
  }
  if (
    value === "c" ||
    value === "h" ||
    value === "colt" ||
    value === "horse" ||
    value === "entire" ||
    value === "rig" ||
    value === "ridgling" ||
    value === "colt horse" ||
    /\bcolt\b/.test(value) ||
    /\bentire\b/.test(value) ||
    /\bridgling\b/.test(value) ||
    /\brig\b/.test(value) ||
    /\bhorse\b/.test(value)
  ) {
    return "colt_horse";
  }
  return null;
}

export function sexFromEntry(entry: BoardEntry): ScoutSex | null {
  if (entry.value?.isGelding === true || entry.value?.breedingFutureCategory === "gelding") return "gelding";
  return (
    normalizeHorseSex(entry.sex) ??
    normalizeHorseSex(entry.value?.sex) ??
    normalizeHorseSex(entry.value?.sexLine) ??
    normalizeHorseSex(entry.value?.breedingFutureCategory)
  );
}

/** Parse career starts from stored record text such as "11 sts: 3-5-3". Never invents a count. */
export function parseCareerStarts(record: unknown): number | null {
  const line = text(record);
  if (!line) return null;
  const match = line.match(/(\d+)\s*(?:sts?|starts?)\b/i);
  if (!match) return null;
  const starts = Number(match[1]);
  return Number.isInteger(starts) && starts >= 0 && starts <= 500 ? starts : null;
}

export function startsFromEntry(entry: BoardEntry, record?: string | null): number | null {
  return parseCareerStarts(record) ?? parseCareerStarts(entry.value?.record) ?? parseCareerStarts((entry as Row).record);
}

function moneyWords(amount: number) {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function sexLabel(sex: ScoutSex) {
  if (sex === "colt_horse") return "Colt/Horse";
  if (sex === "filly_mare") return "Filly/Mare";
  return "Gelding";
}

function blackTypeLabel(rule: BlackTypeRule) {
  if (rule === "own_only") return "Own black-type only";
  if (rule === "own_or_dam") return "Own or dam black-type";
  return "Any black-type";
}

export function cloneRules(rules: ScoutRules): ScoutRules {
  return {
    allowedSexes: [...rules.allowedSexes],
    blackType: rules.blackType,
    maxStarts: rules.maxStarts,
    maxAge: rules.maxAge,
    minClaimPrice: rules.minClaimPrice,
    maxClaimPrice: rules.maxClaimPrice,
    minPicks: rules.minPicks,
  };
}

export function hasActiveScoutRules(rules: ScoutRules) {
  if (rules.allowedSexes.length !== SCOUT_SEXES.length || SCOUT_SEXES.some((sex) => !rules.allowedSexes.includes(sex))) return true;
  if (rules.blackType !== "any") return true;
  if (rules.maxStarts != null) return true;
  if (rules.maxAge != null) return true;
  if (rules.minClaimPrice != null) return true;
  if (rules.maxClaimPrice != null) return true;
  return false;
}

function optionalBound(value: unknown): number | null | undefined {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 1) return undefined;
  return number;
}

function optionalPrice(value: unknown): number | null | undefined {
  if (value == null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0 || number > 2_000_000_000) return undefined;
  return number;
}

/** Validate and normalize a rules payload. Returns null when invalid. */
export function validateScoutRules(body: unknown): ScoutRules | null {
  const row = body && typeof body === "object" && !Array.isArray(body) ? (body as Row) : null;
  if (!row) return null;

  const allowedRaw = row.allowedSexes ?? row.allowed_sexes;
  let allowedSexes = [...DEFAULT_SCOUT_RULES.allowedSexes];
  if (allowedRaw !== undefined) {
    if (!Array.isArray(allowedRaw)) return null;
    const next = [
      ...new Set(
        allowedRaw
          .map((item) => (SCOUT_SEXES.includes(item as ScoutSex) ? (item as ScoutSex) : normalizeHorseSex(item)))
          .filter((item): item is ScoutSex => !!item),
      ),
    ];
    if (!next.length) return null;
    allowedSexes = SCOUT_SEXES.filter((sex) => next.includes(sex));
  }

  const blackRaw = row.blackType ?? row.black_type;
  let blackType: BlackTypeRule = DEFAULT_SCOUT_RULES.blackType;
  if (blackRaw !== undefined) {
    if (typeof blackRaw !== "string" || !BLACK_TYPE_RULES.includes(blackRaw as BlackTypeRule)) return null;
    blackType = blackRaw as BlackTypeRule;
  }

  const maxStarts = optionalBound(row.maxStarts ?? row.max_starts);
  if (maxStarts === undefined) return null;
  const maxAge = optionalBound(row.maxAge ?? row.max_age);
  if (maxAge === undefined) return null;
  const minClaimPrice = optionalPrice(row.minClaimPrice ?? row.min_claim_price);
  if (minClaimPrice === undefined) return null;
  const maxClaimPrice = optionalPrice(row.maxClaimPrice ?? row.max_claim_price);
  if (maxClaimPrice === undefined) return null;
  if (minClaimPrice != null && maxClaimPrice != null && minClaimPrice > maxClaimPrice) return null;

  let minPicks = DEFAULT_SCOUT_RULES.minPicks;
  const minPicksRaw = row.minPicks ?? row.min_picks;
  if (minPicksRaw != null && minPicksRaw !== "") {
    const number = typeof minPicksRaw === "number" ? minPicksRaw : Number(minPicksRaw);
    if (!Number.isFinite(number) || !Number.isInteger(number)) return null;
    minPicks = Math.min(TARGET_PICKS, Math.max(5, number));
  }

  return {
    allowedSexes,
    blackType,
    maxStarts,
    maxAge,
    minClaimPrice,
    maxClaimPrice,
    minPicks,
  };
}

export function mergeScoutRules(partial: unknown): ScoutRules {
  const validated = validateScoutRules({ ...DEFAULT_SCOUT_RULES, ...(partial && typeof partial === "object" ? partial : {}) });
  return validated ?? cloneRules(DEFAULT_SCOUT_RULES);
}

function decodeRulesBlob(raw: unknown): unknown {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value == null || value === "") return null;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  try {
    if (trimmed.startsWith("{") || trimmed.startsWith("%7B") || trimmed.startsWith("%7b")) {
      return JSON.parse(decodeURIComponent(trimmed));
    }
    const decoded = Buffer.from(trimmed.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

/** Read optional rules override from a picks query string. */
export function rulesFromQuery(query: Record<string, unknown>): ScoutRules | null | { error: string; code: string } {
  const blob = decodeRulesBlob(query.rules);
  if (blob != null) {
    const validated = validateScoutRules(blob);
    if (!validated) return { error: "Those scout rules are not valid.", code: "rules_invalid" };
    return validated;
  }

  const hasPiece =
    query.allowedSexes != null ||
    query.blackType != null ||
    query.maxStarts != null ||
    query.maxAge != null ||
    query.minClaimPrice != null ||
    query.maxClaimPrice != null ||
    query.minPicks != null;
  if (!hasPiece) return null;

  const allowedRaw = query.allowedSexes;
  const allowedSexes = allowedRaw == null
    ? undefined
    : String(Array.isArray(allowedRaw) ? allowedRaw.join(",") : allowedRaw)
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);

  const validated = validateScoutRules({
    allowedSexes,
    blackType: query.blackType,
    maxStarts: query.maxStarts,
    maxAge: query.maxAge,
    minClaimPrice: query.minClaimPrice,
    maxClaimPrice: query.maxClaimPrice,
    minPicks: query.minPicks,
  });
  if (!validated) return { error: "Those scout rules are not valid.", code: "rules_invalid" };
  return validated;
}

async function readScoutRules(userId: string): Promise<ScoutRules> {
  try {
    const { data, error } = await supabase.from("claim_game_scout_rules").select("rules_json").eq("user_id", userId).maybeSingle();
    if (error) {
      if (schemaMissing(error)) {
        warnOnce("claim-game-scout-rules", "[claim-game] scout rules table missing; using defaults.");
        return cloneRules(DEFAULT_SCOUT_RULES);
      }
      warnOnce("claim-game-scout-rules-read", "[claim-game] scout rules could not be read; using defaults.");
      return cloneRules(DEFAULT_SCOUT_RULES);
    }
    if (!data) return cloneRules(DEFAULT_SCOUT_RULES);
    return mergeScoutRules((data as Row).rules_json);
  } catch (error) {
    if (schemaMissing(error as { code?: string; message?: string })) {
      warnOnce("claim-game-scout-rules", "[claim-game] scout rules table missing; using defaults.");
    }
    return cloneRules(DEFAULT_SCOUT_RULES);
  }
}

export async function loadScoutRules(userId: string): Promise<ScoutRules> {
  return cloneRules(await rememberUser(userId, "claim-scout-rules", () => readScoutRules(userId)));
}

export async function saveScoutRules(
  userId: string,
  body: unknown,
): Promise<{ rules: ScoutRules; defaults: ScoutRules; saved: boolean } | { error: string; code: string }> {
  const rules = validateScoutRules(body);
  if (!rules) return { error: "Check the scout rule values and try again.", code: "rules_invalid" };
  try {
    const saved = await supabase
      .from("claim_game_scout_rules")
      .upsert({ user_id: userId, rules_json: rules, updated_at: new Date().toISOString() }, { onConflict: "user_id" })
      .select("rules_json")
      .maybeSingle();
    if (saved.error) {
      if (schemaMissing(saved.error)) {
        warnOnce("claim-game-scout-rules", "[claim-game] scout rules table missing; preferences not stored.");
        return { rules, defaults: cloneRules(DEFAULT_SCOUT_RULES), saved: false };
      }
      return { error: "Those scout rules couldn't be saved. Try again.", code: "rules_save_failed" };
    }
    forgetUserKey(userId, "claim-scout-rules");
    return {
      rules: mergeScoutRules((saved.data as Row | null)?.rules_json ?? rules),
      defaults: cloneRules(DEFAULT_SCOUT_RULES),
      saved: true,
    };
  } catch (error) {
    if (schemaMissing(error as { code?: string; message?: string })) {
      warnOnce("claim-game-scout-rules", "[claim-game] scout rules table missing; preferences not stored.");
      return { rules, defaults: cloneRules(DEFAULT_SCOUT_RULES), saved: false };
    }
    return { error: "Those scout rules couldn't be saved. Try again.", code: "rules_save_failed" };
  }
}

export async function loadPreferences(userId: string) {
  const rules = await loadScoutRules(userId);
  return { rules, defaults: cloneRules(DEFAULT_SCOUT_RULES) };
}

export function evaluateScoutMatch(entry: BoardEntry, facts: ScoutMatchFacts, rules: ScoutRules): ScoutMatchRow {
  const sex = sexFromEntry(entry);
  const starts = startsFromEntry(entry, facts.record);
  const claimingPrice = claimingAmount(entry);
  const age = horseAge(entry);
  const missedRules: string[] = [];
  const violatedKeys: RuleKey[] = [];

  if (rules.allowedSexes.length < SCOUT_SEXES.length) {
    if (sex == null || !rules.allowedSexes.includes(sex)) {
      violatedKeys.push("allowedSexes");
      missedRules.push(sex ? sexLabel(sex) : "Sex not on file");
    }
  }

  if (rules.blackType === "own_only" && !facts.ownConfirmed) {
    violatedKeys.push("blackType");
    missedRules.push("No own black-type");
  } else if (rules.blackType === "own_or_dam" && !facts.ownConfirmed && !facts.damConfirmed) {
    violatedKeys.push("blackType");
    missedRules.push("No own or dam black-type");
  }

  if (rules.maxStarts != null) {
    if (starts == null) {
      violatedKeys.push("maxStarts");
      missedRules.push("Starts not on file");
    } else if (starts > rules.maxStarts) {
      violatedKeys.push("maxStarts");
      missedRules.push(`${starts} starts (limit ${rules.maxStarts})`);
    }
  }

  if (rules.maxAge != null) {
    if (age == null || age > rules.maxAge) {
      violatedKeys.push("maxAge");
      missedRules.push(age == null ? "Age not on file" : `${age} years old (limit ${rules.maxAge})`);
    }
  }

  if (rules.minClaimPrice != null) {
    if (claimingPrice == null || claimingPrice < rules.minClaimPrice) {
      violatedKeys.push("minClaimPrice");
      missedRules.push(
        claimingPrice == null
          ? "Claiming tag not on file"
          : `${moneyWords(claimingPrice)} tag (minimum ${moneyWords(rules.minClaimPrice)})`,
      );
    }
  }

  if (rules.maxClaimPrice != null) {
    if (claimingPrice == null || claimingPrice > rules.maxClaimPrice) {
      violatedKeys.push("maxClaimPrice");
      missedRules.push(
        claimingPrice == null
          ? "Claiming tag not on file"
          : `${moneyWords(claimingPrice)} tag (limit ${moneyWords(rules.maxClaimPrice)})`,
      );
    }
  }

  return {
    entry,
    facts,
    sex,
    starts,
    claimingPrice,
    age,
    missedRules,
    violatedKeys,
  };
}

function ruleLabel(key: RuleKey, rules: ScoutRules) {
  if (key === "allowedSexes") {
    const missing = SCOUT_SEXES.filter((sex) => !rules.allowedSexes.includes(sex)).map(sexLabel);
    if (missing.length === 1 && missing[0] === "Gelding") return "Exclude geldings";
    return missing.length === 1 ? `Exclude ${missing[0].toLowerCase()}s` : `Sex filter (${rules.allowedSexes.map(sexLabel).join(", ")})`;
  }
  if (key === "blackType") return blackTypeLabel(rules.blackType);
  if (key === "maxStarts") return `Max ${rules.maxStarts} starts`;
  if (key === "maxAge") return `Max age ${rules.maxAge}`;
  if (key === "minClaimPrice") return `Min tag ${moneyWords(rules.minClaimPrice ?? 0)}`;
  return `Max tag ${moneyWords(rules.maxClaimPrice ?? 0)}`;
}

function suggestionFor(key: RuleKey, rules: ScoutRules, blockedCount: number) {
  if (key === "blackType" && rules.blackType === "own_only") {
    return `Relaxing 'Own black-type only' to 'Own or dam black-type' adds ${blockedCount} more picks this week.`;
  }
  if (key === "blackType" && rules.blackType === "own_or_dam") {
    return `Relaxing 'Own or dam black-type' to 'Any' adds ${blockedCount} more picks this week.`;
  }
  if (key === "allowedSexes" && !rules.allowedSexes.includes("gelding")) {
    return `Including geldings adds ${blockedCount} more picks this week.`;
  }
  if (key === "allowedSexes") {
    return `Widening the sex filter adds ${blockedCount} more picks this week.`;
  }
  if (key === "maxStarts" && rules.maxStarts != null) {
    const next = rules.maxStarts < 15 ? 15 : rules.maxStarts + 5;
    return `Raising the starts limit from ${rules.maxStarts} to ${next} adds ${blockedCount} more picks this week.`;
  }
  if (key === "maxAge" && rules.maxAge != null) {
    return `Raising the max age from ${rules.maxAge} adds ${blockedCount} more picks this week.`;
  }
  if (key === "minClaimPrice" && rules.minClaimPrice != null) {
    return `Lowering the minimum claiming tag adds ${blockedCount} more picks this week.`;
  }
  if (key === "maxClaimPrice" && rules.maxClaimPrice != null) {
    return `Raising the maximum claiming tag adds ${blockedCount} more picks this week.`;
  }
  return `Relaxing this rule adds ${blockedCount} more picks this week.`;
}

export function activeRuleKeys(rules: ScoutRules): RuleKey[] {
  const keys: RuleKey[] = [];
  if (rules.allowedSexes.length !== SCOUT_SEXES.length || SCOUT_SEXES.some((sex) => !rules.allowedSexes.includes(sex))) keys.push("allowedSexes");
  if (rules.blackType !== "any") keys.push("blackType");
  if (rules.maxStarts != null) keys.push("maxStarts");
  if (rules.maxAge != null) keys.push("maxAge");
  if (rules.minClaimPrice != null) keys.push("minClaimPrice");
  if (rules.maxClaimPrice != null) keys.push("maxClaimPrice");
  return keys;
}

export function buildRulesSummary(rules: ScoutRules, pool: ScoutMatchRow[], exactCount: number, closestCount: number): RulesSummary {
  const active = hasActiveScoutRules(rules);
  const keys = activeRuleKeys(rules);
  const ruleBreakdown: RuleBreakdown[] = keys.map((key) => ({
    key,
    label: ruleLabel(key, rules),
    blockedCount: pool.filter((row) => row.violatedKeys.includes(key)).length,
  }));
  ruleBreakdown.sort((a, b) => b.blockedCount - a.blockedCount || a.key.localeCompare(b.key));
  const top = ruleBreakdown.find((row) => row.blockedCount > 0) ?? null;
  return {
    activeRules: cloneRules(rules),
    hasActiveRules: active,
    exactMatchCount: exactCount,
    closestMatchCount: closestCount,
    totalPoolCount: pool.length,
    minPicks: rules.minPicks,
    needsAdjustment: active && exactCount < rules.minPicks,
    mostRestrictiveRule: top
      ? {
          ...top,
          suggestion: suggestionFor(top.key, rules, top.blockedCount),
        }
      : null,
    ruleBreakdown,
  };
}

function raceKey(entry: BoardEntry) {
  return `${entry.trackName ?? ""}|${entry.raceDate}|${entry.raceNumber ?? ""}`;
}

function sortExact(a: ScoutMatchRow, b: ScoutMatchRow) {
  return (
    Number(b.facts.signal) - Number(a.facts.signal) ||
    b.facts.score - a.facts.score ||
    (b.facts.earningsToTag ?? -1) - (a.facts.earningsToTag ?? -1) ||
    a.entry.raceDate.localeCompare(b.entry.raceDate) ||
    a.entry.horseName.localeCompare(b.entry.horseName)
  );
}

function sortClosest(a: ScoutMatchRow, b: ScoutMatchRow) {
  return a.missedRules.length - b.missedRules.length || a.violatedKeys.length - b.violatedKeys.length || sortExact(a, b);
}

function takeWithRaceCap(
  rows: ScoutMatchRow[],
  limit: number,
  usedKeys: Set<string>,
  perRace: Map<string, number>,
  relaxCap: boolean,
) {
  const chosen: ScoutMatchRow[] = [];
  for (const row of rows) {
    if (chosen.length >= limit) break;
    const key = raceKey(row.entry);
    const start = `${row.entry.horseKey}|${row.entry.raceNumber ?? ""}`;
    if (usedKeys.has(start)) continue;
    const used = perRace.get(key) ?? 0;
    if (!relaxCap && used >= 2) continue;
    perRace.set(key, used + 1);
    usedKeys.add(start);
    chosen.push(row);
  }
  return chosen;
}

export type RuleFilteredPicks = {
  exact: ScoutMatchRow[];
  closest: ScoutMatchRow[];
  nearMisses: ScoutMatchRow[];
  pool: ScoutMatchRow[];
  exactMatchCount: number;
  rulesSummary: RulesSummary;
};

/**
 * Rank the scored pool. With no scout rules, return up to `limit` picks.
 * When any scout rule is active, `exact` contains only horses that match every
 * rule, and rule-breaking closest matches go in `nearMisses` instead of the
 * main list. Never fabricates starts, sex, or black type.
 */
export function filterPoolByRules(pool: ScoutMatchRow[], rules: ScoutRules, limit = TARGET_PICKS): RuleFilteredPicks {
  const exact = pool.filter((row) => row.missedRules.length === 0).sort(sortExact);
  const closest = pool.filter((row) => row.missedRules.length > 0).sort(sortClosest);
  const used = new Set<string>();
  const perRace = new Map<string, number>();
  const relaxCap = pool.length < TARGET_PICKS;
  const chosenExact = takeWithRaceCap(exact, limit, used, perRace, relaxCap);
  if (!hasActiveScoutRules(rules)) {
    return {
      exact: chosenExact,
      closest: [],
      nearMisses: [],
      pool,
      exactMatchCount: chosenExact.length,
      rulesSummary: buildRulesSummary(rules, pool, chosenExact.length, 0),
    };
  }
  const nearUsed = new Set<string>();
  const nearPerRace = new Map<string, number>();
  const chosenClosest = takeWithRaceCap(closest, limit, nearUsed, nearPerRace, relaxCap);
  return {
    exact: chosenExact,
    closest: chosenClosest,
    nearMisses: chosenClosest,
    pool,
    exactMatchCount: chosenExact.length,
    rulesSummary: buildRulesSummary(rules, pool, chosenExact.length, chosenClosest.length),
  };
}
