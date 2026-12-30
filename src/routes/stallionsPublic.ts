import { Router, type Request, type Response } from "express";
import { optionalAuth, type AuthenticatedRequest } from "../middleware/auth";
import { isUuid } from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { dropFreshPrefix, fillFresh, remember } from "../lib/freshCache";
import { clearStallionDirectoryTables, directoryPageCacheReady, directoryViewerFlags, loadStallionDirectoryFast, warmPublicRunnerCounts } from "../lib/stallionDirectoryLoad";
import { yieldLoop } from "../lib/yieldLoop";
import { supabase } from "../lib/supabase";
import { roleRank } from "../lib/accounts";
import { horseName, mareInput, pedigreeInput, searchInput, stallionKey, StallionInputError } from "../lib/stallionInput";
import { matingReport, quickMatch, type MareForMating, type StallionForMating } from "../lib/stallionMating";
import { MARE_DEPTH, STALLION_DEPTH, nameKey, type Pedigree } from "../lib/stallionPedigree";
import { cleanGenetics } from "../lib/stallionGenetics";
import { visitorAddress } from "../lib/clientAddress";
import { siteOrigin } from "../lib/site";
import { mediaRoutes } from "./stallionFiles";
import { mountPublicBreedingReport } from "./breedingReports";

/**
 * Stayblz Stallions, public side (/api/public/stallions): the directory, a stallion's page, compare, the mating check
 * and the files on published stallions. No sign-in needed, so owners can share their stallion's page anywhere; signed-in
 * visitors also see what they saved. Breeding requests, saves and listing live in routes/stallions.ts (signed in).
 */
const router = Router();
router.use(optionalAuth);

const viewer = (req: Request) => (req as Partial<AuthenticatedRequest>).user ?? null;
const staff = (req: Request) => {
  const u = viewer(req);
  return !!u && roleRank(u.role) >= roleRank("admin");
};
// Signed-in people are counted by account, guests by address (a null key would skip the limit altogether).
const perPerson = (req: Request) => viewer(req)?.id ?? `ip:${visitorAddress(req)}`;
const readLimit = authLimit("stallions-read", 300, 60_000);
const checkLimit = authLimit("stallions-check", 40, 5 * 60_000, perPerson);

export const STALLIONS_SETUP =
  "Stayblz Stallions isn't set up on this database yet: run migrations 202611220001_stallions.sql and 202612110003_unclaimed_stallions.sql in the Supabase SQL Editor.";
/** Missing tables/functions = the migration hasn't been run; anything else is a temporary problem. */
export function stallionsDown(res: Response, error?: { code?: string; message?: string } | null) {
  if (error) console.error(`[stallions] ${res.req?.method} ${res.req?.originalUrl}: ${error.code ?? "?"} ${error.message ?? ""}`);
  if (error && ["PGRST202", "PGRST205", "42883", "42P01"].includes(error.code ?? "")) {
    console.error(`[stallions] ${STALLIONS_SETUP}`);
    return res.status(503).json({ error: STALLIONS_SETUP, code: "setup_database" });
  }
  // A link to a record that's gone (e.g. a racing record picked before an admin removed it): the form can fix that.
  if (error?.code === "23503")
    return res.status(400).json({ error: "A racing record you picked is no longer in Stayblz. Pick it again or clear it." });
  return res.status(503).json({ error: "Stayblz Stallions is temporarily unavailable. Please try again." });
}

async function rpc<T = any>(name: string, args: Record<string, unknown>): Promise<{ data: T | null; error: any }> {
  const { data, error } = await supabase.rpc(name, args);
  return { data: (data ?? null) as T | null, error };
}

export async function loadProfile(id: string, viewerId: string | null, isStaff: boolean) {
  return rpc<any>("stallion_profile", { p_id: id, p_viewer: viewerId, p_staff: isStaff });
}

export function dropStallionDirectoryCache() {
  dropFreshPrefix("stallions:");
  clearStallionDirectoryTables();
}

const DIRECTORY_CACHE = { ttlMs: 5 * 60_000, staleMs: 30 * 60_000, timeoutMs: 12_000, keepLast: true };

function directoryQueryKey(q: ReturnType<typeof searchInput>) {
  return JSON.stringify(q);
}

async function loadGuestDirectory(q: ReturnType<typeof searchInput>) {
  try {
    const page = await loadStallionDirectoryFast("", q);
    return {
      ...page,
      stallions: page.stallions.map((s: any) => ({ ...s, photoUrl: photoUrl(s.cover, s.photo) })),
    };
  } catch {
    const [found, facets] = await Promise.all([
      rpc<any>("stallions_search", { p_viewer: null, p_q: q }),
      q.page === "0" ? rpc("stallions_facets", {}) : Promise.resolve({ data: null, error: null }),
    ]);
    if (found.error) throw found.error;
    const page = found.data ?? { stallions: [], total: 0, more: false };
    return {
      ...page,
      stallions: page.stallions.map((s: any) => ({ ...s, photoUrl: photoUrl(s.cover, s.photo) })),
      facets: facets.data ?? undefined,
    };
  }
}

/** Fill the guest directory answers visitors open first, including breed filters and page 2. */
export async function warmStallionDirectory() {
  await warmPublicRunnerCounts();
  const queries = [
    searchInput({}),
    searchInput({ breed: "thoroughbred" }),
    searchInput({ breed: "quarter_horse" }),
    searchInput({ breed: "quarter_horse", discipline: "racing" }),
    searchInput({ page: "1" }),
  ];
  for (const q of queries) {
    await fillFresh(`stallions::${directoryQueryKey(q)}`, () => loadGuestDirectory(q));
    await yieldLoop();
  }
}

/** The public directory. The startup warm-up fills the same saved answer a guest gets. */
export async function stallionDirectory(who: string, q: ReturnType<typeof searchInput>) {
  const queryKey = directoryQueryKey(q);
  const loadFor = (viewer: string) => async () => {
    if (!viewer) return loadGuestDirectory(q);
    try {
      const page = await loadStallionDirectoryFast(viewer, q);
      return {
        ...page,
        stallions: page.stallions.map((s: any) => ({ ...s, photoUrl: photoUrl(s.cover, s.photo) })),
      };
    } catch {
      const [found, facets] = await Promise.all([
        rpc<any>("stallions_search", { p_viewer: viewer || null, p_q: q }),
        q.page === "0" ? rpc("stallions_facets", {}) : Promise.resolve({ data: null, error: null }),
      ]);
      if (found.error) throw found.error;
      const page = found.data ?? { stallions: [], total: 0, more: false };
      return {
        ...page,
        stallions: page.stallions.map((s: any) => ({ ...s, photoUrl: photoUrl(s.cover, s.photo) })),
        facets: facets.data ?? undefined,
      };
    }
  };
  // The saved-only filter is per viewer. Other queries reuse the guest page, then
  // overlay this viewer's saved/mine flags from the shared tables.
  // Do not save a page built before runner counts exist. The next read fills the real counts.
  if (who && q.saved) {
    return directoryPageCacheReady()
      ? remember(`stallions:${who}:${queryKey}`, DIRECTORY_CACHE, loadFor(who))
      : loadFor(who)();
  }
  const shared = directoryPageCacheReady()
    ? await remember(`stallions::${queryKey}`, DIRECTORY_CACHE, loadFor(""))
    : await loadFor("")();
  if (!who) return shared;
  const flags = await directoryViewerFlags(who);
  return {
    ...shared,
    stallions: (shared.stallions as Array<Record<string, unknown>>).map((card) => ({
      ...card,
      saved: flags.savedIds.has(String(card.id)),
      mine: flags.mineIds.has(String(card.id)),
    })),
  };
}

/* ---------- Directory ---------- */

/** The cover as a full address, so it works on other websites too (a video shows its still frame); null without one. */
function photoUrl(cover: { id: string; kind: string; poster: boolean } | null, external?: { url?: string } | null) {
  if (cover && !(cover.kind === "video" && !cover.poster))
    return `${siteOrigin()}/api/public/stallions/media/${cover.id}${cover.kind === "video" ? "/poster" : ""}`;
  return typeof external?.url === "string" && external.url ? external.url : null;
}

router.get(
  "/",
  readLimit,
  asyncRoute(async (req, res) => {
    const q = searchInput(req.query as Record<string, unknown>);
    const who = viewer(req)?.id ?? "";
    try {
      const body = await stallionDirectory(who, q);
      // A page built before runner counts exist shows 0 runners. Do not let a browser or CDN keep it.
      res.set(
        "Cache-Control",
        directoryPageCacheReady()
          ? "public, max-age=60, stale-while-revalidate=300"
          : "no-store",
      );
      res.set("Vary", "Authorization, Cookie");
      res.json(body);
    } catch (error) {
      return stallionsDown(res, error as { code?: string; message?: string });
    }
  }),
);

/** GET /farms/:id — the farm's contact details and the stallions standing there. */
router.get(
  "/farms/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Farm not found." });
    const page = typeof req.query.page === "string" && /^\d+$/.test(req.query.page) ? Number(req.query.page) : 0;
    const { data, error } = await rpc("stallion_farm_page", {
      p_id: req.params.id,
      p_viewer: viewer(req)?.id ?? null,
      p_staff: staff(req),
      p_page: page,
    });
    if (error) return stallionsDown(res, error);
    if (!data) return res.status(404).json({ error: "Farm not found." });
    res.json({ farm: data });
  }),
);

/** GET /compare?ids=a,b,c — up to three stallions side by side. */
router.get(
  "/compare",
  readLimit,
  asyncRoute(async (req, res) => {
    const ids = [...new Set(String(req.query.ids ?? "").split(",").map((s) => s.trim()).filter(isUuid))].slice(0, 3);
    if (!ids.length) return res.status(400).json({ error: "Choose up to three stallions to compare." });
    const results = await Promise.all(ids.map((id) => loadProfile(id, viewer(req)?.id ?? null, staff(req))));
    const failed = results.find((r) => r.error);
    if (failed) return stallionsDown(res, failed.error);
    res.json({ stallions: results.map((r) => r.data).filter(Boolean) });
  }),
);

/** Escape `%`, `_`, and `\` so a typed stallion name is matched as text. */
function likeText(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * GET /by-name?name=&breed= — published stallions whose name matches after case, spacing, and a country suffix.
 * Used by horse pages. A miss is `{ listed: false, stallion: null, matches: [] }`, not 404, so a missing listing
 * is distinct from an unknown route. `/:id` stays unchanged.
 */
router.get(
  "/by-name",
  readLimit,
  asyncRoute(async (req, res) => {
    const name = typeof req.query.name === "string" ? req.query.name.replace(/\s+/g, " ").trim().slice(0, 60) : "";
    const breed = typeof req.query.breed === "string" ? req.query.breed.trim().toLowerCase().slice(0, 40) : "";
    if (!name) return res.status(400).json({ error: "Type a stallion name." });
    const key = stallionKey(name);
    if (!key) return res.json({ name, listed: false, stallion: null, matches: [] });
    const stripped = name.replace(/\s*\([A-Za-z]{2,3}\)\s*$/, "").replace(/\s+/g, " ").trim();
    const prefix = likeText(stripped);
    try {
      const [exact, suffixed] = await Promise.all([
        supabase.from("stallions").select("id, name, breed, status").eq("status", "published").ilike("name", prefix),
        supabase.from("stallions").select("id, name, breed, status").eq("status", "published").ilike("name", `${prefix} (%)`),
      ]);
      if (exact.error || suffixed.error) return stallionsDown(res, exact.error ?? suffixed.error);
      const seen = new Set<string>();
      const rows = [...(exact.data ?? []), ...(suffixed.data ?? [])].filter((row) => {
        if (!row?.id || seen.has(row.id) || stallionKey(row.name) !== key) return false;
        seen.add(row.id);
        return true;
      });
      const preferred = breed ? rows.filter((row) => row.breed === breed) : [];
      const chosen = preferred.length ? preferred : rows;
      const profiles = [];
      for (const row of chosen.slice(0, 5)) {
        const loaded = await loadProfile(row.id, viewer(req)?.id ?? null, staff(req));
        if (loaded.error) return stallionsDown(res, loaded.error);
        if (loaded.data && loaded.data.status === "published") {
          profiles.push({ ...loaded.data, photoUrl: photoUrl(loaded.data.cover, loaded.data.photo) });
        }
      }
      res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
      res.json({
        name,
        listed: profiles.length > 0,
        stallion: profiles.length === 1 ? profiles[0] : null,
        matches: profiles,
      });
    } catch (error) {
      return stallionsDown(res, error as { code?: string; message?: string });
    }
  }),
);

/** GET /lookup?q=&sex=female|male — horses on public Stayblz racing pages (pick a mare, link a record). */
router.get(
  "/lookup",
  readLimit,
  asyncRoute(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    const sex = req.query.sex === "female" || req.query.sex === "male" ? req.query.sex : "";
    if (q.length < 2) return res.json({ horses: [] });
    const { data, error } = await rpc("stallion_racing_lookup", { p_query: q, p_sex: sex });
    if (error) return stallionsDown(res, error);
    res.json({ horses: data ?? [] });
  }),
);

/**
 * Fills a pedigree from what Stayblz already knows: published stallions' pedigrees and the sire / dam / dam's sire of
 * horses on public racing pages. Never overwrites a name that was typed.
 */
export async function fillPedigree(name: string, start: Pedigree, depth: number) {
  const out: Pedigree = { ...start };
  if (name) out[""] = name;
  const filled: string[] = [];
  const sources = new Set<string>();
  for (let round = 0; round < depth; round++) {
    const wanted = [...new Set(Object.entries(out).filter(([p]) => p.length < depth && (!out[`${p}s`] || !out[`${p}d`])).map(([, n]) => n))].slice(0, 40);
    if (!wanted.length) break;
    const { data, error } = await rpc<any[]>("stallion_known_parents", { p_names: wanted });
    if (error) throw error;
    const known = new Map<string, { pedigree: Pedigree; source: string }>();
    for (const row of data ?? []) {
      const prev = known.get(row.key);
      // A published stallion's own pedigree goes deeper than racing data.
      if (!prev || (prev.source === "racing" && row.source === "stallion")) known.set(row.key, { pedigree: row.pedigree ?? {}, source: row.source });
    }
    let changed = false;
    for (const [path, horse] of Object.entries({ ...out })) {
      if (path.length >= depth) continue;
      const info = known.get(nameKey(horse));
      if (!info) continue;
      for (const [sub, ancestor] of Object.entries(info.pedigree)) {
        const target = `${path}${sub}`;
        if (target.length > depth || out[target] || typeof ancestor !== "string" || !ancestor.trim()) continue;
        out[target] = ancestor.trim().slice(0, 40);
        filled.push(target);
        sources.add(info.source);
        changed = true;
      }
    }
    if (!changed) break;
  }
  delete out[""];
  return { pedigree: out, filled, sources: [...sources] };
}

/** POST /pedigree-fill {name?, pedigree, depth: 4 (stallion) | 3 (mare)} */
router.post(
  "/pedigree-fill",
  checkLimit,
  asyncRoute(async (req, res) => {
    const depth = req.body?.depth === MARE_DEPTH ? MARE_DEPTH : STALLION_DEPTH;
    let start: Pedigree;
    let name = "";
    try {
      start = pedigreeInput(req.body?.pedigree ?? {}, depth);
      name = horseName(req.body?.name ?? "");
    } catch (e) {
      return res.status(400).json({ error: e instanceof StallionInputError ? e.message : "Check the names." });
    }
    if (!name && !Object.keys(start).length) return res.status(400).json({ error: "Type a name first." });
    try {
      res.json(await fillPedigree(name, start, depth));
    } catch (e) {
      stallionsDown(res, e as any);
    }
  }),
);

/* ---------- Mating check ---------- */

/** The mare from the request: a saved one (signed in) or the details typed in. */
async function mareFrom(req: Request, res: Response): Promise<MareForMating | null> {
  const body = req.body ?? {};
  if (body.mareId !== undefined) {
    const me = viewer(req);
    if (!me) {
      res.status(401).json({ error: "Log in to use your saved mares." });
      return null;
    }
    if (!isUuid(body.mareId)) {
      res.status(404).json({ error: "That mare isn't saved any more." });
      return null;
    }
    const { data, error } = await supabase.from("stallion_mares").select("*").eq("id", body.mareId).eq("account_id", me.id).maybeSingle();
    if (error) {
      stallionsDown(res, error);
      return null;
    }
    if (!data) {
      res.status(404).json({ error: "That mare isn't saved any more." });
      return null;
    }
    return { name: data.name, breed: data.breed, pedigree: data.pedigree ?? {}, genetics: cleanGenetics(data.genetics) };
  }
  try {
    const m = mareInput(body.mare ?? {}, { needName: false });
    if (!m.pedigree.s && !m.pedigree.d) {
      res.status(400).json({ error: "Add at least the mare's sire or dam." });
      return null;
    }
    return { name: m.name, breed: m.breed, pedigree: m.pedigree, genetics: m.genetics };
  } catch (e) {
    res.status(400).json({ error: e instanceof StallionInputError ? e.message : "Check the mare's details." });
    return null;
  }
}

const forMating = (p: any): StallionForMating => ({
  id: p.id,
  name: p.name,
  breed: p.breed,
  methods: p.methods ?? [],
  pedigree: p.pedigree ?? {},
  genetics: cleanGenetics(p.genetics),
});

/** POST /matches {mare | mareId, sort?: inbreeding | cross | fee} — the mare against every published stallion. */
router.post(
  "/matches",
  checkLimit,
  asyncRoute(async (req, res) => {
    const mare = await mareFrom(req, res);
    if (!mare) return;
    const breed = req.body?.sameBreed === false ? "" : mare.breed === "other" ? "" : mare.breed;
    const [list, counts] = await Promise.all([
      rpc<any[]>("stallions_for_matching", { p_viewer: viewer(req)?.id ?? null, p_breed: breed }),
      mare.pedigree.s ? rpc<Record<string, any>>("stallion_cross_counts", { p_damsire: mare.pedigree.s }) : Promise.resolve({ data: {}, error: null }),
    ]);
    if (list.error || counts.error) return stallionsDown(res, list.error ?? counts.error);
    const sort = req.body?.sort === "cross" || req.body?.sort === "fee" ? req.body.sort : "inbreeding";
    const rows = (list.data ?? []).map((s) => {
      const { pedigree: _p, genetics: _g, ...card } = s;
      return { stallion: card, ...quickMatch(forMating(s), mare, counts.data ?? {}) };
    });
    rows.sort((a, b) => {
      if (sort === "cross") return (b.cross?.runners ?? 0) - (a.cross?.runners ?? 0) || a.inbreeding - b.inbreeding;
      if (sort === "fee") return (a.stallion.fee ?? Number.MAX_SAFE_INTEGER) - (b.stallion.fee ?? Number.MAX_SAFE_INTEGER);
      const risk = (r: typeof a) => (r.genetics?.level === "danger" ? 1 : 0);
      return risk(a) - risk(b) || a.inbreeding - b.inbreeding || (b.cross?.runners ?? 0) - (a.cross?.runners ?? 0);
    });
    res.json({ mare: { name: mare.name || "Your mare", breed: mare.breed, sire: mare.pedigree.s ?? "", dam: mare.pedigree.d ?? "" }, matches: rows.slice(0, 200), total: rows.length });
  }),
);

/* ---------- Files ---------- */
mediaRoutes(router);

/* ---------- One stallion ---------- */

// One counted view per person (account, or address when signed out) per stallion every 6 hours, so reloading or a
// script can't push a stallion up the "popular" order. Memory only: a restart just starts counting afresh.
const VIEW_WINDOW_MS = 6 * 60 * 60 * 1000;
const lastViews = new Map<string, number>();
function firstViewInWindow(stallionId: string, who: string) {
  const now = Date.now();
  const key = `${stallionId}:${who}`;
  const at = lastViews.get(key);
  if (at !== undefined && now - at < VIEW_WINDOW_MS) return false;
  if (lastViews.size >= 50_000) {
    for (const [k, t] of lastViews) if (now - t >= VIEW_WINDOW_MS) lastViews.delete(k);
    if (lastViews.size >= 50_000) lastViews.clear();
  }
  lastViews.set(key, now);
  return true;
}

mountPublicBreedingReport(router);

router.get(
  "/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Stallion not found." });
    const me = viewer(req)?.id ?? null;
    const isStaff = staff(req);
    let data: any;
    try {
      data = await remember(
        `stallions:profile:${req.params.id}:${me ?? ""}:${isStaff ? "1" : "0"}`,
        { ttlMs: 60_000, staleMs: 5 * 60_000, timeoutMs: 6_000, keepLast: true },
        async () => {
          const loaded = await loadProfile(req.params.id, me, isStaff);
          if (loaded.error) throw loaded.error;
          return loaded.data;
        },
      );
    } catch (error) {
      return stallionsDown(res, error as { code?: string; message?: string });
    }
    if (!data) return res.status(404).json({ error: "This stallion isn't listed any more." });
    // A page visit (the page asks once per visit with ?view=1); counting never slows the page down.
    if (req.query.view === "1" && data.status === "published" && !data.mine && firstViewInWindow(data.id, me ?? `ip:${visitorAddress(req)}`))
      void supabase.rpc("stallion_seen", { p_id: data.id, p_viewer: me }).then(({ error: e }) => e && console.error(`[stallions] view not counted: ${e.code}`));
    res.json({ stallion: data });
  }),
);

/** POST /:id/mating {mare | mareId} — the full check of this stallion with one mare. */
router.post(
  "/:id/mating",
  checkLimit,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Stallion not found." });
    const mare = await mareFrom(req, res);
    if (!mare) return;
    const { data, error } = await loadProfile(req.params.id, viewer(req)?.id ?? null, staff(req));
    if (error) return stallionsDown(res, error);
    if (!data) return res.status(404).json({ error: "This stallion isn't listed any more." });
    try {
      res.json({ report: await matingReport(forMating(data), mare) });
    } catch (e) {
      stallionsDown(res, e as any);
    }
  }),
);

export default router;
