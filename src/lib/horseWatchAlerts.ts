/**
 * Background checks for private horse watch groups.
 * Reads stored FormFav entries, entries-ahead cards, career starts, and auction catalog rows.
 * Never calls an outside host. Duplicate alerts are skipped by horse_watch_group_alert_log and notify refs.
 */
import { claimingFromCondition } from "./raceMoney";
import { horseWatchGroupsOn } from "./features";
import { foldHorseName, memberIds, WatchGroupError } from "./horseWatchGroups";
import { notify, notifySettled } from "./notify";
import { schemaMissing, warnOnce } from "./schemaGap";
import { isProduction } from "./site";
import { supabase } from "./supabase";

export function watchEntrySimulationAllowed(role?: string) {
  if (!isProduction()) return true;
  return role === "admin" || role === "superadmin";
}

function refuseSimulatedProductionWrite() {
  if (!isProduction()) return;
  throw new WatchGroupError(403, "simulate_disabled", "Simulated entries cannot be stored on production.");
}

const SCAN_MS = 10 * 60_000;
const FIRST_MS = 25_000;

export type RaceKind = "claiming" | "optional_claiming" | "allowance" | "other";

export interface WatchEntry {
  raceDate: string;
  track: string;
  raceNumber: number | null;
  claimingPrice: number | null;
  postTime: string | null;
  raceKind: RaceKind;
  raceClass: string | null;
  horsePath: string;
  racePath: string | null;
  source: string;
  atOrBelowTarget: boolean;
  gotTag: boolean;
  priceDropped: boolean;
  highlights: string[];
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function raceKindOf(raceClass: unknown, conditions: unknown, claimingPrice: number | null): RaceKind {
  const text = `${raceClass ?? ""} ${conditions ?? ""}`.toLowerCase();
  if (/optional\s+claim|\bocl\b/.test(text)) return "optional_claiming";
  if ((claimingPrice && claimingPrice > 0) || /\b(?:clm|mcl|claiming|claimer)\b/.test(text)) {
    if (/optional/.test(text)) return "optional_claiming";
    return "claiming";
  }
  if (/allowance|\balw\b/.test(text)) return "allowance";
  return "other";
}

function money(value: unknown) {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function horsePath(horseKey: string) {
  return `/h/${encodeURIComponent(horseKey)}`;
}

function racePath(date: string, track: string, raceNumber: number | null) {
  if (!date || !track) return null;
  const slug = track.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return raceNumber ? `/stayblz-data?date=${date}&track=${encodeURIComponent(slug)}&race=${raceNumber}` : `/stayblz-data?date=${date}&track=${encodeURIComponent(slug)}`;
}

function highlightsFor(entry: Omit<WatchEntry, "highlights" | "atOrBelowTarget" | "gotTag" | "priceDropped">, horse: { target_claim_usd?: number | null; last_claiming_usd?: number | null; last_race_kind?: string | null }) {
  const atOrBelowTarget = entry.raceKind === "claiming" && entry.claimingPrice != null && horse.target_claim_usd != null && entry.claimingPrice <= horse.target_claim_usd;
  const gotTag = entry.raceKind === "claiming" && (horse.last_race_kind === "optional_claiming" || horse.last_race_kind === "allowance");
  const priceDropped = entry.claimingPrice != null && horse.last_claiming_usd != null && entry.claimingPrice < horse.last_claiming_usd;
  const highlights: string[] = [];
  if (atOrBelowTarget) highlights.push("In for a tag at or below the target price");
  if (gotTag) highlights.push("Moved from optional claiming or allowance into a straight claiming race");
  if (priceDropped) highlights.push("Claiming price dropped since the last start");
  return { atOrBelowTarget, gotTag, priceDropped, highlights };
}

function finishEntry(
  partial: Omit<WatchEntry, "highlights" | "atOrBelowTarget" | "gotTag" | "priceDropped" | "horsePath" | "racePath"> & { horseKey: string },
  horse: { target_claim_usd?: number | null; last_claiming_usd?: number | null; last_race_kind?: string | null; horse_key: string },
): WatchEntry {
  const base = {
    raceDate: partial.raceDate,
    track: partial.track,
    raceNumber: partial.raceNumber,
    claimingPrice: partial.claimingPrice,
    postTime: partial.postTime,
    raceKind: partial.raceKind,
    raceClass: partial.raceClass,
    horsePath: horsePath(horse.horse_key || partial.horseKey),
    racePath: racePath(partial.raceDate, partial.track, partial.raceNumber),
    source: partial.source,
  };
  return { ...base, ...highlightsFor(base, horse) };
}

async function lastStart(horseName: string) {
  const folded = foldHorseName(horseName);
  const { data: horses } = await supabase.from("formfav_horses").select("id,horse_name").ilike("horse_name", horseName).limit(5);
  const match = (horses ?? []).find((row: { horse_name?: string }) => foldHorseName(String(row.horse_name ?? "")) === folded) ?? horses?.[0];
  if (!match) return { lastClaimingUsd: null as number | null, lastRaceKind: null as string | null };
  const { data: starts } = await supabase
    .from("formfav_starts")
    .select("claiming_price,race_id")
    .eq("horse_id", match.id)
    .order("race_id", { ascending: false })
    .limit(8);
  const raceIds = (starts ?? []).map((row: { race_id: number }) => row.race_id);
  if (!raceIds.length) return { lastClaimingUsd: money(starts?.[0]?.claiming_price), lastRaceKind: null };
  const { data: races } = await supabase.from("formfav_races").select("id,race_class,claiming_price,race_date").in("id", raceIds);
  const byId = new Map((races ?? []).map((row: any) => [row.id, row]));
  const ordered = [...(starts ?? [])].sort((a: any, b: any) => String(byId.get(b.race_id)?.race_date ?? "").localeCompare(String(byId.get(a.race_id)?.race_date ?? "")));
  const latest = ordered[0];
  const race = latest ? byId.get(latest.race_id) : null;
  const price = money(latest?.claiming_price) ?? money(race?.claiming_price);
  return { lastClaimingUsd: price, lastRaceKind: race ? raceKindOf(race.race_class, race.race_class, price) : null };
}

async function findFormFavEntry(horse: { horse_name: string; horse_key: string; code?: string | null }) {
  const today = todayUtc();
  const folded = foldHorseName(horse.horse_name);
  const { data, error } = await supabase
    .from("formfav_entries")
    .select("code,race_date,slug,race_number,horse_name,horse_key,scratched")
    .gte("race_date", today)
    .ilike("horse_name", horse.horse_name)
    .limit(20);
  if (error) {
    if (schemaMissing(error)) return null;
    throw error;
  }
  const row = (data ?? []).find((entry: any) => !entry.scratched && foldHorseName(String(entry.horse_name ?? "")) === folded);
  if (!row) return null;
  const { data: race } = await supabase
    .from("formfav_races")
    .select("track,race_class,claiming_price,start_time,race_name")
    .eq("code", row.code)
    .eq("race_date", row.race_date)
    .eq("slug", row.slug)
    .eq("race_number", row.race_number)
    .maybeSingle();
  const claimingPrice = money(race?.claiming_price) ?? claimingFromCondition(race?.race_class)?.price ?? null;
  return {
    raceDate: String(row.race_date),
    track: String(race?.track || row.slug),
    raceNumber: Number(row.race_number) || null,
    claimingPrice,
    postTime: race?.start_time ? String(race.start_time) : null,
    raceKind: raceKindOf(race?.race_class, race?.race_name, claimingPrice),
    raceClass: race?.race_class ? String(race.race_class) : null,
    source: "formfav_entries",
    horseKey: horse.horse_key,
  };
}

async function findAheadEntry(horse: { horse_name: string; horse_key: string }) {
  const today = todayUtc();
  const folded = foldHorseName(horse.horse_name);
  const { data, error } = await supabase.from("entries_ahead_cards").select("race_date,track_name,track_slug,races").gte("race_date", today).limit(400);
  if (error) {
    if (schemaMissing(error)) return null;
    throw error;
  }
  for (const card of data ?? []) {
    const races = Array.isArray(card.races) ? card.races : [];
    for (const race of races) {
      const runners = Array.isArray(race?.runners) ? race.runners : [];
      const runner = runners.find((item: any) => !item?.scratched && foldHorseName(String(item?.name ?? "")) === folded);
      if (!runner) continue;
      const claimingPrice = money(runner.claimingPrice) ?? money(race.claimingPrice) ?? claimingFromCondition(race.conditions || race.raceClass)?.price ?? null;
      return {
        raceDate: String(card.race_date),
        track: String(card.track_name || card.track_slug),
        raceNumber: Number(race.number) || null,
        claimingPrice,
        postTime: race.startTime ? String(race.startTime) : null,
        raceKind: raceKindOf(race.raceClass, race.conditions, claimingPrice),
        raceClass: race.raceClass ? String(race.raceClass) : race.conditions ? String(race.conditions) : null,
        source: "entries_ahead",
        horseKey: horse.horse_key,
      };
    }
  }
  return null;
}

async function findSale(horse: { horse_name: string }) {
  const folded = foldHorseName(horse.horse_name);
  const { data, error } = await supabase
    .from("auction_catalog_search")
    .select("hip_id,registered_name,title,sale_name,sale_date,hip,source")
    .ilike("registered_name", horse.horse_name)
    .limit(10);
  if (error) {
    if (schemaMissing(error)) return null;
    return null;
  }
  const row = (data ?? []).find((item: any) => foldHorseName(String(item.registered_name || item.title || "")) === folded);
  if (!row) return null;
  return {
    saleName: row.sale_name || "Sale catalog",
    saleDate: row.sale_date,
    hip: row.hip,
    hipId: row.hip_id,
    path: row.hip_id ? `/auction/hips/${row.hip_id}` : "/auctions",
    source: row.source || "auction_catalog_search",
  };
}

function entryRef(entry: WatchEntry) {
  return `${entry.raceDate}|${entry.track}|${entry.raceNumber ?? 0}|${entry.claimingPrice ?? ""}`.slice(0, 160);
}

function alertBody(horseName: string, groupName: string, entry: WatchEntry) {
  const bits = [
    `${horseName} is entered at ${entry.track}`,
    entry.raceNumber ? `race ${entry.raceNumber}` : null,
    entry.raceDate,
    entry.claimingPrice ? `claiming $${entry.claimingPrice.toLocaleString("en-US")}` : entry.raceKind === "optional_claiming" ? "optional claiming" : null,
    entry.postTime ? `post ${entry.postTime}` : null,
    `group ${groupName}`,
  ].filter(Boolean);
  const extra = entry.highlights.length ? ` ${entry.highlights.join(". ")}.` : "";
  return `${bits.join(", ")}.${extra}`.slice(0, 300);
}

async function alreadySent(groupId: string, horseRowId: string, kind: "entry" | "sale", ref: string) {
  const { data } = await supabase
    .from("horse_watch_group_alert_log")
    .select("id")
    .eq("group_id", groupId)
    .eq("horse_row_id", horseRowId)
    .eq("kind", kind)
    .eq("ref", ref)
    .maybeSingle();
  return !!data;
}

async function markSent(groupId: string, horseRowId: string, kind: "entry" | "sale", ref: string) {
  await supabase.from("horse_watch_group_alert_log").insert({ group_id: groupId, horse_row_id: horseRowId, kind, ref });
}

export async function evaluateHorse(horse: any, group: { id: string; name: string }, simulated?: Partial<WatchEntry> | null) {
  if (simulated) refuseSimulatedProductionWrite();
  const last = simulated ? { lastClaimingUsd: horse.last_claiming_usd ?? null, lastRaceKind: horse.last_race_kind ?? null } : await lastStart(horse.horse_name);
  const found = simulated
    ? {
        raceDate: String(simulated.raceDate || todayUtc()),
        track: String(simulated.track || "Test Park"),
        raceNumber: simulated.raceNumber ?? 1,
        claimingPrice: simulated.claimingPrice ?? null,
        postTime: simulated.postTime ?? "1:00 PM",
        raceKind: (simulated.raceKind as RaceKind) || "claiming",
        raceClass: simulated.raceClass ?? "Claiming",
        source: "simulated",
        horseKey: horse.horse_key,
      }
    : (await findFormFavEntry(horse)) || (await findAheadEntry(horse));
  const sale = simulated ? null : await findSale(horse);
  const nextEntry = found ? finishEntry(found, { ...horse, ...{ target_claim_usd: horse.target_claim_usd, last_claiming_usd: last.lastClaimingUsd, last_race_kind: last.lastRaceKind } }) : null;
  await supabase
    .from("horse_watch_group_horses")
    .update({
      last_claiming_usd: last.lastClaimingUsd,
      last_race_kind: last.lastRaceKind,
      next_entry: nextEntry,
      sale_hit: sale,
      checked_at: new Date().toISOString(),
    })
    .eq("id", horse.id);

  const members = await memberIds(group.id);
  let sent = 0;
  if (nextEntry) {
    const ref = entryRef(nextEntry);
    if (!(await alreadySent(group.id, horse.id, "entry", ref))) {
      notify({
        kind: "watch_group_entry",
        to: members,
        actor: null,
        title: nextEntry.atOrBelowTarget ? `${horse.horse_name} is in for a tag` : `${horse.horse_name} is entered`,
        body: alertBody(horse.horse_name, group.name, nextEntry),
        link: `/watch-groups/${group.id}?horse=${horse.id}`,
        ref: `watch-entry:${horse.id}:${ref}`.slice(0, 160),
      });
      await notifySettled();
      await markSent(group.id, horse.id, "entry", ref);
      sent += 1;
    }
  }
  if (sale) {
    const ref = `${sale.saleName}|${sale.hip ?? ""}|${sale.saleDate ?? ""}`.slice(0, 160);
    if (!(await alreadySent(group.id, horse.id, "sale", ref))) {
      notify({
        kind: "watch_group_sale",
        to: members,
        actor: null,
        title: `${horse.horse_name} is in a sale catalog`,
        body: `${horse.horse_name} is listed in ${sale.saleName}${sale.hip ? `, hip ${sale.hip}` : ""}${sale.saleDate ? ` on ${sale.saleDate}` : ""}. Group ${group.name}.`,
        link: sale.path,
        ref: `watch-sale:${horse.id}:${ref}`.slice(0, 160),
      });
      await notifySettled();
      await markSent(group.id, horse.id, "sale", ref);
      sent += 1;
    }
  }
  return { nextEntry, sale, sent };
}

export async function scanWatchGroups() {
  if (!horseWatchGroupsOn()) return { scanned: 0, alerts: 0 };
  const probe = await supabase.from("horse_watch_groups").select("id").limit(1);
  if (probe.error) {
    if (schemaMissing(probe.error)) {
      warnOnce("watch-groups", "[watch-groups] skipped (migration 202701090001 not applied)");
      return { scanned: 0, alerts: 0 };
    }
    throw probe.error;
  }
  const { data: groups } = await supabase.from("horse_watch_groups").select("id,name").is("deleted_at", null).limit(200);
  let scanned = 0;
  let alerts = 0;
  for (const group of groups ?? []) {
    const { data: horses } = await supabase.from("horse_watch_group_horses").select("*").eq("group_id", group.id).limit(300);
    for (const horse of horses ?? []) {
      const result = await evaluateHorse(horse, group);
      scanned += 1;
      alerts += result.sent;
    }
  }
  return { scanned, alerts };
}

export async function simulateEntry(horse: any, group: { id: string; name: string }, body: Record<string, unknown>) {
  refuseSimulatedProductionWrite();
  return evaluateHorse(horse, group, {
    raceDate: typeof body.raceDate === "string" ? body.raceDate : todayUtc(),
    track: typeof body.track === "string" ? body.track : "Test Park",
    raceNumber: Number(body.raceNumber) || 1,
    claimingPrice: body.claimingPrice == null ? 20000 : Number(body.claimingPrice),
    postTime: typeof body.postTime === "string" ? body.postTime : "1:00 PM",
    raceKind: (typeof body.raceKind === "string" ? body.raceKind : "claiming") as RaceKind,
    raceClass: typeof body.raceClass === "string" ? body.raceClass : "Claiming",
  });
}

export function startHorseWatchAlerts() {
  if (!horseWatchGroupsOn()) return false;
  if (timer) return true;
  const run = () => {
    if (running) return;
    running = true;
    void scanWatchGroups()
      .catch((error) => {
        console.warn("[watch-groups] scan failed", error instanceof Error ? error.message : "");
      })
      .finally(() => {
        running = false;
      });
  };
  timer = setTimeout(() => {
    run();
    timer = setInterval(run, SCAN_MS);
    if (typeof timer.unref === "function") timer.unref();
  }, FIRST_MS);
  if (typeof timer.unref === "function") timer.unref();
  return true;
}
