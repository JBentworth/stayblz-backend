import { Router, type Request, type Response } from "express";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { isUuid, readOptionalStableId } from "../middleware/stable";
import { horseAccess, resolveCareerHorse } from "../lib/communityHorses";
import { schemaMissing } from "../lib/schemaGap";
import { supabase } from "../lib/supabase";
import { BillingError, sendBillingError } from "../lib/billing/errors";
import { horseWebReturnTo } from "../lib/horseWebBilling";
import { loadEnrichedHorseFacts, loadPublicHorseFacts, lookupPublicPayload, previewPublicFacts } from "../lib/stayblzAiPublicFacts";
import { horseCareerSummaryOn, horsePublicLookupV2On } from "../lib/features";
import { fillEmptyHorseFields, horsePageExtras, ownerEditSummary, saveLookupFacts } from "../lib/horseCareerStore";
import { horseWebComplimentary } from "../lib/horseWebBilling";
import { lookupHorsePublic } from "../lib/horsePublicLookup";
import { horseWebLiveDecision } from "../lib/horseWebBilling";
import { isDatabaseBusy } from "../lib/dbBusy";

const router = Router();
const perUser = (req: Request) => (req as AuthenticatedRequest).user?.id ?? null;
const previewLimit = authLimit("horse-public-facts", 5, 60_000, perUser);
const lookupLimit = authLimit("horse-lookup-public", 5, 60_000, perUser);

router.use(requireAuth);

function text(value: unknown, max: number) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function yearOf(value: unknown) {
  const year = typeof value === "number" ? value : typeof value === "string" && /^\d{4}$/.test(value.trim()) ? Number(value) : null;
  return year && year >= 1950 && year <= 2100 ? year : null;
}

function isStaff(user: { role?: string }) {
  return user.role === "admin" || user.role === "superadmin";
}

/**
 * Owners, co-owners, and staff use the horse itself. A stable is checked only when
 * someone else acts on a horse that is actually in that stable.
 */
async function previewAccess(user: { id: string; role?: string }, horse: { id: string; owner_id: string }, stableId: string | null) {
  if (isStaff(user) || user.id === horse.owner_id) return "ok" as const;
  const access = await horseAccess(horse, user.id);
  if (access && (access.role === "lead" || access.role === "coowner")) return "ok" as const;
  if (!stableId) return "missing" as const;
  const member = await supabase.from("stable_memberships").select("role").eq("stable_id", stableId).eq("user_id", user.id).maybeSingle();
  if (member.error) return "unavailable" as const;
  if (!member.data || !["owner", "manager", "member"].includes(member.data.role)) return "denied" as const;
  const linked = await supabase.from("member_horses").select("id").eq("stable_id", stableId).eq("owner_horse_id", horse.id).limit(1);
  if (linked.error) return "unavailable" as const;
  return (linked.data ?? []).length ? ("ok" as const) : ("missing" as const);
}

/** POST /api/horses/lookup-public — signed-in lookup before a horse is saved. Not a Stayblz AI run. No stable required. */
router.post(
  "/lookup-public",
  lookupLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = text(body.name ?? body.horse ?? body.horseName, 80);
    if (!name) return res.status(400).json({ error: "Enter the horse's name.", code: "horse_required" });
    const viewer = (req as AuthenticatedRequest).user;
    try {
      const found = await loadEnrichedHorseFacts({
        name,
        breed: text(body.breed, 60),
        sire: text(body.sire, 80),
        dam: text(body.dam, 80),
        year: yearOf(body.foalingYear ?? body.foaledYear ?? body.year),
        sex: text(body.sex, 40),
        color: text(body.color, 40),
        registrationNumber: text(body.registrationNumber ?? body.registration ?? body.regNumber, 40),
        userId: viewer?.id ?? null,
        actor: viewer,
        stableId: readOptionalStableId(req),
        billing: "require",
        returnTo: horseWebReturnTo(),
      });
      res.json(lookupPublicPayload(name, found));
    } catch (error) {
      if (error instanceof BillingError) return sendBillingError(res, error);
      throw error;
    }
  }),
);

/** POST /api/horses/:id/public-facts — owner preview of public facts. Does not save and does not meter Stayblz AI. */
router.post(
  "/:id/public-facts",
  previewLimit,
  asyncRoute(async (req: Request, res: Response) => {
    const horseId = String(req.params.id ?? "");
    if (!isUuid(horseId)) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const viewer = (req as AuthenticatedRequest).user;
    const found = await supabase
      .from("owner_horses")
      .select("id,owner_id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,trainer,location,description,state_bred,formfav_name,formfav_code,registration_number,registry,in_foal_to,cover_date,status")
      .eq("id", horseId)
      .maybeSingle();
    if (found.error) return res.status(503).json({ error: "Horse lookup isn't available right now.", code: "horse_unavailable" });
    if (!found.data) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const access = await previewAccess(viewer, { id: found.data.id, owner_id: found.data.owner_id }, readOptionalStableId(req));
    if (access === "unavailable") return res.status(503).json({ error: "Horse lookup isn't available right now.", code: "horse_unavailable" });
    if (access === "denied") return res.status(403).json({ error: "You do not have access to this stable.", code: "stable_access_denied" });
    if (access !== "ok") return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    try {
      if (horsePublicLookupV2On()) {
        if (!horseWebComplimentary(viewer)) {
          try {
            await horseWebLiveDecision(viewer, horseWebReturnTo(`/community/horses/${horseId}`));
          } catch (error) {
            if (error instanceof BillingError) return sendBillingError(res, error);
            return res.status(503).json({ error: "Horse lookup billing isn't ready yet.", code: "schema_pending" });
          }
        }
        const lookup = await lookupHorsePublic(
          {
            name: String(found.data.name ?? ""),
            sire: found.data.sire,
            dam: found.data.dam,
            year: found.data.foaled_year,
            sex: found.data.sex,
            color: found.data.color,
            breed: found.data.breed,
          },
          { ownerHorseId: horseId, userId: viewer.id, trigger: "fill", retired: ["retired", "breeding"].includes(String(found.data.status ?? "")) },
        );
        if (lookup.status === "error") {
          const stored = await loadPublicHorseFacts({
            name: String(found.data.name ?? ""),
            sire: found.data.sire,
            dam: found.data.dam,
            year: found.data.foaled_year,
            breed: found.data.breed,
            userId: viewer.id,
          });
          const extras = await horsePageExtras(horseId, found.data);
          return res.json({
            horseId,
            saved: false,
            status: "partial",
            partial: true,
            reason: lookup.reason,
            liveLookupUnavailable: true,
            source: "stayblz_records",
            report: null,
            identity: {
              name: found.data.name ?? null,
              sire: stored.profileFields.sire ?? found.data.sire ?? null,
              dam: stored.profileFields.dam ?? found.data.dam ?? null,
              damsire: stored.profileFields.damSire ?? found.data.dam_sire ?? null,
              foalYear: stored.profileFields.foaledYear ?? found.data.foaled_year ?? null,
              sex: stored.profileFields.sex ?? found.data.sex ?? null,
              color: stored.profileFields.color ?? found.data.color ?? null,
              registrationNumber: stored.profileFields.registrationNumber ?? found.data.registration_number ?? null,
            },
            pedigree: { generations: [] },
            sire: null,
            produce: [],
            covering: null,
            trainers: [],
            racingOwners: [],
            about: null,
            photos: [],
            careerSummary: extras.careerSummary ?? null,
            seasons: extras.seasons ?? [],
            stakes: extras.stakes ?? [],
            highlights: extras.highlights ?? [],
            sales: [],
            catalog: null,
            profileFields: stored.profileFields,
          });
        }
        if (lookup.status === "found" || lookup.status === "partial") {
          await saveLookupFacts(found.data, lookup.facts, "public_web");
        }
        const filled = await fillEmptyHorseFields(found.data, lookup.facts);
        const extras = await horsePageExtras(horseId, filled.horse);
        return res.json({
          horseId,
          saved: true,
          status: lookup.status,
          reason: lookup.reason,
          report: filled.report,
          identity: lookup.facts.identity,
          pedigree: lookup.facts.pedigree,
          sire: lookup.facts.sireDetails,
          produce: lookup.facts.produce,
          covering: lookup.facts.covering,
          trainers: lookup.facts.trainers,
          racingOwners: lookup.facts.racingOwners,
          about: lookup.facts.about,
          photos: lookup.facts.photos,
          careerSummary: extras.careerSummary ?? null,
          seasons: extras.seasons ?? [],
          stakes: extras.stakes ?? [],
          highlights: extras.highlights ?? [],
          sales: lookup.facts.sales,
          catalog: lookup.facts.catalog,
        });
      }
      const facts = await loadEnrichedHorseFacts({
        name: String(found.data.name ?? ""),
        sire: found.data.sire,
        dam: found.data.dam,
        year: found.data.foaled_year,
        breed: found.data.breed,
        sex: found.data.sex,
        color: found.data.color,
        registrationNumber: found.data.registration_number,
        formfavName: found.data.formfav_name,
        formfavCode: found.data.formfav_code,
        userId: viewer.id,
        actor: viewer,
        stableId: readOptionalStableId(req),
        billing: "require",
        returnTo: horseWebReturnTo(`/community/horses/${horseId}`),
      });
      res.json(previewPublicFacts(found.data, facts));
    } catch (error) {
      if (error instanceof BillingError) return sendBillingError(res, error);
      throw error;
    }
  }),
);

router.get(
  "/:id/career-summary",
  asyncRoute(async (req: Request, res: Response) => {
    if (!horseCareerSummaryOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    const horseId = String(req.params.id ?? "");
    if (!isUuid(horseId)) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const viewer = (req as AuthenticatedRequest).user;
    try {
      const found = await resolveCareerHorse(viewer.id, horseId);
      if (!found) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
      if (found.owner_id && found.owner_id !== viewer.id) {
        const access = await previewAccess(viewer, { id: found.id, owner_id: found.owner_id }, readOptionalStableId(req));
        if (access === "unavailable") {
          return res.status(503).json({ error: "Career summary is busy. Try again in a moment.", code: "database_busy" });
        }
        if (access !== "ok") return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
      }
      res.json(await horsePageExtras(found.id, found ?? {}));
    } catch (error) {
      console.error("[career-summary]", error instanceof Error ? error.message : error);
      if (isDatabaseBusy(error)) {
        return res.status(503).json({ error: "Career summary is busy. Try again in a moment.", code: "database_busy" });
      }
      throw error;
    }
  }),
);

router.put(
  "/:id/career-summary",
  asyncRoute(async (req: Request, res: Response) => {
    if (!horseCareerSummaryOn()) return res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    const horseId = String(req.params.id ?? "");
    if (!isUuid(horseId)) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const viewer = (req as AuthenticatedRequest).user;
    const found = await supabase.from("owner_horses").select("id,owner_id").eq("id", horseId).maybeSingle();
    if (!found.data) return res.status(404).json({ error: "Horse not found.", code: "horse_not_found" });
    const access = await horseAccess(found.data, viewer.id);
    if (!access || (access.role !== "lead" && access.role !== "coowner")) return res.status(403).json({ error: "Only the owner can edit this career summary.", code: "owner_required" });
    try {
      const summary = await ownerEditSummary(horseId, (req.body ?? {}) as Record<string, unknown>);
      res.json({ careerSummary: summary });
    } catch (error) {
      if (error && typeof error === "object" && schemaMissing(error as { code?: string; message?: string })) {
        return res.status(503).json({ error: "Career summaries aren't ready yet.", code: "schema_pending" });
      }
      throw error;
    }
  }),
);

export default router;
