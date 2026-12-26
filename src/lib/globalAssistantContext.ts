/**
 * Bounded signed-in snapshot for the global Stayblz assistant.
 * Reads only this member's account, horses, stallions, Race Watch, and barn
 * invoices. Queries run together, stop quickly, and skip missing columns.
 */
import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { rememberUser } from "./userCache";
import { coOwnedIds } from "./communityHorses";
import { hasIndexedDays, raceStatus } from "./formFavIndex";
import { pageForRoute } from "./globalAssistantNav";
import type { User } from "../types";

type Row = Record<string, unknown>;

export type AssistantHorseFact = {
  id: string;
  name: string;
  breed: string | null;
  sire: string | null;
  registry: string | null;
  registrationNumber: string | null;
  formfavKey: string | null;
  formfavName: string | null;
  formfavCode: string | null;
  path: string;
  editPath: string;
};

export type AssistantStallionFact = {
  id: string;
  name: string;
  breed: string | null;
  registry: string | null;
  registration: string | null;
  farm: string | null;
  path: string;
  managePath: string;
};

export type AssistantRaceWatchItem = {
  name: string;
  linked: boolean;
  nextTrack: string | null;
  nextDate: string | null;
  nextRace: number | null;
};

export type AssistantPageFacts = {
  route: string;
  title: string;
  heading: string | null;
  horseId: string | null;
  stallionId: string | null;
  horseName: string | null;
};

export type AssistantAccountContext = {
  userId: string;
  firstName: string;
  lastName: string;
  displayName: string;
  racingRole: string | null;
  organisation: string | null;
  city: string | null;
  stables: { id: string; name: string; role: string }[];
  horses: AssistantHorseFact[];
  stallions: AssistantStallionFact[];
  raceWatch: AssistantRaceWatchItem[];
  unpaidInvoiceCount: number | null;
  selectedStableId: string | null;
  selectedStableName: string | null;
  page: AssistantPageFacts;
  partial: boolean;
};

const HORSE_CAP = 25;
const STALLION_CAP = 25;
const WATCH_CAP = 25;
const QUERY_MS = 900;
const TOTAL_MS = 1800;
const HORSE_COLS = "id,name,breed,sire,registry,registration_number,formfav_key,formfav_name,formfav_code";
const HORSE_COLS_BASIC = "id,name,breed,sire,formfav_key,formfav_name,formfav_code";
const STALLION_COLS = "id,name,breed,registry,registration,farm,status";

function text(value: unknown, max = 120) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, max);
}

function uuidIn(route: string, pattern: RegExp) {
  const match = route.match(pattern);
  return match?.[1] ?? null;
}

export function pageFactsFrom(route: string, pageContext: unknown): AssistantPageFacts {
  const page = pageForRoute(route);
  const ctx = pageContext && typeof pageContext === "object" ? (pageContext as Record<string, unknown>) : {};
  const heading = text(ctx.heading ?? ctx.title ?? ctx.pageTitle ?? (typeof pageContext === "string" ? pageContext : ""), 160) || null;
  const horseId =
    text(ctx.horseId ?? ctx.horse_id, 80) ||
    uuidIn(route, /^\/community\/horses\/([0-9a-f-]{36})/i) ||
    uuidIn(route, /^\/horses\/([0-9a-f-]{36})/i) ||
    uuidIn(route, /^\/account\/horses\/([0-9a-f-]{36})/i) ||
    null;
  const stallionId =
    text(ctx.stallionId ?? ctx.stallion_id, 80) ||
    uuidIn(route, /^\/stallions\/(?:manage\/)?([0-9a-f-]{36})/i) ||
    null;
  return {
    route,
    title: heading || page.title,
    heading,
    horseId,
    stallionId,
    horseName: text(ctx.horseName ?? ctx.horse_name, 80) || null,
  };
}

function emptyContext(user: User, route: string, pageContext: unknown): AssistantAccountContext {
  const first = text(user.profile?.firstName, 60);
  const last = text(user.profile?.lastName, 60);
  return {
    userId: user.id,
    firstName: first,
    lastName: last,
    displayName: text(user.displayName, 120) || [first, last].filter(Boolean).join(" ") || "there",
    racingRole: text(user.profile?.racingRole, 40) || null,
    organisation: text(user.profile?.organisation, 100) || null,
    city: text(user.profile?.city, 80) || null,
    stables: [],
    horses: [],
    stallions: [],
    raceWatch: [],
    unpaidInvoiceCount: null,
    selectedStableId: null,
    selectedStableName: null,
    page: pageFactsFrom(route, pageContext),
    partial: true,
  };
}

async function bound<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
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
    if (result.error) return { data: null as T | null, missing: schemaMissing(result.error) };
    return { data: result.data, missing: false };
  } catch {
    return { data: null as T | null, missing: false };
  }
}

function horseFrom(row: Row): AssistantHorseFact | null {
  const id = text(row.id, 80);
  const name = text(row.name, 80);
  if (!id || !name) return null;
  return {
    id,
    name,
    breed: text(row.breed, 60) || null,
    sire: text(row.sire, 80) || null,
    registry: text(row.registry, 20) || null,
    registrationNumber: text(row.registration_number, 40) || null,
    formfavKey: text(row.formfav_key, 120) || null,
    formfavName: text(row.formfav_name, 100) || null,
    formfavCode: text(row.formfav_code, 20) || null,
    path: `/community/horses/${id}`,
    editPath: `/account/horses?edit=${id}`,
  };
}

function stallionFrom(row: Row): AssistantStallionFact | null {
  const id = text(row.id, 80);
  const name = text(row.name, 80);
  if (!id || !name) return null;
  return {
    id,
    name,
    breed: text(row.breed, 40) || null,
    registry: text(row.registry, 60) || null,
    registration: text(row.registration, 40) || null,
    farm: text(row.farm, 80) || null,
    path: `/stallions/${id}`,
    managePath: `/stallions/manage/${id}`,
  };
}

function nextFromIndex(name: string, code: string | null) {
  if (!code || !hasIndexedDays()) return { nextTrack: null, nextDate: null, nextRace: null };
  try {
    const status = raceStatus(name, code);
    const next = status?.nextEntry;
    if (!next) return { nextTrack: null, nextDate: null, nextRace: null };
    return {
      nextTrack: text((next as { track?: unknown }).track, 80) || null,
      nextDate: text((next as { date?: unknown }).date, 20) || null,
      nextRace: typeof (next as { raceNumber?: unknown }).raceNumber === "number" ? ((next as { raceNumber: number }).raceNumber) : null,
    };
  } catch {
    return { nextTrack: null, nextDate: null, nextRace: null };
  }
}

async function loadHorses(userId: string) {
  const owned = await quiet<Row[]>(() =>
    supabase.from("owner_horses").select(HORSE_COLS).eq("owner_id", userId).order("created_at", { ascending: false }).limit(HORSE_CAP),
  );
  let rows = owned.data;
  if (!rows && owned.missing) {
    const basic = await quiet<Row[]>(() =>
      supabase.from("owner_horses").select(HORSE_COLS_BASIC).eq("owner_id", userId).order("created_at", { ascending: false }).limit(HORSE_CAP),
    );
    rows = basic.data;
  }
  const horses = ((rows ?? []) as Row[]).map(horseFrom).filter((row): row is AssistantHorseFact => !!row);
  try {
    const sharedIds = (await coOwnedIds(userId)).slice(0, HORSE_CAP);
    if (sharedIds.length && horses.length < HORSE_CAP) {
      const shared = await quiet<Row[]>(() =>
        supabase.from("owner_horses").select(HORSE_COLS).in("id", sharedIds).neq("owner_id", userId).limit(HORSE_CAP - horses.length),
      );
      for (const row of (shared.data ?? []) as Row[]) {
        const horse = horseFrom(row);
        if (horse && !horses.some((item) => item.id === horse.id)) horses.push(horse);
      }
    }
  } catch {
    // Co-owned horses are optional when that table is missing.
  }
  return horses.slice(0, HORSE_CAP);
}

async function loadAccount(user: User) {
  const row = await quiet<Row>(() =>
    supabase.from("accounts").select("id,first_name,last_name,racing_role,organisation,city").eq("id", user.id).maybeSingle(),
  );
  return row.data;
}

async function loadStables(userId: string) {
  const memberships = await quiet<Row[]>(() =>
    supabase.from("stable_memberships").select("stable_id,role,member_stables(id,name)").eq("user_id", userId).limit(12),
  );
  return ((memberships.data ?? []) as Row[])
    .map((row) => {
      const nested = row.member_stables && typeof row.member_stables === "object" ? (row.member_stables as Row) : {};
      const id = text(row.stable_id ?? nested.id, 80);
      const name = text(nested.name, 100);
      const role = text(row.role, 20);
      if (!id) return null;
      return { id, name: name || "Stable", role: role || "member" };
    })
    .filter((row): row is { id: string; name: string; role: string } => !!row);
}

async function loadStallions(userId: string) {
  const listed = await quiet<Row[]>(() =>
    supabase.from("stallions").select(STALLION_COLS).eq("owner_id", userId).order("updated_at", { ascending: false }).limit(STALLION_CAP),
  );
  return ((listed.data ?? []) as Row[]).map(stallionFrom).filter((row): row is AssistantStallionFact => !!row);
}

async function loadWatch(userId: string, horses: AssistantHorseFact[]) {
  const personal = await quiet<Row[]>(() =>
    supabase.from("virtual_horses").select("id,name,formfav_name,formfav_code,formfav_key").eq("user_id", userId).limit(WATCH_CAP),
  );
  const items: AssistantRaceWatchItem[] = [];
  const seen = new Set<string>();
  const add = (name: string, linked: boolean, code: string | null, raceName: string | null) => {
    const key = name.toLowerCase();
    if (!name || seen.has(key) || items.length >= WATCH_CAP) return;
    seen.add(key);
    const next = linked ? nextFromIndex(raceName || name, code) : { nextTrack: null, nextDate: null, nextRace: null };
    items.push({ name, linked, ...next });
  };
  for (const horse of horses) add(horse.name, !!horse.formfavKey, horse.formfavCode, horse.formfavName);
  for (const row of (personal.data ?? []) as Row[]) {
    add(text(row.name, 80) || text(row.formfav_name, 100), !!text(row.formfav_key, 120), text(row.formfav_code, 20) || null, text(row.formfav_name, 100) || null);
  }
  return items;
}

async function unpaidCount(stables: { id: string; role: string }[], selectedStableId: string | null) {
  const managed = stables.filter((row) => row.role === "owner" || row.role === "manager");
  let ids = managed.map((row) => row.id);
  if (selectedStableId) {
    ids = managed.some((row) => row.id === selectedStableId) ? [selectedStableId] : [];
  } else if (managed.length > 1) {
    return null;
  }
  if (!ids.length) return null;
  const invoices = await quiet<Row[]>(() =>
    supabase.from("billing_invoices").select("id").in("stable_id", ids).eq("issuer", "stable").eq("status", "open").limit(50),
  );
  if (!invoices.data) return invoices.missing ? null : 0;
  return invoices.data.length;
}

async function loadFresh(user: User, route: string, pageContext: unknown, stableId: string | null): Promise<AssistantAccountContext> {
  const fallback = emptyContext(user, route, pageContext);
  const [account, stables, horses, stallions] = await Promise.all([
    bound(loadAccount(user), QUERY_MS, null),
    bound(loadStables(user.id), QUERY_MS, [] as AssistantAccountContext["stables"]),
    bound(loadHorses(user.id), QUERY_MS, [] as AssistantHorseFact[]),
    bound(loadStallions(user.id), QUERY_MS, [] as AssistantStallionFact[]),
  ]);
  const first = text(account?.first_name, 60) || fallback.firstName;
  const last = text(account?.last_name, 60) || fallback.lastName;
  const selected = stableId ? stables.find((row) => row.id === stableId) ?? null : stables.filter((row) => row.role === "owner" || row.role === "manager").length === 1
    ? stables.find((row) => row.role === "owner" || row.role === "manager") ?? null
    : null;
  const [raceWatch, unpaidInvoiceCount] = await Promise.all([
    bound(loadWatch(user.id, horses), QUERY_MS, [] as AssistantRaceWatchItem[]),
    bound(unpaidCount(stables, selected?.id ?? stableId), QUERY_MS, null as number | null),
  ]);
  return {
    userId: user.id,
    firstName: first,
    lastName: last,
    displayName: [first, last].filter(Boolean).join(" ") || fallback.displayName,
    racingRole: text(account?.racing_role, 40) || fallback.racingRole,
    organisation: text(account?.organisation, 100) || fallback.organisation,
    city: text(account?.city, 80) || fallback.city,
    stables,
    horses,
    stallions,
    raceWatch,
    unpaidInvoiceCount,
    selectedStableId: selected?.id ?? null,
    selectedStableName: selected?.name ?? null,
    page: pageFactsFrom(route, pageContext),
    partial: !account,
  };
}

export async function loadAssistantAccountContext(user: User, route: string, pageContext: unknown, stableId: string | null = null) {
  const fallback = emptyContext(user, route, pageContext);
  const loaded = await rememberUser(user.id, `assistant-context:${stableId ?? ""}`, () => bound(loadFresh(user, route, pageContext, stableId), TOTAL_MS, fallback));
  return { ...loaded, page: pageFactsFrom(route, pageContext) };
}

export function compactAccountContext(context: AssistantAccountContext) {
  return {
    member: {
      name: context.displayName,
      firstName: context.firstName || null,
      racingRole: context.racingRole,
      organisation: context.organisation,
      city: context.city,
      stables: context.stables.map((row) => ({ name: row.name, role: row.role })),
      selectedBarn: context.selectedStableName,
      profileHasEquibaseId: false,
    },
    horses: context.horses.map((horse) => ({
      name: horse.name,
      breed: horse.breed,
      sire: horse.sire,
      registry: horse.registry,
      registrationNumber: horse.registrationNumber,
      linkedToRaceData: !!horse.formfavKey,
      path: horse.path,
      editPath: horse.editPath,
    })),
    stallions: context.stallions.map((stallion) => ({
      name: stallion.name,
      breed: stallion.breed,
      registry: stallion.registry,
      registration: stallion.registration,
      farm: stallion.farm,
      path: stallion.path,
      managePath: stallion.managePath,
    })),
    raceWatch: context.raceWatch.map((row) => ({
      name: row.name,
      linked: row.linked,
      nextTrack: row.nextTrack,
      nextDate: row.nextDate,
      nextRace: row.nextRace,
    })),
    unpaidBarnInvoices: context.unpaidInvoiceCount,
    page: context.page,
  };
}
