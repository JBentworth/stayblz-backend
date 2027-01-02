import { createHash } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import { requireRole, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { COMMUNITY_BUCKET, communityStorage } from "../lib/communityStorage";
import { r2Storage } from "../lib/r2Storage";
import { contentDisposition, PAPER_FILE_TYPES } from "../lib/horsePapers";
import { featureGate } from "../lib/features";
import { breedCode } from "../lib/careNetwork";
import { confirmedMares, reportDocument, reportRoute, REPORT_STATUSES, type MareRow } from "../lib/breedingReport";
import { uniqueStrings } from "../lib/labelDedupe";
import { fillRegistryPdf } from "../lib/registryPdf";
import { prefillValues } from "../lib/registryPrefill";
import { dropAdminReadCache, rememberAdminRead } from "../lib/adminReadCache";

const me = (req: Request) => (req as AuthenticatedRequest).user;
const forbidden = (res: Response) => res.status(403).json({ error: "Only a registry-documented owner or an approved agent can prepare this report.", code: "not_verified" });
const missing = (res: Response) => res.status(404).json({ error: "That stallion isn't available." });
const upload = express.raw({ type: () => true, limit: 10 * 1024 * 1024 });

type Stallion = {
  id: string;
  owner_id: string;
  name: string;
  breed: string;
  registration: string;
  farm_id: string | null;
  season_year: number;
};

async function loadStallion(id: string) {
  if (!isUuid(id)) return null;
  const { data, error } = await supabase.from("stallions").select("id,owner_id,name,breed,registration,farm_id,season_year").eq("id", id).maybeSingle();
  if (error) throw error;
  return (data as Stallion | null) ?? null;
}

async function accessFor(viewer: string, stallion: Stallion) {
  const route = reportRoute(stallion.breed);
  if (!route) return null;
  if (stallion.owner_id === viewer) {
    const { data, error } = await supabase
      .from("owner_horses")
      .select("id,name,breed,registration_number,ownership_status,sex")
      .eq("owner_id", viewer)
      .eq("ownership_status", "registry_documented");
    if (error) throw error;
    const documented = (data ?? []).some((horse) => {
      const breed = breedCode(horse.breed);
      if (breed !== route.breed) return false;
      const reg = String(horse.registration_number ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
      const stallionReg = stallion.registration.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
      if (stallionReg && reg === stallionReg) return true;
      return String(horse.name).trim().toLowerCase() === stallion.name.trim().toLowerCase();
    });
    if (documented) return "owner" as const;
  }
  const { data: own, error: ownError } = await supabase
    .from("breeding_report_agents")
    .select("id")
    .eq("user_id", viewer)
    .eq("status", "approved")
    .eq("scope", "stallion")
    .eq("stallion_id", stallion.id)
    .limit(1);
  if (ownError) throw ownError;
  if (own?.length) return "agent" as const;
  if (stallion.farm_id) {
    const { data: farm, error: farmError } = await supabase
      .from("breeding_report_agents")
      .select("id")
      .eq("user_id", viewer)
      .eq("status", "approved")
      .eq("scope", "farm")
      .eq("farm_id", stallion.farm_id)
      .limit(1);
    if (farmError) throw farmError;
    if (farm?.length) return "agent" as const;
    const { data: farmOwner, error: farmOwnerError } = await supabase
      .from("stallion_farms")
      .select("id")
      .eq("id", stallion.farm_id)
      .eq("owner_id", viewer)
      .limit(1);
    if (farmOwnerError) throw farmOwnerError;
    if (farmOwner?.length) return "owner" as const;
  }
  return null;
}

async function proofUrl(path: string | null) {
  if (!path) return null;
  if (r2Storage.isConfigured("private")) return r2Storage.signedUrl(`community/${path}`, { seconds: 300 });
  const { data, error } = await supabase.storage.from(COMMUNITY_BUCKET).createSignedUrl(path, 300);
  if (error || !data?.signedUrl) return null;
  return data.signedUrl as string;
}

function seasonOf(value: unknown) {
  const year = Number(value);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  return year;
}

async function candidates(stallionId: string, season: number) {
  const { data, error } = await supabase
    .from("stallion_inquiries")
    .select("id,mare,method,status,season_year")
    .eq("stallion_id", stallionId)
    .eq("season_year", season);
  if (error) throw error;
  return (data ?? [])
    .filter((row) => row.status === "booked" || row.status === "talking")
    .map((row) => {
      const mare = (row.mare ?? {}) as { name?: string; registration?: string; owner?: string };
      return {
        inquiryId: row.id,
        name: mare.name ?? "",
        registrationNumber: mare.registration ?? "",
        ownerOfRecord: mare.owner ?? "",
        method: row.method || "live_cover",
        coverStart: null,
        coverEnd: null,
        included: false,
      };
    })
    .filter((row) => row.name);
}

/** Farms prepare one season's breeding report. Stayblz does not send it. */
export function mountBreedingReports(router: Router) {
  router.use("/:id/breeding-reports", featureGate("stallionBreedingReport"));
  router.use("/:id/breeding-agents", featureGate("stallionBreedingReport"));
  router.use("/breeding-agents", featureGate("stallionBreedingReport"));

  router.get(
    "/:id/breeding-reports",
    asyncRoute(async (req, res) => {
      const stallion = await loadStallion(req.params.id).catch(() => null);
      if (!stallion) return missing(res);
      const who = await accessFor(me(req).id, stallion);
      if (!who) return forbidden(res);
      const route = reportRoute(stallion.breed)!;
      const season = seasonOf(req.query.season) ?? stallion.season_year;
      const { data: report } = await supabase.from("breeding_reports").select("*").eq("stallion_id", stallion.id).eq("season_year", season).maybeSingle();
      res.json({
        access: who,
        stallion: { id: stallion.id, name: stallion.name, breed: route.breed },
        seasonYear: season,
        ...reportDocument(route.registry, stallion.name),
        breedingMethods: uniqueStrings(reportDocument(route.registry, stallion.name).breedingMethods),
        registry: route.registry,
        candidates: await candidates(stallion.id, season),
        report: report
          ? { id: report.id, status: report.status, method: report.method, submittedOn: report.submitted_on, trackingNumber: report.tracking_number || null, mares: report.mares }
          : null,
      });
    }),
  );

  router.post(
    "/:id/breeding-reports",
    asyncRoute(async (req, res) => {
      const stallion = await loadStallion(req.params.id).catch(() => null);
      if (!stallion) return missing(res);
      const who = await accessFor(me(req).id, stallion);
      if (!who) return forbidden(res);
      const route = reportRoute(stallion.breed)!;
      const season = seasonOf(req.body?.seasonYear);
      if (!season) return res.status(400).json({ error: "Choose the breeding season." });
      let mares: MareRow[];
      try {
        mares = confirmedMares(req.body?.mares, route.breed);
      } catch {
        return res.status(400).json({ error: "Check the mare list." });
      }
      if (route.breed === "thoroughbred" && Array.isArray(req.body?.mares) && req.body.mares.some((row: { confirmed?: boolean; method?: string }) => row?.confirmed && row.method && row.method !== "live_cover")) {
        return res.status(400).json({ error: "A Thoroughbred report is live cover only. Embryo transfer is not offered.", code: "embryo_not_allowed" });
      }
      const facts = reportDocument(route.registry, stallion.name);
      const now = new Date().toISOString();
      const row = {
        stallion_id: stallion.id,
        season_year: season,
        registry: route.registry,
        document_key: facts.documentKey,
        mares,
        created_by: me(req).id,
        updated_at: now,
      };
      const { data: existing } = await supabase.from("breeding_reports").select("id,status").eq("stallion_id", stallion.id).eq("season_year", season).maybeSingle();
      const saved = existing
        ? await supabase.from("breeding_reports").update({ mares, updated_at: now }).eq("id", existing.id).select("*").single()
        : await supabase.from("breeding_reports").insert({ ...row, status: "draft" }).select("*").single();
      if (saved.error || !saved.data) return res.status(503).json({ error: "The breeding report could not be saved." });
      res.status(existing ? 200 : 201).json({ report: { id: saved.data.id, seasonYear: season, status: saved.data.status, mares: saved.data.mares }, document: facts });
    }),
  );

  router.post(
    "/:id/breeding-reports/prefill",
    asyncRoute(async (req, res) => {
      const stallion = await loadStallion(req.params.id).catch(() => null);
      if (!stallion) return missing(res);
      if (!(await accessFor(me(req).id, stallion))) return forbidden(res);
      const route = reportRoute(stallion.breed)!;
      const season = seasonOf(req.body?.seasonYear) ?? stallion.season_year;
      const { data: report } = await supabase.from("breeding_reports").select("mares,status").eq("stallion_id", stallion.id).eq("season_year", season).maybeSingle();
      const mares = confirmedMares(report?.mares ?? [], route.breed);
      const first = mares[0];
      const facts = reportDocument(route.registry, stallion.name);
      if (route.registry === "JC" || !facts.fillable) {
        return res.json({
          mode: "values",
          form: facts.form,
          onlineUrl: facts.onlineUrl,
          openLabel: "Open on Jockey Club",
          deadline: facts.deadline,
          deadlineSource: facts.deadlineSource,
          values: [
            { label: "Stallion", value: stallion.name, source: "stallion.name" },
            { label: "Registration number", value: stallion.registration, source: "stallion.registration" },
            { label: "Breeding year", value: String(season), source: "report.season" },
            ...mares.map((mare) => ({
              label: mare.name,
              value: [mare.registrationNumber, mare.ownerOfRecord, mare.coverStart && mare.coverEnd ? `${mare.coverStart} to ${mare.coverEnd}` : "", mare.method].filter(Boolean).join(" · "),
              source: "report.mare",
            })),
          ],
          submission: facts.submission,
        });
      }
      const values = {
        ...prefillValues({
          horse: { name: stallion.name, registration_number: stallion.registration },
          owner: { name: "", email: "", city: "" },
          ownerMemberId: "",
          microchip: "",
          buyer: { name: "", email: "", city: "", memberId: "" },
          body: { breeding: { mares: first ? [{ name: first.name, registrationNumber: first.registrationNumber }] : [] } },
        }),
        "breeding.year": String(season),
      };
      const pdf = await fillRegistryPdf(facts.documentKey, values, []);
      if (!pdf) return res.status(503).json({ error: "The form could not be filled." });
      await supabase.from("breeding_reports").update({ status: "downloaded", updated_at: new Date().toISOString() }).eq("stallion_id", stallion.id).eq("season_year", season);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", contentDisposition("attachment", "stallion-breeding-report.pdf"));
      res.setHeader("Cache-Control", "private, no-store");
      res.end(pdf);
    }),
  );

  router.post(
    "/:id/breeding-reports/status",
    asyncRoute(async (req, res) => {
      const stallion = await loadStallion(req.params.id).catch(() => null);
      if (!stallion) return missing(res);
      if (!(await accessFor(me(req).id, stallion))) return forbidden(res);
      const route = reportRoute(stallion.breed)!;
      const season = seasonOf(req.body?.seasonYear);
      const status = req.body?.status;
      if (!season || !REPORT_STATUSES.includes(status)) return res.status(400).json({ error: "Choose the season and a status." });
      const facts = reportDocument(route.registry, stallion.name);
      const method = req.body?.method;
      if (status === "submitted") {
        const allowed = new Set(facts.submission?.methods.map((item) => item.type) ?? []);
        if (!allowed.has(method)) return res.status(422).json({ error: "That form is not sent that way.", code: "method_not_allowed" });
      }
      const { data, error } = await supabase
        .from("breeding_reports")
        .update({
          status,
          method: typeof method === "string" ? method : null,
          submitted_on: typeof req.body?.submittedOn === "string" ? req.body.submittedOn : null,
          tracking_number: typeof req.body?.trackingNumber === "string" ? req.body.trackingNumber.slice(0, 80) : "",
          updated_at: new Date().toISOString(),
        })
        .eq("stallion_id", stallion.id)
        .eq("season_year", season)
        .select("id,status,method,submitted_on,tracking_number")
        .maybeSingle();
      if (error || !data) return res.status(404).json({ error: "Save the report before marking it sent." });
      res.json({ filing: { status: data.status, method: data.method, submittedOn: data.submitted_on, trackingNumber: data.tracking_number || null } });
    }),
  );

  router.post(
    "/:id/breeding-agents",
    authLimit("breeding-agent", 10, 60 * 60_000, (req) => me(req).id),
    (req, res, next) => {
      upload(req, res, (error?: { type?: string }) => {
        if (error?.type === "entity.too.large") return res.status(413).json({ error: "Files can be up to 10 MB." });
        if (error) return next(error);
        next();
      });
    },
    asyncRoute(async (req, res) => {
      const stallion = await loadStallion(req.params.id).catch(() => null);
      if (!stallion) return missing(res);
      const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const allowed = PAPER_FILE_TYPES[type];
      const body = req.body as Buffer;
      if (!allowed || !Buffer.isBuffer(body) || !allowed.looksRight(body)) return res.status(415).json({ error: "Upload a JPG, PNG, WebP, or PDF." });
      const path = `breeding-agents/${stallion.id}/${createHash("sha256").update(body).digest("hex").slice(0, 16)}.${allowed.extension}`;
      try {
        await communityStorage.upload(path, body, type);
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
      const { data, error } = await supabase
        .from("breeding_report_agents")
        .insert({
          scope: "stallion",
          stallion_id: stallion.id,
          farm_id: stallion.farm_id,
          user_id: me(req).id,
          status: "pending",
          proof_path: path,
          granted_by: null,
        })
        .select("id,status")
        .single();
      if (error || !data) return res.status(503).json({ error: "The request could not be saved." });
      dropAdminReadCache("breeding-agents:");
      res.status(201).json({ agent: { id: data.id, status: data.status } });
    }),
  );

  router.post(
    "/breeding-agents/:agent",
    requireRole("admin"),
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.agent)) return missing(res);
      const decision = req.body?.decision;
      if (decision !== "approve" && decision !== "revoke") return res.status(400).json({ error: "Choose approve or revoke." });
      const { data: row } = await supabase.from("breeding_report_agents").select("id,user_id,status").eq("id", req.params.agent).maybeSingle();
      if (!row) return missing(res);
      if (row.user_id === me(req).id) return res.status(403).json({ error: "You cannot approve your own request.", code: "self_approval" });
      const status = decision === "approve" ? "approved" : "revoked";
      const { data, error } = await supabase
        .from("breeding_report_agents")
        .update({ status, granted_by: decision === "approve" ? me(req).id : row.user_id === me(req).id ? null : me(req).id, decided_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", row.id)
        .select("id,status,granted_by")
        .single();
      if (error || !data) return res.status(503).json({ error: "The decision could not be saved." });
      dropAdminReadCache("breeding-agents:");
      res.json({ agent: { id: data.id, status: data.status } });
    }),
  );
}

const QUEUE_STATUS = ["pending", "approved", "revoked"] as const;

/** Staff queue for agent requests. Mounted at /api/admin/breeding-report-agents. */
export const breedingAgentQueue = Router();
breedingAgentQueue.use(featureGate("stallionBreedingReport"));
breedingAgentQueue.use(requireRole("admin"));
breedingAgentQueue.get(
  "/",
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "pending";
    if (!QUEUE_STATUS.includes(status as (typeof QUEUE_STATUS)[number])) return res.status(400).json({ error: "Choose pending, approved, or revoked." });
    const started = Date.now();
    try {
      const agents = await rememberAdminRead(`breeding-agents:${status}`, async () => {
        const { data, error } = await supabase.from("breeding_report_agents").select("id,user_id,stallion_id,farm_id,status,proof_path,created_at").eq("status", status).order("created_at");
        if (error) throw error;
        const rows = data ?? [];
        const userIds = [...new Set(rows.map((row) => row.user_id).filter(Boolean))];
        const stallionIds = [...new Set(rows.map((row) => row.stallion_id).filter(Boolean))];
        const farmIds = [...new Set(rows.map((row) => row.farm_id).filter(Boolean))];
        const [{ data: people }, { data: stallions }, { data: farms }, proofs] = await Promise.all([
          userIds.length ? supabase.from("accounts").select("id,first_name,last_name").in("id", userIds) : Promise.resolve({ data: [] }),
          stallionIds.length ? supabase.from("stallions").select("id,name").in("id", stallionIds) : Promise.resolve({ data: [] }),
          farmIds.length ? supabase.from("stallion_farms").select("id,name").in("id", farmIds) : Promise.resolve({ data: [] }),
          Promise.all(rows.map((row) => proofUrl(row.proof_path))),
        ]);
        const person = new Map((people ?? []).map((row) => [row.id, `${row.first_name ?? ""} ${row.last_name ?? ""}`.replace(/\s+/g, " ").trim()]));
        const stallionName = new Map((stallions ?? []).map((row) => [row.id, row.name]));
        const farmName = new Map((farms ?? []).map((row) => [row.id, row.name]));
        return rows.map((row, index) => ({
          id: row.id,
          status: row.status,
          requestedAt: row.created_at,
          requester: { id: row.user_id, name: person.get(row.user_id) || "Stayblz member" },
          stallion: row.stallion_id ? { id: row.stallion_id, name: stallionName.get(row.stallion_id) ?? "" } : null,
          farm: row.farm_id ? { id: row.farm_id, name: farmName.get(row.farm_id) ?? "" } : null,
          proofUrl: proofs[index] ?? null,
        }));
      });
      res.set("Server-Timing", `admin-breeding-agents;dur=${Date.now() - started}`);
      res.json({ agents });
    } catch {
      res.status(503).json({ error: "The agent queue is unavailable." });
    }
  }),
);

export function mountPublicBreedingReport(router: Router) {
  router.get(
    "/:id/breeding-report",
    featureGate("stallionBreedingReport"),
    asyncRoute(async (req, res) => {
      if (!isUuid(req.params.id)) return missing(res);
      const season = seasonOf(req.query.season);
      if (!season) return res.status(400).json({ error: "Choose the breeding season." });
      const { data, error } = await supabase
        .from("breeding_reports")
        .select("id")
        .eq("stallion_id", req.params.id)
        .eq("season_year", season)
        .neq("status", "draft")
        .limit(1);
      if (error) return res.status(503).json({ error: "Breeding reports are temporarily unavailable." });
      res.json({ exists: (data ?? []).length > 0 });
    }),
  );
}
