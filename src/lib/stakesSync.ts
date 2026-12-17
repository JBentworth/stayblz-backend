/**
 * Weekly read of official stakes books. A change is a proposal until an admin approves it.
 * Approving writes the nominations race tables, so the track page updates without a deploy.
 * The hub seed stays the fallback link. FEATURE_STAKES_SYNC must be exactly "on".
 */
import { createHash } from "node:crypto";
import tracks from "../data/nominationHubTracks.json";
import { extractPdfText } from "./auction/pdfText";
import { communityStorage } from "./communityStorage";
import { supabase } from "./supabase";
import {
  blockedSourceUrl,
  fieldChanges,
  parseStakesText,
  robotsAllows,
  type StakeFacts,
  type StakePayment,
} from "./stakesSyncParse";

const USER_AGENT = "StayblzBot/1.0 (+https://stayblz-app.com)";
const MAX_BYTES = 8 * 1024 * 1024;
const GAP_MS = process.env.NODE_ENV === "test" ? 0 : 2000;
const lastHit = new Map<string, number>();

export class StakesSyncError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

type SourceRow = {
  id: string;
  track_slug: string;
  url: string;
  source_type: "pdf" | "page";
  title: string;
  active: boolean;
  last_checked_at: string | null;
  last_hash: string | null;
  last_status: string | null;
};

export type FetchResponse = {
  status: number;
  url: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
};

export type StakesFetcher = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<FetchResponse>;

const hubName = (slug: string) => {
  const row = (tracks as { id: string; name: string }[]).find((item) => item.id === slug);
  const stripped = row?.name.replace(/\s+\([^)]*\)\s*$/, "").trim();
  return stripped || slug;
};

function missingTable(error: unknown) {
  const row = error as { code?: string; message?: string };
  return row?.code === "42P01" || /does not exist|schema cache|Could not find the table/i.test(String(row?.message ?? error ?? ""));
}

function fail(error: unknown): never {
  if (error instanceof StakesSyncError) throw error;
  if (missingTable(error)) throw new StakesSyncError(503, "The stakes sync tables aren't set up yet.", "not_ready");
  throw new StakesSyncError(503, "Stakes sync is unavailable.", "unavailable");
}

async function waitTurn(host: string) {
  const last = lastHit.get(host) ?? 0;
  const wait = GAP_MS - (Date.now() - last);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastHit.set(host, Date.now());
}

async function readUrl(fetcher: StakesFetcher, url: string) {
  const host = new URL(url).host;
  await waitTurn(host);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetcher(url, { signal: controller.signal, headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/pdf,*/*" } });
    return response;
  } catch {
    throw new StakesSyncError(502, "That source did not answer.", "fetch_failed");
  } finally {
    clearTimeout(timer);
  }
}

function looksBlocked(status: number, body: string) {
  if (status === 401 || status === 403 || status === 429) return true;
  return /cf-challenge|captcha|just a moment|access denied/i.test(body.slice(0, 4000));
}

function htmlText(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n");
}

async function bodyText(sourceType: string, bytes: Buffer, contentType: string) {
  const pdf = sourceType === "pdf" || /pdf/i.test(contentType) || bytes.subarray(0, 4).toString("latin1") === "%PDF";
  if (pdf) return extractPdfText(bytes, 200_000);
  return htmlText(bytes.toString("utf8")).slice(0, 200_000);
}

export function publicSource(row: SourceRow) {
  return {
    id: row.id,
    trackSlug: row.track_slug,
    url: row.url,
    sourceType: row.source_type,
    title: row.title,
    active: row.active,
    lastCheckedAt: row.last_checked_at,
    lastStatus: row.last_status,
  };
}

export async function listSources() {
  const { data, error } = await supabase.from("stakes_sources").select("*").order("track_slug").order("title");
  if (error) fail(error);
  return (data ?? []).map((row) => publicSource(row as SourceRow));
}

export async function saveSource(input: { id?: string; trackSlug: string; url: string; sourceType: string; title: string; active?: boolean }) {
  const trackSlug = input.trackSlug.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,80}$/.test(trackSlug)) throw new StakesSyncError(400, "The track slug is not a hub id.", "bad_track");
  const blocked = blockedSourceUrl(input.url.trim());
  if (blocked) throw new StakesSyncError(400, blocked, "bad_source");
  if (input.sourceType !== "pdf" && input.sourceType !== "page") throw new StakesSyncError(400, "A source is a pdf or a page.", "bad_type");
  const title = input.title.trim();
  if (!title || title.length > 160) throw new StakesSyncError(400, "Give the source a short title.", "bad_title");
  const row = {
    track_slug: trackSlug,
    url: input.url.trim(),
    source_type: input.sourceType,
    title,
    active: input.active !== false,
    updated_at: new Date().toISOString(),
  };
  const query = input.id
    ? supabase.from("stakes_sources").update(row).eq("id", input.id).select("*").maybeSingle()
    : supabase.from("stakes_sources").insert(row).select("*").maybeSingle();
  const { data, error } = await query;
  if (error || !data) fail(error ?? new Error("missing"));
  return publicSource(data as SourceRow);
}

function day(value: unknown) {
  return typeof value === "string" && value ? value.slice(0, 10) : null;
}

function factsFromRace(race: Record<string, unknown>, deadlines: Record<string, unknown>[]): StakeFacts {
  const estimated = race.purse_estimated_cents != null;
  const payments: StakePayment[] = deadlines
    .slice()
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    .map((row) => ({
      label: String(row.label ?? ""),
      amountCents: row.amount_cents == null ? null : Number(row.amount_cents),
      dueOn: day(row.due_on),
      note: row.amount_note ? String(row.amount_note) : null,
    }));
  return {
    name: String(race.name ?? ""),
    breed: race.eligibility_breed === "quarter_horse" || race.eligibility_breed === "thoroughbred" ? race.eligibility_breed : null,
    conditions: race.eligibility_note ? String(race.eligibility_note) : null,
    distance: race.distance ? String(race.distance) : null,
    raceDate: day(race.race_date_start),
    purseCents: estimated ? Number(race.purse_estimated_cents) : race.purse_added_cents == null ? null : Number(race.purse_added_cents),
    purseEstimated: estimated,
    payee: deadlines[0]?.payable_to_override ? String(deadlines[0].payable_to_override) : null,
    mailTo: deadlines[0]?.how_to_pay ? String(deadlines[0].how_to_pay) : null,
    formUrl: race.form_url ? String(race.form_url) : null,
    payments,
  };
}

async function racesForSource(trackSlug: string, sourceUrl: string) {
  const { data: track, error: trackError } = await supabase.from("nomination_tracks").select("id").eq("slug", trackSlug).maybeSingle();
  if (trackError) fail(trackError);
  if (!track) return [];
  const { data: races, error } = await supabase
    .from("nomination_races")
    .select("*")
    .eq("track_id", track.id)
    .eq("source_url", sourceUrl)
    .neq("status", "archived");
  if (error) fail(error);
  const ids = (races ?? []).map((race) => race.id as string);
  if (!ids.length) return [];
  const { data: deadlines, error: deadlineError } = await supabase.from("nomination_deadlines").select("*").in("race_id", ids);
  if (deadlineError) fail(deadlineError);
  return (races ?? []).map((race) => ({
    key: String(race.series_key || ""),
    facts: factsFromRace(race, (deadlines ?? []).filter((row) => row.race_id === race.id)),
  }));
}

async function replacePending(sourceId: string, rows: Record<string, unknown>[]) {
  const { error: clearError } = await supabase.from("stakes_change_proposals").delete().eq("source_id", sourceId).eq("status", "pending");
  if (clearError) fail(clearError);
  for (const row of rows) {
    const { error } = await supabase.from("stakes_change_proposals").insert(row);
    if (error) fail(error);
  }
}

export async function syncSource(source: SourceRow, fetcher: StakesFetcher) {
  const blocked = blockedSourceUrl(source.url);
  if (blocked) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "blocked", last_error: blocked, updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "blocked" as const, proposals: 0 };
  }
  let target: URL;
  try {
    target = new URL(source.url);
  } catch {
    return { id: source.id, status: "error" as const, proposals: 0 };
  }
  const robotsUrl = `${target.origin}/robots.txt`;
  let robots = "";
  try {
    const robotsResponse = await readUrl(fetcher, robotsUrl);
    robots = robotsResponse.status >= 200 && robotsResponse.status < 300 ? await robotsResponse.text() : "";
    if (looksBlocked(robotsResponse.status, robots)) {
      await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "blocked", last_error: "The site refused the fetch.", updated_at: new Date().toISOString() }).eq("id", source.id);
      return { id: source.id, status: "blocked" as const, proposals: 0 };
    }
  } catch {
    robots = "";
  }
  if (robots && !robotsAllows(robots, target.pathname)) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "robots", last_error: "robots.txt disallows this path.", updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "robots" as const, proposals: 0 };
  }
  const response = await readUrl(fetcher, source.url);
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > MAX_BYTES) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "too_large", updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "too_large" as const, proposals: 0 };
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const preview = bytes.subarray(0, 4000).toString("utf8");
  if (looksBlocked(response.status, preview) || blockedSourceUrl(response.url)) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "blocked", last_error: "The site refused the fetch.", updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "blocked" as const, proposals: 0 };
  }
  if (response.status < 200 || response.status >= 300) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "error", last_error: `HTTP ${response.status}`, updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "error" as const, proposals: 0 };
  }
  if (bytes.length > MAX_BYTES) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "too_large", updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "too_large" as const, proposals: 0 };
  }
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (hash === source.last_hash) {
    await supabase.from("stakes_sources").update({ last_checked_at: new Date().toISOString(), last_status: "unchanged", last_error: null, updated_at: new Date().toISOString() }).eq("id", source.id);
    return { id: source.id, status: "unchanged" as const, proposals: 0 };
  }
  const text = await bodyText(source.source_type, bytes, response.headers.get("content-type") ?? "");
  let storagePath: string | null = null;
  try {
    storagePath = `stakes-sync/${source.id}/${hash.slice(0, 16)}`;
    await communityStorage.upload(storagePath, bytes, response.headers.get("content-type") || "application/octet-stream");
  } catch {
    storagePath = null;
  }
  const { error: snapError } = await supabase.from("stakes_source_snapshots").insert({
    source_id: source.id,
    hash,
    text: text.slice(0, 200_000),
    storage_path: storagePath,
  });
  if (snapError) fail(snapError);
  const parsed = parseStakesText(text);
  const current = await racesForSource(source.track_slug, source.url);
  const seen = new Set(parsed.map((stake) => stake.stakesKey));
  const proposals: Record<string, unknown>[] = [];
  for (const stake of parsed) {
    const { stakesKey: key, lowConfidence, excerpt, page, ...facts } = stake;
    const previous = current.find((race) => race.key === key)?.facts ?? null;
    const changes = fieldChanges(previous, facts);
    if (previous && Object.keys(changes).length === 0) continue;
    proposals.push({
      source_id: source.id,
      track_slug: source.track_slug,
      stakes_key: key,
      kind: previous ? "changed" : "new",
      before: previous ?? {},
      after: facts,
      evidence_excerpt: excerpt,
      evidence_page: page,
      low_confidence: lowConfidence,
    });
  }
  for (const race of current) {
    if (!race.key || seen.has(race.key)) continue;
    proposals.push({
      source_id: source.id,
      track_slug: source.track_slug,
      stakes_key: race.key,
      kind: "removed",
      before: race.facts,
      after: {},
      evidence_excerpt: `${race.facts.name} is no longer in this source.`,
      evidence_page: null,
      low_confidence: false,
    });
  }
  await replacePending(source.id, proposals);
  await supabase.from("stakes_sources").update({
    last_checked_at: new Date().toISOString(),
    last_hash: hash,
    last_status: "ok",
    last_error: null,
    updated_at: new Date().toISOString(),
  }).eq("id", source.id);
  return { id: source.id, status: "ok" as const, proposals: proposals.length };
}

export async function runStakesSync(fetcher: StakesFetcher = fetch as StakesFetcher, onlyId?: string) {
  const { data, error } = await supabase.from("stakes_sources").select("*").eq("active", true);
  if (error) fail(error);
  const sources = ((data ?? []) as SourceRow[]).filter((row) => !onlyId || row.id === onlyId);
  const results = [];
  for (const source of sources) results.push(await syncSource(source, fetcher));
  return { results };
}

function proposalView(row: Record<string, unknown>, source?: { url: string; title: string }) {
  const before = row.before && typeof row.before === "object" && "name" in (row.before as object) ? (row.before as StakeFacts) : null;
  const after = row.after && typeof row.after === "object" && "name" in (row.after as object) ? (row.after as StakeFacts) : null;
  return {
    id: row.id,
    sourceId: row.source_id,
    trackSlug: row.track_slug,
    stakesKey: row.stakes_key,
    kind: row.kind,
    name: after?.name || before?.name || row.stakes_key,
    lowConfidence: row.low_confidence === true,
    changes: fieldChanges(before, after),
    excerpt: row.evidence_excerpt,
    page: row.evidence_page,
    status: row.status,
    sourceUrl: source?.url ?? null,
    sourceTitle: source?.title ?? null,
  };
}

export async function listProposals(status = "pending") {
  const { data, error } = await supabase.from("stakes_change_proposals").select("*").eq("status", status).order("track_slug").order("stakes_key");
  if (error) fail(error);
  const sourceIds = [...new Set((data ?? []).map((row) => row.source_id as string))];
  const sources = new Map<string, { url: string; title: string }>();
  if (sourceIds.length) {
    const { data: rows, error: sourceError } = await supabase.from("stakes_sources").select("id,url,title").in("id", sourceIds);
    if (sourceError) fail(sourceError);
    for (const row of rows ?? []) sources.set(row.id as string, { url: row.url as string, title: row.title as string });
  }
  return (data ?? []).map((row) => proposalView(row, sources.get(row.source_id as string)));
}

async function trackIdFor(slug: string) {
  const { data, error } = await supabase.from("nomination_tracks").select("id,slug").eq("slug", slug).maybeSingle();
  if (error) fail(error);
  if (data) return data.id as string;
  const { data: created, error: insertError } = await supabase.from("nomination_tracks").insert({ name: hubName(slug) }).select("id,slug").maybeSingle();
  if (insertError || !created) fail(insertError ?? new Error("missing track"));
  if (created.slug !== slug) {
    const { data: again } = await supabase.from("nomination_tracks").select("id").eq("slug", slug).maybeSingle();
    if (again) return again.id as string;
  }
  return created.id as string;
}

function deadlineKind(payment: StakePayment, index: number) {
  if (/enter trial/i.test(payment.label)) return "trial_entry_fee";
  if (/supplement/i.test(payment.label)) return "supplement";
  return index === 0 ? "original_nomination" : "other";
}

async function writeRace(trackSlug: string, stakesKey: string, facts: StakeFacts, sourceUrl: string, sourceTitle: string) {
  if (!facts.raceDate) throw new StakesSyncError(422, "This proposal has no race date, so it stays pending.", "incomplete");
  const year = Number(facts.raceDate.slice(0, 4));
  const trackId = await trackIdFor(trackSlug);
  const label = `${hubName(trackSlug)} stakes book`.slice(0, 120);
  const raceRow = {
    name: facts.name.slice(0, 160),
    year,
    track_id: trackId,
    eligibility_note: (facts.conditions ?? "").slice(0, 200),
    eligibility_breed: facts.breed,
    distance: (facts.distance ?? "").slice(0, 40),
    purse_added_cents: facts.purseEstimated ? null : facts.purseCents,
    purse_estimated_cents: facts.purseEstimated ? facts.purseCents : null,
    race_date_start: facts.raceDate,
    race_date_end: facts.raceDate,
    form_url: facts.formUrl ?? "",
    official_page_url: sourceUrl,
    status: "published",
    source_kind: "official",
    source_url: sourceUrl,
    source_label: label || sourceTitle.slice(0, 120),
    last_verified_on: new Date().toISOString().slice(0, 10),
    series_key: stakesKey,
    updated_at: new Date().toISOString(),
  };
  const { data: existing, error: findError } = await supabase.from("nomination_races").select("id").eq("track_id", trackId).eq("series_key", stakesKey).maybeSingle();
  if (findError) fail(findError);
  let raceId = existing?.id as string | undefined;
  if (raceId) {
    const { error } = await supabase.from("nomination_races").update(raceRow).eq("id", raceId);
    if (error) fail(error);
  } else {
    const { data, error } = await supabase.from("nomination_races").insert(raceRow).select("id").maybeSingle();
    if (error || !data) fail(error ?? new Error("missing race"));
    raceId = data.id as string;
  }
  const { error: dropError } = await supabase.from("nomination_deadlines").delete().eq("race_id", raceId).eq("source_url", sourceUrl);
  if (dropError) fail(dropError);
  if (facts.payments.length) {
    const today = new Date().toISOString().slice(0, 10);
    const rows = facts.payments.map((payment, index) => ({
      race_id: raceId,
      seq: index + 1,
      kind: deadlineKind(payment, index),
      label: payment.label.slice(0, 120),
      due_on: payment.dueOn,
      amount_cents: payment.amountCents,
      amount_note: payment.note ?? "",
      payable_to_override: (facts.payee ?? "").slice(0, 160),
      how_to_pay: (facts.mailTo ?? "").slice(0, 200),
      source_kind: "official",
      source_url: sourceUrl,
      source_label: label,
      source_date: today,
      last_verified_on: today,
      verification: "verified",
      status: "published",
    }));
    for (const row of rows) {
      const { error } = await supabase.from("nomination_deadlines").insert(row);
      if (error) fail(error);
    }
  }
}

async function archiveRace(trackSlug: string, stakesKey: string, sourceUrl: string) {
  const { data: track } = await supabase.from("nomination_tracks").select("id").eq("slug", trackSlug).maybeSingle();
  if (!track) return;
  const { data: race } = await supabase.from("nomination_races").select("id").eq("track_id", track.id).eq("series_key", stakesKey).maybeSingle();
  if (!race) return;
  await supabase.from("nomination_races").update({ status: "archived", updated_at: new Date().toISOString() }).eq("id", race.id);
  await supabase.from("nomination_deadlines").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("race_id", race.id).eq("source_url", sourceUrl);
}

export async function reviewProposal(id: string, decision: "approved" | "rejected", reviewer: string) {
  const { data, error } = await supabase.from("stakes_change_proposals").select("*").eq("id", id).maybeSingle();
  if (error) fail(error);
  if (!data || data.status !== "pending") throw new StakesSyncError(404, "That proposal is not waiting.", "not_found");
  if (decision === "approved") {
    const { data: source, error: sourceError } = await supabase.from("stakes_sources").select("url,title").eq("id", data.source_id).maybeSingle();
    if (sourceError || !source) fail(sourceError ?? new Error("missing source"));
    if (data.kind === "removed") await archiveRace(data.track_slug, data.stakes_key, source.url);
    else {
      const facts = data.after as StakeFacts;
      if (!facts?.name) throw new StakesSyncError(422, "This proposal has no stake to publish.", "incomplete");
      await writeRace(data.track_slug, data.stakes_key, facts, source.url, source.title);
    }
  }
  const { error: updateError } = await supabase.from("stakes_change_proposals").update({
    status: decision,
    reviewed_by: reviewer.slice(0, 80),
    reviewed_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("id", id);
  if (updateError) fail(updateError);
  return { id, status: decision };
}

export async function reviewTrack(trackSlug: string, reviewer: string) {
  const { data, error } = await supabase.from("stakes_change_proposals").select("id").eq("track_slug", trackSlug).eq("status", "pending");
  if (error) fail(error);
  const ids = (data ?? []).map((row) => row.id as string);
  const done = [];
  for (const id of ids) done.push(await reviewProposal(id, "approved", reviewer));
  return { approved: done.length };
}
