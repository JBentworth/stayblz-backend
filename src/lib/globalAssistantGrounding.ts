/**
 * Live Stayblz lookups for the global assistant.
 * Reads published stallions, named horses, upcoming entries, weekend stakes,
 * Claim Game rows, and the selected barn only. Supreme Q Racing and LG Racing
 * stay separate.
 */
import { supabase } from "./supabase";
import { APP_ZONE, utahToday } from "./appTime";
import { lookupHorseRace } from "./globalAssistantRacing";
import { hasIndexedDays, overview } from "./formFavIndex";
import type { AssistantAccountContext } from "./globalAssistantContext";

type Row = Record<string, unknown>;

export type LiveStayblzFacts = {
  horses: Record<string, unknown>[];
  stallions: Record<string, unknown>[];
  races: Record<string, unknown>[];
  weekendStakes: Record<string, unknown>[];
  claimGame: Record<string, unknown>[];
  barn: Record<string, unknown> | null;
};

const LOOKUP_MS = 900;
const NAME_CAP = 4;

function text(value: unknown, max = 120) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function fold(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function likeNeedle(name: string) {
  return `%${name.replace(/[%_]/g, "").trim()}%`;
}

async function bound<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), LOOKUP_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function quiet<T>(read: () => PromiseLike<{ data: T | null; error: { code?: string; message?: string } | null }>) {
  try {
    const result = await read();
    if (result.error) return null;
    return result.data;
  } catch {
    return null;
  }
}

export function assistantNowFacts(now = new Date()) {
  const today = utahToday(now);
  const weekday = new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, weekday: "long" }).format(now);
  const label = new Intl.DateTimeFormat("en-US", { timeZone: APP_ZONE, weekday: "long", month: "long", day: "numeric", year: "numeric" }).format(now);
  const month = Number(today.slice(5, 7));
  return {
    today,
    weekday,
    label,
    zone: APP_ZONE,
    seasonYear: Number(today.slice(0, 4)),
    breedingSeason: month >= 2 && month <= 7 ? "northern breeding season" : "outside the main northern breeding season",
  };
}

export function parseStallionAsk(message: string) {
  const fee = message.match(/\b(?:under|below|less than|up to|max(?:imum)?)\s*\$?\s*([\d,]+)\b/i) ?? message.match(/\$\s*([\d,]+)/);
  const feeMax = fee ? Number(String(fee[1]).replace(/,/g, "")) : null;
  const breed = /\bthoroughbreds?\b/i.test(message)
    ? "thoroughbred"
    : /\bquarter horses?\b|\bqh\b/i.test(message)
      ? "quarter_horse"
      : "";
  const sprint = /\bsprint/i.test(message);
  const route = /\broute|distance|stayer/i.test(message);
  const directory = /\b(stallion directory|recommend|stud fee|stallions?)\b/i.test(message);
  return {
    directory,
    feeMax: feeMax && feeMax > 0 ? feeMax : null,
    breed,
    sprint,
    route,
  };
}

export function extractLookupNames(message: string, context: AssistantAccountContext) {
  const names: string[] = [];
  const add = (value: string) => {
    const name = text(value, 80);
    if (!name || names.some((row) => fold(row) === fold(name))) return;
    names.push(name);
  };
  const hay = message.toLowerCase();
  for (const horse of context.horses) if (hay.includes(horse.name.toLowerCase())) add(horse.name);
  for (const stallion of context.stallions) if (hay.includes(stallion.name.toLowerCase())) add(stallion.name);
  for (const match of message.matchAll(/"([^"]{2,80})"|'([^']{2,80})'/g)) add(match[1] || match[2] || "");
  const labeled = message.match(/\b(?:stallion|sire|horse|mare|filly|colt|gelding)\s+([A-Z][\w'’.-]*(?:\s+[A-Z][\w'’.-]*){0,3})/);
  if (labeled?.[1]) add(labeled[1]);
  for (const match of message.matchAll(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,3})\b/g)) add(match[1] ?? "");
  return names.slice(0, NAME_CAP);
}

function stallionFact(row: Row) {
  const stallionName = text(row.name, 80);
  if (!stallionName) return null;
  return {
    name: stallionName,
    breed: text(row.breed, 40) || null,
    farm: text(row.farm, 80) || null,
    location: text(row.location, 80) || null,
    region: text(row.region, 12) || null,
    studFee: row.fee_cents == null ? null : Number(row.fee_cents) / 100,
    registry: text(row.registry, 40) || null,
    registration: text(row.registration, 40) || null,
    highlights: Array.isArray(row.highlights) ? row.highlights.map((item) => text(item, 80)).filter(Boolean).slice(0, 4) : [],
    path: `/stallions/${text(row.id, 80)}`,
    source: "Stayblz Stallion Directory",
  };
}

function sprintScore(row: Record<string, unknown>) {
  const hay = `${row.highlights ?? ""} ${row.farm ?? ""} ${row.name ?? ""}`.toLowerCase();
  return /\bsprint|speed|6f|5f|6\.5f/.test(hay) ? 1 : 0;
}

async function loadPublishedStallions(names: string[]) {
  const found: Record<string, unknown>[] = [];
  for (const name of names) {
    const rows = await quiet<Row[]>(() =>
      supabase
        .from("stallions")
        .select("id,name,breed,farm,location,region,fee_cents,status,registration,registry,highlights")
        .eq("status", "published")
        .ilike("name", likeNeedle(name))
        .limit(4),
    );
    for (const row of rows ?? []) {
      const fact = stallionFact(row);
      if (fact) found.push(fact);
    }
  }
  return found.slice(0, 6);
}

async function loadDirectoryMatches(message: string) {
  const ask = parseStallionAsk(message);
  if (!ask.directory) return [] as Record<string, unknown>[];
  let query = supabase
    .from("stallions")
    .select("id,name,breed,farm,location,region,fee_cents,status,registration,registry,highlights")
    .eq("status", "published")
    .order("fee_cents", { ascending: true, nullsFirst: false })
    .limit(24);
  if (ask.breed) query = query.eq("breed", ask.breed);
  if (ask.feeMax) query = query.lte("fee_cents", ask.feeMax * 100);
  const rows = ((await quiet<Row[]>(() => query)) ?? [])
    .filter((row) => !ask.feeMax || (row.fee_cents != null && Number(row.fee_cents) <= ask.feeMax * 100))
    .map(stallionFact)
    .filter((row): row is NonNullable<typeof row> => !!row);
  const ranked = ask.sprint ? [...rows].sort((a, b) => sprintScore(b) - sprintScore(a) || Number(a.studFee ?? 1e12) - Number(b.studFee ?? 1e12)) : rows;
  return ranked.slice(0, 6);
}

function weekendDates(today: string) {
  const start = new Date(`${today}T12:00:00Z`);
  const day = start.getUTCDay();
  const saturday = new Date(start);
  if (day === 0) saturday.setUTCDate(start.getUTCDate() - 1);
  else if (day !== 6) saturday.setUTCDate(start.getUTCDate() + (6 - day));
  const sunday = new Date(saturday);
  sunday.setUTCDate(saturday.getUTCDate() + 1);
  const iso = (value: Date) => value.toISOString().slice(0, 10);
  return { saturday: iso(saturday), sunday: iso(sunday) };
}

function loadWeekendStakes(message: string) {
  if (!/\b(stakes|weekend|graded)\b/i.test(message) || !hasIndexedDays()) return [] as Record<string, unknown>[];
  try {
    const today = utahToday();
    const weekend = weekendDates(today);
    const board = overview({ codes: ["gallops"], countries: ["us"] });
    const rows = (board.stakes?.upcoming ?? [])
      .filter((race) => race.date === weekend.saturday || race.date === weekend.sunday || race.date === today)
      .slice(0, 8)
      .map((race) => ({
        date: race.date,
        track: race.track,
        raceName: race.raceName,
        raceNumber: race.raceNumber,
        purse: race.purseFormatted,
        source: "Stayblz Data",
      }));
    return rows;
  } catch {
    return [];
  }
}

async function loadClaimGame(names: string[], message: string) {
  if (!/\bclaim/i.test(message)) return [] as Record<string, unknown>[];
  const found: Record<string, unknown>[] = [];
  const keys = names.map(fold).filter(Boolean);
  if (!keys.length) return found;
  for (const key of keys) {
    const rows = await quiet<Row[]>(() =>
      supabase
        .from("claim_game_value_entries")
        .select("horse_name,sex,sire,dam,trainer,record_text,earnings_usd,race_date,track_name,name_key")
        .eq("name_key", key)
        .order("race_date", { ascending: false })
        .limit(3),
    );
    for (const row of rows ?? []) {
      found.push({
        horse: text(row.horse_name, 80),
        sire: text(row.sire, 80) || null,
        dam: text(row.dam, 80) || null,
        trainer: text(row.trainer, 80) || null,
        record: text(row.record_text, 80) || null,
        earningsUsd: row.earnings_usd == null ? null : Number(row.earnings_usd),
        raceDate: text(row.race_date, 20) || null,
        track: text(row.track_name, 80) || null,
        source: "Stayblz Claim Game",
      });
    }
  }
  return found.slice(0, 6);
}

async function loadBarnSnapshot(userId: string, stableId: string | null, context: AssistantAccountContext) {
  const managed = context.stables.filter((row) => row.role === "owner" || row.role === "manager");
  if (!managed.length) return null;
  if (!stableId) {
    if (managed.length > 1) {
      return {
        selected: null,
        barns: managed.map((row) => ({ name: row.name, role: row.role })),
        note: "More than one barn is on this account. Choose a barn before reading clients, invoices, or barn horses so Supreme Q Racing and LG Racing stay separate.",
      };
    }
    stableId = managed[0]?.id ?? null;
  }
  const barn = managed.find((row) => row.id === stableId) ?? context.stables.find((row) => row.id === stableId);
  if (!barn) return { selected: null, note: "That barn is not on this account." };
  const membership = await quiet<Row>(() =>
    supabase.from("stable_memberships").select("role").eq("stable_id", barn.id).eq("user_id", userId).maybeSingle(),
  );
  if (!membership) return { selected: barn.name, note: "Barn Office reads need a membership on the selected barn." };
  const [clients, invoices, horses] = await Promise.all([
    quiet<Row[]>(() => supabase.from("billing_clients").select("id,name").eq("stable_id", barn.id).eq("archived", false).limit(20)),
    quiet<Row[]>(() => supabase.from("billing_invoices").select("id,number,status,due_on").eq("stable_id", barn.id).eq("issuer", "stable").eq("status", "open").limit(12)),
    quiet<Row[]>(() => supabase.from("member_horses").select("id,inventory").eq("stable_id", barn.id).limit(20)),
  ]);
  return {
    selected: barn.name,
    role: barn.role,
    clients: (clients ?? []).map((row) => text(row.name, 80)).filter(Boolean),
    openInvoices: (invoices ?? []).map((row) => ({ number: text(row.number, 40) || null, dueOn: text(row.due_on, 20) || null })),
    horses: (horses ?? [])
      .map((row) => {
        const inventory = row.inventory && typeof row.inventory === "object" ? (row.inventory as Row) : {};
        return text(inventory.horseName ?? inventory.name, 80);
      })
      .filter(Boolean),
  };
}

function wantsBarn(message: string, route: string) {
  return /\/workspace\/billing|\/inventory/.test(route) || /\b(barn|invoice|client|bill|stable|inventory)\b/i.test(message);
}

function wantsRaceLookup(message: string) {
  return /\b(runs?|running|race|entered|post time|stakes)\b/i.test(message);
}

export async function loadLiveStayblzFacts(input: {
  userId: string;
  message: string;
  context: AssistantAccountContext;
  stableId: string | null;
  route?: string;
}): Promise<LiveStayblzFacts> {
  const names = extractLookupNames(input.message, input.context);
  const horseFacts = input.context.horses
    .filter((horse) => names.some((name) => fold(name) === fold(horse.name)) || input.message.toLowerCase().includes(horse.name.toLowerCase()))
    .slice(0, 6)
    .map((horse) => ({
      name: horse.name,
      breed: horse.breed,
      sire: horse.sire,
      registry: horse.registry,
      registrationNumber: horse.registrationNumber,
      path: horse.path,
      source: "My horses",
    }));
  const [namedStallions, directory, races, claimGame, barn] = await Promise.all([
    names.length ? bound(loadPublishedStallions(names), [] as Record<string, unknown>[]) : Promise.resolve([] as Record<string, unknown>[]),
    bound(loadDirectoryMatches(input.message), [] as Record<string, unknown>[]),
    wantsRaceLookup(input.message)
      ? bound(
          Promise.all(
            names.slice(0, 3).map(async (name) => {
              const found = await lookupHorseRace(name);
              return {
                asked: name,
                horse: found.horseName || name,
                found: found.found,
                upcoming: found.upcoming,
                path: found.profilePath,
                source: "Stayblz Race Watch",
              };
            }),
          ),
          [] as Record<string, unknown>[],
        )
      : Promise.resolve([] as Record<string, unknown>[]),
    bound(loadClaimGame(names, input.message), [] as Record<string, unknown>[]),
    wantsBarn(input.message, input.route ?? input.context.page.route)
      ? bound(loadBarnSnapshot(input.userId, input.stableId, input.context), null)
      : Promise.resolve(null),
  ]);
  const stallions = [...directory];
  for (const row of namedStallions) {
    if (!stallions.some((item) => fold(String(item.name ?? "")) === fold(String(row.name ?? "")))) stallions.push(row);
  }
  return {
    horses: horseFacts,
    stallions: stallions.slice(0, 8),
    races,
    weekendStakes: loadWeekendStakes(input.message),
    claimGame,
    barn,
  };
}

export function groundedDirectoryReply(facts: LiveStayblzFacts) {
  if (!facts.stallions.length) return null;
  const lines = facts.stallions.slice(0, 5).map((row) => {
    const fee = row.studFee == null ? "fee not listed" : `$${Number(row.studFee).toLocaleString("en-US")}`;
    const farm = row.farm ? `, ${row.farm}` : "";
    const place = row.location ? ` (${row.location})` : "";
    return `- ${row.name}: ${fee}${farm}${place}`;
  });
  return `Here are Stallion Directory matches from Stayblz:\n\n${lines.join("\n")}`;
}

export function groundedWeekendStakesReply(facts: LiveStayblzFacts, todayLabel: string) {
  if (!facts.weekendStakes.length) return null;
  const lines = facts.weekendStakes.map((row) => {
    const race = row.raceName || (row.raceNumber != null ? `Race ${row.raceNumber}` : "Stakes");
    return `- ${row.date}: ${race} at ${row.track || "a listed track"}${row.purse ? `, ${row.purse}` : ""}`;
  });
  return `These stakes are on the Stayblz card for this weekend, as of ${todayLabel}:\n\n${lines.join("\n")}`;
}
