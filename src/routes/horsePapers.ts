import express, { Router, type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { accountActive, horseAccess, ownerIds, type HorseRole } from "../lib/communityHorses";
import { horseAlert } from "../lib/horseAlerts";
import {
  KIND_WORDS,
  MAX_PAPERS_PER_HORSE,
  MAX_PAPER_BYTES,
  PAPER_FILE_TYPES,
  PaperInputError,
  contentDisposition,
  fileNameFrom,
  paperInput,
  type PaperKind,
} from "../lib/horsePapers";

/**
 * Horse papers (mounted at /api/horse-papers, signed in): a horse's microchip / ID, Coggins test, health
 * certificate, registration papers and other papers, each with an optional photo or PDF.
 *
 * Who: only the horse's owners (its lead owner and accepted co-owners) see, add or change them, whatever the
 * horse's own visibility; everyone else gets 404. The lead owner, or whoever added a paper, may delete it.
 * Files live with the community files (R2 `stayblz/community/papers/...`, else the community-media bucket) and are
 * only ever streamed by this route after the owner check: photos inline, PDFs as downloads, never cached.
 *
 *   GET  /:horse                       the horse's papers
 *   POST /:horse                       add one {kind, label, number, issuedOn, expiresOn, notes}
 *   POST /:horse/:paper                change its details
 *   POST /:horse/:paper/file?name=     add or replace its file (raw body: JPEG, PNG, WebP or PDF, up to 10 MB)
 *   POST /:horse/:paper/remove         delete it (and its file)
 *   GET  /:horse/:paper/file           the file
 */
const router = Router();
router.use(requireAuth);

const me = (req: Request) => (req as AuthenticatedRequest).user;
const perUser = (req: Request) => (req as Partial<AuthenticatedRequest>).user?.id ?? null;
const writeLimit = authLimit("horse-papers-write", 120, 10 * 60_000, perUser);
const uploadLimit = authLimit("horse-papers-upload", 40, 10 * 60_000, perUser);

const notFound = (res: Response, what = "That horse") => res.status(404).json({ error: `${what} isn't available.` });
const unavailable = (res: Response, error?: { code?: string; message?: string } | null) => {
  console.error(`[horse-papers] ${res.req?.method} ${res.req?.baseUrl ?? ""} failed:`, error ? `${error.code ?? "?"} ${error.message ?? ""}` : "no detail");
  res.status(503).json({ error: "Horse papers are temporarily unavailable. Please try again." });
};

router.use((req, res, next) => {
  const user = me(req);
  if (!isUuid(user.id)) return void res.status(409).json({ error: "Development profiles can't keep horse papers." });
  if (req.method !== "GET" && user.passwordSetupRequired)
    return void res.status(403).json({ error: "Complete password setup before adding papers." });
  if (req.method !== "GET") return writeLimit(req, res, next);
  next();
});
router.param("horse", (req, res, next, id) => (isUuid(id) ? next() : notFound(res)));
router.param("paper", (req, res, next, id) => (isUuid(id) ? next() : notFound(res, "That paper")));

const COLUMNS = "id,horse_id,added_by,kind,label,number,issued_on,expires_on,notes,file_path,file_name,file_type,file_size,created_at,updated_at";

type Horse = { id: string; owner_id: string; name: string };

/** The horse and the viewer's access, or null after answering 404/503 (strangers never learn it exists). */
async function ownersOnly(req: Request, res: Response): Promise<{ horse: Horse; role: HorseRole | "provider"; paperIds: string[] | null } | null> {
  const viewer = me(req).id;
  try {
    const { data: horse, error } = await supabase.from("owner_horses").select("id,owner_id,name").eq("id", req.params.horse).maybeSingle();
    if (error) throw error;
    const access = horse ? await horseAccess(horse, viewer) : null;
    if (!horse || !access || (access.role !== "lead" && !(await accountActive(horse.owner_id)))) {
      notFound(res);
      return null;
    }
    // Providers may read the papers they were sent. They never add, change or delete them.
    if (access.role === "provider" && req.method !== "GET") {
      notFound(res);
      return null;
    }
    return { horse, role: access.role, paperIds: access.role === "provider" ? (access.paperIds ?? []) : null };
  } catch (error) {
    unavailable(res, error as { code?: string; message?: string });
    return null;
  }
}

async function paperOf(res: Response, horseId: string, paperId: string) {
  const { data, error } = await supabase.from("owner_horse_papers").select(COLUMNS).eq("id", paperId).eq("horse_id", horseId).maybeSingle();
  if (error) {
    unavailable(res, error);
    return null;
  }
  if (!data) notFound(res, "That paper");
  return data ?? null;
}

async function namesOf(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map<string, string>();
  const { data, error } = await supabase.from("accounts").select("id,first_name,last_name").in("id", wanted);
  if (error) throw error;
  return new Map((data ?? []).map((a) => [a.id as string, `${a.first_name ?? ""} ${a.last_name ?? ""}`.trim() || "Stayblz member"]));
}

function paperView(row: any, viewer: string, role: HorseRole | "provider", names: Map<string, string>) {
  return {
    id: row.id as string,
    kind: row.kind as PaperKind,
    label: row.label as string,
    number: row.number as string,
    issuedOn: (row.issued_on as string | null) ?? null,
    expiresOn: (row.expires_on as string | null) ?? null,
    notes: row.notes as string,
    file: row.file_path ? { name: row.file_name as string, type: row.file_type as string, size: Number(row.file_size) } : null,
    addedBy: row.added_by ? { id: row.added_by as string, name: names.get(row.added_by) ?? "Stayblz member", me: row.added_by === viewer } : null,
    canRemove: role === "lead" || (role !== "provider" && row.added_by === viewer),
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

async function view(row: any, viewer: string, role: HorseRole | "provider") {
  return paperView(row, viewer, role, await namesOf([row.added_by]));
}

const clipName = (name: string) => (name.length > 60 ? name.slice(0, 59) + "…" : name);

/** Tell the horse's other owners (fire and forget). */
function tellOwners(horse: Horse, actor: string, title: string, body: string) {
  ownerIds(horse)
    .then((ids) => horseAlert(ids, actor, horse.id, { title, body, link: `/community/horses/${horse.id}#papers` }, true))
    .catch(() => undefined);
}

/** Our own input messages (PaperInputError) are written for people; anything else gets a plain line. */
function bad(res: Response, error: unknown) {
  const input = error instanceof PaperInputError ? error : null;
  if (!input) return res.status(400).json({ error: "Check the form and try again." });
  const code = input.code;
  return res.status(code === "card_number_blocked" ? 422 : 400).json({ error: `${input.message}`, ...(code ? { code } : {}) });
}

/* ------------------------------ Read ------------------------------ */

router.get(
  "/:horse",
  asyncRoute(async (req, res) => {
    const found = await ownersOnly(req, res);
    if (!found) return;
    const viewer = me(req).id;
    const { data, error } = await supabase
      .from("owner_horse_papers")
      .select(COLUMNS)
      .eq("horse_id", found.horse.id)
      .order("created_at")
      .limit(MAX_PAPERS_PER_HORSE);
    if (error) return unavailable(res, error);
    let names;
    try {
      names = await namesOf((data ?? []).map((r) => r.added_by));
    } catch (e) {
      return unavailable(res, e as { message?: string });
    }
    res.setHeader("Cache-Control", "private, no-store");
    const rows = (data ?? []).filter((r) => found.paperIds === null || found.paperIds.includes(r.id));
    res.json({
      papers: rows.map((r) => paperView(r, viewer, found.role, names)),
      role: found.role,
      limits: { papers: MAX_PAPERS_PER_HORSE, fileBytes: MAX_PAPER_BYTES },
    });
  }),
);

/* ------------------------------ Add / change ------------------------------ */

router.post(
  "/:horse",
  asyncRoute(async (req, res) => {
    let details;
    try {
      details = paperInput(req.body);
    } catch (error) {
      return bad(res, error);
    }
    const found = await ownersOnly(req, res);
    if (!found) return;
    const viewer = me(req).id;
    const { count, error: countError } = await supabase
      .from("owner_horse_papers")
      .select("id", { count: "exact", head: true })
      .eq("horse_id", found.horse.id);
    if (countError) return unavailable(res, countError);
    if ((count ?? 0) >= MAX_PAPERS_PER_HORSE)
      return res.status(409).json({ error: `A horse can keep up to ${MAX_PAPERS_PER_HORSE} papers. Delete an old one first.`, code: "too_many" });
    const { data, error } = await supabase
      .from("owner_horse_papers")
      .insert({ ...details, horse_id: found.horse.id, added_by: viewer })
      .select(COLUMNS)
      .single();
    if (error || !data) return unavailable(res, error);
    tellOwners(found.horse, viewer, `Papers for ${clipName(found.horse.name)}`, `Another owner added ${KIND_WORDS[details.kind]}. Tap to see it.`);
    res.status(201).json({ paper: await view(data, viewer, found.role) });
  }),
);

router.post(
  "/:horse/:paper",
  asyncRoute(async (req, res) => {
    let details;
    try {
      details = paperInput(req.body);
    } catch (error) {
      return bad(res, error);
    }
    const found = await ownersOnly(req, res);
    if (!found) return;
    const { data, error } = await supabase
      .from("owner_horse_papers")
      .update({ ...details, updated_at: new Date().toISOString() })
      .eq("id", req.params.paper)
      .eq("horse_id", found.horse.id)
      .select(COLUMNS)
      .maybeSingle();
    if (error) return unavailable(res, error);
    if (!data) return notFound(res, "That paper");
    res.json({ paper: await view(data, me(req).id, found.role) });
  }),
);

/* ------------------------------ File ------------------------------ */

const rawFile = express.raw({ type: () => true, limit: MAX_PAPER_BYTES });
function readFile(req: Request, res: Response, next: NextFunction) {
  rawFile(req, res, (error?: any) => {
    if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB.", code: "file_too_large" });
    if (error) return next(error);
    next();
  });
}

router.post(
  "/:horse/:paper/file",
  uploadLimit,
  readFile,
  asyncRoute(async (req, res) => {
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const allowed = PAPER_FILE_TYPES[type];
    const file = req.body;
    if (!allowed) return res.status(415).json({ error: "Add a photo (JPG, PNG, WebP) or a PDF.", code: "file_type" });
    if (!Buffer.isBuffer(file) || !file.length) return res.status(400).json({ error: "That file couldn't be read." });
    if (!allowed.looksRight(file))
      return res.status(415).json({ error: "That file doesn't look like the type of file it claims to be.", code: "file_type" });
    const found = await ownersOnly(req, res);
    if (!found) return;
    const paper = await paperOf(res, found.horse.id, req.params.paper);
    if (!paper) return;
    const path = `papers/${found.horse.id}/${randomUUID()}.${allowed.extension}`;
    try {
      await communityStorage.upload(path, file, type);
    } catch {
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
    // Only replace the row's file if it still has the one we read (two owners uploading at once: the first wins).
    let update = supabase
      .from("owner_horse_papers")
      .update({
        file_path: path,
        file_type: type,
        file_size: file.length,
        file_name: fileNameFrom(req.query.name, type),
        updated_at: new Date().toISOString(),
      })
      .eq("id", paper.id)
      .eq("horse_id", found.horse.id);
    update = paper.file_path ? update.eq("file_path", paper.file_path) : update.is("file_path", null);
    const { data, error } = await update.select(COLUMNS).maybeSingle();
    if (error || !data) {
      await communityStorage.remove([path]).catch(() => undefined);
      if (error) return unavailable(res, error);
      return res.status(409).json({ error: "Someone else changed this paper just now. Reload and try again.", code: "changed" });
    }
    if (paper.file_path) await communityStorage.remove([paper.file_path]).catch(() => undefined);
    res.json({ paper: await view(data, me(req).id, found.role) });
  }),
);

router.get(
  "/:horse/:paper/file",
  asyncRoute(async (req, res) => {
    const found = await ownersOnly(req, res);
    if (!found) return;
    const paper = await paperOf(res, found.horse.id, req.params.paper);
    if (!paper) return;
    if (found.paperIds && !found.paperIds.includes(paper.id)) return notFound(res, "That file");
    if (!paper.file_path || !PAPER_FILE_TYPES[paper.file_type]) return notFound(res, "That file");
    let body: Buffer;
    try {
      body = await communityStorage.download(paper.file_path);
    } catch {
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
    const isImage = paper.file_type.startsWith("image/");
    res.setHeader("Content-Type", paper.file_type);
    res.setHeader("Content-Length", String(body.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Private papers: never kept by the browser or anything in between. PDFs download instead of opening here.
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", contentDisposition(isImage && req.query.download !== "1" ? "inline" : "attachment", paper.file_name || "paper"));
    res.end(body);
  }),
);

/* ------------------------------ Delete ------------------------------ */

router.post(
  "/:horse/:paper/remove",
  asyncRoute(async (req, res) => {
    const found = await ownersOnly(req, res);
    if (!found) return;
    const viewer = me(req).id;
    const paper = await paperOf(res, found.horse.id, req.params.paper);
    if (!paper) return;
    if (found.role !== "lead" && paper.added_by !== viewer)
      return res.status(403).json({ error: "Only the lead owner or the person who added it can delete this paper.", code: "not_yours" });
    const { error } = await supabase.from("owner_horse_papers").delete().eq("id", paper.id).eq("horse_id", found.horse.id);
    if (error) return unavailable(res, error);
    if (paper.file_path) await communityStorage.remove([paper.file_path]).catch(() => undefined);
    tellOwners(found.horse, viewer, `Papers for ${clipName(found.horse.name)}`, `Another owner deleted ${KIND_WORDS[paper.kind as PaperKind]}.`);
    res.json({ ok: true });
  }),
);

export default router;
