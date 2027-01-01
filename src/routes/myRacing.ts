import { Router } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { supabase } from "../lib/supabase";
import { text } from "../lib/workspace";
import { coOwnedIds } from "../lib/communityHorses";
import * as idx from "../lib/formFavIndex";
import { historyHorse } from "../lib/formFavHistory";
import { queueHorseDiscovery } from "../lib/horseDiscovery";
import { noteHorseFollowed } from "../lib/onboardingFunnel";
import { noteHorseFollowedBy } from "../lib/alertTriggers";
import { presentRaceMoney } from "../lib/raceMoney";
import { breedLabelFromRacing } from "../lib/formFavLink";
import { inferPublicBreed, namedBreed } from "../lib/publicHorseBreed";
import { loadStoredPublicHorseFacts } from "../lib/publicHorseFacts";
import { foldPickerName, isPlaceholderHorseName } from "../lib/inventoryMares";
import { runAsBackground } from "../lib/dbGate";
import { forgetUserKey, peekUser, rememberUser, storeUser, userCacheOn } from "../lib/userCache";
import { ownerPedigreeById, pedigreeOf, racingPedigreeById } from "../lib/horsePedigree";
const router = Router();
router.use(requireAuth);
router.use((req, res, next) => {
  if (
    req.method !== "GET" &&
    (req as AuthenticatedRequest).user.passwordSetupRequired
  ) {
    res
      .status(403)
      .json({
        error: "Complete password setup before saving your racing information.",
      });
    return;
  }
  next();
});
const userId = (req: any) => (req as AuthenticatedRequest).user.id;
const unavailable = (res: any) =>
  res
    .status(503)
    .json({
      error:
        "Your racing notebook is temporarily unavailable. Please try again.",
    });
router.get(
  "/summary",
  asyncRoute(async (req, res) => {
    const id = userId(req);
    const started = Date.now();
    try {
      const body = await rememberUser(id, "racing-summary", async () => {
        const results = await Promise.all([
          supabase
            .from("member_watchlist")
            .select("record_id", { count: "exact", head: true })
            .eq("user_id", id),
          supabase
            .from("racing_notes")
            .select("id", { count: "exact", head: true })
            .eq("user_id", id),
          supabase
            .from("personal_conversations")
            .select("id", { count: "exact", head: true })
            .contains("member_ids", [id]),
          supabase
            .from("racing_follows")
            .select("id", { count: "exact", head: true })
            .eq("user_id", id),
        ]);
        if (results.some((r) => r.error)) throw new Error("summary_unavailable");
        return {
          // Earlier flat-record follows + follows on the linked racing data.
          following: (results[0].count ?? 0) + (results[3].count ?? 0),
          notes: results[1].count ?? 0,
          conversations: results[2].count ?? 0,
        };
      });
      res.set("Server-Timing", `racing-summary;dur=${Date.now() - started}`);
      res.json(body);
    } catch {
      unavailable(res);
    }
  }),
);
/**
 * GET /race-watch — the dashboard's "Your horses": horses in the member's Virtual Stayblz (personal and every stable
 * they belong to) that are linked to race data, plus the horses they own or co-own (Account → My horses), linked or
 * not. Linked ones carry what the FormFav index has on them now (entries and latest results; no FormFav calls).
 * One racing horse in several lists is one row with every list it's in. Entered first (soonest), then the latest
 * results (newest), then the rest A–Z.
 */
/** Per list: a Virtual Stayblz list holds at most 300 horses + 300 racing horses. */
const WATCH_LIMIT = 600;
const HISTORY_CONCURRENCY = 4;
/** Cold `/race-watch` waits this long for history fills, then answers with what it has. */
const HISTORY_ENRICH_BUDGET_MS = 700;
/** One `formfav_history_horse` lookup never waits longer than this, or the remaining budget. */
const HISTORY_LOOKUP_MS = 500;
const warmingWatch = new Set<string>();

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return out;
}

async function activeOwnerIds(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Set<string>();
  const { data, error } = await supabase.from("accounts").select("id,status").in("id", unique);
  if (error) throw error;
  return new Set((data ?? []).filter((row) => row.status === "active").map((row) => String(row.id)));
}
type WatchList =
  | { kind: "personal"; id: string; source: string }
  | { kind: "stable"; id: string; source: string; stableId: string; stableName: string }
  | { kind: "owned"; id: string; role: "lead" | "coowner" };
type WatchHorse = {
  key: string;
  name: string;
  linked: boolean;
  raceData: { name: string; code: string } | null;
  coverImageId: string | null;
  breed: string;
  lists: WatchList[];
  race: Awaited<ReturnType<typeof raceWithHistory>>["race"];
};

function nextAt(horse: { race?: { nextEntry?: { date: string; startTime?: string | null } | null } | null }) {
  const next = horse.race?.nextEntry;
  return next ? next.date + (next.startTime ?? "~") : null;
}
function lastAt(horse: { race?: { lastStart?: { date: string } | null } | null }) {
  return horse.race?.lastStart?.date ?? null;
}
function sortWatchHorses<T extends { name: string; race?: WatchHorse["race"] }>(horses: T[]) {
  horses.sort((a, b) => {
    const na = nextAt(a);
    const nb = nextAt(b);
    if (na || nb) return !na ? 1 : !nb ? -1 : na.localeCompare(nb) || a.name.localeCompare(b.name);
    const la = lastAt(a);
    const lb = lastAt(b);
    if (la || lb) return !la ? 1 : !lb ? -1 : lb.localeCompare(la) || a.name.localeCompare(b.name);
    return a.name.localeCompare(b.name, "en", { sensitivity: "base" });
  });
  return horses;
}

/**
 * A linked horse's race status: the 30-day window, and when the window has no last start, its latest runs from the
 * Stayblz race history. History runs inside the same New York window still count toward starts, wins, and places.
 * `fromHistory` is only set when every stored run is older than that window.
 * `waitMs` is the remaining enrichment budget; 0 skips the history lookup and keeps the index answer.
 */
async function raceWithHistory(name: string, code: string, waitMs = HISTORY_LOOKUP_MS) {
  const now = idx.raceStatus(name, code);
  if (now?.lastStart && (now.starts ?? 0) > 0) return { race: now, timedOut: false };
  const cap = Math.min(HISTORY_LOOKUP_MS, Math.max(0, waitMs));
  if (cap <= 0) return { race: now, timedOut: true };
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const older = await Promise.race([
    historyHorse(idx.horseKey(name, code), null).catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve(null);
      }, cap);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  const runs = older?.starts ?? [];
  if (!runs.length) return { race: now, timedOut };
  const from = idx.indexStatus().coverage.from;
  const windowRuns = runs.filter((run) => run.date >= from);
  const counted = windowRuns.length ? windowRuns : [];
  const last = runs[0]!;
  return {
    race: {
      starts: counted.length,
      wins: counted.filter((run) => run.position === 1).length,
      places: counted.filter((run) => run.position !== null && run.position <= 3).length,
      nextEntry: now?.nextEntry ?? null,
      trainer: now?.trainer ?? last.trainer,
      jockey: now?.jockey ?? last.jockey,
      lastStart: {
        date: last.date,
        track: last.track,
        slug: last.slug,
        position: last.position,
        raceNumber: last.raceNumber,
        code: last.code,
        country: last.country,
        timezone: "America/New_York",
        fieldSize: last.fieldSize,
        ...presentRaceMoney(last),
      },
      recent: runs.slice(0, 3).map((x) => ({
        date: x.date,
        position: x.position,
        track: x.track,
        fieldSize: x.fieldSize,
        ...presentRaceMoney(x),
      })),
      fromHistory: counted.length === 0,
    },
    timedOut: false,
  };
}

function needsHistory(horse: { raceData: { name: string; code: string } | null; race: WatchHorse["race"] }) {
  return !!horse.raceData && !horse.race?.lastStart;
}

/** Fill skipped history after the HTTP answer, on the background PostgREST slice. */
function warmRaceWatchHistory(userId: string, horses: WatchHorse[]) {
  if (!userId || !userCacheOn() || warmingWatch.has(userId)) return;
  if (!horses.some(needsHistory)) return;
  warmingWatch.add(userId);
  const started = horses;
  setImmediate(() => {
    void runAsBackground(async () => {
      const filled = await mapLimit(started, HISTORY_CONCURRENCY, async (horse) => {
        if (!needsHistory(horse) || !horse.raceData) return horse;
        const filledRace = await raceWithHistory(horse.raceData.name, horse.raceData.code, HISTORY_LOOKUP_MS);
        return { ...horse, race: filledRace.race };
      });
      sortWatchHorses(filled);
      if (peekUser<WatchHorse[]>(userId, "race-watch") === started) storeUser(userId, "race-watch", filled);
    })
      .catch(() => undefined)
      .finally(() => warmingWatch.delete(userId));
  });
}

router.get(
  "/race-watch",
  asyncRoute(async (req, res) => {
    const id = userId(req);
    const started = Date.now();
    res.set("Cache-Control", "no-store");
    idx.ensureIndex();
    const status = idx.indexStatus();
    const meta = { building: status.building, updatedAt: status.updatedAt, saved: status.saved, stale: status.stale, savedAt: status.savedAt };
    if (!isUuid(id)) {
      res.set("Server-Timing", `race-watch;dur=${Date.now() - started}`);
      return void res.json({ horses: [], ...meta });
    }
    try {
      const loadWatch = async () => {
      const VCOLS = "id,user_id,stable_id,source,name,breed,sire,dam,community_horse_id,racing_horse_id,formfav_name,formfav_code,formfav_key";
      const OCOLS = "id,owner_id,name,breed,sire,dam,dam_sire,status,cover_image_id,formfav_name,formfav_code,formfav_key";
      const [memberships, personal, mine, coOwned] = await Promise.all([
        supabase.from("stable_memberships").select("stable_id,member_stables(id,name)").eq("user_id", id),
        supabase.from("virtual_horses").select(VCOLS).eq("user_id", id).limit(WATCH_LIMIT),
        supabase.from("owner_horses").select(OCOLS).eq("owner_id", id).limit(500),
        coOwnedIds(id),
      ]);
      if (memberships.error || personal.error || mine.error) throw new Error("race_watch_unavailable");
      const stables = new Map<string, string>(
        ((memberships.data ?? []) as any[])
          .filter((m) => m.member_stables)
          .map((m) => [m.stable_id as string, String(m.member_stables.name ?? "Stable")]),
      );
      const [stableHorses, shared] = await Promise.all([
        stables.size
          ? supabase.from("virtual_horses").select(VCOLS).in("stable_id", [...stables.keys()]).limit(Math.min(3000, WATCH_LIMIT * stables.size))
          : Promise.resolve({ data: [] as any[], error: null }),
        coOwned.length
          ? supabase.from("owner_horses").select(OCOLS).in("id", coOwned).neq("owner_id", id)
          : Promise.resolve({ data: [] as any[], error: null }),
      ]);
      if (stableHorses.error || shared.error) throw new Error("race_watch_unavailable");
      // Co-owned horses whose lead owner's account is no longer active are left out (as in My horses).
      const sharedRows = (shared.data ?? []) as any[];
      const activeOwners = await activeOwnerIds(sharedRows.map((h) => String(h.owner_id ?? "")));

      type Row = {
        key: string;
        name: string;
        linked: boolean;
        raceData: { name: string; code: string } | null;
        coverImageId: string | null;
        breed: string;
        sire: string;
        dam: string;
        damSire: string;
        communityHorseId: string | null;
        racingHorseId: string | null;
        lists: WatchList[];
      };
      const rows = new Map<string, Row>();
      const add = (h: any, list: WatchList, extra: { coverImageId?: string | null } = {}) => {
        const key = h.formfav_key ? `race:${h.formfav_key}` : `owned:${h.id}`;
        let row = rows.get(key);
        if (!row)
          rows.set(
            key,
            (row = {
              key,
              name: String(h.name ?? h.formfav_name ?? ""),
              linked: !!h.formfav_key,
              raceData: h.formfav_key ? { name: String(h.formfav_name), code: String(h.formfav_code) } : null,
              coverImageId: null,
              breed: breedLabelFromRacing(h.breed) || (typeof h.breed === "string" ? h.breed : ""),
              ...pedigreeOf(h, String(h.name ?? "")),
              communityHorseId: typeof h.community_horse_id === "string" ? h.community_horse_id : (list.kind === "owned" ? String(h.id) : null),
              racingHorseId: typeof h.racing_horse_id === "string" ? h.racing_horse_id : null,
              lists: [],
            }),
          );
        if (extra.coverImageId && !row.coverImageId) row.coverImageId = extra.coverImageId;
        const breed = breedLabelFromRacing(h.breed) || (typeof h.breed === "string" ? h.breed : "");
        if (breed && (!row.breed || row.breed === "Thoroughbred")) row.breed = breed;
        if ((!row.breed || row.breed === "Thoroughbred") && h.formfav_code === "gallops") {
          const inferred = inferPublicBreed({
            code: "gallops",
            storedBreed: breed || row.breed,
            sireStallionBreed: null,
            damSireStallionBreed: null,
          });
          if (inferred === "Quarter Horse") row.breed = inferred;
        }
        const pedigree = pedigreeOf(h, String(h.name ?? row.name));
        if (!row.sire && pedigree.sire) row.sire = pedigree.sire;
        if (!row.dam && pedigree.dam) row.dam = pedigree.dam;
        if (!row.damSire && pedigree.damSire) row.damSire = pedigree.damSire;
        if (!row.communityHorseId && typeof h.community_horse_id === "string") row.communityHorseId = h.community_horse_id;
        if (!row.racingHorseId && typeof h.racing_horse_id === "string") row.racingHorseId = h.racing_horse_id;
        // Owned horses lead with their own name (the owner's spelling).
        if (list.kind === "owned") row.name = String(h.name ?? row.name);
        row.lists.push(list);
      };
      for (const h of (mine.data ?? []) as any[]) add(h, { kind: "owned", id: h.id, role: "lead" }, { coverImageId: h.cover_image_id });
      sharedRows.forEach((h) => activeOwners.has(String(h.owner_id)) && add(h, { kind: "owned", id: h.id, role: "coowner" }, { coverImageId: h.cover_image_id }));
      // Virtual horses only when linked to race data (otherwise there is nothing to show here).
      for (const h of (personal.data ?? []) as any[]) if (h.formfav_key) add(h, { kind: "personal", id: h.id, source: h.source });
      for (const h of (stableHorses.data ?? []) as any[])
        if (h.formfav_key) add(h, { kind: "stable", id: h.id, source: h.source, stableId: h.stable_id, stableName: stables.get(h.stable_id) ?? "Stable" });

      const order = { owned: 0, personal: 1, stable: 2 } as const;
      const watchRows = [...rows.values()];
      const [ownedPedigree, racingPedigree] = await Promise.all([
        ownerPedigreeById(watchRows.map((row) => row.communityHorseId ?? "").filter(Boolean)),
        racingPedigreeById(watchRows.map((row) => row.racingHorseId ?? "").filter(Boolean)),
      ]);
      for (const row of watchRows) {
        const pedigree = (row.communityHorseId && ownedPedigree.get(row.communityHorseId))
          || (row.racingHorseId && racingPedigree.get(row.racingHorseId))
          || null;
        if (!pedigree) continue;
        if (!row.sire) row.sire = pedigree.sire;
        if (!row.dam) row.dam = pedigree.dam;
        if (!row.damSire) row.damSire = pedigree.damSire;
      }
      const communityIds = watchRows.map((row) => row.communityHorseId ?? "").filter(Boolean);
      const ownedBreeds = communityIds.length
        ? await supabase.from("owner_horses").select("id,breed").in("id", communityIds)
        : { data: [] as Array<{ id: string; breed: string | null }>, error: null };
      const breedByHorse = new Map((ownedBreeds.data ?? []).map((row) => [String(row.id), breedLabelFromRacing(row.breed) || String(row.breed ?? "")]));
      await Promise.all(watchRows.map(async (row) => {
        const ownedBreed = row.communityHorseId ? breedByHorse.get(row.communityHorseId) : "";
        if (ownedBreed) row.breed = ownedBreed;
        if (!row.raceData || namedBreed(row.breed) === "Quarter Horse") return;
        const facts = await loadStoredPublicHorseFacts(row.raceData.code, row.raceData.name).catch(() => null);
        const inferred = inferPublicBreed({
          code: row.raceData.code,
          storedBreed: ownedBreed || facts?.breed || row.breed,
          sireStallionBreed: null,
          damSireStallionBreed: null,
        });
        if (inferred) row.breed = inferred;
      }));
      const deadline = Date.now() + HISTORY_ENRICH_BUDGET_MS;
      const building = idx.indexStatus().building;
      const horses = await mapLimit([...rows.values()], HISTORY_CONCURRENCY, async (r) => {
        const filled = r.raceData
          ? building
            ? { race: idx.raceStatus(r.raceData.name, r.raceData.code), timedOut: false }
            : await raceWithHistory(r.raceData.name, r.raceData.code, deadline - Date.now())
          : { race: null, timedOut: false };
        const { communityHorseId: _communityHorseId, racingHorseId: _racingHorseId, ...shown } = r;
        return {
          ...shown,
          lists: r.lists.sort((a, b) => order[a.kind] - order[b.kind]),
          race: filled.race,
        };
      });
      sortWatchHorses(horses);
      const seenName = new Set<string>();
      const picked: typeof horses = [];
      const named = [...horses].sort((a, b) => Number(b.linked) - Number(a.linked) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
      for (const horse of named) {
        if (isPlaceholderHorseName(horse.name)) continue;
        const folded = foldPickerName(horse.name);
        if (!folded || seenName.has(folded)) continue;
        seenName.add(folded);
        picked.push(horse);
      }
      sortWatchHorses(picked);
      warmRaceWatchHistory(id, picked);
      return picked;
      };
      // A first index build must not freeze a half-filled horse list into the 20s cache.
      const picked = status.building ? await loadWatch() : await rememberUser(id, "race-watch", loadWatch);
      res.set("Server-Timing", `race-watch;dur=${Date.now() - started}`);
      res.json({ horses: picked, ...meta });
    } catch {
      unavailable(res);
    }
  }),
);
router.get(
  "/notes",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("racing_notes")
      .select("id,title,body,updated_at")
      .eq("user_id", userId(req))
      .order("updated_at", { ascending: false })
      .limit(100);
    if (error) return unavailable(res);
    res.json({ notes: data ?? [] });
  }),
);
function noteInput(body: any) {
  if (typeof body?.body !== "string" || body.body.length > 4000)
    throw new Error("invalid_note");
  return { title: text(body?.title, 120), body: body.body };
}
router.post(
  "/notes",
  asyncRoute(async (req, res) => {
    let input;
    try {
      input = noteInput(req.body);
    } catch {
      return res
        .status(400)
        .json({ error: "Enter a note title and up to 4,000 characters." });
    }
    const { data, error } = await supabase
      .from("racing_notes")
      .insert({ ...input, user_id: userId(req) })
      .select("id,title,body,updated_at")
      .single();
    if (error) return unavailable(res);
    forgetUserKey(userId(req), "racing-summary");
    res.status(201).json({ note: data });
  }),
);
router.patch(
  "/notes/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id))
      return res.status(404).json({ error: "Note not found." });
    let input;
    try {
      input = noteInput(req.body);
    } catch {
      return res
        .status(400)
        .json({ error: "Enter a note title and up to 4,000 characters." });
    }
    const { data, error } = await supabase
      .from("racing_notes")
      .update({ ...input, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("user_id", userId(req))
      .select("id,title,body,updated_at")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Note not found." });
    forgetUserKey(userId(req), "racing-summary");
    res.json({ note: data });
  }),
);
router.post(
  "/notes/:id/remove",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id))
      return res.status(404).json({ error: "Note not found." });
    const { data, error } = await supabase
      .from("racing_notes")
      .delete()
      .eq("id", req.params.id)
      .eq("user_id", userId(req))
      .select("id")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Note not found." });
    forgetUserKey(userId(req), "racing-summary");
    res.json({ ok: true });
  }),
);
/** Racing alerts reach the bell, on-screen cards and (with notifications on) devices; email isn't sent yet. */
const delivery = { deliveryAvailable: true, emailAvailable: false };
const keys = [
  "entry_alerts",
  "workout_alerts",
  "result_alerts",
  "email_enabled",
] as const;
router.get(
  "/preferences",
  asyncRoute(async (req, res) => {
    const id = userId(req);
    const started = Date.now();
    try {
      const body = await rememberUser(id, "racing-preferences", async () => {
        const { data, error } = await supabase
          .from("racing_preferences")
          .select(keys.join(","))
          .eq("user_id", id)
          .maybeSingle();
        if (error) throw new Error("preferences_unavailable");
        const values = data as unknown as Record<string, unknown> | null;
        // No saved choice = racing alerts and email on. A saved false stays off.
        return {
          preferences: Object.fromEntries(
            keys.map((k) => [k, values ? values[k] === true : true]),
          ),
          ...delivery,
        };
      });
      res.set("Server-Timing", `racing-preferences;dur=${Date.now() - started}`);
      res.json(body);
    } catch {
      unavailable(res);
    }
  }),
);
router.patch(
  "/preferences",
  asyncRoute(async (req, res) => {
    if (!keys.every((k) => typeof req.body?.[k] === "boolean"))
      return res.status(400).json({ error: "Choose valid alert preferences." });
    const preferences = Object.fromEntries(keys.map((k) => [k, req.body[k]]));
    const { error } = await supabase
      .from("racing_preferences")
      .upsert(
        {
          ...preferences,
          user_id: userId(req),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" },
      );
    if (error) return unavailable(res);
    forgetUserKey(userId(req), "racing-preferences");
    res.json({ preferences, ...delivery });
  }),
);

// ----- Following on the linked racing data (horses, people, a horse's family) -----
// Rows: racing_follows (202611190004_racing_follows.sql). Alerts are sent by lib/racingAlerts.ts.
const followKinds = ["horse", "family", "person"] as const;
const followFailures: Record<string, [number, string]> = {
  unknown_target: [404, "That horse or person isn't on Stayblz racing pages yet."],
  too_many_follows: [409, "You can follow up to 300 horses, people and families. Unfollow some first."],
  invalid_kind: [400, "Choose a horse, a family or a person to follow."],
};
router.get(
  "/follows",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.rpc("racing_follows_list", { p_user: userId(req) });
    if (error) return res.status(503).json({ error: "Your follows are temporarily unavailable. Please try again." });
    res.set("Cache-Control", "no-store");
    res.json({ follows: Array.isArray(data) ? data : [] });
  }),
);
router.get(
  "/follows/state",
  asyncRoute(async (req, res) => {
    const id = req.query.id;
    if (!isUuid(id)) return res.status(400).json({ error: "Choose a horse or person." });
    const { data, error } = await supabase.rpc("racing_follow_state", { p_user: userId(req), p_target: id });
    if (error) return res.status(503).json({ error: "Follow status is temporarily unavailable." });
    res.set("Cache-Control", "no-store");
    res.json({ state: data });
  }),
);
router.post(
  "/follows",
  asyncRoute(async (req, res) => {
    const { kind, id, on } = req.body ?? {};
    if (!followKinds.includes(kind) || !isUuid(id) || typeof on !== "boolean")
      return res.status(400).json({ error: "Choose a horse, a family or a person to follow." });
    const { data, error } = await supabase.rpc("racing_follow_set", { p_user: userId(req), p_kind: kind, p_target: id, p_on: on });
    if (error) {
      const message = String(error.message ?? "");
      const known = Object.keys(followFailures).find((key) => message.includes(key));
      if (known) return res.status(followFailures[known][0]).json({ error: followFailures[known][1] });
      return res.status(503).json({ error: "Your follow could not be saved. Please try again." });
    }
    if (kind === "horse" && on) {
      queueHorseDiscovery({ actor: userId(req), verb: "followed", racingId: id });
      noteHorseFollowed(userId(req));
      void noteHorseFollowedBy(userId(req), id).catch(() => undefined);
    }
    res.json({ state: data });
  }),
);
export default router;
