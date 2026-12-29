/**
 * /dashboard retention: what changed for this member's horses since they last opened it,
 * a four-step checklist from real account state, and their invite link.
 * A missing migration returns the empty shapes and does not throw.
 */
import { shortDay, utahToday } from "./appTime";
import { touchOnboardingState } from "./onboardingFunnel";
import { isEarningsSummary } from "./earningsRecord";
import { PRODUCTION_SITE } from "./site";
import { schemaMissing, warnOnce } from "./schemaGap";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";
import { racingFanChecklist } from "./racingFanPersona";

export interface SinceItem {
  id: string;
  kind: "entry" | "result" | "scratch";
  horseId: string;
  horseName: string;
  trackName?: string | null;
  raceDate?: string | null;
  summary: string;
  href: string;
}

export interface GrowthPayload {
  sinceLastVisit: {
    lastSeenAt: string | null;
    newEntriesCount: number;
    newResultsCount: number;
    scratchesCount: number;
    items: SinceItem[];
  };
  checklist: {
    dismissed: boolean;
    completedCount: number;
    totalCount: number;
    steps: { id: "profile" | "follow_horse" | "enable_alerts" | "share_or_invite"; label: string; completed: boolean; href: string }[];
    persona?: "racing_fan" | null;
    needsHorseSetup?: boolean;
    needsBarn?: boolean;
  };
  referral: { code: string; inviteUrl: string; joinedCount: number; recentSignupsCount: number };
}

const EMPTY_SINCE = { lastSeenAt: null as string | null, newEntriesCount: 0, newResultsCount: 0, scratchesCount: 0, items: [] as SinceItem[] };

export function inviteUrl(userId: string) {
  return `${PRODUCTION_SITE}/?ref=${userId}&utm_source=invite&utm_medium=referral&utm_campaign=member_invite`;
}

function ordinal(n: number) {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${s}`;
}

const day = (value: unknown) => (value ? String(value).slice(0, 10) : "");

export interface MemberHorses {
  racingIds: string[];
  ownerIds: string[];
  virtualIds: string[];
  names: Map<string, string>;
}

/** Horses this member follows or keeps in Virtual Stable, plus horses they own. Ids only, no invented links. */
export async function memberHorses(userId: string, options?: { racingNames?: boolean }): Promise<MemberHorses> {
  const names = new Map<string, string>();
  const [follows, personal, owned, memberships, watch] = await Promise.all([
    supabase.from("racing_follows").select("horse_id").eq("user_id", userId).eq("kind", "horse").limit(300),
    supabase.from("virtual_horses").select("id,name,racing_horse_id,community_horse_id").eq("user_id", userId).limit(600),
    supabase.from("owner_horses").select("id,name").eq("owner_id", userId).limit(500),
    supabase.from("stable_memberships").select("stable_id").eq("user_id", userId).limit(50),
    supabase.from("member_watchlist").select("record_id,name").eq("user_id", userId).eq("kind", "horses").limit(300),
  ]);
  for (const result of [follows, personal, owned, memberships, watch]) {
    if (result.error && !schemaMissing(result.error)) throw result.error;
  }
  const stableIds = ((memberships.data ?? []) as { stable_id: string }[]).map((row) => row.stable_id).filter(isUuid);
  const stableHorses = stableIds.length
    ? await supabase.from("virtual_horses").select("id,name,racing_horse_id,community_horse_id").in("stable_id", stableIds).limit(600)
    : { data: [], error: null };
  const virtual = [...((personal.data ?? []) as Record<string, unknown>[]), ...((stableHorses.data ?? []) as Record<string, unknown>[])];
  const racingIds = new Set<string>();
  const ownerIds = new Set<string>();
  const virtualIds = new Set<string>();
  for (const row of (follows.data ?? []) as { horse_id: string | null }[]) if (isUuid(row.horse_id)) racingIds.add(row.horse_id);
  for (const row of virtual) {
    if (isUuid(row.id)) virtualIds.add(String(row.id));
    if (row.name) names.set(String(row.id), String(row.name));
    if (isUuid(row.racing_horse_id)) racingIds.add(String(row.racing_horse_id));
    if (isUuid(row.community_horse_id)) ownerIds.add(String(row.community_horse_id));
  }
  for (const row of (owned.data ?? []) as { id: string; name: string }[]) {
    ownerIds.add(row.id);
    names.set(row.id, row.name);
  }
  const horses = { racingIds: [...racingIds], ownerIds: [...ownerIds], virtualIds: [...virtualIds], names };
  if (options?.racingNames !== false) await fillRacingHorseNames(horses);
  return horses;
}

async function fillRacingHorseNames(horses: MemberHorses) {
  if (!horses.racingIds.length) return;
  const { data } = await supabase.from("racing_horses").select("id,name").in("id", [...horses.racingIds]).limit(300);
  for (const row of (data ?? []) as { id: string; name: string }[]) horses.names.set(row.id, row.name);
}

async function racingItems(horses: MemberHorses, since: string, namesReady?: Promise<void>): Promise<SinceItem[]> {
  if (!horses.racingIds.length) return [];
  const { data, error } = await supabase
    .from("racing_runners")
    .select("id,horse_id,race_id,scratched,finish_position,created_at,updated_at")
    .in("horse_id", horses.racingIds)
    .gte("updated_at", since)
    .limit(400);
  if (error) return [];
  const runners = (data ?? []) as {
    id: string;
    horse_id: string;
    race_id: string;
    scratched: boolean;
    finish_position: number | null;
    created_at: string;
    updated_at: string;
  }[];
  const fresh = runners.filter((row) => row.created_at > since || row.updated_at > since);
  if (!fresh.length) return [];
  const raceIds = [...new Set(fresh.map((row) => row.race_id))];
  const { data: races } = await supabase.from("racing_races").select("id,day_id,race_number,name,status").in("id", raceIds).limit(400);
  const raceRows = (races ?? []) as { id: string; day_id: string; race_number: number; name: string; status: string }[];
  const dayIds = [...new Set(raceRows.map((race) => race.day_id))];
  const { data: days } = dayIds.length
    ? await supabase.from("racing_days").select("id,track_id,race_date,status,published_at").in("id", dayIds).limit(400)
    : { data: [] };
  const dayRows = (days ?? []) as { id: string; track_id: string; race_date: string; status: string; published_at: string | null }[];
  const publicDays = new Map(dayRows.filter((day) => day.status === "published" && day.published_at && Date.parse(day.published_at) <= Date.now()).map((day) => [day.id, day]));
  const trackIds = [...new Set([...publicDays.values()].map((day) => day.track_id))];
  const { data: tracks } = trackIds.length
    ? await supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(100)
    : { data: [] };
  const trackName = new Map(((tracks ?? []) as { id: string; name: string }[]).map((track) => [track.id, track.name]));
  const raceById = new Map(raceRows.map((race) => [race.id, race]));
  if (namesReady) await namesReady;
  const items: SinceItem[] = [];
  for (const row of fresh) {
    const race = raceById.get(row.race_id);
    const card = race ? publicDays.get(race.day_id) : undefined;
    if (!race || !card) continue;
    const horseName = horses.names.get(row.horse_id) ?? "A horse you follow";
    const track = trackName.get(card.track_id) ?? null;
    const raceDate = day(card.race_date);
    const when = [race.race_number ? `Race ${race.race_number}` : null, track, raceDate ? shortDay(`${raceDate}T12:00:00Z`) : null].filter(Boolean).join(" · ");
    let kind: SinceItem["kind"] | null = null;
    if (row.scratched && row.updated_at > since) kind = "scratch";
    else if (!row.scratched && race.status === "official" && row.finish_position && row.updated_at > since) kind = "result";
    else if (!row.scratched && row.created_at > since) kind = "entry";
    if (!kind) continue;
    const summary =
      kind === "scratch"
        ? `${horseName} was scratched${when ? ` · ${when}` : ""}.`
        : kind === "result"
          ? `${horseName} finished ${ordinal(row.finish_position!)}${when ? ` · ${when}` : ""}.`
          : `${horseName} is entered${when ? ` · ${when}` : ""}.`;
    items.push({
      id: row.id,
      kind,
      horseId: row.horse_id,
      horseName,
      trackName: track,
      raceDate: raceDate || null,
      summary,
      href: `/racing/races/${race.id}`,
    });
  }
  return items;
}

async function logItems(horses: MemberHorses, since: string, namesReady?: Promise<void>): Promise<SinceItem[]> {
  if (namesReady) await namesReady;
  const items: SinceItem[] = [];
  if (horses.virtualIds.length) {
    const { data } = await supabase
      .from("virtual_horse_entries")
      .select("id,virtual_horse_id,kind,entry_date,title,track,finish,formfav_ref,created_at,notes")
      .in("virtual_horse_id", horses.virtualIds)
      .eq("kind", "race")
      .gt("created_at", since)
      .limit(80);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      if (!row.formfav_ref) continue;
      const horseName = horses.names.get(String(row.virtual_horse_id)) ?? "A horse you follow";
      const raceDate = day(row.entry_date);
      const track = text(row.track);
      const finish = typeof row.finish === "number" ? row.finish : null;
      const kind: SinceItem["kind"] = finish ? "result" : "entry";
      items.push({
        id: String(row.id),
        kind,
        horseId: String(row.virtual_horse_id),
        horseName,
        trackName: track || null,
        raceDate: raceDate || null,
        summary: finish
          ? `${horseName} finished ${ordinal(finish)}${track ? ` at ${track}` : ""}${raceDate ? ` on ${shortDay(`${raceDate}T12:00:00Z`)}` : ""}.`
          : `${horseName} is entered${track ? ` at ${track}` : ""}${raceDate ? ` on ${shortDay(`${raceDate}T12:00:00Z`)}` : ""}.`,
        href: `/my-racing?tab=virtual&horse=${row.virtual_horse_id}`,
      });
    }
  }
  if (horses.ownerIds.length) {
    const { data } = await supabase
      .from("owner_horse_records")
      .select("id,horse_id,race_date,track,race_name,finish,created_at")
      .in("horse_id", horses.ownerIds)
      .gt("created_at", since)
      .limit(80);
    for (const row of (data ?? []) as Record<string, unknown>[]) {
      if (isEarningsSummary(row.race_name)) continue;
      const horseName = horses.names.get(String(row.horse_id)) ?? "Your horse";
      const raceDate = day(row.race_date);
      const track = text(row.track);
      const finish = typeof row.finish === "number" ? row.finish : null;
      items.push({
        id: String(row.id),
        kind: finish ? "result" : "entry",
        horseId: String(row.horse_id),
        horseName,
        trackName: track || null,
        raceDate: raceDate || null,
        summary: finish
          ? `${horseName} finished ${ordinal(finish)}${track ? ` at ${track}` : ""}${raceDate ? ` on ${shortDay(`${raceDate}T12:00:00Z`)}` : ""}.`
          : `${horseName} has a race record${track ? ` at ${track}` : ""}${raceDate ? ` on ${shortDay(`${raceDate}T12:00:00Z`)}` : ""}.`,
        href: `/community/horses/${row.horse_id}`,
      });
    }
  }
  return items;
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

export async function sinceLastVisit(userId: string, lastSeenAt: string | null, floor: string): Promise<GrowthPayload["sinceLastVisit"]> {
  const since = lastSeenAt ?? floor;
  if (!since) return { ...EMPTY_SINCE, lastSeenAt };
  let horses: MemberHorses;
  try {
    horses = await memberHorses(userId, { racingNames: false });
  } catch {
    return { ...EMPTY_SINCE, lastSeenAt };
  }
  const namesReady = fillRacingHorseNames(horses);
  const [racing, logs] = await Promise.all([racingItems(horses, since, namesReady), logItems(horses, since, namesReady), namesReady]);
  const seen = new Set<string>();
  const items = [...racing, ...logs].filter((item) => {
    const key = [item.kind, item.horseName.trim().toLowerCase(), item.raceDate ?? "", (item.trackName ?? "").trim().toLowerCase()].join("|");
    if (seen.has(item.id) || seen.has(key)) return false;
    seen.add(item.id);
    seen.add(key);
    return true;
  });
  items.sort((a, b) => (b.raceDate ?? "").localeCompare(a.raceDate ?? ""));
  const shown = items.slice(0, 24);
  return {
    lastSeenAt,
    newEntriesCount: shown.filter((item) => item.kind === "entry").length,
    newResultsCount: shown.filter((item) => item.kind === "result").length,
    scratchesCount: shown.filter((item) => item.kind === "scratch").length,
    items: shown,
  };
}

export async function referralStats(userId: string) {
  const recent = new Date(Date.now() - 30 * 86400000).toISOString();
  const [joined, recentRows] = await Promise.all([
    supabase.from("accounts").select("id", { count: "exact", head: true }).eq("referral_ref", userId).eq("referral_kind", "user"),
    supabase.from("accounts").select("id", { count: "exact", head: true }).eq("referral_ref", userId).eq("referral_kind", "user").gte("created_at", recent),
  ]);
  const num = (result: { count?: number | null; data?: unknown[] | null; error?: { message?: string } | null }) => {
    if (result.error) return 0;
    return typeof result.count === "number" ? result.count : (result.data?.length ?? 0);
  };
  return {
    code: userId,
    inviteUrl: inviteUrl(userId),
    joinedCount: num(joined),
    recentSignupsCount: num(recentRows),
  };
}

async function profileDone(userId: string) {
  const { data } = await supabase.from("accounts").select("first_name,last_name,country,racing_role").eq("id", userId).maybeSingle();
  if (!data) return false;
  return Boolean(
    text(data.first_name) && text(data.last_name) && /^[A-Z]{2}$/.test(text(data.country)) && text(data.racing_role),
  );
}

async function followsHorse(userId: string) {
  const [follows, personal, watch, memberships] = await Promise.all([
    supabase.from("racing_follows").select("id").eq("user_id", userId).eq("kind", "horse").limit(1),
    supabase.from("virtual_horses").select("id").eq("user_id", userId).limit(1),
    supabase.from("member_watchlist").select("record_id").eq("user_id", userId).eq("kind", "horses").limit(1),
    supabase.from("stable_memberships").select("stable_id").eq("user_id", userId).limit(20),
  ]);
  if (follows.data?.length || personal.data?.length || watch.data?.length) return true;
  const stableIds = ((memberships.data ?? []) as { stable_id: string }[]).map((row) => row.stable_id).filter(isUuid);
  if (!stableIds.length) return false;
  const stable = await supabase.from("virtual_horses").select("id").in("stable_id", stableIds).limit(1);
  return !!stable.data?.length;
}

async function alertsOn(userId: string) {
  const [settings, push] = await Promise.all([
    supabase.from("notification_settings").select("enabled").eq("user_id", userId).maybeSingle(),
    supabase.from("push_subscriptions").select("id").eq("user_id", userId).limit(1),
  ]);
  return settings.data?.enabled === true || !!push.data?.length;
}

async function sharedOrInvited(userId: string) {
  const [marked, shares, referrals, posts] = await Promise.all([
    supabase.from("growth_automation_state").select("onboarding_share_completed_at").eq("user_id", userId).maybeSingle(),
    supabase.from("horse_shares").select("id").eq("sharer_id", userId).limit(1),
    supabase.from("accounts").select("id").eq("referral_ref", userId).eq("referral_kind", "user").limit(1),
    supabase.from("community_posts").select("id,shareable,visibility").eq("author_id", userId).limit(20),
  ]);
  if (!marked.error && marked.data?.onboarding_share_completed_at) return true;
  if (!shares.error && shares.data?.length) return true;
  if (referrals.data?.length) return true;
  return ((posts.data ?? []) as { shareable?: boolean; visibility?: string }[]).some((post) => post.shareable === true || post.visibility === "public");
}

export async function checklistFor(userId: string, dismissed: boolean) {
  const [profile, follow, alerts, share] = await Promise.all([
    profileDone(userId).catch(() => false),
    followsHorse(userId).catch(() => false),
    alertsOn(userId).catch(() => false),
    sharedOrInvited(userId).catch(() => false),
  ]);
  const racingFan = await racingFanChecklist(userId).catch(() => false);
  const steps = racingFan
    ? [
        { id: "profile" as const, label: "Finish your profile", completed: profile, href: "/account" },
        { id: "enable_alerts" as const, label: "Turn on alerts", completed: alerts, href: "/account/notifications" },
        { id: "share_or_invite" as const, label: "Share a race or invite someone", completed: share, href: "/dashboard" },
      ]
    : [
        { id: "profile" as const, label: "Finish your profile", completed: profile, href: "/account" },
        { id: "follow_horse" as const, label: "Follow a horse", completed: follow, href: "/my-racing" },
        { id: "enable_alerts" as const, label: "Turn on alerts", completed: alerts, href: "/account/notifications" },
        { id: "share_or_invite" as const, label: "Share a horse or invite someone", completed: share, href: "/dashboard" },
      ];
  return { dismissed, completedCount: steps.filter((step) => step.completed).length, totalCount: steps.length, steps };
}

export function emptyGrowth(userId: string): GrowthPayload {
  return {
    sinceLastVisit: { ...EMPTY_SINCE, items: [] },
    checklist: {
      dismissed: false,
      completedCount: 0,
      totalCount: 4,
      steps: [
        { id: "profile", label: "Finish your profile", completed: false, href: "/account" },
        { id: "follow_horse", label: "Follow a horse", completed: false, href: "/my-racing" },
        { id: "enable_alerts", label: "Turn on alerts", completed: false, href: "/account/notifications" },
        { id: "share_or_invite", label: "Share a horse or invite someone", completed: false, href: "/dashboard" },
      ],
    },
    referral: { code: userId, inviteUrl: inviteUrl(userId), joinedCount: 0, recentSignupsCount: 0 },
  };
}

export async function growthFor(userId: string): Promise<GrowthPayload> {
  const base = emptyGrowth(userId);
  let lastSeenAt: string | null = null;
  let dismissed = false;
  let dashboardMissing = false;
  const [dash, account] = await Promise.all([
    supabase.from("member_dashboard").select("last_seen_at,checklist_dismissed_at").eq("user_id", userId).maybeSingle(),
    supabase.from("accounts").select("created_at").eq("id", userId).maybeSingle(),
  ]);
  if (dash.error) {
    if (schemaMissing(dash.error)) {
      dashboardMissing = true;
      warnOnce("dashboard-growth", "[dashboard] growth tables are not available yet (migration not applied)");
    } else return { ...base, referral: await referralStats(userId).catch(() => base.referral), checklist: await checklistFor(userId, false).catch(() => base.checklist) };
  } else if (dash.data) {
    lastSeenAt = dash.data.last_seen_at ? new Date(dash.data.last_seen_at).toISOString() : null;
    dismissed = !!dash.data.checklist_dismissed_at;
  }
  const floor = account.data?.created_at ? new Date(account.data.created_at).toISOString() : "";
  const [since, checklist, referral] = await Promise.all([
    dashboardMissing ? Promise.resolve(base.sinceLastVisit) : sinceLastVisit(userId, lastSeenAt, floor),
    checklistFor(userId, dismissed),
    referralStats(userId),
  ]);
  return { sinceLastVisit: since, checklist, referral };
}

export async function recordVisit(userId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const { error } = await supabase.from("member_dashboard").upsert({ user_id: userId, last_seen_at: now, updated_at: now }, { onConflict: "user_id" });
  if (error) {
    if (schemaMissing(error)) warnOnce("dashboard-growth", "[dashboard] growth tables are not available yet (migration not applied)");
    return false;
  }
  return true;
}

export async function dismissChecklist(userId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("member_dashboard")
    .upsert({ user_id: userId, checklist_dismissed_at: now, updated_at: now }, { onConflict: "user_id" });
  if (error) {
    if (schemaMissing(error)) warnOnce("dashboard-growth", "[dashboard] growth tables are not available yet (migration not applied)");
    return false;
  }
  await touchOnboardingState(userId, { dismiss: true });
  return true;
}

/** Real lines for the weekly digest. Empty when this member has nothing dated to report. */
export async function weekFacts(userId: string, now = Date.now()): Promise<string[]> {
  const today = utahToday(now);
  const ahead = new Date(Date.parse(`${today}T12:00:00Z`) + 14 * 86400000).toISOString().slice(0, 10);
  const back = new Date(Date.parse(`${today}T12:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
  let horses: MemberHorses;
  try {
    horses = await memberHorses(userId);
  } catch {
    return [];
  }
  const lines: string[] = [];
  if (horses.racingIds.length) {
    const { data: runners } = await supabase
      .from("racing_runners")
      .select("horse_id,race_id,scratched,finish_position")
      .in("horse_id", horses.racingIds)
      .limit(200);
    const rows = (runners ?? []) as { horse_id: string; race_id: string; scratched: boolean; finish_position: number | null }[];
    if (rows.length) {
      const { data: races } = await supabase.from("racing_races").select("id,day_id,status,race_type,name").in("id", [...new Set(rows.map((row) => row.race_id))]).limit(200);
      const raceRows = (races ?? []) as { id: string; day_id: string; status: string; race_type: string; name: string }[];
      const { data: days } = await supabase
        .from("racing_days")
        .select("id,track_id,race_date,status,published_at")
        .in("id", [...new Set(raceRows.map((race) => race.day_id))])
        .limit(200);
      const dayRows = ((days ?? []) as { id: string; track_id: string; race_date: string; status: string; published_at: string | null }[]).filter(
        (day) => day.status === "published" && day.published_at && Date.parse(day.published_at) <= now,
      );
      const dayById = new Map(dayRows.map((day) => [day.id, day]));
      const trackIds = [...new Set(dayRows.map((day) => day.track_id))];
      const { data: tracks } = trackIds.length ? await supabase.from("racing_tracks").select("id,name").in("id", trackIds).limit(50) : { data: [] };
      const trackName = new Map(((tracks ?? []) as { id: string; name: string }[]).map((track) => [track.id, track.name]));
      const raceById = new Map(raceRows.map((race) => [race.id, race]));
      for (const row of rows) {
        const race = raceById.get(row.race_id);
        const card = race ? dayById.get(race.day_id) : undefined;
        if (!race || !card) continue;
        const date = day(card.race_date);
        const horse = horses.names.get(row.horse_id) ?? "A horse you follow";
        const track = trackName.get(card.track_id) ?? "the track";
        if (!row.scratched && race.status === "scheduled" && date >= today && date <= ahead)
          lines.push(`${horse} is entered at ${track} on ${shortDay(`${date}T12:00:00Z`)}.`);
        else if (!row.scratched && race.status === "official" && row.finish_position && date >= back && date <= today)
          lines.push(`${horse} finished ${ordinal(row.finish_position)} at ${track} on ${shortDay(`${date}T12:00:00Z`)}.`);
        if (race.race_type === "stakes" && date >= today && date <= ahead && !row.scratched)
          lines.push(`${horse} is in ${race.name || "a stakes"} at ${track} on ${shortDay(`${date}T12:00:00Z`)}.`);
      }
    }
  }
  if (horses.ownerIds.length) {
    const { data: noms } = await supabase
      .from("horse_nominations")
      .select("horse_id,race_id,status")
      .in("horse_id", horses.ownerIds)
      .in("status", ["nominated", "late_nominated", "supplemented"])
      .limit(40);
    const nomRows = (noms ?? []) as { horse_id: string; race_id: string }[];
    if (nomRows.length) {
      const { data: deadlines } = await supabase
        .from("nomination_deadlines")
        .select("race_id,label,due_on,status")
        .in("race_id", [...new Set(nomRows.map((row) => row.race_id))])
        .eq("status", "published")
        .gte("due_on", today)
        .lte("due_on", ahead)
        .limit(40);
      const { data: races } = await supabase.from("nomination_races").select("id,name").in("id", [...new Set(nomRows.map((row) => row.race_id))]).limit(40);
      const raceName = new Map(((races ?? []) as { id: string; name: string }[]).map((race) => [race.id, race.name]));
      for (const deadline of (deadlines ?? []) as { race_id: string; label: string; due_on: string }[]) {
        const nom = nomRows.find((row) => row.race_id === deadline.race_id);
        if (!nom || !deadline.due_on) continue;
        const horse = horses.names.get(nom.horse_id) ?? "Your horse";
        const label = text(deadline.label) || raceName.get(deadline.race_id) || "Stakes deadline";
        lines.push(`${horse}: ${label} is due ${shortDay(`${day(deadline.due_on)}T12:00:00Z`)}.`);
      }
    }
  }
  if (horses.racingIds.length) {
    const { data: suggestions } = await supabase
      .from("auction_hip_suggestions")
      .select("hip_index_id,horse_id,status")
      .in("horse_id", horses.racingIds)
      .eq("status", "confirmed")
      .limit(20);
    const hips = (suggestions ?? []) as { hip_index_id: string; horse_id: string }[];
    if (hips.length) {
      const { data: index } = await supabase.from("auction_hip_index").select("id,sale_name,sale_date,hip").in("id", hips.map((row) => row.hip_index_id)).limit(20);
      for (const hip of (index ?? []) as { id: string; sale_name: string; sale_date: string | null; hip: string }[]) {
        const date = day(hip.sale_date);
        if (!date || date < today || date > ahead) continue;
        const link = hips.find((row) => row.hip_index_id === hip.id);
        const horse = link ? horses.names.get(link.horse_id) ?? "A horse you follow" : "A horse you follow";
        lines.push(`${horse} is catalogued in ${hip.sale_name} (Hip ${hip.hip}) on ${shortDay(`${date}T12:00:00Z`)}.`);
      }
    }
  }
  return [...new Set(lines)].slice(0, 8);
}
