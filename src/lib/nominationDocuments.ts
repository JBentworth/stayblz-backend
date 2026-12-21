/**
 * Copies of nomination paperwork. Official forms sit on the race. A horse's own
 * copy stays with that horse's owners and trainers who can mark a payment.
 * Files are private. The API hands out a short-lived signed URL. Nothing here
 * reads a form, fills one in, or keeps a signature or a Social Security number.
 */
import { createHash, randomUUID } from "crypto";
import { AUCTION_USER_AGENT } from "./auction/http";
import { robotsAllows } from "./auction/robots";
import { DISCLAIMER, NominationError, loadCatalog, openHorse } from "./nominations";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";

const MAX_BYTES = 20 * 1024 * 1024;
const BUCKET = "nomination-documents";
const OFFICIAL_KINDS = ["nomination_form", "conditions", "payment_form"];
const OWNER_KINDS = ["filled_form", "receipt", "check_photo"];
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;

type DocHttp = (url: string) => Promise<{ status: number; text: () => Promise<string>; arrayBuffer: () => Promise<ArrayBuffer> }>;

export type DocStore = {
  put(path: string, body: Buffer, contentType: string): Promise<void>;
  remove(path: string): Promise<void>;
  signedUrl(path: string): Promise<string | null>;
};

const defaultHttp: DocHttp = async (url) => {
  const response = await fetch(url, { headers: { "User-Agent": AUCTION_USER_AGENT, Accept: "*/*" }, redirect: "follow" });
  return { status: response.status, text: () => response.text(), arrayBuffer: () => response.arrayBuffer() };
};

function supabaseStore(): DocStore {
  return {
    async put(path, body, contentType) {
      const { error } = await supabase.storage.from(BUCKET).upload(path, body, { contentType, upsert: false, cacheControl: "private, max-age=0" });
      if (error) throw new NominationError(503, "The file could not be stored.", "unavailable");
    },
    async remove(path) {
      await supabase.storage.from(BUCKET).remove([path]);
    },
    async signedUrl(path) {
      const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, 120);
      if (error || !data?.signedUrl) return null;
      return data.signedUrl;
    },
  };
}

let http: DocHttp = defaultHttp;
let store: DocStore = supabaseStore();

export function setNominationDocHttp(next: DocHttp | null) {
  http = next ?? defaultHttp;
}

export function setNominationDocStore(next: DocStore | null) {
  store = next ?? supabaseStore();
}

export function memoryDocStore(): DocStore {
  const files = new Map<string, Buffer>();
  return {
    async put(path, body) {
      files.set(path, body);
    },
    async remove(path) {
      files.delete(path);
    },
    async signedUrl(path) {
      return files.has(path) ? `https://files.test/${path}` : null;
    },
  };
}

function fileType(body: Buffer): { contentType: string; extension: string } | null {
  if (body.length > 4 && body.subarray(0, 4).toString("ascii") === "%PDF") return { contentType: "application/pdf", extension: "pdf" };
  if (body.length > 3 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return { contentType: "image/jpeg", extension: "jpg" };
  if (body.length > 8 && body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { contentType: "image/png", extension: "png" };
  if (body.length > 12 && body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WEBP") return { contentType: "image/webp", extension: "webp" };
  if (body.length > 6 && /^GIF8[79]a$/.test(body.subarray(0, 6).toString("ascii"))) return { contentType: "image/gif", extension: "gif" };
  return null;
}

function rejectPrivate(title: string, body?: Buffer) {
  if (SSN.test(title)) throw new NominationError(400, "Don't put a Social Security number in the title.", "invalid");
  if (body && SSN.test(body.subarray(0, Math.min(body.length, 200_000)).toString("latin1"))) {
    throw new NominationError(400, "That file looks like it contains a Social Security number.", "invalid");
  }
}

function sha256(body: Buffer) {
  return createHash("sha256").update(body).digest("hex");
}

async function fetchCopy(url: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new NominationError(400, "That official link could not be read.", "invalid");
  }
  if (parsed.protocol !== "https:") throw new NominationError(400, "The official link must be https.", "invalid");
  const robots = await http(`${parsed.origin}/robots.txt`).catch(() => null);
  if (!robots || robots.status === 401 || robots.status === 403) {
    throw new NominationError(403, "That site does not allow a copy to be fetched.", "robots");
  }
  if (robots.status === 200 && !robotsAllows(await robots.text(), AUCTION_USER_AGENT, parsed.pathname || "/")) {
    throw new NominationError(403, "That site does not allow a copy to be fetched.", "robots");
  }
  const file = await http(url).catch(() => null);
  if (!file || file.status !== 200) throw new NominationError(502, "The official form could not be fetched.", "fetch_failed");
  const body = Buffer.from(await file.arrayBuffer());
  if (body.length > MAX_BYTES) throw new NominationError(400, "That file is larger than 20 MB.", "too_large");
  const typed = fileType(body);
  if (!typed) throw new NominationError(400, "Only a PDF or an image can be stored.", "invalid");
  return { body, ...typed };
}

function officialView(row: Record<string, unknown>, url: string | null) {
  return {
    id: row.id,
    raceId: row.race_id,
    deadlineId: row.deadline_id,
    title: row.title,
    kind: row.kind,
    sourceUrl: row.source_url || null,
    fetchedAt: row.fetched_at ?? row.created_at,
    verifiedAt: row.verified_at,
    contentType: row.content_type,
    byteSize: row.byte_size,
    url,
    disclaimer: DISCLAIMER,
  };
}

function ownerView(row: Record<string, unknown>, url: string | null) {
  const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : "Nomination copy";
  return {
    id: row.id,
    horseId: row.horse_id,
    raceId: row.race_id,
    nominationId: row.nomination_id,
    deadlineId: row.deadline_id,
    title,
    kind: row.kind,
    contentType: row.content_type,
    byteSize: row.byte_size,
    uploadedAt: row.created_at,
    uploadedBy: row.uploaded_by,
    url,
    disclaimer: DISCLAIMER,
  };
}

async function withUrl<T extends { storage_path: string }>(rows: T[], view: (row: T, url: string | null) => unknown) {
  const out = [];
  for (const row of rows) out.push(view(row, await store.signedUrl(row.storage_path)));
  return out;
}

export async function raceDocumentCounts(raceIds: string[]) {
  const counts = new Map<string, number>();
  if (!raceIds.length) return counts;
  const { data, error } = await supabase.from("nomination_documents").select("race_id").in("race_id", raceIds).limit(5000);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  for (const row of data ?? []) counts.set(row.race_id as string, (counts.get(row.race_id as string) ?? 0) + 1);
  return counts;
}

export async function listRaceDocuments(raceId: string) {
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const catalog = await loadCatalog(false);
  if (!catalog.races.some((race) => race.id === raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_documents").select("*").eq("race_id", raceId).order("created_at", { ascending: false }).limit(100);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { documents: await withUrl(data ?? [], officialView), documentCount: data?.length ?? 0 };
}

function titleOf(value: unknown) {
  const title = typeof value === "string" ? value.trim() : "";
  if (title.length < 1 || title.length > 120) throw new NominationError(400, "The title can be up to 120 characters.", "invalid");
  rejectPrivate(title);
  return title;
}

async function verifiedUrls(raceId: string) {
  const { data: race, error } = await supabase.from("nomination_races").select("*").eq("id", raceId).maybeSingle();
  if (error || !race) throw new NominationError(404, "That race was not found.", "not_found");
  const deadlines = await supabase.from("nomination_deadlines").select("form_url,source_url,how_to_pay_source_url,verification").eq("race_id", raceId).eq("verification", "verified").limit(100);
  const urls = new Set<string>();
  for (const value of [race.form_url, race.official_page_url, race.source_url]) if (typeof value === "string" && value.startsWith("https://")) urls.add(value);
  for (const row of deadlines.data ?? []) {
    for (const value of [row.form_url, row.source_url, row.how_to_pay_source_url]) if (typeof value === "string" && value.startsWith("https://")) urls.add(value);
  }
  return urls;
}

export async function addRaceDocument(adminId: string, raceId: string, input: { title: string; kind: string; deadlineId?: string | null; body?: Buffer; fetchFromUrl?: string }) {
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  if (!OFFICIAL_KINDS.includes(input.kind)) throw new NominationError(400, "Kind is nomination_form, conditions, or payment_form.", "invalid");
  const title = titleOf(input.title);
  const deadlineId = input.deadlineId && isUuid(input.deadlineId) ? input.deadlineId : null;
  let body: Buffer;
  let typed: { contentType: string; extension: string };
  let sourceUrl = "";
  let fetchedAt: string | null = null;
  if (input.fetchFromUrl) {
    const allowed = await verifiedUrls(raceId);
    if (!allowed.has(input.fetchFromUrl)) throw new NominationError(400, "Fetch only from a verified official link already on this race.", "invalid");
    const copied = await fetchCopy(input.fetchFromUrl);
    body = copied.body;
    typed = copied;
    sourceUrl = input.fetchFromUrl;
    fetchedAt = new Date().toISOString();
  } else if (input.body) {
    if (input.body.length > MAX_BYTES) throw new NominationError(400, "That file is larger than 20 MB.", "too_large");
    const found = fileType(input.body);
    if (!found) throw new NominationError(400, "Only a PDF or an image can be stored.", "invalid");
    body = input.body;
    typed = found;
  } else throw new NominationError(400, "Upload a file or give a verified official link.", "invalid");
  rejectPrivate(title, body);
  const id = randomUUID();
  const path = `official/${raceId}/${id}.${typed.extension}`;
  await store.put(path, body, typed.contentType);
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("nomination_documents")
    .insert({
      id,
      race_id: raceId,
      deadline_id: deadlineId,
      title,
      kind: input.kind,
      storage_path: path,
      content_type: typed.contentType,
      byte_size: body.length,
      source_url: sourceUrl,
      sha256: sha256(body),
      fetched_at: fetchedAt ?? now,
      verified_by: adminId,
      verified_at: now,
    })
    .select("*")
    .single();
  if (error || !data) {
    await store.remove(path);
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  return { document: officialView(data, await store.signedUrl(path)) };
}

export async function deleteRaceDocument(raceId: string, documentId: string) {
  if (!isUuid(raceId) || !isUuid(documentId)) throw new NominationError(404, "That document was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_documents").select("*").eq("id", documentId).eq("race_id", raceId).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!data) throw new NominationError(404, "That document was not found.", "not_found");
  const removed = await supabase.from("nomination_documents").delete().eq("id", documentId);
  if (removed.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await store.remove(data.storage_path as string);
  return { ok: true };
}

function preferredNomination(rows: Record<string, unknown>[], key: string) {
  const onKey = (row: Record<string, unknown>) => row.race_id === key || row.id === key;
  return (
    rows.find((row) => row.subject === "horse" && onKey(row)) ??
    rows.find(onKey) ??
    rows.find((row) => row.subject === "horse") ??
    rows[0]
  );
}

/**
 * The page can ask with the race id, the nomination id, or another race in the same
 * series (a futurity and its trial). An expected-foal nomination counts. A horse
 * nomination wins when both exist.
 */
async function nominationRows(horseId: string, column: "id" | "race_id", value: string) {
  const result = await supabase.from("horse_nominations").select("id,horse_id,race_id,subject").eq("horse_id", horseId).eq(column, value).limit(4);
  if (result.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return result.data ?? [];
}

async function nominationFor(horseId: string, key: string) {
  if (!isUuid(horseId) || !isUuid(key)) throw new NominationError(404, "That nomination was not found.", "not_found");
  const found = preferredNomination([...(await nominationRows(horseId, "id", key)), ...(await nominationRows(horseId, "race_id", key))], key);
  if (found) return found;
  const race = await supabase.from("nomination_races").select("series_key").eq("id", key).maybeSingle();
  if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const seriesKey = typeof race.data?.series_key === "string" ? race.data.series_key.trim() : "";
  if (!seriesKey) throw new NominationError(404, "That nomination was not found.", "not_found");
  const siblings = await supabase.from("nomination_races").select("id").eq("series_key", seriesKey).limit(20);
  if (siblings.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const ids = (siblings.data ?? []).map((row) => String(row.id)).filter((id) => id !== key);
  if (!ids.length) throw new NominationError(404, "That nomination was not found.", "not_found");
  const series = await supabase
    .from("horse_nominations")
    .select("id,horse_id,race_id,subject")
    .eq("horse_id", horseId)
    .in("race_id", ids)
    .limit(4);
  if (series.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const row = preferredNomination(series.data ?? [], key);
  if (!row) throw new NominationError(404, "That nomination was not found.", "not_found");
  return row;
}

/** Owners and trainers who can mark paid. Anyone else who is signed in is refused. */
async function paperAccess(horseId: string, viewer: string, write: boolean) {
  let opened;
  try {
    opened = await openHorse(horseId, viewer);
  } catch (err) {
    if (err instanceof NominationError && err.status === 404) {
      throw new NominationError(403, "You can't see these papers.", "nomination_access");
    }
    throw err;
  }
  if (write && opened.level !== "edit") throw new NominationError(403, "You can look, not change nominations.", "nomination_access");
  if (!write && opened.level !== "edit" && opened.access.role === "provider") {
    throw new NominationError(403, "You can't see these papers.", "nomination_access");
  }
  return opened;
}

async function ownerCopies(filter: { nomination_id?: string; horse_id?: string; race_id?: string }) {
  let query = supabase.from("nomination_owner_documents").select("*").order("created_at", { ascending: false }).limit(50);
  if (filter.nomination_id) query = query.eq("nomination_id", filter.nomination_id);
  if (filter.horse_id) query = query.eq("horse_id", filter.horse_id);
  if (filter.race_id) query = query.eq("race_id", filter.race_id);
  const { data, error } = await query;
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return data ?? [];
}

/**
 * The race page calls this with the same race id as GET /api/nominations/races/:id
 * and the schedule horse id (an owner horse). That horse is often eligible for the
 * race without a horse_nominations row. Paperwork and reminders do not need one.
 * Copies already saved for this horse and race are returned either way.
 */
export async function listOwnerDocuments(viewer: string, horseId: string, raceId: string) {
  const opened = await paperAccess(horseId, viewer, false);
  const canDelete = opened.level === "edit" || opened.access.role !== "provider";
  let nomination: Record<string, unknown> | null = null;
  try {
    nomination = await nominationFor(horseId, raceId);
  } catch (err) {
    if (!(err instanceof NominationError) || err.status !== 404) throw err;
  }
  if (nomination) {
    const horseName = opened.horse.name;
    return {
      documents: (await withUrl(await ownerCopies({ nomination_id: String(nomination.id) }), ownerView)).map((row) => ({ ...(row as Record<string, unknown>), horseName })),
      canDelete,
      horseId,
      horseName,
    };
  }
  if (!isUuid(raceId)) throw new NominationError(404, "That nomination was not found.", "not_found");
  const race = await supabase.from("nomination_races").select("id").eq("id", raceId).maybeSingle();
  if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!race.data) {
    const catalog = await loadCatalog(false);
    if (!catalog.races.some((row) => row.id === raceId)) throw new NominationError(404, "That nomination was not found.", "not_found");
  }
  const horseName = opened.horse.name;
  return {
    documents: (await withUrl(await ownerCopies({ horse_id: horseId, race_id: raceId }), ownerView)).map((row) => ({ ...(row as Record<string, unknown>), horseName })),
    canDelete,
    horseId,
    horseName,
  };
}

export async function addOwnerDocument(viewer: string, horseId: string, raceId: string, input: { title: string; kind: string; deadlineId?: string | null; body: Buffer }) {
  await paperAccess(horseId, viewer, true);
  const nomination = await nominationFor(horseId, raceId);
  if (!OWNER_KINDS.includes(input.kind)) throw new NominationError(400, "Kind is filled_form, receipt, or check_photo.", "invalid");
  const title = titleOf(input.title);
  if (input.body.length > MAX_BYTES) throw new NominationError(400, "That file is larger than 20 MB.", "too_large");
  const typed = fileType(input.body);
  if (!typed) throw new NominationError(400, "Only a PDF or an image can be stored.", "invalid");
  rejectPrivate(title, input.body);
  const id = randomUUID();
  const path = `owner/${horseId}/${id}.${typed.extension}`;
  await store.put(path, input.body, typed.contentType);
  const { data, error } = await supabase
    .from("nomination_owner_documents")
    .insert({
      id,
      horse_id: horseId,
      nomination_id: nomination.id,
      race_id: raceId,
      deadline_id: input.deadlineId && isUuid(input.deadlineId) ? input.deadlineId : null,
      title,
      kind: input.kind,
      storage_path: path,
      content_type: typed.contentType,
      byte_size: input.body.length,
      sha256: sha256(input.body),
      uploaded_by: viewer,
    })
    .select("*")
    .single();
  if (error || !data) {
    await store.remove(path);
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  return { document: ownerView(data, await store.signedUrl(path)) };
}

export async function deleteOwnerDocument(viewer: string, horseId: string, raceId: string, documentId: string) {
  const opened = await paperAccess(horseId, viewer, false);
  if (!isUuid(documentId)) throw new NominationError(404, "That document was not found.", "not_found");
  const nomination = await nominationFor(horseId, raceId);
  const { data, error } = await supabase.from("nomination_owner_documents").select("*").eq("id", documentId).eq("nomination_id", nomination.id).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!data) throw new NominationError(404, "That document was not found.", "not_found");
  const owner = opened.access.role !== "provider";
  if (!owner && data.uploaded_by !== viewer) throw new NominationError(403, "Only the person who added it, or an owner, can remove it.", "nomination_access");
  const removed = await supabase.from("nomination_owner_documents").delete().eq("id", documentId);
  if (removed.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  await store.remove(data.storage_path as string);
  return { ok: true };
}
