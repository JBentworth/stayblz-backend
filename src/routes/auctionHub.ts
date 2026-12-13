import { randomUUID } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { requireAuth, requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { siteOrigin } from "../lib/site";
import { auctionsHubOn } from "../lib/auction/hubFlag";
import { crawlHub } from "../lib/auction/hubCrawl";
import { parseHipTable, upcomingOnly, type HubSaleDraft, type HubStatus } from "../lib/auction/hubParse";
import { saveHubHip, saveHubSale } from "../lib/auction/hubStore";
import { auctionStore, imageType, PHOTO_BUCKET } from "../lib/auction/storage";
import { queueHubAlert } from "../lib/auction/hubAlerts";

const readLimit = authLimit("auction-hub", 120, 60_000);
const STATUSES = ["upcoming", "catalog_posted", "bidding_open", "in_progress", "results"] as const;

function hubOff(_req: Request, res: Response): boolean {
  if (auctionsHubOn()) return false;
  res.status(404).json({ error: "Route not found.", code: "route_not_found" });
  return true;
}

function og(title: string, description: string, path: string) {
  return { title, description, url: `${siteOrigin()}${path}` };
}

function saleJson(row: any, companyName?: string) {
  return {
    id: row.id,
    company: row.company,
    companyName: companyName ?? row.company,
    name: row.name,
    breed: row.breed,
    startDate: row.start_date?.slice?.(0, 10) ?? row.start_date,
    endDate: row.end_date?.slice?.(0, 10) ?? row.end_date,
    sessions: row.sessions,
    location: row.location,
    format: row.format,
    catalogUrl: row.catalog_url || null,
    hipCount: row.hip_count,
    status: row.status,
    sourceUrl: row.source_url || null,
  };
}

const publicRouter = Router();

publicRouter.get(
  "/",
  readLimit,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const breed = req.query.breed == null || req.query.breed === "" ? null : String(req.query.breed);
    if (breed && breed !== "TB" && breed !== "QH") return res.status(400).json({ error: "Breed is TB or QH." });
    let query = supabase.from("hub_sales").select("*").order("start_date").limit(200);
    if (breed) query = query.eq("breed", breed);
    if (req.query.past !== "1") query = query.neq("status", "results");
    const { data, error } = await query;
    if (error) return res.status(503).json({ error: "The auction calendar is unavailable." });
    const companies = await supabase.from("hub_companies").select("slug,name");
    const names = new Map((companies.data ?? []).map((row: { slug: string; name: string }) => [row.slug, row.name]));
    res.json({
      auctionsHub: true,
      sales: (data ?? []).map((row: any) => saleJson(row, names.get(row.company))),
    });
  }),
);

publicRouter.get(
  "/featured",
  readLimit,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const { data, error } = await supabase.from("hub_hips").select("id,sale_id,hip,horse_name,sex,foaling_year,sire,dam,consignor,link_url,featured_until,seller_id").gt("featured_until", new Date().toISOString()).order("featured_until", { ascending: false }).limit(40);
    if (error) return res.status(503).json({ error: "Featured horses are unavailable." });
    const ids = (data ?? []).map((row: { id: string }) => row.id);
    const photos = ids.length
      ? await supabase.from("hub_feature_photos").select("id,hip_id,account_id").in("hip_id", ids)
      : { data: [] };
    res.json({
      auctionsHub: true,
      featured: (data ?? []).map((row: any) => ({
        ...hipJson(row),
        featuredUntil: row.featured_until,
        photos: (photos.data ?? [])
          .filter((photo: { hip_id: string; account_id: string }) => photo.hip_id === row.id && photo.account_id === row.seller_id)
          .map((photo: { id: string }) => ({ id: photo.id, url: `${siteOrigin()}/api/auctions/hips/${row.id}/photos/${photo.id}` })),
      })),
    });
  }),
);

publicRouter.get(
  "/:id",
  readLimit,
  asyncRoute(async (req, res, next) => {
    if (hubOff(req, res)) return;
    if (req.params.id === "hips" || req.params.id === "featured") return next();
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Sale not found." });
    const sale = await supabase.from("hub_sales").select("*").eq("id", req.params.id).maybeSingle();
    if (sale.error) return res.status(503).json({ error: "The auction calendar is unavailable." });
    if (!sale.data) return res.status(404).json({ error: "Sale not found." });
    const company = await supabase.from("hub_companies").select("name").eq("slug", sale.data.company).maybeSingle();
    const view = saleJson(sale.data, company.data?.name);
    const when = [view.startDate, view.endDate].filter(Boolean).join(" to ");
    res.json({
      auctionsHub: true,
      sale: view,
      og: og(
        `${view.name} · ${view.breed === "TB" ? "Thoroughbred" : "Quarter Horse"}`,
        [view.companyName, when, view.location, view.format, view.status].filter(Boolean).join(" · "),
        `/auctions/${view.id}`,
      ),
    });
  }),
);

publicRouter.get(
  "/:id/hips",
  readLimit,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Sale not found." });
    const { data, error } = await supabase.from("hub_hips").select("id,sale_id,hip,horse_name,sex,foaling_year,sire,dam,consignor,link_url,horse_id,stallion_id,owner_horse_id").eq("sale_id", req.params.id).order("hip").limit(500);
    if (error) return res.status(503).json({ error: "Hips are unavailable." });
    res.json({ auctionsHub: true, saleId: req.params.id, hips: (data ?? []).map(hipJson) });
  }),
);

publicRouter.get(
  "/hips/:id",
  readLimit,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Hip not found." });
    const hip = await supabase.from("hub_hips").select("id,sale_id,hip,horse_name,sex,foaling_year,sire,dam,consignor,link_url,horse_id,stallion_id,owner_horse_id,featured_until,seller_id").eq("id", req.params.id).maybeSingle();
    if (hip.error) return res.status(503).json({ error: "Hips are unavailable." });
    if (!hip.data) return res.status(404).json({ error: "Hip not found." });
    const sale = await supabase.from("hub_sales").select("id,name,breed,company").eq("id", hip.data.sale_id).maybeSingle();
    const featured = hip.data.featured_until && Date.parse(hip.data.featured_until) > Date.now();
    const photos = featured
      ? await supabase.from("hub_feature_photos").select("id,account_id").eq("hip_id", hip.data.id).eq("account_id", hip.data.seller_id)
      : { data: [] };
    const row = hip.data;
    const view = hipJson(row);
    res.json({
      auctionsHub: true,
      hip: view,
      sale: sale.data ? { id: sale.data.id, name: sale.data.name, breed: sale.data.breed, company: sale.data.company } : null,
      photos: (photos.data ?? []).map((photo: { id: string }) => ({ id: photo.id, url: `${siteOrigin()}/api/auctions/hips/${row.id}/photos/${photo.id}` })),
      og: og(
        view.horseName ? `${view.horseName} · Hip ${view.hip}` : `Hip ${view.hip}`,
        [sale.data?.name, view.sire && view.dam ? `${view.sire} × ${view.dam}` : "", view.year ? `foaled ${view.year}` : ""].filter(Boolean).join(" · "),
        `/auctions/hips/${view.id}`,
      ),
    });
  }),
);

publicRouter.get(
  "/hips/:id/photos/:photoId",
  readLimit,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id) || !isUuid(req.params.photoId)) return res.status(404).json({ error: "Photo not found." });
    const hip = await supabase.from("hub_hips").select("seller_id,featured_until").eq("id", req.params.id).maybeSingle();
    const photo = await supabase.from("hub_feature_photos").select("storage_path,content_type,account_id").eq("id", req.params.photoId).eq("hip_id", req.params.id).maybeSingle();
    if (!hip.data || !photo.data || photo.data.account_id !== hip.data.seller_id || !hip.data.featured_until || Date.parse(hip.data.featured_until) <= Date.now())
      return res.status(404).json({ error: "Photo not found." });
    const file = await auctionStore().signedUrl(PHOTO_BUCKET, photo.data.storage_path, 60);
    if (!file) return res.status(404).json({ error: "Photo not found." });
    res.redirect(file);
  }),
);

const watchRouter = Router();
watchRouter.use(requireAuth);

watchRouter.post(
  "/:id/watch",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Sale not found." });
    const sale = await supabase.from("hub_sales").select("id").eq("id", req.params.id).maybeSingle();
    if (!sale.data) return res.status(404).json({ error: "Sale not found." });
    const events = cleanEvents(req.body?.events) ?? ["catalog_posted", "bidding_open", "starts_today", "results"];
    const me = (req as AuthenticatedRequest).user.id;
    const existing = await supabase.from("hub_watches").select("id").eq("account_id", me).eq("sale_id", req.params.id).maybeSingle();
    if (existing.data) await supabase.from("hub_watches").update({ events }).eq("id", existing.data.id);
    else await supabase.from("hub_watches").insert({ account_id: me, sale_id: req.params.id, events });
    res.status(201).json({ auctionsHub: true, watching: true, saleId: req.params.id, events });
  }),
);

watchRouter.delete(
  "/:id/watch",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const me = (req as AuthenticatedRequest).user.id;
    await supabase.from("hub_watches").delete().eq("account_id", me).eq("sale_id", req.params.id);
    res.json({ auctionsHub: true, watching: false });
  }),
);

watchRouter.post(
  "/hips/:id/watch",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Hip not found." });
    const hip = await supabase.from("hub_hips").select("id,horse_name,hip").eq("id", req.params.id).maybeSingle();
    if (!hip.data) return res.status(404).json({ error: "Hip not found." });
    const me = (req as AuthenticatedRequest).user.id;
    const existing = await supabase.from("hub_watches").select("id").eq("account_id", me).eq("hip_id", req.params.id).maybeSingle();
    if (!existing.data) await supabase.from("hub_watches").insert({ account_id: me, hip_id: req.params.id, events: ["hip_update"] });
    res.status(201).json({ auctionsHub: true, watching: true, hipId: req.params.id });
  }),
);

watchRouter.delete(
  "/hips/:id/watch",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const me = (req as AuthenticatedRequest).user.id;
    await supabase.from("hub_watches").delete().eq("account_id", me).eq("hip_id", req.params.id);
    res.json({ auctionsHub: true, watching: false });
  }),
);

publicRouter.use(watchRouter);

function hipJson(row: any) {
  return {
    id: row.id,
    saleId: row.sale_id,
    hip: row.hip,
    horseName: row.horse_name,
    sex: row.sex,
    year: row.foaling_year,
    sire: row.sire,
    dam: row.dam,
    consignor: row.consignor,
    linkUrl: row.link_url || null,
    horseId: row.horse_id ?? null,
    stallionId: row.stallion_id ?? null,
    ownerHorseId: row.owner_horse_id ?? null,
  };
}

function cleanEvents(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const allowed = ["catalog_posted", "bidding_open", "starts_today", "results"];
  const events = value.filter((item) => allowed.includes(String(item))).map(String);
  return events.length ? events : null;
}

const adminRouter = Router();
adminRouter.use(requireAuth, requireRole("admin"));

adminRouter.post(
  "/crawl",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const today = new Date().toISOString().slice(0, 10);
    const results = await crawlHub(today);
    let saved = 0;
    for (const company of results) {
      if (company.blocked) continue;
      for (const sale of upcomingOnly(company.sales, today)) {
        await saveHubSale(sale, "crawl");
        saved += 1;
      }
    }
    res.json({
      auctionsHub: true,
      saved,
      companies: results.map((company) => ({
        company: company.company,
        label: company.label,
        blocked: company.blocked,
        reason: company.reason,
        sales: company.sales.length,
        upcoming: upcomingOnly(company.sales, today).length,
      })),
    });
  }),
);

adminRouter.post(
  "/sales",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const sale = manualSale(req.body ?? {});
    if ("error" in sale) return res.status(400).json({ error: sale.error });
    const id = await saveHubSale(sale, "manual");
    res.status(201).json({ auctionsHub: true, id });
  }),
);

const csvBody = express.text({ type: ["text/csv", "text/plain"], limit: "256kb" });
adminRouter.post(
  "/import",
  csvBody,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    const text = typeof req.body === "string" ? req.body : "";
    const rows = parseCsv(text);
    if ("error" in rows) return res.status(400).json({ error: rows.error });
    const ids: string[] = [];
    for (const sale of rows) ids.push(await saveHubSale(sale, "csv"));
    res.status(201).json({ auctionsHub: true, saved: ids.length, ids });
  }),
);

adminRouter.post(
  "/sales/:id/hips",
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Sale not found." });
    const sale = await supabase.from("hub_sales").select("id,breed").eq("id", req.params.id).maybeSingle();
    if (!sale.data) return res.status(404).json({ error: "Sale not found." });
    const hips = Array.isArray(req.body?.hips) ? parseHipTable(tableHtml(req.body.hips)) : [];
    const direct = Array.isArray(req.body?.hips) ? req.body.hips.map(hipLine).filter(Boolean) : hips;
    const ids = [];
    for (const hip of direct as ReturnType<typeof hipLine>[]) {
      if (!hip) continue;
      ids.push(await saveHubHip(req.params.id, sale.data.breed, hip));
    }
    res.status(201).json({ auctionsHub: true, saved: ids.length, ids });
  }),
);

function tableHtml(hips: any[]): string {
  if (hips.length && typeof hips[0] === "object" && hips[0].hip) return "";
  return "";
}

function hipLine(value: any) {
  if (!value || typeof value !== "object") return null;
  const hip = String(value.hip ?? "").trim().toUpperCase();
  if (!/^[0-9]{1,5}[A-Z]?$/.test(hip)) return null;
  const link = typeof value.linkUrl === "string" && value.linkUrl.startsWith("https://") ? value.linkUrl : "";
  if (/equibase\.com/i.test(link)) return null;
  const year = Number(value.year);
  return {
    hip,
    horseName: String(value.horseName ?? value.name ?? "").slice(0, 80),
    sex: String(value.sex ?? "").toLowerCase().slice(0, 20),
    year: year >= 1980 && year <= 2100 ? year : null,
    sire: String(value.sire ?? "").slice(0, 80),
    dam: String(value.dam ?? "").slice(0, 80),
    consignor: String(value.consignor ?? "").slice(0, 160),
    linkUrl: link,
  };
}

function manualSale(body: Record<string, unknown>): HubSaleDraft | { error: string } {
  const company = String(body.company ?? "");
  const breed = body.breed === "QH" || body.breed === "TB" ? body.breed : null;
  const name = String(body.name ?? "").trim();
  if (!company || !breed || name.length < 2) return { error: "Company, breed (TB or QH), and sale name are required." };
  const status = STATUSES.includes(body.status as HubStatus) ? (body.status as HubStatus) : "upcoming";
  const format = body.format === "digital" || body.format === "mixed" ? body.format : "live";
  const catalog = typeof body.catalogUrl === "string" && body.catalogUrl.startsWith("https://") ? body.catalogUrl : "";
  return {
    company,
    name: name.slice(0, 160),
    breed,
    startDate: dateOrNull(body.startDate),
    endDate: dateOrNull(body.endDate),
    sessions: String(body.sessions ?? "").slice(0, 80),
    location: String(body.location ?? "").slice(0, 120),
    format,
    catalogUrl: catalog,
    hipCount: Number.isInteger(Number(body.hipCount)) ? Number(body.hipCount) : null,
    status,
    sourceUrl: typeof body.sourceUrl === "string" && body.sourceUrl.startsWith("https://") ? body.sourceUrl : "",
  };
}

function dateOrNull(value: unknown): string | null {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

function parseCsv(text: string): HubSaleDraft[] | { error: string } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) return { error: "The CSV needs a header and one sale." };
  const header = splitCsv(lines[0]!).map((cell) => cell.toLowerCase().replace(/\s+/g, ""));
  const need = ["company", "name", "breed"];
  if (need.some((key) => !header.includes(key))) return { error: "The CSV needs company, name, and breed columns." };
  const out: HubSaleDraft[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsv(line);
    const get = (key: string) => cells[header.indexOf(key)] ?? "";
    const sale = manualSale({
      company: get("company"),
      name: get("name").replace(/^[=+\-@]/, ""),
      breed: get("breed").toUpperCase(),
      startDate: get("startdate") || get("start"),
      endDate: get("enddate") || get("end"),
      sessions: get("sessions"),
      location: get("location"),
      format: get("format"),
      catalogUrl: get("catalogurl") || get("catalog"),
      hipCount: get("hipcount"),
      status: get("status"),
      sourceUrl: get("sourceurl") || get("source"),
    });
    if ("error" in sale) return sale;
    out.push(sale);
  }
  return out;
}

function splitCsv(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"' && line[i + 1] === '"') {
      current += '"';
      i += 1;
    } else if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) {
      cells.push(current.trim());
      current = "";
    } else current += ch;
  }
  cells.push(current.trim());
  return cells;
}

const photoBody = express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: "8mb" });
adminRouter.post(
  "/hips/:id/photo",
  photoBody,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    // Sellers upload from the signed-in route below. This admin path is not used.
    res.status(404).json({ error: "Photo not found." });
  }),
);

const memberPhotos = Router();
memberPhotos.use(requireAuth);
memberPhotos.post(
  "/hips/:id/photos",
  photoBody,
  asyncRoute(async (req, res) => {
    if (hubOff(req, res)) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Hip not found." });
    const me = (req as AuthenticatedRequest).user.id;
    const hip = await supabase.from("hub_hips").select("id,seller_id,featured_until").eq("id", req.params.id).maybeSingle();
    if (!hip.data || hip.data.seller_id !== me || !hip.data.featured_until || Date.parse(hip.data.featured_until) <= Date.now())
      return res.status(403).json({ error: "Feature this hip with the Featured sponsorship before adding your photo." });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    const kind = imageType(body);
    if (!kind || kind.extension === "gif") return res.status(400).json({ error: "Upload a JPEG, PNG, or WebP photo you took." });
    const id = randomUUID();
    const storagePath = `hub/${req.params.id}/${id}.${kind.extension}`;
    await auctionStore().put(PHOTO_BUCKET, storagePath, body, kind.contentType);
    const saved = await supabase.from("hub_feature_photos").insert({ id, hip_id: req.params.id, account_id: me, storage_path: storagePath, content_type: kind.contentType, bytes: body.length }).select("id").single();
    if (saved.error) return res.status(503).json({ error: "The photo could not be saved." });
    res.status(201).json({ auctionsHub: true, id, url: `${siteOrigin()}/api/auctions/hips/${req.params.id}/photos/${id}` });
  }),
);

publicRouter.use(memberPhotos);

export async function noteHipWatchers(hipId: string, line: string) {
  const { data } = await supabase.from("hub_watches").select("account_id").eq("hip_id", hipId).limit(500);
  for (const watch of data ?? []) {
    await queueHubAlert({ accountId: watch.account_id, targetKey: `hip:${hipId}`, line, link: `/auctions/hips/${hipId}` });
  }
}

export { publicRouter as auctionHubRouter, adminRouter as auctionHubAdminRouter };
