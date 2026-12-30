import express, { Router, type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { requireAuth, type AuthenticatedRequest } from "../middleware/auth";
import {
  requireStable,
  requireStableManager,
  isUuid,
} from "../middleware/stable";
import { asyncRoute } from "../middleware/asyncRoute";
import { authLimit } from "../middleware/authLimits";
import { supabase } from "../lib/supabase";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, communityStorage } from "../lib/communityStorage";
import { breedConfirmState } from "../lib/breedConfirm";
import { breedCode } from "../lib/careNetwork";
import { featureOn } from "../lib/features";
import {
  scope,
  text,
  horseInput,
  HorseInputError,
  trackingInput,
  inventoryRecord,
  trackerRecord,
  postRecord,
  withClientMembers,
  teamMember,
} from "../lib/workspace";
import { mergeTrainer, papersLabel } from "../lib/inventoryTrainer";
import { barnTrainingStatus } from "../lib/barnStatus";
import { withDatabaseDeadline } from "../lib/dbGate";
import { parentForDisplay } from "../lib/parentage";
import {
  LINK_MY_HORSES_CAP,
  inventoryFromPersonalHorse,
  linkedMemberHorses,
  loadPersonalHorses,
  personalHorseCard,
  trackingForLinkedHorse,
  type PersonalHorseRow,
} from "../lib/linkMyHorses";

const inventoryCache = new Map<string, { at: number; body: Record<string, unknown> }>();
const INVENTORY_TTL_MS = 15_000;
const INVENTORY_STALE_MS = 60_000;
const inventoryCacheOn = () => process.env.NODE_ENV !== "test" || process.env.USER_CACHE === "on";
function forgetInventory(stableId: string) {
  inventoryCache.delete(stableId);
}
function breedsDiffer(current: unknown, next: unknown) {
  const left = typeof current === "string" ? current : "";
  const right = typeof next === "string" ? next : "";
  const a = breedCode(left);
  const b = breedCode(right);
  if (a && b) return a !== b;
  return left.trim().toLowerCase() !== right.trim().toLowerCase();
}

export const memberInventory = Router(),
  memberHorses = Router(),
  memberFeed = Router();
for (const router of [memberInventory, memberFeed])
  router.use(requireAuth, requireStable);
memberInventory.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.on("finish", () => {
      if (res.statusCode < 400) forgetInventory(scope(req).stable.id);
    });
  }
  next();
});
// Public-facts and name lookup are owner routes. A missing stable must not answer them.
memberHorses.use(requireAuth, (req, res, next) => {
  if (req.method === "POST" && (req.path === "/lookup-public" || req.path === "/ai-fill" || req.path.endsWith("/public-facts"))) {
    next();
    return;
  }
  requireStable(req, res, next);
});
const unavailable = (res: any) =>
  res
    .status(503)
    .json({ error: "Stable records are unavailable. Please try again." });
const validId = (req: any, res: any, next: any) =>
  isUuid(req.params.id)
    ? next()
    : res.status(404).json({ error: "Record not found." });
/** Stable horses as the browser sees them, with linked clients' current names (see withClientMembers). */
const shownItems = (req: Request, rows: any[]) => withClientMembers(scope(req).stable.id, rows.map(inventoryRecord));
/**
 * A barn horse sent from an owner's horse carries that link and the registry state.
 * `owned` is the old name for `registryDocumented`. A barn-only horse has neither.
 */
type LinkedOwnerHorse = {
  ownership_status: string;
  breed_source: string;
  breed: string;
  sex?: string;
  color?: string;
  foaled_year?: number | null;
  status?: string;
  sire?: string;
  dam?: string;
  dam_sire?: string | null;
  name?: string;
};

async function withOwnerClaims<T extends { id: string }>(rows: any[], items: T[]) {
  const ids = [...new Set(rows.map((row) => row.owner_horse_id).filter((id): id is string => typeof id === "string"))];
  const claims = new Map<string, LinkedOwnerHorse>();
  if (ids.length) {
    const { data, error } = await supabase
      .from("owner_horses")
      .select("id,name,ownership_status,breed_source,breed,sex,color,foaled_year,status,sire,dam,dam_sire")
      .in("id", ids);
    if (error) throw error;
    for (const horse of data ?? []) claims.set(horse.id as string, horse);
  }
  const linked = new Map(rows.map((row) => [row.id as string, (row.owner_horse_id as string | null) ?? null]));
  return items.map((item) => {
    const ownerHorseId = linked.get(item.id) ?? null;
    const horse = ownerHorseId ? claims.get(ownerHorseId) : undefined;
    const extra: Record<string, unknown> = { ownerHorseId };
    const current = item as {
      horseName?: string;
      sire?: string;
      dam?: string;
      damSire?: string;
      sex?: string;
      breed?: string;
      color?: string;
      foalYear?: number | null;
      category?: string;
      ownership?: string;
    };
    if (horse) {
      const name = current.horseName || horse.name || "";
      const sire = parentForDisplay(name, horse.sire);
      const dam = parentForDisplay(name, horse.dam);
      const damSire = parentForDisplay(name, horse.dam_sire);
      if (sire) extra.sire = sire;
      if (dam) extra.dam = dam;
      if (damSire) extra.damSire = damSire;
      if (typeof horse.sex === "string" && horse.sex.trim()) extra.sex = horse.sex.trim();
      if (typeof horse.breed === "string" && horse.breed.trim()) extra.breed = horse.breed.trim();
      if (typeof horse.color === "string") extra.color = horse.color.trim();
      if (typeof horse.foaled_year === "number") extra.foalYear = horse.foaled_year;
      if (typeof horse.status === "string" && horse.status.trim()) extra.category = horse.status.trim();
    } else if (typeof current.category === "string" && current.category.trim()) {
      extra.category = current.category.trim();
    }
    extra.sentByOwner = current.ownership === "client" && !!ownerHorseId;
    if (featureOn("ownershipStates")) {
      const ownerClaim = horse?.ownership_status ?? null;
      extra.ownerClaim = ownerClaim;
      extra.registryDocumented = ownerClaim === "registry_documented";
      extra.owned = extra.registryDocumented;
    }
    if (featureOn("breedConfirmation")) {
      Object.assign(extra, horse ? breedConfirmState(horse.breed, horse.breed_source) : breedConfirmState(current.breed, "owner_entered"));
    }
    return { ...item, ...extra };
  });
}
const shownItem = async (req: Request, row: any) => (await withOwnerClaims([row], await shownItems(req, [row])))[0];
const NOT_ON_TEAM = "Pick someone on this team, or type the client's name.";
/**
 * A client linked to a team member: they must be on this stable's team, and the horse saves their name as it is now.
 * Returns false (and answers) when the save can't go ahead.
 */
async function checkClient(req: Request, res: Response, inventory: ReturnType<typeof horseInput>) {
  if (!inventory.clientUserId) return true;
  let member;
  try {
    member = await teamMember(scope(req).stable.id, inventory.clientUserId);
  } catch {
    unavailable(res);
    return false;
  }
  if (!member) {
    res.status(400).json({ error: NOT_ON_TEAM, code: "client_not_on_team" });
    return false;
  }
  inventory.clientUserId = member.id;
  inventory.clientName = member.displayName.slice(0, 120);
  return true;
}
async function checkBillingClient(req: Request, res: Response, inventory: ReturnType<typeof horseInput>) {
  if (!inventory.billingClientId) return true;
  const { data, error } = await supabase
    .from("billing_clients")
    .select("id")
    .eq("id", inventory.billingClientId)
    .eq("stable_id", scope(req).stable.id)
    .maybeSingle();
  if (error) {
    unavailable(res);
    return false;
  }
  if (!data) {
    res.status(400).json({ error: "Choose one of this stable's clients.", code: "client_not_found" });
    return false;
  }
  return true;
}

memberInventory.get(
  "/",
  asyncRoute(async (req, res) => {
    const started = Date.now();
    const { stable } = scope(req);
    try {
      const cached = inventoryCacheOn() ? inventoryCache.get(stable.id) : undefined;
      const age = cached ? Date.now() - cached.at : Infinity;
      const loadInventory = () => withDatabaseDeadline(2_500, async () => {
              const { data, error } = await supabase
                .from("member_horses")
                .select("id,inventory,owner_horse_id")
                .eq("stable_id", stable.id)
                .order("created_at");
              if (error) throw error;
              const rows = data ?? [];
              const items = rows.map(inventoryRecord);
              // Client names and owner-claim flags are independent reads of the same horse list.
              const [named, claimed] = await Promise.all([withClientMembers(stable.id, items), withOwnerClaims(rows, items)]);
              const merged = named.map((item, index) => ({
                ...claimed[index],
                clientName: item.clientName,
                clientUserId: item.clientUserId,
              }));
              const payload: Record<string, unknown> = { items: merged };
              if (featureOn("ownershipStates")) payload.disclaimer = "Stayblz does not establish legal ownership. Ownership is recorded by The Jockey Club (Thoroughbreds) and AQHA (Quarter Horses).";
              if (inventoryCacheOn()) inventoryCache.set(stable.id, { at: Date.now(), body: payload });
              return payload;
            });
      const body =
        cached && age < INVENTORY_TTL_MS
          ? cached.body
          : cached && age < INVENTORY_STALE_MS
            ? (void loadInventory().catch(() => undefined), cached.body)
            : await loadInventory();
      res.set("Server-Timing", `inventory;dur=${Date.now() - started}`);
      res.json(body);
    } catch {
      unavailable(res);
    }
  }),
);
memberInventory.get(
  "/my-horses",
  asyncRoute(async (req, res) => {
    const { stable, user } = scope(req);
    try {
      const [horses, linked] = await Promise.all([loadPersonalHorses(user.id), linkedMemberHorses(stable.id)]);
      res.json({
        horses: horses.map((horse) => personalHorseCard(horse, linked.get(horse.id.toLowerCase()) ?? null)),
      });
    } catch {
      unavailable(res);
    }
  }),
);
memberInventory.post(
  "/link-my-horses",
  requireStableManager,
  asyncRoute(async (req, res) => {
    const rawIds = req.body?.ownerHorseIds;
    if (!Array.isArray(rawIds) || !rawIds.length) {
      return res.status(400).json({ error: "Choose at least one of your horses.", code: "horses_required" });
    }
    if (rawIds.length > LINK_MY_HORSES_CAP) {
      return res.status(400).json({ error: `Link up to ${LINK_MY_HORSES_CAP} horses at a time.`, code: "too_many_horses" });
    }
    if (rawIds.some((id) => typeof id !== "string" || !isUuid(id))) {
      return res.status(400).json({ error: "Choose horses from your list.", code: "invalid_horse" });
    }
    const ownership = req.body?.ownership === undefined ? "stable" : req.body.ownership;
    if (ownership !== "stable" && ownership !== "client") {
      return res.status(400).json({ error: "Choose stable or client ownership.", code: "invalid_ownership" });
    }
    const ownerHorseIds = [...new Set((rawIds as string[]).map((id) => id.toLowerCase()))];
    const { stable, user } = scope(req);
    try {
      const mine = await loadPersonalHorses(user.id);
      const byId = new Map(mine.map((horse) => [horse.id.toLowerCase(), horse]));
      if (ownerHorseIds.some((id) => !byId.has(id))) {
        return res.status(403).json({ error: "Those horses aren't on your list.", code: "horse_not_owned" });
      }
      const linked = await linkedMemberHorses(stable.id);
      const toLink: PersonalHorseRow[] = [];
      let skippedCount = 0;
      for (const id of ownerHorseIds) {
        if (linked.has(id)) {
          skippedCount += 1;
          continue;
        }
        toLink.push(byId.get(id)!);
      }
      const created: { ownerHorseId: string; memberHorseId: string; name: string }[] = [];
      for (const horse of toLink) {
        const { data, error } = await supabase
          .from("member_horses")
          .insert({
            stable_id: stable.id,
            owner_horse_id: horse.id,
            created_by: user.id,
            inventory: inventoryFromPersonalHorse(horse, ownership),
            tracking: trackingForLinkedHorse(),
          })
          .select("id")
          .single();
        if (error || !data) return unavailable(res);
        created.push({ ownerHorseId: horse.id, memberHorseId: data.id as string, name: horse.name });
        linked.set(horse.id, data.id as string);
      }
      res.status(created.length ? 201 : 200).json({
        linked: created,
        linkedCount: created.length,
        skippedCount,
      });
    } catch {
      unavailable(res);
    }
  }),
);
memberInventory.get(
  "/:id",
  validId,
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("member_horses")
      .select("id,inventory,owner_horse_id,tracking")
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Record not found." });
    const item = await shownItem(req, data);
    res.json({ item, linked: await linkedHorse(data.owner_horse_id), tracking: trackingView(data.tracking) });
  }),
);
memberInventory.patch(
  "/:id/trainer",
  validId,
  requireStableManager,
  asyncRoute(async (req, res) => {
    try {
      mergeTrainer(undefined, req.body ?? {});
    } catch {
      return res.status(400).json({ error: "Check the trainer details and try again." });
    }
    const current = await supabase
      .from("member_horses")
      .select("id,inventory,tracking")
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .maybeSingle();
    if (current.error) return unavailable(res);
    if (!current.data) return res.status(404).json({ error: "Record not found." });
    const merged = mergeTrainer(current.data.inventory?.trainer, req.body ?? {});
    const tracking = { ...(current.data.tracking ?? {}), status: barnTrainingStatus({ ...current.data.inventory, trainer: merged }, current.data.tracking) };
    const { data, error } = await supabase
      .from("member_horses")
      .update({ inventory: { ...current.data.inventory, trainer: merged }, tracking })
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .select("id,inventory,owner_horse_id,tracking")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Record not found." });
    res.json({ item: await shownItem(req, data), linked: await linkedHorse(data.owner_horse_id), tracking: trackingView(data.tracking) });
  }),
);

function trackingView(tracking: any) {
  if (!tracking || typeof tracking !== "object") return null;
  const pick = (key: string) => (typeof tracking[key] === "string" && tracking[key].trim() ? tracking[key].trim() : "");
  const view = {
    status: pick("status"),
    lastWorkout: pick("lastWorkout"),
    nextRace: pick("nextRace"),
    location: pick("location"),
    trainer: pick("trainer"),
  };
  return Object.values(view).some(Boolean) ? view : null;
}

async function linkedHorse(id: unknown) {
  if (typeof id !== "string" || !isUuid(id)) return null;
  const { data, error } = await supabase
    .from("owner_horses")
    .select("name,breed,sex,foaled_year,color,sire,dam,dam_sire,registration_number,registry,ownership_status,location,description")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return null;
  const textOrNull = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const papers = papersLabel(data.ownership_status);
  return {
    name: textOrNull(data.name),
    breed: textOrNull(data.breed),
    sex: textOrNull(data.sex),
    foalYear: typeof data.foaled_year === "number" ? data.foaled_year : null,
    color: textOrNull(data.color),
    sire: textOrNull(data.sire),
    dam: textOrNull(data.dam),
    damSire: textOrNull(data.dam_sire),
    registrationNumber: textOrNull(data.registration_number),
    registry: textOrNull(data.registry),
    papers,
    location: textOrNull(data.location),
    about: textOrNull(data.description),
  };
}
memberInventory.post(
  "/",
  requireStableManager,
  asyncRoute(async (req, res) => {
    let inventory;
    try {
      inventory = horseInput(req.body ?? {});
    } catch (error) {
      return res
        .status(400)
        .json({ error: error instanceof HorseInputError ? error.message : "Enter a horse name and valid horse details." });
    }
    if (!(await checkClient(req, res, inventory))) return;
    if (!(await checkBillingClient(req, res, inventory))) return;
    const { stable, user } = scope(req);
    const { data, error } = await supabase
      .from("member_horses")
      .insert({
        stable_id: stable.id,
        created_by: user.id,
        inventory: { ...inventory, billingClientId: inventory.billingClientId ?? null },
        tracking: trackingInput({}),
      })
      .select("id,inventory")
      .single();
    if (error) return unavailable(res);
    res.status(201).json({ item: await shownItem(req, data) });
  }),
);
memberInventory.patch(
  "/:id",
  validId,
  requireStableManager,
  asyncRoute(async (req, res) => {
    let inventory;
    try {
      inventory = horseInput(req.body ?? {});
    } catch (error) {
      return res
        .status(400)
        .json({ error: error instanceof HorseInputError ? error.message : "Enter a horse name and valid horse details." });
    }
    if (!(await checkClient(req, res, inventory))) return;
    // Editing the details keeps the horse's photo (it has its own routes below).
    const current = await supabase
      .from("member_horses")
      .select("inventory,owner_horse_id")
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .maybeSingle();
    if (current.error) return unavailable(res);
    if (!current.data) return res.status(404).json({ error: "Record not found." });
    if (inventory.billingClientId === undefined) {
      inventory.billingClientId = isUuid(current.data.inventory?.billingClientId) ? current.data.inventory.billingClientId : null;
    }
    if (!(await checkBillingClient(req, res, inventory))) return;
    if (featureOn("ownershipStates") && current.data.owner_horse_id && breedsDiffer(current.data.inventory?.breed, inventory.breed)) {
      const linked = await supabase.from("owner_horses").select("ownership_status").eq("id", current.data.owner_horse_id).maybeSingle();
      if (linked.data?.ownership_status === "registry_documented")
        return res.status(409).json({ error: "This horse's breed is locked.", code: "breed_locked" });
    }
    const photo = current.data.inventory?.photo;
    const trainer = current.data.inventory?.trainer;
    const collarNumber = current.data.inventory?.collarNumber;
    const foalingRecip = current.data.inventory?.foalingRecip === true;
    const nextInventory = {
      ...inventory,
      billingClientId: inventory.billingClientId ?? null,
      ...(photo ? { photo } : {}),
      ...(trainer ? { trainer } : {}),
      ...(typeof collarNumber === "string" && collarNumber.trim() ? { collarNumber: collarNumber.trim().slice(0, 40) } : {}),
      ...(foalingRecip ? { foalingRecip: true } : {}),
    };
    const { data, error } = await supabase
      .from("member_horses")
      .update({ inventory: nextInventory })
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .select("id,inventory")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Record not found." });
    res.json({ item: await shownItem(req, data) });
  }),
);
/* ---------- Horse photos (boss, 2026-11-29: "we also need to be able to add pictures") ----------
 * One photo per stable horse, kept by communityStorage (R2 under stayblz/community/stable-horses/…, else Supabase).
 *   POST /api/inventory/:id/photo         owner/manager: raw JPG, PNG or WebP body, up to 6 MB (replaces the old one)
 *   POST /api/inventory/:id/photo/remove  owner/manager
 *   GET  /api/inventory-photos/:id/:version   any member of that horse's stable (an <img> can't send X-Stayblz-Stable,
 *        so membership is checked from the horse itself; everyone else gets the same 404 as a missing photo)
 */
export const MAX_STABLE_PHOTO_BYTES = MAX_IMAGE_BYTES;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"];
const rawPhoto = express.raw({ type: () => true, limit: MAX_STABLE_PHOTO_BYTES });
function readPhoto(req: Request, res: Response, next: NextFunction) {
  rawPhoto(req, res, (error?: any) => {
    if (error?.type === "entity.too.large")
      return res.status(413).json({ error: "Photos can be up to 6 MB.", code: "file_too_large" });
    if (error) return next(error);
    next();
  });
}
const photoLimit = authLimit("stable-photo-upload", 30, 10 * 60_000, (req) => (req as Partial<AuthenticatedRequest>).user?.id ?? null);
const photoUnavailable = (res: Response) =>
  res.status(503).json({ error: "Photo storage is busy. Try again in a moment." });

memberInventory.post(
  "/:id/photo",
  validId,
  requireStableManager,
  photoLimit,
  readPhoto,
  asyncRoute(async (req, res) => {
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const file = req.body;
    if (!PHOTO_TYPES.includes(type)) return res.status(415).json({ error: "Upload a JPG, PNG or WebP photo.", code: "file_type" });
    if (!Buffer.isBuffer(file) || !file.length) return res.status(400).json({ error: "That photo couldn't be read." });
    if (!IMAGE_TYPES[type](file))
      return res.status(415).json({ error: "That file doesn't look like the type of photo it claims to be.", code: "file_type" });
    const { stable } = scope(req);
    const current = await supabase
      .from("member_horses")
      .select("id,inventory")
      .eq("stable_id", stable.id)
      .eq("id", req.params.id)
      .maybeSingle();
    if (current.error) return unavailable(res);
    if (!current.data) return res.status(404).json({ error: "Record not found." });
    const version = randomUUID();
    const path = `stable-horses/${stable.id}/${req.params.id}/${version}`;
    try {
      await communityStorage.upload(path, file, type);
    } catch {
      return photoUnavailable(res);
    }
    const previous: unknown = current.data.inventory?.photo?.path;
    const { data, error } = await supabase
      .from("member_horses")
      .update({ inventory: { ...current.data.inventory, photo: { path, type, version } } })
      .eq("stable_id", stable.id)
      .eq("id", req.params.id)
      .select("id,inventory")
      .maybeSingle();
    if (error || !data) {
      await communityStorage.remove([path]).catch(() => undefined);
      return error ? unavailable(res) : res.status(404).json({ error: "Record not found." });
    }
    if (typeof previous === "string" && previous !== path) await communityStorage.remove([previous]).catch(() => undefined);
    res.status(201).json({ item: await shownItem(req, data) });
  }),
);
memberInventory.post(
  "/:id/photo/remove",
  validId,
  requireStableManager,
  asyncRoute(async (req, res) => {
    const { stable } = scope(req);
    const current = await supabase
      .from("member_horses")
      .select("id,inventory")
      .eq("stable_id", stable.id)
      .eq("id", req.params.id)
      .maybeSingle();
    if (current.error) return unavailable(res);
    if (!current.data) return res.status(404).json({ error: "Record not found." });
    const { photo, ...inventory } = current.data.inventory ?? {};
    const { data, error } = await supabase
      .from("member_horses")
      .update({ inventory })
      .eq("stable_id", stable.id)
      .eq("id", req.params.id)
      .select("id,inventory")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Record not found." });
    if (typeof photo?.path === "string") await communityStorage.remove([photo.path]).catch(() => undefined);
    res.json({ item: await shownItem(req, data) });
  }),
);

export const inventoryPhotos = Router();
inventoryPhotos.use(requireAuth);
inventoryPhotos.get(
  "/:id/:version",
  asyncRoute(async (req, res) => {
    const { id, version } = req.params;
    const missing = () => res.status(404).json({ error: "That photo isn't available." });
    const user = (req as AuthenticatedRequest).user;
    if (!isUuid(id) || !isUuid(version) || user.passwordSetupRequired) return missing();
    const horse = await supabase.from("member_horses").select("stable_id,inventory").eq("id", id).maybeSingle();
    if (horse.error) return unavailable(res);
    const photo = horse.data?.inventory?.photo;
    if (!horse.data || !photo || photo.version !== version || typeof photo.path !== "string") return missing();
    const member = await supabase
      .from("stable_memberships")
      .select("role")
      .eq("stable_id", horse.data.stable_id)
      .eq("user_id", user.id)
      .maybeSingle();
    if (member.error) return unavailable(res);
    if (!member.data || !["owner", "manager", "member"].includes(member.data.role)) return missing();
    let file: Buffer;
    try {
      file = await communityStorage.download(photo.path);
    } catch {
      return missing();
    }
    res.setHeader("Content-Type", PHOTO_TYPES.includes(photo.type) ? photo.type : "application/octet-stream");
    res.setHeader("Content-Length", String(file.length));
    res.setHeader("Content-Disposition", "inline");
    // A new photo gets a new address, so this exact file may be kept for a day (private: stable members only).
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.end(file);
  }),
);

memberHorses.get(
  "/",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("member_horses")
      .select("id,inventory,tracking")
      .eq("stable_id", scope(req).stable.id)
      .order("created_at");
    if (error) return unavailable(res);
    res.json({ horses: await withClientMembers(scope(req).stable.id, (data ?? []).map(trackerRecord)) });
  }),
);
memberHorses.get(
  "/:id",
  validId,
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("member_horses")
      .select("id,inventory,tracking")
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Horse not found." });
    res.json({ horse: (await withClientMembers(scope(req).stable.id, [trackerRecord(data)]))[0] });
  }),
);
memberHorses.patch(
  "/:id",
  validId,
  requireStableManager,
  asyncRoute(async (req, res) => {
    let tracking;
    try {
      tracking = trackingInput(req.body ?? {});
    } catch {
      return res
        .status(400)
        .json({
          error:
            "Enter valid tracking details and a condition between 0 and 100.",
        });
    }
    const { data, error } = await supabase
      .from("member_horses")
      .update({ tracking })
      .eq("stable_id", scope(req).stable.id)
      .eq("id", req.params.id)
      .select("id,inventory,tracking")
      .maybeSingle();
    if (error) return unavailable(res);
    if (!data) return res.status(404).json({ error: "Horse not found." });
    res.json({ horse: (await withClientMembers(scope(req).stable.id, [trackerRecord(data)]))[0] });
  }),
);
memberFeed.get(
  "/",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("member_posts")
      .select("id,author,role,body,created_at")
      .eq("stable_id", scope(req).stable.id)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return unavailable(res);
    res.json({ posts: (data ?? []).map(postRecord) });
  }),
);
memberFeed.post(
  "/",
  asyncRoute(async (req, res) => {
    let body;
    try {
      body = text(req.body?.body, 500);
    } catch {
      return res
        .status(400)
        .json({ error: "Write an update of 1–500 characters." });
    }
    const { stable, user } = scope(req);
    const { data, error } = await supabase
      .from("member_posts")
      .insert({
        stable_id: stable.id,
        author_id: user.id,
        author: user.displayName,
        role: stable.role,
        body,
      })
      .select("id,author,role,body,created_at")
      .single();
    if (error) return unavailable(res);
    res.status(201).json({ post: postRecord(data) });
  }),
);
