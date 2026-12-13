import { Router, type Request } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid } from "../middleware/stable";
import { featureGate } from "../lib/features";
import { supabase } from "../lib/supabase";
import {
  ADAPTERS,
  ROSTER_AGENT,
  crawlDecision,
  hostAllowed,
  monthlyReport,
  parseRosterCsv,
  photoCredit,
  planRoster,
  readHtmlRoster,
  robotsAllow,
  sourceCredit,
  type ListedStallion,
  type RosterPlan,
} from "../lib/stallionRoster";
import { featureOn } from "../lib/features";
import { regionCode } from "../lib/stallionImport";
import { linkPlatformFarm } from "../lib/stallionFarms";

const me = (req: Request) => (req as AuthenticatedRequest).user;

export const stallionRosterAdmin = Router();
stallionRosterAdmin.use(requireAuth, requireRole("admin"), featureGate("stallionImporter"));

stallionRosterAdmin.get(
  "/sources",
  asyncRoute(async (_req, res) => {
    const { data } = await supabase.from("stallion_roster_sources").select("id,farm,roster_url,adapter,enabled,terms_ok,last_run,last_error").order("farm");
    res.json({ sources: data ?? [] });
  }),
);

stallionRosterAdmin.post(
  "/sources",
  asyncRoute(async (req, res) => {
    const farm = typeof req.body?.farm === "string" ? req.body.farm.trim().slice(0, 80) : "";
    const adapter = req.body?.adapter;
    const rosterUrl = typeof req.body?.rosterUrl === "string" ? req.body.rosterUrl.trim() : "";
    if (!farm || !ADAPTERS.includes(adapter)) return res.status(400).json({ error: "A farm source needs a name and an adapter." });
    if (rosterUrl && !hostAllowed(rosterUrl)) return res.status(400).json({ error: "That roster site isn't one Stayblz fetches." });
    const { data, error } = await supabase
      .from("stallion_roster_sources")
      .insert({
        farm,
        roster_url: rosterUrl,
        adapter,
        selectors: req.body?.selectors && typeof req.body.selectors === "object" ? req.body.selectors : {},
        enabled: req.body?.enabled === true,
        terms_ok: req.body?.termsOk === true,
      })
      .select("id,farm,adapter")
      .single();
    if (error || !data) return res.status(409).json({ error: "That farm source is already listed." });
    res.status(201).json({ source: data });
  }),
);

stallionRosterAdmin.post(
  "/csv",
  asyncRoute(async (req, res) => {
    const csv = typeof req.body?.csv === "string" ? req.body.csv : "";
    const source = typeof req.body?.source === "string" ? req.body.source.trim().slice(0, 80) : "";
    if (!csv || !source) return res.status(400).json({ error: "Upload a verified CSV and name the farm." });
    const parsed = parseRosterCsv(csv);
    const existing = await listedFor(source);
    const plan = planRoster(existing, parsed.rows, source);
    const written = await applyPlan(plan, source, me(req).id);
    const targets = await indexTargets();
    const found = { quarter_horse: parsed.rows.filter((row) => row.breed === "quarter_horse").length, thoroughbred: parsed.rows.filter((row) => row.breed === "thoroughbred").length };
    const report = monthlyReport(
      { ...plan, added: written.added, changed: written.changed, notListed: written.notListed },
      parsed.skipped + written.failed,
      targets,
      found,
    );
    await supabase.from("stallion_roster_runs").insert({
      added: report.added,
      changed: report.changed,
      not_listed: report.notListed,
      failed: report.failed,
      report,
    });
    res.json({ report, credits: parsed.rows.slice(0, 20).map((row) => ({ source: sourceCredit(row.farm), photo: row.photoOk ? photoCredit(row.farm) : "" })) });
  }),
);

stallionRosterAdmin.post(
  "/sources/:id/run",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "That source isn't available." });
    const { data } = await supabase.from("stallion_roster_sources").select("id,farm,roster_url,adapter,selectors,enabled,terms_ok").eq("id", req.params.id).maybeSingle();
    if (!data) return res.status(404).json({ error: "That source isn't available." });
    const outcome = await runSource(data, me(req).id);
    res.json(outcome);
  }),
);

stallionRosterAdmin.get(
  "/report",
  asyncRoute(async (_req, res) => {
    const [{ data: runs }, { data: targets }, { data: queue }] = await Promise.all([
      supabase.from("stallion_roster_runs").select("id,added,changed,not_listed,failed,report,created_at").order("created_at", { ascending: false }).limit(12),
      supabase.from("stallion_index_targets").select("breed,label,total"),
      supabase.from("stallion_index_names").select("id,breed,name,reason").order("name").limit(200),
    ]);
    res.json({ runs: runs ?? [], targets: targets ?? [], queue: queue ?? [] });
  }),
);

stallionRosterAdmin.patch(
  "/index",
  asyncRoute(async (req, res) => {
    const breed = req.body?.breed === "thoroughbred" ? "thoroughbred" : req.body?.breed === "quarter_horse" ? "quarter_horse" : "";
    const name = typeof req.body?.name === "string" ? req.body.name.trim().slice(0, 80) : "";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 300) : "";
    if (!breed || !name) return res.status(400).json({ error: "Say the breed and the stallion's name." });
    const { data, error } = await supabase
      .from("stallion_index_names")
      .upsert({ breed, name, reason, updated_at: new Date().toISOString() }, { onConflict: "breed,name" })
      .select("id,breed,name,reason")
      .single();
    if (error || !data) return res.status(503).json({ error: "That index name couldn't be saved." });
    res.json({ name: data });
  }),
);

stallionRosterAdmin.patch(
  "/stallions/:id/photo",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id) || typeof req.body?.hidden !== "boolean") return res.status(400).json({ error: "Say whether this photo should come down." });
    const { data, error } = await supabase.from("stallions").update({ photo_hidden: req.body.hidden }).eq("id", req.params.id).select("id,photo_hidden").maybeSingle();
    if (error || !data) return res.status(404).json({ error: "That stallion isn't available." });
    res.json({ id: data.id, photoHidden: data.photo_hidden });
  }),
);

async function listedFor(source: string): Promise<ListedStallion[]> {
  const { data } = await supabase.from("stallions").select("id,name,foaled_year,claimed,source,fee_cents,region,season_year,pedigree").eq("source", source).limit(5000);
  return (data ?? []).map((row) => ({
    id: row.id as string,
    name: row.name as string,
    sire: ((row.pedigree as { s?: string } | null)?.s) ?? "",
    year: row.foaled_year ? String(row.foaled_year) : "",
    claimed: row.claimed === true,
    source: (row.source as string) || source,
    fee: row.fee_cents == null ? "" : String(Math.round(Number(row.fee_cents) / 100)),
    location: (row.region as string) || "",
    season: row.season_year ? String(row.season_year) : "",
  }));
}

async function applyPlan(plan: RosterPlan, source: string, actorId: string) {
  const added = [];
  let failed = 0;
  for (const row of plan.added) {
    const id = await insertUnclaimed(row, source, actorId);
    if (id) added.push(row);
    else failed += 1;
  }
  const changed = [];
  for (const item of plan.changed) {
    const { data, error } = await supabase.from("stallions").update({
      fee_cents: dollars(item.row.fee),
      source,
      source_url: httpsOrEmpty(item.row.sourceUrl),
      photo_credit: item.row.photoOk ? photoCredit(item.row.farm) : "",
      photo_embed_url: httpsOrEmpty(item.row.photoEmbedUrl),
      listing_state: "listed",
    }).eq("id", item.id).eq("claimed", false).select("id");
    if (error || !data?.length) failed += 1;
    else changed.push(item);
  }
  const notListed = [];
  for (const missing of plan.notListed) {
    const { data, error } = await supabase.from("stallions").update({ listing_state: "not_currently_listed" }).eq("id", missing.id).eq("claimed", false).select("id");
    if (error || !data?.length) failed += 1;
    else notListed.push(missing);
  }
  return { added, changed, notListed, failed };
}

function httpsOrEmpty(value: string) {
  return /^https?:\/\//i.test(value) ? value : "";
}

function placeOf(state: string) {
  const region = regionCode(state);
  const usable = /^[A-Z]{2}(-[A-Z]{2})?$/.test(region) ? region : "US";
  const location = state.trim().slice(0, 80) || usable;
  return { region: usable, location: location.slice(0, 80) };
}

/** A roster name that is not already listed becomes an unclaimed farm stallion. A claimed listing is never written. */
async function insertUnclaimed(row: RosterPlan["added"][number], source: string, actorId: string) {
  const farmName = (row.farm || source).slice(0, 80);
  const place = placeOf(row.state);
  let farmId: string | null = null;
  try {
    farmId = await linkPlatformFarm(actorId, { name: farmName, location: place.location, region: place.region, phone: "", email: "", website: "" }, false);
  } catch {
    farmId = null;
  }
  const year = Number(row.year);
  const { data, error } = await supabase.from("stallions").insert({
    owner_id: null,
    owner_name: "",
    owner_confirmed_at: null,
    claimed: false,
    posted_by: actorId,
    acquired_by_claim: false,
    farm_id: farmId,
    farm: farmName,
    status: "published",
    published_at: new Date().toISOString(),
    name: row.name.slice(0, 60),
    breed: row.breed,
    foaled_year: year >= 1900 && year <= 2100 ? year : null,
    color: row.color.slice(0, 30),
    location: place.location,
    region: place.region,
    season_year: new Date().getFullYear(),
    fee_cents: dollars(row.fee),
    pedigree: { s: row.sire, d: row.dam },
    source,
    source_url: httpsOrEmpty(row.sourceUrl),
    source_updated_at: new Date().toISOString(),
    photo_credit: row.photoOk ? photoCredit(farmName) : "",
    photo_embed_url: httpsOrEmpty(row.photoEmbedUrl),
    listing_state: "listed",
  }).select("id").single();
  if (error || !data) return null;
  return data.id as string;
}

function dollars(fee: string) {
  const amount = Number(fee.replace(/[^0-9.]/g, ""));
  return Number.isFinite(amount) && fee ? Math.round(amount * 100) : null;
}

async function indexTargets() {
  const { data } = await supabase.from("stallion_index_targets").select("breed,total");
  const totals = { quarter_horse: 202, thoroughbred: 1209 };
  for (const row of data ?? []) {
    if (row.breed === "quarter_horse") totals.quarter_horse = Number(row.total);
    if (row.breed === "thoroughbred") totals.thoroughbred = Number(row.total);
  }
  return totals;
}

export async function runSource(source: { id: string; farm: string; roster_url: string; adapter: string; selectors: unknown; enabled: boolean; terms_ok: boolean }, _actor: string) {
  const decision = crawlDecision(source);
  if (decision) {
    await supabase.from("stallion_roster_sources").update({ last_error: decision, last_run: new Date().toISOString() }).eq("id", source.id);
    return { skipped: decision };
  }
  try {
    const page = await politeGet(source.roster_url);
    const names = source.adapter === "html" ? readHtmlRoster(page, (source.selectors as { item: string; name: string }) || { item: "article", name: "h2" }) : [];
    await supabase.from("stallion_roster_sources").update({ last_error: null, last_run: new Date().toISOString() }).eq("id", source.id);
    return { fetched: names.length, names };
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 200) : "The roster could not be read.";
    await supabase.from("stallion_roster_sources").update({ last_error: message, last_run: new Date().toISOString() }).eq("id", source.id);
    return { skipped: message };
  }
}

const lastHit = new Map<string, number>();

async function politeGet(url: string) {
  const host = new URL(url).hostname;
  const wait = 2000 - (Date.now() - (lastHit.get(host) ?? 0));
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastHit.set(host, Date.now());
  const robotsUrl = new URL("/robots.txt", url).toString();
  const robots = await fetch(robotsUrl, { headers: { "User-Agent": ROSTER_AGENT }, signal: AbortSignal.timeout(15000) });
  const robotsBody = robots.ok || robots.status === 404 ? await robots.text() : null;
  if (!robotsAllow(robotsBody, robots.status, new URL(url).pathname)) throw new Error("robots.txt disallows this roster");
  const page = await fetch(url, { headers: { "User-Agent": ROSTER_AGENT }, signal: AbortSignal.timeout(20000) });
  if (!page.ok) throw new Error(`roster HTTP ${page.status}`);
  return page.text();
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startStallionRoster() {
  if (timer || process.env.NODE_ENV === "test" || !featureOn("stallionImporter")) return false;
  const run = () => {
    void (async () => {
      const { data } = await supabase.from("stallion_roster_sources").select("id,farm,roster_url,adapter,selectors,enabled,terms_ok,last_run").eq("enabled", true);
      const due = (data ?? []).filter((source) => !source.last_run || Date.now() - Date.parse(source.last_run as string) > 28 * 86400000);
      for (const source of due) await runSource(source as Parameters<typeof runSource>[0], "00000000-0000-4000-8000-000000000000").catch(() => undefined);
    })().catch(() => undefined);
  };
  timer = setInterval(run, 24 * 60 * 60_000);
  timer.unref?.();
  return true;
}
