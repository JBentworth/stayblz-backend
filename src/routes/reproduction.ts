/**
 * Reproduction & Foaling. Staff routes mount at /api/workspace/reproduction
 * behind requireAuth + requireStable. Public share reads mount at /api/reproduction/share.
 */
import express, { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncRoute } from "../middleware/asyncRoute";
import { isUuid, type StableRequest } from "../middleware/stable";
import { supabase } from "../lib/supabase";
import { communityStorage } from "../lib/communityStorage";
import { contentDisposition } from "../lib/horsePapers";
import { featureOn } from "../lib/features";
import { schemaMissing } from "../lib/schemaGap";
import { recommendTiming, pregnancyDates, BREEDING_METHODS, INDUCTION_PREFS, type BreedingMethod, type InductionPref } from "../lib/reproTiming";
import { analyzeUltrasoundImage, walkthroughTurn } from "../lib/reproGemini";
import { sendTransactionalEmail, stayblzEmailHtml, escapeHtml } from "../lib/transactionalEmail";
import { sendAlertSms } from "../lib/alertSms";
import { siteOrigin } from "../lib/site";
import {
  BILLING_PRESETS,
  MAX_ULTRASOUND_BYTES,
  REPRO_IMAGE_TYPES,
  applyMareReproduction,
  asBool,
  asDay,
  asInt,
  asIso,
  asNum,
  asUuid,
  bad,
  checkOut,
  clientCheckOut,
  clip,
  cycleOut,
  emptyMareSummary,
  ensurePregnancy,
  etOut,
  foalingOut,
  frozenEmbryoOut,
  horseName,
  horseOwnership,
  hybridWrite,
  icsiSessionOut,
  ICSI_STATUSES,
  insertMilestones,
  loadMareFoaling,
  loadMareSummaries,
  loadStableHorse,
  mareOut,
  mediaOut,
  missingSchema,
  newShareToken,
  notFound,
  parseBreedDates,
  parseMareReproWrite,
  pregnancyOut,
  reminderOut,
  resolveBillingClient,
  shareIsActive,
  shareOut,
  syncPregnancyCycle,
  unavailable,
  watchOut,
  writeWithHybridFallback,
  foalingWatchSchemaGap,
} from "../lib/repro";
import { sendDailySummary, validTimeZone, type RecipientRow } from "../lib/reproDailySummary";
import { channelResult } from "../lib/reproAlertDelivery";
import { normalizePhoneE164 } from "../lib/sms";
import {
  LOCATION_STATUSES,
  UDDER_STAGES,
  checkinOut,
  clipCollar,
  compareFoalingWatchItems,
  computeAlertLevel,
  computeUrgencyLevel,
  daysUntilFoaling,
  isUtcToday,
  parseWindowDays,
  photoFileName,
  photoStoragePath,
  resolvePhotoField,
  storeFoalingPhoto,
  utcToday,
  addUtcDays,
  decodePhotoInput,
  decodePhotoBytes,
} from "../lib/reproFoalingWatch";
import {
  FOALING_SERVICE_PRESETS,
  billStayThrough,
  billThroughBody,
  boardingSchemaGap,
  chargeOut,
  collarNumber,
  departBody,
  horseLabel,
  horsePhotoUrl,
  loadStay,
  openStayForHorse,
  resolveFoalingClient,
  rpcStayMissing,
  serviceCreate,
  stayCreate,
  stayOut,
  stayPatch,
  todayUtc,
} from "../lib/reproFoalingBilling";

const staff = Router();
const publicShare = Router();
const rawImage = express.raw({ type: () => true, limit: MAX_ULTRASOUND_BYTES });
const aiJson = express.json({ limit: "8mb" });
const foalingJson = express.json({ limit: "32mb" });

function foalingPhotoBody(req: Request, res: Response, next: () => void) {
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type === "image/jpeg" || type === "image/png" || type === "image/webp") return rawImage(req, res, next);
  return foalingJson(req, res, next);
}

async function foalingWatchOverview(stableId: string) {
  const today = utcToday();
  const until = addUtcDays(today, 14);
  const [mares, pregnancies] = await Promise.all([
    supabase.from("repro_mares").select("id,member_horse_id,reproductive_status,foaling_watch_active").eq("stable_id", stableId).neq("reproductive_status", "archived").limit(500),
    supabase.from("repro_pregnancies").select("carrying_horse_id,expected_foaling_date,status").eq("stable_id", stableId).in("status", ["in_foal", "foal_watch"]).limit(500),
  ]);
  if (mares.error || pregnancies.error) return null;
  const due = new Set(
    ((pregnancies.data ?? []) as Record<string, unknown>[])
      .filter((row) => String(row.expected_foaling_date ?? "").slice(0, 10) <= until)
      .map((row) => String(row.carrying_horse_id)),
  );
  const watched = ((mares.data ?? []) as Record<string, unknown>[]).filter(
    (row) => row.foaling_watch_active === true || due.has(String(row.member_horse_id)),
  );
  if (!watched.length) return { totalOnWatch: 0, checkedInToday: 0, missingToday: 0, urgentBringInside: 0 };
  const ids = watched.map((row) => String(row.id));
  const checkins = await supabase
    .from("repro_foaling_checkins")
    .select("repro_mare_id,checked_in_at,urgency_level")
    .eq("stable_id", stableId)
    .in("repro_mare_id", ids)
    .order("checked_in_at", { ascending: false })
    .limit(2000);
  if (checkins.error) return null;
  const latest = new Map<string, Record<string, unknown>>();
  for (const row of (checkins.data ?? []) as Record<string, unknown>[]) {
    const id = String(row.repro_mare_id);
    if (!latest.has(id)) latest.set(id, row);
  }
  let checkedInToday = 0;
  let urgentBringInside = 0;
  for (const mare of watched) {
    const row = latest.get(String(mare.id));
    const todayCheck = Boolean(row && isUtcToday(row.checked_in_at, today));
    if (todayCheck) checkedInToday += 1;
    if (row?.urgency_level === "bring_inside") urgentBringInside += 1;
  }
  return {
    totalOnWatch: watched.length,
    checkedInToday,
    missingToday: watched.length - checkedInToday,
    urgentBringInside,
  };
}

const st = (req: Request) => (req as StableRequest).stable;
const me = (req: Request) => (req as StableRequest).user;
const bodyOf = (req: Request) => (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body) ? (req.body as Record<string, unknown>) : {});
const textParam = (value: unknown) => (typeof value === "string" ? value : "");

function gate(req: Request, res: Response, next: () => void) {
  if (!featureOn("reproduction")) {
    res.status(404).json({ error: "Route not found.", code: "route_not_found" });
    return;
  }
  next();
}

staff.use(gate);
publicShare.use(gate);
staff.use((req, _res, next) => {
  const url = req.url || "";
  if (url === "/transfers" || url.startsWith("/transfers?") || url.startsWith("/transfers/")) {
    req.url = "/embryo-transfers" + url.slice("/transfers".length);
  } else if (url === "/embryos" || url.startsWith("/embryos?") || url.startsWith("/embryos/")) {
    req.url = "/frozen-embryos" + url.slice("/embryos".length);
  }
  next();
});

async function horsesById(stableId: string, ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map<string, Record<string, unknown>>();
  const { data } = await supabase.from("member_horses").select("id,inventory,owner_horse_id").eq("stable_id", stableId).in("id", unique);
  return new Map((data ?? []).map((row) => [row.id as string, row as Record<string, unknown>]));
}

async function requireHorse(req: Request, res: Response, horseId: unknown) {
  const id = asUuid(horseId);
  if (!id) {
    bad(res, "Choose a horse in this stable.");
    return null;
  }
  const found = await loadStableHorse(st(req).id, id);
  if (found.error) {
    if (missingSchema(res, found.error)) return null;
    unavailable(res);
    return null;
  }
  if (!found.data) {
    notFound(res, "That horse");
    return null;
  }
  return found.data as Record<string, unknown>;
}

function managerOnly(req: Request, res: Response) {
  if (!["owner", "manager"].includes(st(req).role)) {
    res.status(403).json({ error: "Only this stable's owner and managers can create breeding charges.", code: "billing_staff_only" });
    return false;
  }
  return true;
}

function alertManagerOnly(req: Request, res: Response) {
  if (!["owner", "manager"].includes(st(req).role)) {
    res.status(403).json({ error: "Only this stable's owner and managers can change foaling alert recipients.", code: "repro_alert_staff_only" });
    return false;
  }
  return true;
}

function foalingBillingOnly(req: Request, res: Response) {
  if (!["owner", "manager"].includes(st(req).role)) {
    res.status(403).json({ error: "Only this stable's owner and managers can log foaling board and services.", code: "billing_staff_only" });
    return false;
  }
  return true;
}

const alertRecipientWrite = z.object({
  userId: z.string().uuid().optional(),
  email: z.string().trim().email().max(254).optional(),
  role: z.string().trim().min(1).max(40).optional(),
  pushReminders: z.boolean().optional(),
  dailyDm: z.boolean().optional(),
  dmSenderId: z.string().uuid().nullable().optional(),
  sendHourLocal: z.number().int().min(0).max(23).optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  summaryWindowDays: z.number().int().min(1).max(90).optional(),
  enabled: z.boolean().optional(),
  emailBackup: z.boolean().optional(),
  smsBackup: z.boolean().optional(),
  backupEmail: z.string().trim().email().max(254).nullable().optional(),
  backupPhone: z.string().trim().max(20).nullable().optional(),
});

function recipientOut(row: Record<string, unknown>, account?: Record<string, unknown> | null, pushReady = false) {
  const first = typeof account?.first_name === "string" ? account.first_name : "";
  const last = typeof account?.last_name === "string" ? account.last_name : "";
  return {
    id: row.id,
    userId: row.user_id,
    role: row.role,
    pushReminders: row.push_reminders === true,
    dailyDm: row.daily_dm === true,
    dmSenderId: row.dm_sender_id ?? null,
    sendHourLocal: row.send_hour_local,
    timezone: row.timezone,
    summaryWindowDays: row.summary_window_days,
    enabled: row.enabled === true,
    lastDailyDmDate: row.last_daily_dm_date ? String(row.last_daily_dm_date).slice(0, 10) : null,
    emailBackup: row.email_backup !== false,
    smsBackup: row.sms_backup !== false,
    backupEmail: typeof row.backup_email === "string" ? row.backup_email : null,
    backupPhone: typeof row.backup_phone === "string" ? row.backup_phone : null,
    displayName: `${first} ${last}`.trim() || (typeof account?.email === "string" ? account.email : "Member"),
    email: typeof account?.email === "string" ? account.email : "",
    phone: typeof account?.phone_e164 === "string" ? account.phone_e164 : "",
    pushEnabled: account?.push_enabled === true,
    pushReady,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadRecipientAccounts(userIds: string[]) {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (!unique.length) return { accounts: new Map<string, Record<string, unknown>>(), ready: new Set<string>() };
  const [{ data: accounts }, { data: devices }] = await Promise.all([
    supabase.from("accounts").select("id,email,first_name,last_name,push_enabled,phone_e164,status").in("id", unique),
    supabase.from("push_subscriptions").select("user_id").in("user_id", unique),
  ]);
  return {
    accounts: new Map((accounts ?? []).map((row) => [row.id as string, row as Record<string, unknown>])),
    ready: new Set((devices ?? []).map((row) => row.user_id as string)),
  };
}

async function resolveRecipientUser(input: { userId?: string; email?: string }) {
  if (input.userId) {
    const { data, error } = await supabase.from("accounts").select("id,email,status").eq("id", input.userId).maybeSingle();
    if (error) return { error };
    if (!data || data.status !== "active") return { missing: true as const };
    return { id: data.id as string };
  }
  const email = (input.email ?? "").trim().toLowerCase();
  if (!email) return { missing: true as const };
  const { data, error } = await supabase.from("accounts").select("id,email,status").eq("email", email).maybeSingle();
  if (error) return { error };
  if (!data || data.status !== "active") return { missing: true as const };
  return { id: data.id as string };
}

async function senderOk(senderId: string | null | undefined) {
  if (senderId == null) return { ok: true as const };
  const { data, error } = await supabase.from("accounts").select("id,status").eq("id", senderId).maybeSingle();
  if (error) return { error };
  if (!data || data.status !== "active") return { missing: true as const };
  return { ok: true as const };
}

function boardingMissing(res: Response, error: { code?: string; message?: string } | null | undefined) {
  if (!boardingSchemaGap(error) && !schemaMissing(error)) return false;
  res.status(503).json({
    error: "Foaling boarding stays are not on this database yet.",
    code: "schema_pending",
    migrationPending: true,
  });
  return true;
}

async function billingClientOk(stableId: string, clientId: string | null) {
  if (!clientId) return { ok: true as const };
  const { data, error } = await supabase.from("billing_clients").select("id").eq("id", clientId).eq("stable_id", stableId).maybeSingle();
  if (error) return { ok: false as const, error };
  if (!data) return { ok: false as const, missing: true };
  return { ok: true as const };
}

function hybridFields(res: Response, body: Record<string, unknown>, options: { partial?: boolean; defaultMode?: "in_house" | "outsourced" } = {}) {
  const parsed = hybridWrite(body, options);
  if ("error" in parsed) {
    bad(res, parsed.error);
    return null;
  }
  return parsed.row;
}

async function mareBillingPatch(res: Response, stableId: string, body: Record<string, unknown>, partial: boolean) {
  if (partial && body.billingClientId === undefined) return {};
  if (body.billingClientId === null || body.billingClientId === "") return { billing_client_id: null };
  if (body.billingClientId === undefined) return { billing_client_id: null };
  const id = asUuid(body.billingClientId);
  if (!id) {
    bad(res, "Choose one of this stable's clients.");
    return null;
  }
  const client = await billingClientOk(stableId, id);
  if (client.error) {
    missingSchema(res, client.error) || unavailable(res);
    return null;
  }
  if (!client.ok) {
    bad(res, "Choose one of this stable's clients.");
    return null;
  }
  return { billing_client_id: id };
}

staff.get(
  "/overview",
  asyncRoute(async (req, res) => {
    const stableId = st(req).id;
    const today = new Date();
    const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())).toISOString();
    const end = new Date(Date.parse(start) + 86_400_000).toISOString();
    const [mares, recips, ets, pregnancies, reminders, checks, frozen] = await Promise.all([
      supabase.from("repro_mares").select("id,reproductive_status,role,recip_status").eq("stable_id", stableId),
      supabase.from("repro_mares").select("id").eq("stable_id", stableId).in("role", ["recip", "both"]).in("recip_status", ["available", "synced"]),
      supabase.from("repro_embryo_transfers").select("id").eq("stable_id", stableId).in("outcome", ["pending", "transferred"]),
      supabase.from("repro_pregnancies").select("id,status").eq("stable_id", stableId).in("status", ["in_foal", "foal_watch"]),
      supabase.from("repro_reminders").select("id,title,due_at,member_horse_id,reminder_type,status").eq("stable_id", stableId).eq("status", "pending").order("due_at").limit(20),
      supabase.from("repro_reminders").select("id").eq("stable_id", stableId).eq("status", "pending").eq("reminder_type", "mare_check").gte("due_at", start).lt("due_at", end),
      supabase.from("repro_frozen_embryos").select("id").eq("stable_id", stableId).eq("status", "in_storage"),
    ]);
    const firstError = [mares, recips, ets, pregnancies, reminders, checks, frozen].find((row) => row.error)?.error;
    if (firstError) {
      if (missingSchema(res, firstError)) return;
      return unavailable(res);
    }
    const mareRows = mares.data ?? [];
    const pregRows = pregnancies.data ?? [];
    const watchSummary = await foalingWatchOverview(stableId);
    res.json({
      activeMares: mareRows.filter((row) => row.reproductive_status !== "archived").length,
      maresDueForCheckToday: (checks.data ?? []).length,
      openSyncedRecips: (recips.data ?? []).length,
      activeEmbryoTransfers: (ets.data ?? []).length,
      inFoalCount: pregRows.filter((row) => row.status === "in_foal").length,
      foalWatchCount: pregRows.filter((row) => row.status === "foal_watch").length,
      frozenEmbryosInStorage: (frozen.data ?? []).length,
      upcomingReminders: (reminders.data ?? []).map((row) => reminderOut(row as Record<string, unknown>)),
      foalingWatch: watchSummary,
    });
  }),
);

staff.get(
  "/mares",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).order("updated_at", { ascending: false }).limit(500);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    const mares = (data ?? []) as Record<string, unknown>[];
    const horses = await horsesById(st(req).id, mares.map((row) => row.member_horse_id as string));
    const summaries = await loadMareSummaries(st(req).id, mares);
    if (summaries.error) return missingSchema(res, summaries.error) ? undefined : unavailable(res);
    res.json({
      mares: mares.map((row) =>
        mareOut(row, horses.get(row.member_horse_id as string), summaries.data.get(row.member_horse_id as string) ?? emptyMareSummary()),
      ),
    });
  }),
);

staff.get(
  "/recips",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).in("role", ["recip", "both"]).order("updated_at", { ascending: false }).limit(500);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    const horses = await horsesById(st(req).id, (data ?? []).map((row) => row.member_horse_id as string));
    res.json({ recips: (data ?? []).map((row) => mareOut(row as Record<string, unknown>, horses.get(row.member_horse_id as string))) });
  }),
);

staff.post(
  "/mares",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.memberHorseId ?? b.horseId);
    if (!horse) return;
    const role = typeof b.role === "string" ? b.role : "broodmare";
    const status = typeof b.reproductiveStatus === "string" ? b.reproductiveStatus : "open";
    if (!["broodmare", "donor", "recip", "both"].includes(role)) return bad(res, "Choose a mare role.");
    const recipStatus = typeof b.recipStatus === "string" ? b.recipStatus : role === "recip" || role === "both" ? "available" : null;
    const hybrid = hybridFields(res, b);
    if (!hybrid) return;
    const billing = await mareBillingPatch(res, st(req).id, b, false);
    if (!billing) return;
    const row = {
      stable_id: st(req).id,
      member_horse_id: horse.id,
      role,
      reproductive_status: status,
      recip_status: recipStatus,
      recip_sync_date: asDay(b.recipSyncDate),
      recip_notes: clip(b.recipNotes, 2000),
      notes: clip(b.notes, 4000),
      collar_number: clipCollar(b.collarNumber ?? b.collar_number),
      mare_photo_url: typeof (b.marePhotoUrl ?? b.mare_photo_url) === "string" ? clip(b.marePhotoUrl ?? b.mare_photo_url, 500) || null : null,
      foaling_watch_active: b.foalingWatchActive === true || b.foaling_watch_active === true,
      created_by: me(req).id,
      ...hybrid,
      ...billing,
    };
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_mares").upsert(next, { onConflict: "stable_id,member_horse_id" }).select("*").single(),
      row,
    );
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    if (
      (b.collarNumber !== undefined || b.collar_number !== undefined || b.marePhotoUrl !== undefined || b.mare_photo_url !== undefined || b.foalingWatchActive !== undefined || b.foaling_watch_active !== undefined) &&
      (data as Record<string, unknown>).foaling_watch_active === undefined
    ) {
      return missingSchema(res, { code: "42703", message: "foaling_watch_active" }) ? undefined : unavailable(res);
    }
    res.status(201).json({ mare: mareOut(data as Record<string, unknown>, horse) });
  }),
);

staff.get(
  "/mares/:horseId",
  asyncRoute(async (req, res) => {
    const horse = await requireHorse(req, res, req.params.horseId);
    if (!horse) return;
    const { data, error } = await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).eq("member_horse_id", horse.id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That mare profile");
    const [cycles, checks, pregnancy, foaledPregnancy, summaries] = await Promise.all([
      supabase.from("repro_cycles").select("*").eq("member_horse_id", horse.id).eq("stable_id", st(req).id).order("season_year", { ascending: false }).limit(20),
      supabase.from("repro_mare_checks").select("*").eq("member_horse_id", horse.id).eq("stable_id", st(req).id).order("checked_at", { ascending: false }).limit(20),
      supabase.from("repro_pregnancies").select("*").eq("carrying_horse_id", horse.id).eq("stable_id", st(req).id).in("status", ["in_foal", "foal_watch"]).maybeSingle(),
      supabase
        .from("repro_pregnancies")
        .select("*")
        .eq("carrying_horse_id", horse.id)
        .eq("stable_id", st(req).id)
        .eq("status", "foaled")
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
      loadMareSummaries(st(req).id, [data as Record<string, unknown>]),
    ]);
    const firstError = [cycles, checks, pregnancy, foaledPregnancy].find((row) => row.error)?.error ?? summaries.error;
    if (firstError) return missingSchema(res, firstError) ? undefined : unavailable(res);
    const visiblePregnancy = (pregnancy.data as Record<string, unknown> | null) ?? ((data as Record<string, unknown>).reproductive_status === "foaled" ? (foaledPregnancy.data as Record<string, unknown> | null) : null);
    const foaling = await loadMareFoaling(st(req).id, horse.id as string, (visiblePregnancy?.id as string | undefined) ?? null);
    if (foaling.error) return missingSchema(res, foaling.error) ? undefined : unavailable(res);
    const summary = summaries.data.get(horse.id as string) ?? emptyMareSummary();
    res.json({
      mare: mareOut(data as Record<string, unknown>, horse, summary),
      cycles: (cycles.data ?? []).map((row) => cycleOut(row as Record<string, unknown>)),
      checks: (checks.data ?? []).map((row) => checkOut(row as Record<string, unknown>)),
      pregnancy: visiblePregnancy ? pregnancyOut(visiblePregnancy) : null,
      foaling: foaling.data ? foalingOut(foaling.data as Record<string, unknown>) : null,
      breedDates: summary.breedDates,
    });
  }),
);

staff.patch(
  "/mares/:horseId",
  asyncRoute(async (req, res) => {
    const horse = await requireHorse(req, res, req.params.horseId);
    if (!horse) return;
    const b = bodyOf(req);
    const parsedRepro = parseMareReproWrite(b);
    if ("error" in parsedRepro) return bad(res, parsedRepro.error);
    const current = await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).eq("member_horse_id", horse.id).maybeSingle();
    if (current.error) return missingSchema(res, current.error) ? undefined : unavailable(res);
    if (!current.data) return notFound(res, "That mare profile");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof b.role === "string") patch.role = b.role;
    if (typeof b.reproductiveStatus === "string") patch.reproductive_status = b.reproductiveStatus;
    if (b.recipStatus === null || typeof b.recipStatus === "string") patch.recip_status = b.recipStatus;
    if (b.recipSyncDate === null || asDay(b.recipSyncDate)) patch.recip_sync_date = b.recipSyncDate === null ? null : asDay(b.recipSyncDate);
    if (b.recipNotes !== undefined) patch.recip_notes = clip(b.recipNotes, 2000);
    if (b.notes !== undefined) patch.notes = clip(b.notes, 4000);
    if (b.collarNumber !== undefined || b.collar_number !== undefined) patch.collar_number = clipCollar(b.collarNumber ?? b.collar_number);
    if (b.marePhotoUrl !== undefined || b.mare_photo_url !== undefined) {
      const photo = b.marePhotoUrl !== undefined ? b.marePhotoUrl : b.mare_photo_url;
      patch.mare_photo_url = photo == null || photo === "" ? null : clip(photo, 500) || null;
    }
    if (b.foalingWatchActive !== undefined || b.foaling_watch_active !== undefined) {
      const flag = b.foalingWatchActive !== undefined ? b.foalingWatchActive : b.foaling_watch_active;
      if (typeof flag !== "boolean") return bad(res, "Say whether this mare is on Foaling Watch.");
      patch.foaling_watch_active = flag;
    }
    const hybrid = hybridFields(res, b, { partial: true });
    if (!hybrid) return;
    const billing = await mareBillingPatch(res, st(req).id, b, true);
    if (!billing) return;
    Object.assign(patch, hybrid, billing);
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_mares").update(next).eq("stable_id", st(req).id).eq("member_horse_id", horse.id).select("*").maybeSingle(),
      patch,
    );
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That mare profile");
    if (
      (b.collarNumber !== undefined || b.collar_number !== undefined || b.marePhotoUrl !== undefined || b.mare_photo_url !== undefined || b.foalingWatchActive !== undefined || b.foaling_watch_active !== undefined) &&
      (data as Record<string, unknown>).foaling_watch_active === undefined
    ) {
      return missingSchema(res, { code: "42703", message: "foaling_watch_active" }) ? undefined : unavailable(res);
    }
    const resultingStatus = typeof data.reproductive_status === "string" ? data.reproductive_status : String(current.data.reproductive_status);
    const applied = await applyMareReproduction({
      stableId: st(req).id,
      horseId: horse.id as string,
      horseName: horseName(horse.inventory),
      userId: me(req).id,
      status: resultingStatus,
      fields: parsedRepro.fields,
    });
    if (applied.error) return missingSchema(res, applied.error) ? undefined : unavailable(res);
    const summaries = await loadMareSummaries(st(req).id, [data as Record<string, unknown>]);
    if (summaries.error) return missingSchema(res, summaries.error) ? undefined : unavailable(res);
    res.json({
      mare: mareOut(data as Record<string, unknown>, horse, summaries.data.get(horse.id as string) ?? emptyMareSummary()),
    });
  }),
);

staff.delete(
  "/mares/:horseId",
  asyncRoute(async (req, res) => {
    const horse = await requireHorse(req, res, req.params.horseId);
    if (!horse) return;
    const { error } = await supabase.from("repro_mares").update({ reproductive_status: "archived", updated_at: new Date().toISOString() }).eq("stable_id", st(req).id).eq("member_horse_id", horse.id);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ ok: true });
  }),
);

async function loadMareByParam(req: Request, res: Response, id: unknown) {
  const mareId = asUuid(id);
  if (!mareId) {
    notFound(res, "That mare profile");
    return null;
  }
  const byHorse = await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).eq("member_horse_id", mareId).maybeSingle();
  if (byHorse.error) {
    missingSchema(res, byHorse.error) || unavailable(res);
    return null;
  }
  let mare = byHorse.data as Record<string, unknown> | null;
  if (!mare) {
    const byId = await supabase.from("repro_mares").select("*").eq("stable_id", st(req).id).eq("id", mareId).maybeSingle();
    if (byId.error) {
      missingSchema(res, byId.error) || unavailable(res);
      return null;
    }
    mare = (byId.data as Record<string, unknown> | null) ?? null;
  }
  if (!mare) {
    notFound(res, "That mare profile");
    return null;
  }
  const horse = await loadStableHorse(st(req).id, String(mare.member_horse_id));
  if (horse.error) {
    missingSchema(res, horse.error) || unavailable(res);
    return null;
  }
  return { mare, horse: (horse.data as Record<string, unknown> | null) ?? null };
}

function missingFoalingWatch(res: Response, error: { code?: string; message?: string } | null | undefined) {
  if (foalingWatchSchemaGap(error) || schemaMissing(error)) {
    missingSchema(res, error ?? { code: "42P01", message: "repro_foaling_checkins" });
    return true;
  }
  return false;
}

async function readUploadedPhoto(req: Request) {
  if (Buffer.isBuffer(req.body) && req.body.length) {
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    return decodePhotoBytes(req.body, type);
  }
  const b = bodyOf(req);
  return decodePhotoInput(b.imageBase64 ?? b.photoBase64 ?? b.photo ?? b.image, b.mimeType ?? b.contentType);
}

staff.post(
  "/foaling-watch/upload-photo",
  foalingPhotoBody,
  asyncRoute(async (req, res) => {
    const parsed = await readUploadedPhoto(req);
    if (!parsed) return bad(res, "Send a mare or bag photo.");
    if ("error" in parsed) return bad(res, parsed.error);
    if ("url" in parsed) return bad(res, "Send the photo bytes or a camera data URL.");
    try {
      const stored = await storeFoalingPhoto(st(req).id, parsed.bytes, parsed.type);
      res.status(201).json({
        url: stored.url,
        photoUrl: stored.url,
        contentType: stored.contentType,
        sizeBytes: stored.sizeBytes,
      });
    } catch {
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
  }),
);

staff.get(
  "/foaling-watch/photos/:file",
  asyncRoute(async (req, res) => {
    const file = photoFileName(req.params.file);
    if (!file) return notFound(res, "That photo");
    const path = photoStoragePath(st(req).id, file);
    let body: Buffer;
    try {
      body = await communityStorage.download(path);
    } catch {
      return notFound(res, "That photo");
    }
    const type = file.endsWith(".png") ? "image/png" : file.endsWith(".webp") ? "image/webp" : "image/jpeg";
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", String(body.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", contentDisposition("inline", file));
    res.end(body);
  }),
);

staff.post(
  "/mares/:id/photo",
  foalingPhotoBody,
  asyncRoute(async (req, res) => {
    const loaded = await loadMareByParam(req, res, req.params.id);
    if (!loaded) return;
    const b = bodyOf(req);
    let photoUrl: string | null = null;
    if (Buffer.isBuffer(req.body) && req.body.length) {
      const parsed = await readUploadedPhoto(req);
      if (!parsed || "error" in parsed) return bad(res, parsed && "error" in parsed ? parsed.error : "Upload a JPG, PNG, or WebP photo.");
      if ("url" in parsed) photoUrl = parsed.url;
      else {
        try {
          photoUrl = (await storeFoalingPhoto(st(req).id, parsed.bytes, parsed.type)).url;
        } catch {
          return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
        }
      }
    } else {
      const resolved = await resolvePhotoField(st(req).id, b.imageBase64 ?? b.photoBase64 ?? b.marePhotoUrl ?? b.mare_photo_url ?? b.photo, b.mimeType ?? b.contentType);
      if ("error" in resolved) {
        if (resolved.error.includes("storage")) return res.status(503).json({ error: resolved.error });
        return bad(res, resolved.error);
      }
      photoUrl = resolved.url;
    }
    if (!photoUrl) return bad(res, "Send a mare photo.");
    const patch: Record<string, unknown> = { mare_photo_url: photoUrl, updated_at: new Date().toISOString() };
    const collar = b.collarNumber ?? b.collar_number ?? req.query.collarNumber ?? req.query.collar_number;
    if (collar !== undefined) patch.collar_number = clipCollar(collar);
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_mares").update(next).eq("id", loaded.mare.id).eq("stable_id", st(req).id).select("*").maybeSingle(),
      patch,
    );
    if (error) return missingFoalingWatch(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That mare profile");
    if ((data as Record<string, unknown>).mare_photo_url == null) {
      return missingSchema(res, { code: "42703", message: "mare_photo_url" }) ? undefined : unavailable(res);
    }
    res.json({ mare: mareOut(data as Record<string, unknown>, loaded.horse) });
  }),
);

staff.get(
  "/mares/:id/foaling-checkins",
  asyncRoute(async (req, res) => {
    const loaded = await loadMareByParam(req, res, req.params.id);
    if (!loaded) return;
    const { data, error } = await supabase
      .from("repro_foaling_checkins")
      .select("*")
      .eq("stable_id", st(req).id)
      .eq("repro_mare_id", loaded.mare.id)
      .order("checked_in_at", { ascending: false })
      .limit(200);
    if (error) return missingFoalingWatch(res, error) ? undefined : unavailable(res);
    res.json({ checkins: (data ?? []).map((row) => checkinOut(row as Record<string, unknown>)) });
  }),
);

const checkinBody = z.object({
  reproMareId: z.string().uuid().optional(),
  repro_mare_id: z.string().uuid().optional(),
  mareId: z.string().uuid().optional(),
  memberHorseId: z.string().uuid().optional(),
  member_horse_id: z.string().uuid().optional(),
  horseId: z.string().uuid().optional(),
  pregnancyId: z.string().uuid().nullable().optional(),
  pregnancy_id: z.string().uuid().nullable().optional(),
  bagPhotoUrl: z.string().max(12_000_000).nullable().optional(),
  bag_photo_url: z.string().max(12_000_000).nullable().optional(),
  bagPhotoBase64: z.string().max(12_000_000).nullable().optional(),
  marePhotoUrl: z.string().max(12_000_000).nullable().optional(),
  mare_photo_url: z.string().max(12_000_000).nullable().optional(),
  marePhotoBase64: z.string().max(12_000_000).nullable().optional(),
  mimeType: z.string().max(40).optional(),
  udderStage: z.enum(UDDER_STAGES).optional(),
  udder_stage: z.enum(UDDER_STAGES).optional(),
  locationStatus: z.enum(LOCATION_STATUSES).optional(),
  location_status: z.enum(LOCATION_STATUSES).optional(),
  tailheadRelaxed: z.boolean().optional(),
  tailhead_relaxed: z.boolean().optional(),
  restlessOrSweating: z.boolean().optional(),
  restless_or_sweating: z.boolean().optional(),
  milkDripping: z.boolean().optional(),
  milk_dripping: z.boolean().optional(),
  notes: z.string().max(2000).nullable().optional(),
  setAsProfilePhoto: z.boolean().optional(),
  set_as_profile_photo: z.boolean().optional(),
  collarNumber: z.string().max(40).nullable().optional(),
  collar_number: z.string().max(40).nullable().optional(),
});

staff.get(
  "/foaling-watch",
  asyncRoute(async (req, res) => {
    const windowDays = parseWindowDays(req.query.windowDays ?? req.query.window_days);
    if (windowDays == null) return bad(res, "Give windowDays as a whole number from 1 to 60.");
    const today = utcToday();
    const until = addUtcDays(today, windowDays);
    const stableId = st(req).id;
    const [mares, pregnancies] = await Promise.all([
      supabase.from("repro_mares").select("*").eq("stable_id", stableId).neq("reproductive_status", "archived").limit(500),
      supabase.from("repro_pregnancies").select("*").eq("stable_id", stableId).in("status", ["in_foal", "foal_watch"]).limit(500),
    ]);
    const firstError = [mares, pregnancies].find((row) => row.error)?.error;
    if (firstError) return missingFoalingWatch(res, firstError) ? undefined : unavailable(res);
    const mareRows = (mares.data ?? []) as Record<string, unknown>[];
    const pregRows = (pregnancies.data ?? []) as Record<string, unknown>[];
    const pregByHorse = new Map<string, Record<string, unknown>>();
    for (const row of pregRows) {
      const horseId = String(row.carrying_horse_id);
      if (!pregByHorse.has(horseId)) pregByHorse.set(horseId, row);
    }
    const watched = mareRows.filter((mare) => {
      if (mare.foaling_watch_active === true) return true;
      const preg = pregByHorse.get(String(mare.member_horse_id));
      const due = preg ? String(preg.expected_foaling_date ?? "").slice(0, 10) : "";
      return Boolean(due && due <= until);
    });
    const mareIds = watched.map((row) => String(row.id));
    const checkins: Record<string, unknown>[] = [];
    for (let i = 0; i < mareIds.length; i += 80) {
      const chunk = mareIds.slice(i, i + 80);
      const listed = await supabase
        .from("repro_foaling_checkins")
        .select("*")
        .eq("stable_id", stableId)
        .in("repro_mare_id", chunk)
        .order("checked_in_at", { ascending: false })
        .limit(2000);
      if (listed.error) return missingFoalingWatch(res, listed.error) ? undefined : unavailable(res);
      checkins.push(...((listed.data ?? []) as Record<string, unknown>[]));
    }
    const byMare = new Map<string, Record<string, unknown>[]>();
    for (const row of checkins) {
      const id = String(row.repro_mare_id);
      const list = byMare.get(id) ?? [];
      if (list.length < 10) list.push(row);
      byMare.set(id, list);
    }
    const horses = await horsesById(stableId, watched.map((row) => String(row.member_horse_id)));
    const items = watched.map((mare) => {
      const horse = horses.get(String(mare.member_horse_id));
      const preg = pregByHorse.get(String(mare.member_horse_id)) ?? null;
      const recent = (byMare.get(String(mare.id)) ?? []).map((row) => checkinOut(row));
      const latest = recent[0] ?? null;
      const checkedInToday = Boolean(latest && isUtcToday(latest.checkedInAt, today));
      const dueDays = preg ? daysUntilFoaling(preg.expected_foaling_date, today) : null;
      const alertLevel = computeAlertLevel({
        checkedInToday,
        latestUrgency: typeof latest?.urgencyLevel === "string" ? latest.urgencyLevel : null,
      });
      return {
        id: mare.id,
        memberHorseId: mare.member_horse_id,
        horseName: horseName(horse?.inventory),
        collarNumber: mareOut(mare, horse).collarNumber,
        marePhotoUrl: mareOut(mare, horse).marePhotoUrl,
        foalingWatchActive: mare.foaling_watch_active === true,
        notes: mare.notes,
        pregnancy: preg
          ? {
              id: preg.id,
              stallionName: preg.stallion_name,
              conceptionDate: String(preg.conception_date ?? "").slice(0, 10) || null,
              expectedFoalingDate: String(preg.expected_foaling_date ?? "").slice(0, 10) || null,
              daysUntilFoaling: dueDays,
            }
          : null,
        checkedInToday,
        latestCheckin: latest,
        recentCheckins: recent,
        alertLevel,
        daysUntilFoaling: dueDays,
      };
    });
    items.sort(compareFoalingWatchItems);
    res.json({
      windowDays,
      summary: {
        totalOnWatch: items.length,
        checkedInToday: items.filter((row) => row.checkedInToday).length,
        missingToday: items.filter((row) => !row.checkedInToday).length,
        urgentBringInside: items.filter((row) => row.alertLevel === "bring_inside").length,
      },
      mares: items,
    });
  }),
);

staff.post(
  "/foaling-watch/checkins",
  foalingJson,
  asyncRoute(async (req, res) => {
    const parsed = checkinBody.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the Foaling Watch fields and try again.");
    const b = parsed.data;
    const mareKey = b.reproMareId ?? b.repro_mare_id ?? b.mareId ?? b.memberHorseId ?? b.member_horse_id ?? b.horseId;
    if (!mareKey) return bad(res, "Choose a mare.");
    const loaded = await loadMareByParam(req, res, mareKey);
    if (!loaded) return;
    const bag = await resolvePhotoField(st(req).id, b.bagPhotoBase64 ?? b.bagPhotoUrl ?? b.bag_photo_url, b.mimeType);
    if ("error" in bag) {
      if (bag.error.includes("storage")) return res.status(503).json({ error: bag.error });
      return bad(res, bag.error);
    }
    const marePhoto = await resolvePhotoField(st(req).id, b.marePhotoBase64 ?? b.marePhotoUrl ?? b.mare_photo_url, b.mimeType);
    if ("error" in marePhoto) {
      if (marePhoto.error.includes("storage")) return res.status(503).json({ error: marePhoto.error });
      return bad(res, marePhoto.error);
    }
    const pregnancyId = b.pregnancyId ?? b.pregnancy_id ?? null;
    let pregnancy: Record<string, unknown> | null = null;
    if (pregnancyId) {
      const found = await supabase.from("repro_pregnancies").select("*").eq("id", pregnancyId).eq("stable_id", st(req).id).maybeSingle();
      if (found.error) return missingSchema(res, found.error) ? undefined : unavailable(res);
      if (!found.data) return bad(res, "Choose this mare's pregnancy.");
      pregnancy = found.data as Record<string, unknown>;
    } else {
      const found = await supabase
        .from("repro_pregnancies")
        .select("*")
        .eq("stable_id", st(req).id)
        .eq("carrying_horse_id", loaded.mare.member_horse_id)
        .in("status", ["in_foal", "foal_watch"])
        .maybeSingle();
      if (found.error) return missingSchema(res, found.error) ? undefined : unavailable(res);
      pregnancy = (found.data as Record<string, unknown> | null) ?? null;
    }
    const udderStage = b.udderStage ?? b.udder_stage ?? "flat";
    const locationStatus = b.locationStatus ?? b.location_status ?? "outside_pasture";
    const tailheadRelaxed = b.tailheadRelaxed ?? b.tailhead_relaxed ?? false;
    const restlessOrSweating = b.restlessOrSweating ?? b.restless_or_sweating ?? false;
    const milkDripping = b.milkDripping ?? b.milk_dripping ?? false;
    const dueDays = pregnancy ? daysUntilFoaling(pregnancy.expected_foaling_date) : null;
    const urgencyLevel = computeUrgencyLevel({
      udderStage,
      milkDripping,
      locationStatus,
      daysUntilFoaling: dueDays,
      tailheadRelaxed,
      restlessOrSweating,
    });
    const { data, error } = await supabase
      .from("repro_foaling_checkins")
      .insert({
        stable_id: st(req).id,
        repro_mare_id: loaded.mare.id,
        pregnancy_id: pregnancy?.id ?? null,
        bag_photo_url: bag.url,
        mare_photo_url: marePhoto.url,
        udder_stage: udderStage,
        location_status: locationStatus,
        tailhead_relaxed: tailheadRelaxed,
        restless_or_sweating: restlessOrSweating,
        milk_dripping: milkDripping,
        urgency_level: urgencyLevel,
        notes: b.notes == null ? null : clip(b.notes, 2000) || null,
        checked_in_by: me(req).id,
        checked_in_by_name: clip(me(req).displayName, 120) || null,
      })
      .select("*")
      .single();
    if (error || !data) return missingFoalingWatch(res, error) ? undefined : unavailable(res);
    const setProfile = b.setAsProfilePhoto === true || b.set_as_profile_photo === true;
    const marePatch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (marePhoto.url && (setProfile || !loaded.mare.mare_photo_url)) marePatch.mare_photo_url = marePhoto.url;
    if (b.collarNumber !== undefined || b.collar_number !== undefined) marePatch.collar_number = clipCollar(b.collarNumber ?? b.collar_number);
    if (marePatch.mare_photo_url || marePatch.collar_number !== undefined) {
      await writeWithHybridFallback(
        (next) => supabase.from("repro_mares").update(next).eq("id", loaded.mare.id).eq("stable_id", st(req).id).select("id").maybeSingle(),
        marePatch,
      );
    }
    res.status(201).json({ checkin: checkinOut(data as Record<string, unknown>) });
  }),
);

staff.get(
  "/cycles",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_cycles").select("*").eq("stable_id", st(req).id);
    const horseId = asUuid(textParam(req.query.memberHorseId));
    if (horseId) q = q.eq("member_horse_id", horseId);
    const { data, error } = await q.order("season_year", { ascending: false }).limit(300);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ cycles: (data ?? []).map((row) => cycleOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/cycles",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.memberHorseId);
    if (!horse) return;
    const method = typeof b.breedingMethod === "string" ? b.breedingMethod : "cooled_ai";
    if (!BREEDING_METHODS.includes(method as BreedingMethod)) return bad(res, "Choose a breeding method.");
    const year = asInt(b.seasonYear, 2000, 2100) ?? new Date().getUTCFullYear();
    const hybrid = hybridFields(res, b);
    if (!hybrid) return;
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_cycles").insert(next).select("*").single(),
      {
        stable_id: st(req).id,
        member_horse_id: horse.id,
        season_year: year,
        cycle_number: asInt(b.cycleNumber, 1, 40) ?? 1,
        breeding_method: method,
        stallion_id: asUuid(b.stallionId),
        stallion_name: clip(b.stallionName, 120),
        stallion_farm: clip(b.stallionFarm, 120),
        stallion_contact: clip(b.stallionContact, 200),
        breeding_dates: Array.isArray(b.breedingDates) ? b.breedingDates.filter((d) => asDay(d)) : [],
        induction_agent: typeof b.inductionAgent === "string" ? b.inductionAgent : "none",
        induction_at: asIso(b.inductionAt),
        ovulation_at: asIso(b.ovulationAt),
        status: typeof b.status === "string" ? b.status : "active",
        notes: clip(b.notes, 4000),
        created_by: me(req).id,
        ...hybrid,
      },
    );
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    res.status(201).json({ cycle: cycleOut(data as Record<string, unknown>) });
  }),
);

staff.get(
  "/cycles/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That cycle");
    const { data, error } = await supabase.from("repro_cycles").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That cycle");
    res.json({ cycle: cycleOut(data as Record<string, unknown>) });
  }),
);

staff.patch(
  "/cycles/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That cycle");
    const current = await supabase.from("repro_cycles").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (current.error) return missingSchema(res, current.error) ? undefined : unavailable(res);
    if (!current.data) return notFound(res, "That cycle");
    const b = bodyOf(req);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof b.breedingMethod === "string") patch.breeding_method = b.breedingMethod;
    if (b.stallionId === null || asUuid(b.stallionId)) patch.stallion_id = b.stallionId === null ? null : asUuid(b.stallionId);
    if (b.stallionName !== undefined) patch.stallion_name = clip(b.stallionName, 120);
    if (b.stallionFarm !== undefined) patch.stallion_farm = clip(b.stallionFarm, 120);
    if (b.stallionContact !== undefined) patch.stallion_contact = clip(b.stallionContact, 200);
    if (Array.isArray(b.breedingDates)) patch.breeding_dates = b.breedingDates.filter((d) => asDay(d));
    if (typeof b.inductionAgent === "string") patch.induction_agent = b.inductionAgent;
    if (b.inductionAt === null || asIso(b.inductionAt)) patch.induction_at = b.inductionAt === null ? null : asIso(b.inductionAt);
    if (b.ovulationAt === null || asIso(b.ovulationAt)) patch.ovulation_at = b.ovulationAt === null ? null : asIso(b.ovulationAt);
    if (typeof b.status === "string") patch.status = b.status;
    if (b.notes !== undefined) patch.notes = clip(b.notes, 4000);
    const hybrid = hybridFields(res, b, { partial: true });
    if (!hybrid) return;
    Object.assign(patch, hybrid);
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_cycles").update(next).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").single(),
      patch,
    );
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    const horse = await loadStableHorse(st(req).id, data.member_horse_id as string);
    const name = horseName(horse.data?.inventory);
    if (!current.data.induction_at && data.induction_at) {
      await insertMilestones({ stableId: st(req).id, horseId: data.member_horse_id as string, horseName: name, kind: "deslorelin", at: new Date(data.induction_at as string), cycleId: data.id as string, userId: me(req).id });
    }
    if ((!current.data.breeding_dates || !(current.data.breeding_dates as string[]).length) && Array.isArray(data.breeding_dates) && data.breeding_dates.length) {
      await insertMilestones({ stableId: st(req).id, horseId: data.member_horse_id as string, horseName: name, kind: "breeding", at: new Date(), cycleId: data.id as string, userId: me(req).id });
    }
    if (!current.data.ovulation_at && data.ovulation_at) {
      await insertMilestones({ stableId: st(req).id, horseId: data.member_horse_id as string, horseName: name, kind: "ovulation", at: new Date(data.ovulation_at as string), cycleId: data.id as string, userId: me(req).id });
    }
    res.json({ cycle: cycleOut(data as Record<string, unknown>) });
  }),
);

staff.delete(
  "/cycles/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That cycle");
    const { data, error } = await supabase.from("repro_cycles").update({ status: "cancelled", updated_at: new Date().toISOString() }).eq("id", req.params.id).eq("stable_id", st(req).id).select("id").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That cycle");
    res.json({ ok: true });
  }),
);

staff.get(
  "/embryo-transfers",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase.from("repro_embryo_transfers").select("*").eq("stable_id", st(req).id).order("created_at", { ascending: false }).limit(300);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ embryoTransfers: (data ?? []).map((row) => etOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/embryo-transfers",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const donor = await requireHorse(req, res, b.donorHorseId);
    if (!donor) return;
    if (b.recipHorseId && !(await requireHorse(req, res, b.recipHorseId))) return;
    const hybrid = hybridFields(res, b);
    if (!hybrid) return;
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_embryo_transfers").insert(next).select("*").single(),
      {
        stable_id: st(req).id,
        donor_horse_id: donor.id,
        cycle_id: asUuid(b.cycleId),
        flush_date: asDay(b.flushDate),
        embryo_count: asInt(b.embryoCount, 0, 20),
        embryo_grade: asInt(b.embryoGrade, 1, 4),
        embryo_stage: clip(b.embryoStage, 80),
        embryo_size: clip(b.embryoSize, 40),
        transfer_type: typeof b.transferType === "string" ? b.transferType : "fresh",
        transfer_date: asDay(b.transferDate),
        recip_horse_id: asUuid(b.recipHorseId),
        outcome: typeof b.outcome === "string" ? b.outcome : "pending",
        notes: clip(b.notes, 4000),
        created_by: me(req).id,
        ...hybrid,
      },
    );
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    if (data.flush_date) {
      await insertMilestones({
        stableId: st(req).id,
        horseId: (data.recip_horse_id as string) || (donor.id as string),
        horseName: horseName(donor.inventory),
        kind: "flush",
        at: new Date(`${data.flush_date}T12:00:00Z`),
        cycleId: data.cycle_id as string | null,
        userId: me(req).id,
      });
    }
    res.status(201).json({ embryoTransfer: etOut(data as Record<string, unknown>) });
  }),
);

staff.get(
  "/embryo-transfers/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That embryo transfer");
    const { data, error } = await supabase.from("repro_embryo_transfers").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That embryo transfer");
    res.json({ embryoTransfer: etOut(data as Record<string, unknown>) });
  }),
);

staff.patch(
  "/embryo-transfers/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That embryo transfer");
    const b = bodyOf(req);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (asDay(b.flushDate) || b.flushDate === null) patch.flush_date = b.flushDate === null ? null : asDay(b.flushDate);
    if (b.embryoCount === null || asInt(b.embryoCount, 0, 20) != null) patch.embryo_count = b.embryoCount === null ? null : asInt(b.embryoCount, 0, 20);
    if (b.embryoGrade === null || asInt(b.embryoGrade, 1, 4) != null) patch.embryo_grade = b.embryoGrade === null ? null : asInt(b.embryoGrade, 1, 4);
    if (b.embryoStage !== undefined) patch.embryo_stage = clip(b.embryoStage, 80);
    if (b.embryoSize !== undefined) patch.embryo_size = clip(b.embryoSize, 40);
    if (typeof b.transferType === "string") patch.transfer_type = b.transferType;
    if (asDay(b.transferDate) || b.transferDate === null) patch.transfer_date = b.transferDate === null ? null : asDay(b.transferDate);
    if (b.recipHorseId === null || asUuid(b.recipHorseId)) patch.recip_horse_id = b.recipHorseId === null ? null : asUuid(b.recipHorseId);
    if (typeof b.outcome === "string") patch.outcome = b.outcome;
    if (b.notes !== undefined) patch.notes = clip(b.notes, 4000);
    const hybrid = hybridFields(res, b, { partial: true });
    if (!hybrid) return;
    Object.assign(patch, hybrid);
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_embryo_transfers").update(next).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle(),
      patch,
    );
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That embryo transfer");
    res.json({ embryoTransfer: etOut(data as Record<string, unknown>) });
  }),
);

staff.delete(
  "/embryo-transfers/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That embryo transfer");
    const { error } = await supabase.from("repro_embryo_transfers").delete().eq("id", req.params.id).eq("stable_id", st(req).id);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ ok: true });
  }),
);

const frozenOwnership = z.enum(["stable", "client"]);
const frozenOrigin = z.enum(["icsi", "flushed_frozen", "purchased"]);
const frozenGrade = z.enum(["1", "2", "3", "4"]);
const frozenSex = z.enum(["unknown", "colt", "filly"]);
const frozenStatus = z.enum(["in_storage", "shipped", "thawed", "transferred", "sold", "discarded"]);
const frozenDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const frozenCreate = z.object({
  ownership: frozenOwnership.optional(),
  billingClientId: z.string().uuid().nullable().optional(),
  clientName: z.string().max(120).nullable().optional(),
  donorHorseId: z.string().uuid().nullable().optional(),
  donorMareName: z.string().trim().min(1).max(120),
  stallionId: z.string().uuid().nullable().optional(),
  stallionName: z.string().trim().min(1).max(120),
  origin: frozenOrigin.optional(),
  grade: frozenGrade.nullable().optional(),
  stage: z.string().max(40).nullable().optional(),
  sex: frozenSex.optional(),
  freezeDate: frozenDay.nullable().optional(),
  labName: z.string().max(120).nullable().optional(),
  storageFacility: z.string().max(120).nullable().optional(),
  tankName: z.string().max(80).nullable().optional(),
  canister: z.string().max(40).nullable().optional(),
  caneCode: z.string().max(40).nullable().optional(),
  strawId: z.string().max(40).nullable().optional(),
  status: frozenStatus.optional(),
  acquisitionCostCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  icsiSessionId: z.string().uuid().nullable().optional(),
});
const frozenPatch = frozenCreate.partial();
const frozenTransfer = z.object({
  recipHorseId: z.string().uuid(),
  transferDate: frozenDay,
  notes: z.string().max(4000).optional(),
});

function frozenRow(input: z.infer<typeof frozenPatch>) {
  const row: Record<string, unknown> = {};
  if (input.ownership !== undefined) row.ownership = input.ownership;
  if (input.billingClientId !== undefined) row.billing_client_id = input.billingClientId;
  if (input.clientName !== undefined) row.client_name = input.clientName;
  if (input.donorHorseId !== undefined) row.donor_horse_id = input.donorHorseId;
  if (input.donorMareName !== undefined) row.donor_mare_name = input.donorMareName;
  if (input.stallionId !== undefined) row.stallion_id = input.stallionId;
  if (input.stallionName !== undefined) row.stallion_name = input.stallionName;
  if (input.origin !== undefined) row.origin = input.origin;
  if (input.grade !== undefined) row.grade = input.grade;
  if (input.stage !== undefined) row.stage = input.stage;
  if (input.sex !== undefined) row.sex = input.sex;
  if (input.freezeDate !== undefined) row.freeze_date = input.freezeDate;
  if (input.labName !== undefined) row.lab_name = input.labName;
  if (input.storageFacility !== undefined) row.storage_facility = input.storageFacility;
  if (input.tankName !== undefined) row.tank_name = input.tankName;
  if (input.canister !== undefined) row.canister = input.canister;
  if (input.caneCode !== undefined) row.cane_code = input.caneCode;
  if (input.strawId !== undefined) row.straw_id = input.strawId;
  if (input.status !== undefined) row.status = input.status;
  if (input.acquisitionCostCents !== undefined) row.acquisition_cost_cents = input.acquisitionCostCents;
  if (input.notes !== undefined) row.notes = input.notes;
  if (input.icsiSessionId !== undefined) row.icsi_session_id = input.icsiSessionId;
  return row;
}

staff.get(
  "/frozen-embryos",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_frozen_embryos").select("*").eq("stable_id", st(req).id);
    const status = textParam(req.query.status);
    const ownership = textParam(req.query.ownership);
    const origin = textParam(req.query.origin);
    if (status) {
      if (!frozenStatus.safeParse(status).success) return bad(res, "Choose a frozen embryo status.");
      q = q.eq("status", status);
    }
    if (ownership) {
      if (!frozenOwnership.safeParse(ownership).success) return bad(res, "Choose stable or client ownership.");
      q = q.eq("ownership", ownership);
    }
    if (origin) {
      if (!frozenOrigin.safeParse(origin).success) return bad(res, "Choose an embryo origin.");
      q = q.eq("origin", origin);
    }
    const { data, error } = await q.order("freeze_date", { ascending: false }).limit(500);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ items: (data ?? []).map((row) => frozenEmbryoOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/frozen-embryos",
  asyncRoute(async (req, res) => {
    const parsed = frozenCreate.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the frozen embryo details.");
    if (parsed.data.donorHorseId && !(await requireHorse(req, res, parsed.data.donorHorseId))) return;
    if (parsed.data.billingClientId) {
      const client = await supabase.from("billing_clients").select("id").eq("id", parsed.data.billingClientId).eq("stable_id", st(req).id).maybeSingle();
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.data) return bad(res, "Choose one of this stable's clients.");
    }
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_frozen_embryos").insert(next).select("*").single(),
      {
        stable_id: st(req).id,
        ownership: parsed.data.ownership ?? "stable",
        origin: parsed.data.origin ?? "icsi",
        sex: parsed.data.sex ?? "unknown",
        status: parsed.data.status ?? "in_storage",
        ...frozenRow(parsed.data),
      },
    );
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    res.status(201).json({ item: frozenEmbryoOut(data as Record<string, unknown>) });
  }),
);

staff.patch(
  "/frozen-embryos/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That frozen embryo");
    const parsed = frozenPatch.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the frozen embryo details.");
    if (parsed.data.donorHorseId && !(await requireHorse(req, res, parsed.data.donorHorseId))) return;
    if (parsed.data.billingClientId) {
      const client = await billingClientOk(st(req).id, parsed.data.billingClientId);
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.ok) return bad(res, "Choose one of this stable's clients.");
    }
    const { data, error } = await writeWithHybridFallback(
      (next) =>
        supabase
          .from("repro_frozen_embryos")
          .update(next)
          .eq("id", req.params.id)
          .eq("stable_id", st(req).id)
          .select("*")
          .maybeSingle(),
      { ...frozenRow(parsed.data), updated_at: new Date().toISOString() },
    );
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That frozen embryo");
    res.json({ item: frozenEmbryoOut(data as Record<string, unknown>) });
  }),
);

staff.delete(
  "/frozen-embryos/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That frozen embryo");
    const { data, error } = await supabase.from("repro_frozen_embryos").delete().eq("id", req.params.id).eq("stable_id", st(req).id).select("id").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That frozen embryo");
    res.json({ ok: true });
  }),
);

staff.post(
  "/frozen-embryos/:id/transfer",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That frozen embryo");
    const parsed = frozenTransfer.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Choose a recipient mare and transfer date.");
    const embryo = await supabase.from("repro_frozen_embryos").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (embryo.error) return missingSchema(res, embryo.error) ? undefined : unavailable(res);
    if (!embryo.data) return notFound(res, "That frozen embryo");
    if (embryo.data.status === "transferred") return res.status(409).json({ error: "This embryo is already transferred.", code: "already_transferred" });
    if (!embryo.data.donor_horse_id) return bad(res, "Link the donor mare before transferring this embryo.");
    const recip = await requireHorse(req, res, parsed.data.recipHorseId);
    if (!recip) return;
    const grade = embryo.data.grade ? Number(embryo.data.grade) : null;
    const transfer = await supabase
      .from("repro_embryo_transfers")
      .insert({
        stable_id: st(req).id,
        donor_horse_id: embryo.data.donor_horse_id,
        embryo_count: 1,
        embryo_grade: grade && grade >= 1 && grade <= 4 ? grade : null,
        embryo_stage: typeof embryo.data.stage === "string" ? embryo.data.stage : "",
        transfer_type: "frozen",
        transfer_date: parsed.data.transferDate,
        recip_horse_id: recip.id,
        outcome: "transferred",
        notes: clip(parsed.data.notes, 4000),
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (transfer.error || !transfer.data) return missingSchema(res, transfer.error) ? undefined : unavailable(res);
    const updated = await supabase
      .from("repro_frozen_embryos")
      .update({ status: "transferred", embryo_transfer_id: transfer.data.id, updated_at: new Date().toISOString() })
      .eq("id", embryo.data.id)
      .eq("stable_id", st(req).id)
      .select("*")
      .single();
    if (updated.error || !updated.data) return unavailable(res);
    await supabase
      .from("repro_mares")
      .update({ recip_status: "assigned", updated_at: new Date().toISOString() })
      .eq("stable_id", st(req).id)
      .eq("member_horse_id", recip.id);
    res.json({
      item: frozenEmbryoOut(updated.data as Record<string, unknown>),
      transfer: etOut(transfer.data as Record<string, unknown>),
    });
  }),
);

const icsiCreate = z.object({
  donorMareId: z.string().uuid().nullable().optional(),
  donorName: z.string().trim().min(1).max(120),
  stallionName: z.string().trim().min(1).max(120),
  aspirationDate: frozenDay.nullable().optional(),
  serviceMode: z.enum(["in_house", "outsourced"]).optional(),
  clinicName: z.string().max(120).nullable().optional(),
  labName: z.string().max(120).nullable().optional(),
  oocytesCollected: z.number().int().min(0).max(200).nullable().optional(),
  oocytesMatured: z.number().int().min(0).max(200).nullable().optional(),
  cleavedCount: z.number().int().min(0).max(200).nullable().optional(),
  embryosProduced: z.number().int().min(0).max(200).nullable().optional(),
  status: z.enum(ICSI_STATUSES).optional(),
  ownership: frozenOwnership.optional(),
  billingClientId: z.string().uuid().nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
});
const icsiPatch = icsiCreate.partial();
const icsiFreeze = z.object({
  count: z.number().int().min(1).max(40).optional(),
  storageFacility: z.string().max(120).nullable().optional(),
  tank: z.string().max(80).nullable().optional(),
  tankName: z.string().max(80).nullable().optional(),
  canister: z.string().max(40).nullable().optional(),
  cane: z.string().max(40).nullable().optional(),
  caneCode: z.string().max(40).nullable().optional(),
  straw: z.string().max(40).nullable().optional(),
  strawId: z.string().max(40).nullable().optional(),
  grade: frozenGrade.nullable().optional(),
  freezeDate: frozenDay.nullable().optional(),
  markSessionFrozen: z.boolean().optional(),
});

function icsiRow(input: z.infer<typeof icsiPatch>) {
  const row: Record<string, unknown> = {};
  if (input.donorMareId !== undefined) row.donor_horse_id = input.donorMareId;
  if (input.donorName !== undefined) row.donor_name = input.donorName;
  if (input.stallionName !== undefined) row.stallion_name = input.stallionName;
  if (input.aspirationDate !== undefined) row.aspiration_date = input.aspirationDate;
  if (input.serviceMode !== undefined) row.service_mode = input.serviceMode;
  if (input.clinicName !== undefined) row.clinic_name = input.clinicName;
  if (input.labName !== undefined) row.lab_name = input.labName;
  if (input.oocytesCollected !== undefined) row.oocytes_collected = input.oocytesCollected;
  if (input.oocytesMatured !== undefined) row.oocytes_matured = input.oocytesMatured;
  if (input.cleavedCount !== undefined) row.cleaved_count = input.cleavedCount;
  if (input.embryosProduced !== undefined) row.embryos_produced = input.embryosProduced;
  if (input.status !== undefined) row.status = input.status;
  if (input.ownership !== undefined) row.ownership = input.ownership;
  if (input.billingClientId !== undefined) row.billing_client_id = input.billingClientId;
  if (input.notes !== undefined) row.notes = input.notes;
  return row;
}

staff.get(
  "/clients",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("billing_clients")
      .select("id,name,email,phone")
      .eq("stable_id", st(req).id)
      .eq("archived", false)
      .order("name")
      .limit(1000);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({
      clients: (data ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone,
      })),
    });
  }),
);

staff.get(
  "/billing/clients",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("billing_clients")
      .select("id,name,email,phone")
      .eq("stable_id", st(req).id)
      .eq("archived", false)
      .order("name")
      .limit(1000);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({
      clients: (data ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        email: row.email,
        phone: row.phone,
      })),
    });
  }),
);

staff.get(
  "/icsi-sessions",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_icsi_sessions").select("*").eq("stable_id", st(req).id);
    const ownership = textParam(req.query.ownership);
    const status = textParam(req.query.status);
    const donorMareId = asUuid(textParam(req.query.donorMareId));
    if (ownership) {
      if (!frozenOwnership.safeParse(ownership).success) return bad(res, "Choose stable or client ownership.");
      q = q.eq("ownership", ownership);
    }
    if (status) {
      if (!ICSI_STATUSES.includes(status as (typeof ICSI_STATUSES)[number])) return bad(res, "Choose an ICSI session status.");
      q = q.eq("status", status);
    }
    if (donorMareId) q = q.eq("donor_horse_id", donorMareId);
    const { data, error } = await q.order("aspiration_date", { ascending: false }).limit(500);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ sessions: (data ?? []).map((row) => icsiSessionOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/icsi-sessions",
  asyncRoute(async (req, res) => {
    const parsed = icsiCreate.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the ICSI session details.");
    if (parsed.data.donorMareId && !(await requireHorse(req, res, parsed.data.donorMareId))) return;
    if (parsed.data.billingClientId) {
      const client = await billingClientOk(st(req).id, parsed.data.billingClientId);
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.ok) return bad(res, "Choose one of this stable's clients.");
    }
    const { data, error } = await supabase
      .from("repro_icsi_sessions")
      .insert({
        stable_id: st(req).id,
        service_mode: parsed.data.serviceMode ?? "outsourced",
        status: parsed.data.status ?? "scheduled",
        ownership: parsed.data.ownership ?? "stable",
        created_by: me(req).id,
        ...icsiRow(parsed.data),
      })
      .select("*")
      .single();
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    res.status(201).json({ session: icsiSessionOut(data as Record<string, unknown>) });
  }),
);

staff.get(
  "/icsi-sessions/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That ICSI session");
    const { data, error } = await supabase.from("repro_icsi_sessions").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That ICSI session");
    res.json({ session: icsiSessionOut(data as Record<string, unknown>) });
  }),
);

staff.patch(
  "/icsi-sessions/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That ICSI session");
    const parsed = icsiPatch.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the ICSI session details.");
    if (parsed.data.donorMareId && !(await requireHorse(req, res, parsed.data.donorMareId))) return;
    if (parsed.data.billingClientId) {
      const client = await billingClientOk(st(req).id, parsed.data.billingClientId);
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.ok) return bad(res, "Choose one of this stable's clients.");
    }
    const { data, error } = await supabase
      .from("repro_icsi_sessions")
      .update({ ...icsiRow(parsed.data), updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .select("*")
      .maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That ICSI session");
    res.json({ session: icsiSessionOut(data as Record<string, unknown>) });
  }),
);

staff.delete(
  "/icsi-sessions/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That ICSI session");
    const { data, error } = await supabase.from("repro_icsi_sessions").delete().eq("id", req.params.id).eq("stable_id", st(req).id).select("id").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That ICSI session");
    res.json({ ok: true });
  }),
);

staff.post(
  "/icsi-sessions/:id/freeze",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That ICSI session");
    const parsed = icsiFreeze.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the freeze details.");
    const session = await supabase.from("repro_icsi_sessions").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (session.error) return missingSchema(res, session.error) ? undefined : unavailable(res);
    if (!session.data) return notFound(res, "That ICSI session");
    if (session.data.status === "canceled" || session.data.status === "failed") {
      return res.status(409).json({ error: "This ICSI session cannot be frozen.", code: "session_closed" });
    }
    const produced = session.data.embryos_produced == null ? null : Number(session.data.embryos_produced);
    const count = parsed.data.count ?? (produced && produced > 0 ? produced : null);
    if (!count) return bad(res, "Enter how many embryos to freeze.");
    const tank = parsed.data.tankName ?? parsed.data.tank ?? null;
    const cane = parsed.data.caneCode ?? parsed.data.cane ?? null;
    const straw = parsed.data.strawId ?? parsed.data.straw ?? null;
    const rows = Array.from({ length: count }, () => ({
      stable_id: st(req).id,
      ownership: session.data.ownership ?? "stable",
      billing_client_id: session.data.billing_client_id ?? null,
      donor_horse_id: session.data.donor_horse_id ?? null,
      donor_mare_name: session.data.donor_name,
      stallion_name: session.data.stallion_name,
      origin: "icsi",
      grade: parsed.data.grade ?? null,
      freeze_date: parsed.data.freezeDate ?? session.data.aspiration_date ?? null,
      lab_name: session.data.lab_name ?? null,
      storage_facility: parsed.data.storageFacility ?? null,
      tank_name: tank,
      canister: parsed.data.canister ?? null,
      cane_code: cane,
      straw_id: straw,
      status: "in_storage",
      icsi_session_id: session.data.id,
    }));
    const items = [];
    for (const row of rows) {
      const inserted = await writeWithHybridFallback(
        (next) => supabase.from("repro_frozen_embryos").insert(next).select("*").single(),
        row,
      );
      if (inserted.error || !inserted.data) return missingSchema(res, inserted.error) ? undefined : unavailable(res);
      items.push(frozenEmbryoOut(inserted.data as Record<string, unknown>));
    }
    let sessionOut = icsiSessionOut(session.data as Record<string, unknown>);
    if (parsed.data.markSessionFrozen !== false) {
      const updated = await supabase
        .from("repro_icsi_sessions")
        .update({ status: "embryos_frozen", updated_at: new Date().toISOString() })
        .eq("id", session.data.id)
        .eq("stable_id", st(req).id)
        .select("*")
        .single();
      if (updated.error || !updated.data) return unavailable(res);
      sessionOut = icsiSessionOut(updated.data as Record<string, unknown>);
    }
    res.status(201).json({ session: sessionOut, items });
  }),
);

staff.post(
  "/timing-recommendation",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const method = typeof b.breedingMethod === "string" ? b.breedingMethod : "cooled_ai";
    const pref = typeof b.inductionPreference === "string" ? b.inductionPreference : "deslorelin";
    if (!BREEDING_METHODS.includes(method as BreedingMethod)) return bad(res, "Choose a breeding method.");
    if (!INDUCTION_PREFS.includes(pref as InductionPref)) return bad(res, "Choose Deslorelin, hCG, or natural.");
    res.json({
      recommendation: recommendTiming({
        leftFollicleMm: asNum(b.leftFollicleMm, 0, 120),
        rightFollicleMm: asNum(b.rightFollicleMm, 0, 120),
        follicleMm: asNum(b.follicleMm, 0, 120),
        uterineEdemaGrade: asNum(b.uterineEdemaGrade, 0, 5),
        breedingMethod: method as BreedingMethod,
        inductionPreference: pref as InductionPref,
      }),
    });
  }),
);

staff.get(
  "/checks",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_mare_checks").select("*").eq("stable_id", st(req).id);
    const horseId = asUuid(textParam(req.query.memberHorseId));
    if (horseId) q = q.eq("member_horse_id", horseId);
    const { data, error } = await q.order("checked_at", { ascending: false }).limit(300);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ checks: (data ?? []).map((row) => checkOut(row as Record<string, unknown>)) });
  }),
);

function checkFields(b: Record<string, unknown>, userId: string) {
  return {
    cycle_id: asUuid(b.cycleId),
    embryo_transfer_id: asUuid(b.embryoTransferId),
    checked_at: asIso(b.checkedAt) ?? new Date().toISOString(),
    checked_by: userId,
    check_type: typeof b.checkType === "string" ? b.checkType : "ultrasound",
    left_follicle_mm: asNum(b.leftFollicleMm, 0, 120),
    right_follicle_mm: asNum(b.rightFollicleMm, 0, 120),
    uterine_edema_grade: asInt(b.uterineEdemaGrade, 0, 5),
    cervix_tone: clip(b.cervixTone, 40),
    cl_present: asBool(b.clPresent),
    ovulation_detected: asBool(b.ovulationDetected),
    pregnancy_status: typeof b.pregnancyStatus === "string" ? b.pregnancyStatus : "unknown",
    gestational_days: asInt(b.gestationalDays, 0, 400),
    vesicle_size_mm: asNum(b.vesicleSizeMm, 0, 200),
    heartbeat_detected: asBool(b.heartbeatDetected),
    treatment_given: clip(b.treatmentGiven, 400),
    notes: clip(b.notes, 4000),
  };
}

function checkHybrid(res: Response, b: Record<string, unknown>, partial: boolean) {
  return hybridFields(res, b, { partial });
}

staff.post(
  "/checks",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.memberHorseId);
    if (!horse) return;
    const hybrid = checkHybrid(res, b, false);
    if (!hybrid) return;
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_mare_checks").insert(next).select("*").single(),
      { stable_id: st(req).id, member_horse_id: horse.id, ...checkFields(b, me(req).id), ...hybrid },
    );
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    if (data.ovulation_detected) {
      await insertMilestones({ stableId: st(req).id, horseId: horse.id as string, horseName: horseName(horse.inventory), kind: "ovulation", at: new Date(data.checked_at as string), cycleId: data.cycle_id as string | null, userId: me(req).id });
    }
    if (data.pregnancy_status === "pregnant" || data.pregnancy_status === "twin") {
      const conception = data.gestational_days
        ? new Date(Date.parse(data.checked_at as string) - Number(data.gestational_days) * 86_400_000).toISOString().slice(0, 10)
        : String(data.checked_at).slice(0, 10);
      const pregnancyId = await ensurePregnancy({
        stableId: st(req).id,
        carryingHorseId: horse.id as string,
        cycleId: data.cycle_id as string | null,
        embryoTransferId: data.embryo_transfer_id as string | null,
        conceptionDate: conception,
        userId: me(req).id,
      });
      await insertMilestones({
        stableId: st(req).id,
        horseId: horse.id as string,
        horseName: horseName(horse.inventory),
        kind: "pregnancy",
        at: new Date(`${conception}T12:00:00Z`),
        cycleId: data.cycle_id as string | null,
        pregnancyId,
        userId: me(req).id,
      });
      await supabase.from("repro_mares").update({ reproductive_status: "in_foal", updated_at: new Date().toISOString() }).eq("stable_id", st(req).id).eq("member_horse_id", horse.id);
    }
    const recommendation = recommendTiming({
      leftFollicleMm: data.left_follicle_mm == null ? null : Number(data.left_follicle_mm),
      rightFollicleMm: data.right_follicle_mm == null ? null : Number(data.right_follicle_mm),
      uterineEdemaGrade: data.uterine_edema_grade as number | null,
      breedingMethod: "cooled_ai",
      inductionPreference: "deslorelin",
    });
    res.status(201).json({ check: checkOut(data as Record<string, unknown>), recommendation });
  }),
);

staff.get(
  "/checks/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That check");
    const { data, error } = await supabase.from("repro_mare_checks").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That check");
    const media = await supabase.from("repro_ultrasound_media").select("*").eq("check_id", data.id).order("created_at", { ascending: false });
    res.json({ check: checkOut(data as Record<string, unknown>), media: (media.data ?? []).map((row) => mediaOut(row as Record<string, unknown>)) });
  }),
);

staff.patch(
  "/checks/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That check");
    const b = bodyOf(req);
    const hybrid = checkHybrid(res, b, true);
    if (!hybrid) return;
    const patch = { ...checkFields(b, me(req).id), ...hybrid, updated_at: new Date().toISOString() };
    const { data, error } = await writeWithHybridFallback(
      (next) => supabase.from("repro_mare_checks").update(next).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle(),
      patch,
    );
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That check");
    res.json({ check: checkOut(data as Record<string, unknown>) });
  }),
);

staff.delete(
  "/checks/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That check");
    const media = await supabase.from("repro_ultrasound_media").select("path").eq("check_id", req.params.id).eq("stable_id", st(req).id);
    const { error } = await supabase.from("repro_mare_checks").delete().eq("id", req.params.id).eq("stable_id", st(req).id);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    const paths = (media.data ?? []).map((row) => row.path as string);
    if (paths.length) await communityStorage.remove(paths).catch(() => undefined);
    res.json({ ok: true });
  }),
);

staff.post(
  "/checks/:checkId/media",
  rawImage,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.checkId)) return notFound(res, "That check");
    const check = await supabase.from("repro_mare_checks").select("id,member_horse_id").eq("id", req.params.checkId).eq("stable_id", st(req).id).maybeSingle();
    if (check.error) return missingSchema(res, check.error) ? undefined : unavailable(res);
    if (!check.data) return notFound(res, "That check");
    const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    const looksRight = type === "image/jpeg" || type === "image/png" || type === "image/webp" ? REPRO_IMAGE_TYPES[type] : null;
    const file = req.body;
    if (!Buffer.isBuffer(file) || !file.length) return res.status(400).json({ error: "That image couldn't be read." });
    if (!looksRight || !looksRight(file)) return res.status(415).json({ error: "Upload a JPG, PNG, or WebP ultrasound image." });
    const bytes = Buffer.from(file);
    const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
    const path = `repro/${st(req).id}/${check.data.id}-${Date.now()}.${ext}`;
    try {
      await communityStorage.upload(path, bytes, type);
    } catch {
      return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
    }
    const { data, error } = await supabase
      .from("repro_ultrasound_media")
      .insert({
        stable_id: st(req).id,
        check_id: check.data.id,
        member_horse_id: check.data.member_horse_id,
        path,
        file_name: `ultrasound.${ext}`,
        content_type: type,
        size_bytes: bytes.length,
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (error || !data) {
      await communityStorage.remove([path]).catch(() => undefined);
      return missingSchema(res, error) ? undefined : unavailable(res);
    }
    res.status(201).json({ media: mediaOut(data as Record<string, unknown>) });
  }),
);

staff.get(
  "/checks/:checkId/media",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.checkId)) return notFound(res, "That check");
    const { data, error } = await supabase.from("repro_ultrasound_media").select("*").eq("check_id", req.params.checkId).eq("stable_id", st(req).id).order("created_at", { ascending: false });
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ media: (data ?? []).map((row) => mediaOut(row as Record<string, unknown>)) });
  }),
);

async function streamMedia(res: Response, row: { path: string; content_type: string; file_name: string }) {
  let body: Buffer;
  try {
    body = await communityStorage.download(row.path);
  } catch {
    return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
  }
  res.setHeader("Content-Type", row.content_type);
  res.setHeader("Content-Length", String(body.length));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", contentDisposition("inline", row.file_name));
  res.end(body);
}

staff.get(
  "/media/:mediaId",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.mediaId)) return notFound(res, "That image");
    const { data, error } = await supabase.from("repro_ultrasound_media").select("path,content_type,file_name").eq("id", req.params.mediaId).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That image");
    await streamMedia(res, data as { path: string; content_type: string; file_name: string });
  }),
);

staff.delete(
  "/media/:mediaId",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.mediaId)) return notFound(res, "That image");
    const { data, error } = await supabase.from("repro_ultrasound_media").select("id,path").eq("id", req.params.mediaId).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That image");
    await supabase.from("repro_ultrasound_media").delete().eq("id", data.id);
    await communityStorage.remove([data.path as string]).catch(() => undefined);
    res.json({ ok: true });
  }),
);

async function mareContext(stableId: string, horseId: string | null) {
  if (!horseId) return {};
  const horse = await loadStableHorse(stableId, horseId);
  const [check, cycle] = await Promise.all([
    supabase.from("repro_mare_checks").select("*").eq("stable_id", stableId).eq("member_horse_id", horseId).order("checked_at", { ascending: false }).limit(1).maybeSingle(),
    supabase.from("repro_cycles").select("*").eq("stable_id", stableId).eq("member_horse_id", horseId).order("created_at", { ascending: false }).limit(1).maybeSingle(),
  ]);
  return {
    mareName: horseName(horse.data?.inventory),
    leftFollicleMm: check.data?.left_follicle_mm == null ? null : Number(check.data.left_follicle_mm),
    rightFollicleMm: check.data?.right_follicle_mm == null ? null : Number(check.data.right_follicle_mm),
    edemaGrade: check.data?.uterine_edema_grade ?? null,
    breedingMethod: cycle.data?.breeding_method ?? null,
    lastBreedingAt: Array.isArray(cycle.data?.breeding_dates) ? cycle.data?.breeding_dates[0] ?? null : null,
    ovulationAt: cycle.data?.ovulation_at ?? null,
    deslorelinAt: cycle.data?.induction_at ?? null,
    pregnancyStatus: check.data?.pregnancy_status ?? null,
    gestationalDays: check.data?.gestational_days ?? null,
    stallionName: cycle.data?.stallion_name ?? null,
  };
}

staff.post(
  "/ai/analyze-ultrasound",
  aiJson,
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    let imageBase64 = typeof b.imageBase64 === "string" ? b.imageBase64 : "";
    let mimeType = typeof b.mimeType === "string" ? b.mimeType : "image/jpeg";
    if (asUuid(b.mediaId)) {
      const media = await supabase.from("repro_ultrasound_media").select("*").eq("id", b.mediaId).eq("stable_id", st(req).id).maybeSingle();
      if (media.error) return missingSchema(res, media.error) ? undefined : unavailable(res);
      if (!media.data) return notFound(res, "That image");
      try {
        const bytes = await communityStorage.download(media.data.path as string);
        imageBase64 = bytes.toString("base64");
        mimeType = media.data.content_type as string;
      } catch {
        return res.status(503).json({ error: "File storage is busy. Try again in a moment." });
      }
    }
    if (!imageBase64) return bad(res, "Send an ultrasound image or a media id.");
    const horseId = asUuid(b.mareHorseId ?? b.memberHorseId);
    const context = { ...(await mareContext(st(req).id, horseId)), ...(typeof b.mareContext === "object" && b.mareContext ? (b.mareContext as object) : {}) };
    const analysis = await analyzeUltrasoundImage({ imageBase64, mimeType, context });
    if ("error" in analysis) {
      return res.status(analysis.error === "unconfigured" ? 503 : 502).json({
        error: analysis.error === "unconfigured" ? "Ultrasound analysis is not configured." : "Ultrasound analysis is unavailable right now.",
        code: analysis.error,
      });
    }
    if (asUuid(b.mareCheckId)) {
      await supabase.from("repro_mare_checks").update({ ai_analysis: analysis, updated_at: new Date().toISOString() }).eq("id", b.mareCheckId).eq("stable_id", st(req).id);
    }
    res.json({ analysis });
  }),
);

staff.post(
  "/ai/walkthrough",
  aiJson,
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const message = clip(b.message, 800);
    if (!message && typeof b.imageBase64 !== "string") return bad(res, "Ask a question or send a camera frame.");
    const horseId = asUuid(b.mareHorseId);
    const context = { ...(await mareContext(st(req).id, horseId)), ...(typeof b.mareContext === "object" && b.mareContext ? (b.mareContext as object) : {}) };
    const history = Array.isArray(b.history)
      ? b.history
          .filter((turn) => turn && typeof turn === "object")
          .map((turn) => ({ role: clip((turn as { role?: unknown }).role, 20) || "user", text: clip((turn as { text?: unknown }).text, 400) }))
      : [];
    const reply = await walkthroughTurn({
      imageBase64: typeof b.imageBase64 === "string" ? b.imageBase64 : null,
      mimeType: typeof b.mimeType === "string" ? b.mimeType : null,
      message: message || "What am I looking at?",
      history,
      context,
    });
    if ("error" in reply) {
      return res.status(reply.error === "unconfigured" ? 503 : 502).json({
        error: reply.error === "unconfigured" ? "The barn walkthrough is not configured." : "The barn walkthrough is unavailable right now.",
        code: reply.error,
      });
    }
    res.json(reply);
  }),
);

staff.get(
  "/reminders",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_reminders").select("*").eq("stable_id", st(req).id);
    if (typeof req.query.status === "string") q = q.eq("status", textParam(req.query.status));
    const horseId = asUuid(textParam(req.query.memberHorseId));
    if (horseId) q = q.eq("member_horse_id", horseId);
    const { data, error } = await q.order("due_at", { ascending: true }).limit(300);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ reminders: (data ?? []).map((row) => reminderOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/reminders",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.memberHorseId);
    if (!horse) return;
    const due = asIso(b.dueAt);
    const title = clip(b.title, 160);
    if (!due || !title) return bad(res, "Give the reminder a title and due time.");
    const { data, error } = await supabase
      .from("repro_reminders")
      .insert({
        stable_id: st(req).id,
        member_horse_id: horse.id,
        cycle_id: asUuid(b.cycleId),
        pregnancy_id: asUuid(b.pregnancyId),
        reminder_type: typeof b.reminderType === "string" ? b.reminderType : "custom",
        title,
        due_at: due,
        notes: clip(b.notes, 2000),
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    res.status(201).json({ reminder: reminderOut(data as Record<string, unknown>) });
  }),
);

staff.patch(
  "/reminders/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That reminder");
    const b = bodyOf(req);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof b.status === "string") patch.status = b.status;
    if (b.title !== undefined) patch.title = clip(b.title, 160);
    if (asIso(b.dueAt)) patch.due_at = asIso(b.dueAt);
    if (b.notes !== undefined) patch.notes = clip(b.notes, 2000);
    const { data, error } = await supabase.from("repro_reminders").update(patch).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That reminder");
    res.json({ reminder: reminderOut(data as Record<string, unknown>) });
  }),
);

staff.post(
  "/reminders/:id/complete",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That reminder");
    const { data, error } = await supabase.from("repro_reminders").update({ status: "completed", updated_at: new Date().toISOString() }).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That reminder");
    res.json({ reminder: reminderOut(data as Record<string, unknown>) });
  }),
);

staff.post(
  "/reminders/:id/dismiss",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That reminder");
    const { data, error } = await supabase.from("repro_reminders").update({ status: "dismissed", updated_at: new Date().toISOString() }).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That reminder");
    res.json({ reminder: reminderOut(data as Record<string, unknown>) });
  }),
);

async function enrichStays(stableId: string, rows: Record<string, unknown>[]) {
  const horseIds = [...new Set(rows.map((row) => String(row.member_horse_id)).filter(Boolean))];
  const clientIds = [...new Set(rows.map((row) => row.billing_client_id).filter(Boolean))] as string[];
  const horses = await horsesById(stableId, horseIds);
  const clients = clientIds.length
    ? await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).in("id", clientIds)
    : { data: [] as { id: string; name: string }[], error: null };
  const clientName = new Map((clients.data ?? []).map((row) => [String(row.id), String(row.name)]));
  return {
    error: clients.error,
    stays: rows.map((row) => {
      const horse = horses.get(String(row.member_horse_id));
      const inventory = horse?.inventory;
      return stayOut(row, {
        horseName: horseLabel(inventory),
        collarNumber: collarNumber(inventory),
        photoUrl: horsePhotoUrl(String(row.member_horse_id), inventory),
        clientName: row.billing_client_id ? clientName.get(String(row.billing_client_id)) ?? null : null,
      });
    }),
  };
}

async function recentCharges(stableId: string, horseIds: string[], horseId?: string | null) {
  let q = supabase
    .from("billing_charges")
    .select("id,horse_id,horse_name,client_id,category,description,quantity,unit_cents,amount_cents,service_on,status,boarding_stay_id,created_at")
    .eq("stable_id", stableId)
    .order("service_on", { ascending: false })
    .limit(100);
  if (horseId) q = q.eq("horse_id", horseId);
  else if (horseIds.length) q = q.in("horse_id", horseIds);
  return q;
}

staff.get(
  "/foaling-billing/overview",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    const stays = await supabase
      .from("repro_boarding_stays")
      .select("*")
      .eq("stable_id", st(req).id)
      .order("arrived_on", { ascending: false })
      .limit(500);
    if (stays.error) return boardingMissing(res, stays.error) ? undefined : unavailable(res);
    const rows = (stays.data ?? []) as Record<string, unknown>[];
    const enriched = await enrichStays(st(req).id, rows);
    if (enriched.error) return boardingMissing(res, enriched.error) ? undefined : unavailable(res);
    const horseIds = [...new Set(rows.map((row) => String(row.member_horse_id)))];
    const charges = horseIds.length ? await recentCharges(st(req).id, horseIds) : { data: [], error: null };
    if (charges.error) return boardingMissing(res, charges.error) ? undefined : unavailable(res);
    res.json({
      stays: enriched.stays,
      charges: ((charges.data ?? []) as Record<string, unknown>[]).map(chargeOut),
      presets: FOALING_SERVICE_PRESETS,
    });
  }),
);

staff.post(
  "/foaling-billing/stays",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    const parsed = stayCreate.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Give the mare, day rate, and arrival details.");
    const horse = await requireHorse(req, res, parsed.data.memberHorseId);
    if (!horse) return;
    if (parsed.data.billingClientId) {
      const client = await billingClientOk(st(req).id, parsed.data.billingClientId);
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.ok) return bad(res, "Choose one of this stable's clients.");
    }
    const open = await openStayForHorse(st(req).id, horse.id as string);
    if (open.error) return boardingMissing(res, open.error) ? undefined : unavailable(res);
    if (open.data) return bad(res, "This mare already has an open boarding stay.", "stay_open");
    let reproMareId = parsed.data.reproMareId ?? null;
    let billingClientId = parsed.data.billingClientId ?? null;
    if (reproMareId) {
      const mare = await supabase.from("repro_mares").select("id,member_horse_id").eq("id", reproMareId).eq("stable_id", st(req).id).maybeSingle();
      if (mare.error) return missingSchema(res, mare.error) ? undefined : unavailable(res);
      if (!mare.data || mare.data.member_horse_id !== horse.id) return bad(res, "Choose this mare's reproduction record.");
    } else {
      const mare = await supabase.from("repro_mares").select("id,billing_client_id").eq("stable_id", st(req).id).eq("member_horse_id", horse.id).maybeSingle();
      if (mare.error && !schemaMissing(mare.error)) return unavailable(res);
      if (mare.data) {
        reproMareId = mare.data.id as string;
        if (!billingClientId && mare.data.billing_client_id) billingClientId = mare.data.billing_client_id as string;
      }
    }
    const inserted = await supabase
      .from("repro_boarding_stays")
      .insert({
        stable_id: st(req).id,
        member_horse_id: horse.id,
        repro_mare_id: reproMareId,
        location_name: parsed.data.locationName ?? "Wyoming Ranch",
        billing_client_id: billingClientId,
        arrived_on: parsed.data.arrivedOn ?? todayUtc(),
        day_rate_cents: parsed.data.dayRateCents,
        notes: parsed.data.notes ?? null,
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (inserted.error) {
      if (String(inserted.error.code) === "23505" || /repro_boarding_stays_one_open|duplicate key/i.test(String(inserted.error.message ?? ""))) {
        return bad(res, "This mare already has an open boarding stay.", "stay_open");
      }
      return boardingMissing(res, inserted.error) ? undefined : unavailable(res);
    }
    const enriched = await enrichStays(st(req).id, [inserted.data as Record<string, unknown>]);
    res.status(201).json({ stay: enriched.stays[0] });
  }),
);

staff.patch(
  "/foaling-billing/stays/:id",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That boarding stay");
    const parsed = stayPatch.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the boarding stay details.");
    const current = await loadStay(st(req).id, req.params.id);
    if (current.error) return boardingMissing(res, current.error) ? undefined : unavailable(res);
    if (!current.data) return notFound(res, "That boarding stay");
    if (parsed.data.billingClientId) {
      const client = await billingClientOk(st(req).id, parsed.data.billingClientId);
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.ok) return bad(res, "Choose one of this stable's clients.");
    }
    const arrived = parsed.data.arrivedOn ?? String(current.data.arrived_on).slice(0, 10);
    const departed = current.data.departed_on ? String(current.data.departed_on).slice(0, 10) : null;
    const billed = current.data.billed_through ? String(current.data.billed_through).slice(0, 10) : null;
    if (departed && arrived > departed) return bad(res, "Arrival cannot be after departure.");
    if (billed && arrived > billed) return bad(res, "Arrival cannot be after days already billed.");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (parsed.data.dayRateCents !== undefined) patch.day_rate_cents = parsed.data.dayRateCents;
    if (parsed.data.billingClientId !== undefined) patch.billing_client_id = parsed.data.billingClientId;
    if (parsed.data.locationName !== undefined) patch.location_name = parsed.data.locationName;
    if (parsed.data.arrivedOn !== undefined) patch.arrived_on = parsed.data.arrivedOn;
    if (parsed.data.notes !== undefined) patch.notes = parsed.data.notes;
    const updated = await supabase.from("repro_boarding_stays").update(patch).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (updated.error) return boardingMissing(res, updated.error) ? undefined : unavailable(res);
    if (!updated.data) return notFound(res, "That boarding stay");
    const enriched = await enrichStays(st(req).id, [updated.data as Record<string, unknown>]);
    res.json({ stay: enriched.stays[0] });
  }),
);

async function billStay(req: Request, res: Response, stayId: string, throughDate: string | null) {
  const billed = await billStayThrough(st(req).id, stayId, throughDate, me(req).id);
  if (billed.error) {
    if (rpcStayMissing(billed.error)) {
      notFound(res, "That boarding stay");
      return null;
    }
    boardingMissing(res, billed.error) || unavailable(res);
    return null;
  }
  const payload = (billed.data ?? {}) as Record<string, unknown>;
  const stay = await loadStay(st(req).id, stayId);
  if (stay.error) {
    boardingMissing(res, stay.error) || unavailable(res);
    return null;
  }
  const enriched = stay.data ? await enrichStays(st(req).id, [stay.data as Record<string, unknown>]) : { stays: [] };
  const charge = payload.charge && typeof payload.charge === "object" ? chargeOut(payload.charge as Record<string, unknown>) : null;
  return {
    billed: payload.billed === true,
    days: Number(payload.days ?? 0),
    stay: enriched.stays[0] ?? null,
    charge,
  };
}

staff.post(
  "/foaling-billing/stays/:id/bill-through",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That boarding stay");
    const parsed = billThroughBody.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Give a through date as YYYY-MM-DD.");
    const current = await loadStay(st(req).id, req.params.id);
    if (current.error) return boardingMissing(res, current.error) ? undefined : unavailable(res);
    if (!current.data) return notFound(res, "That boarding stay");
    const result = await billStay(req, res, req.params.id, parsed.data.throughDate ?? todayUtc());
    if (!result) return;
    res.json(result);
  }),
);

staff.post(
  "/foaling-billing/stays/:id/depart",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That boarding stay");
    const parsed = departBody.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Give a departure date as YYYY-MM-DD.");
    const current = await loadStay(st(req).id, req.params.id);
    if (current.error) return boardingMissing(res, current.error) ? undefined : unavailable(res);
    if (!current.data) return notFound(res, "That boarding stay");
    const departedOn = parsed.data.departedOn ?? todayUtc();
    const arrived = String(current.data.arrived_on).slice(0, 10);
    const billed = current.data.billed_through ? String(current.data.billed_through).slice(0, 10) : null;
    if (departedOn < arrived) return bad(res, "Departure cannot be before arrival.");
    if (billed && departedOn < billed) return bad(res, "Departure cannot be before days already billed.");
    const updated = await supabase
      .from("repro_boarding_stays")
      .update({ departed_on: departedOn, updated_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .select("*")
      .maybeSingle();
    if (updated.error) return boardingMissing(res, updated.error) ? undefined : unavailable(res);
    if (!updated.data) return notFound(res, "That boarding stay");
    const billRemaining = parsed.data.billRemaining !== false;
    if (!billRemaining) {
      const enriched = await enrichStays(st(req).id, [updated.data as Record<string, unknown>]);
      res.json({ stay: enriched.stays[0], billed: false, days: 0, charge: null });
      return;
    }
    const result = await billStay(req, res, req.params.id, departedOn);
    if (!result) return;
    res.json(result);
  }),
);

staff.post(
  "/foaling-billing/services",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    const parsed = serviceCreate.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Give the mare, service, and amount.");
    const horse = await requireHorse(req, res, parsed.data.memberHorseId);
    if (!horse) return;
    const preset = FOALING_SERVICE_PRESETS.find((item) => item.id === parsed.data.presetId);
    if (parsed.data.presetId && !preset) return bad(res, "Choose one of the foaling service presets.");
    const category = parsed.data.category ?? preset?.category;
    const description = (parsed.data.description || parsed.data.label || preset?.description || "").trim();
    const unitCents = parsed.data.unitCents ?? parsed.data.amountCents ?? preset?.unitCents ?? null;
    const quantity = parsed.data.quantity ?? 1;
    if (!category || !description || unitCents == null) return bad(res, "Give the service a category, label, and amount.");
    const open = await openStayForHorse(st(req).id, horse.id as string);
    if (open.error) return boardingMissing(res, open.error) ? undefined : unavailable(res);
    let stayId = parsed.data.boardingStayId ?? (open.data?.id as string | undefined) ?? null;
    if (parsed.data.boardingStayId) {
      const stay = await loadStay(st(req).id, parsed.data.boardingStayId);
      if (stay.error) return boardingMissing(res, stay.error) ? undefined : unavailable(res);
      if (!stay.data || stay.data.member_horse_id !== horse.id) return bad(res, "Choose this mare's boarding stay.");
      stayId = stay.data.id as string;
    }
    const requested = parsed.data.billingClientId ?? parsed.data.clientId ?? null;
    if (requested) {
      const client = await billingClientOk(st(req).id, requested);
      if (client.error) return missingSchema(res, client.error) ? undefined : unavailable(res);
      if (!client.ok) return bad(res, "Choose one of this stable's clients.");
    }
    const stayClient = (open.data?.billing_client_id as string | null) ?? null;
    const client = await resolveFoalingClient(st(req).id, horse.id as string, requested, stayClient);
    const amount = Math.round(quantity * unitCents);
    const inserted = await supabase
      .from("billing_charges")
      .insert({
        stable_id: st(req).id,
        horse_id: horse.id,
        horse_name: horseLabel(horse.inventory),
        client_id: client?.id ?? null,
        category,
        description: description.slice(0, 200),
        quantity,
        unit_cents: unitCents,
        amount_cents: amount,
        service_on: parsed.data.serviceOn ?? todayUtc(),
        status: "unbilled",
        created_by: me(req).id,
        boarding_stay_id: stayId,
      })
      .select("id,horse_id,horse_name,client_id,category,description,quantity,unit_cents,amount_cents,service_on,status,boarding_stay_id,created_at")
      .single();
    if (inserted.error) return boardingMissing(res, inserted.error) ? undefined : unavailable(res);
    res.status(201).json({ charge: chargeOut(inserted.data as Record<string, unknown>) });
  }),
);

staff.get(
  "/foaling-billing/charges",
  asyncRoute(async (req, res) => {
    if (!foalingBillingOnly(req, res)) return;
    const horseId = typeof req.query.memberHorseId === "string" && req.query.memberHorseId ? req.query.memberHorseId : null;
    if (horseId && !isUuid(horseId)) return bad(res, "Choose a horse in this stable.");
    if (horseId && !(await requireHorse(req, res, horseId))) return;
    const charges = await recentCharges(st(req).id, [], horseId);
    if (charges.error) return boardingMissing(res, charges.error) ? undefined : unavailable(res);
    res.json({ charges: ((charges.data ?? []) as Record<string, unknown>[]).map(chargeOut) });
  }),
);

staff.get("/billing/presets", (_req, res) => {
  res.json({ presets: BILLING_PRESETS });
});

staff.post(
  "/billing/charge",
  asyncRoute(async (req, res) => {
    if (!managerOnly(req, res)) return;
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.memberHorseId ?? b.horseId);
    if (!horse) return;
    const preset = BILLING_PRESETS.find((item) => item.id === b.presetId);
    const description = clip(b.description, 200) || preset?.description || "";
    const unitCents = asInt(b.unitCents, 0, 100_000_000) ?? preset?.unitCents ?? null;
    const quantity = typeof b.quantity === "number" && b.quantity > 0 ? b.quantity : 1;
    if (!description || unitCents == null) return bad(res, "Give the charge a description and amount.");
    const client = await resolveBillingClient(st(req).id, horse.id as string, asUuid(b.billingClientId ?? b.clientId));
    const amount = Math.round(quantity * unitCents);
    const inserted = await supabase
      .from("billing_charges")
      .insert({
        stable_id: st(req).id,
        horse_id: horse.id,
        horse_name: horseName(horse.inventory).slice(0, 120),
        client_id: client?.id ?? null,
        category: "breeding",
        description,
        quantity,
        unit_cents: unitCents,
        amount_cents: amount,
        service_on: asDay(b.serviceOn) ?? new Date().toISOString().slice(0, 10),
        status: "unbilled",
        created_by: me(req).id,
      })
      .select("id,horse_id,horse_name,client_id,category,description,quantity,unit_cents,amount_cents,service_on,status")
      .single();
    if (inserted.error || !inserted.data) return unavailable(res);
    const chargeId = inserted.data.id as string;
    if (asUuid(b.checkId)) await supabase.from("repro_mare_checks").update({ billing_charge_id: chargeId }).eq("id", b.checkId).eq("stable_id", st(req).id);
    if (asUuid(b.embryoTransferId)) await supabase.from("repro_embryo_transfers").update({ billing_charge_id: chargeId }).eq("id", b.embryoTransferId).eq("stable_id", st(req).id);
    if (asUuid(b.foalingRecordId)) await supabase.from("repro_foaling_records").update({ billing_charge_id: chargeId }).eq("id", b.foalingRecordId).eq("stable_id", st(req).id);
    res.status(201).json({
      charge: {
        id: inserted.data.id,
        horseId: inserted.data.horse_id,
        horseName: inserted.data.horse_name,
        clientId: inserted.data.client_id,
        category: inserted.data.category,
        description: inserted.data.description,
        quantity: Number(inserted.data.quantity),
        unitCents: Number(inserted.data.unit_cents),
        amountCents: Number(inserted.data.amount_cents),
        serviceOn: inserted.data.service_on,
        status: inserted.data.status,
      },
    });
  }),
);

staff.get(
  "/pregnancies",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_pregnancies").select("*").eq("stable_id", st(req).id);
    if (typeof req.query.status === "string") q = q.eq("status", textParam(req.query.status));
    const { data, error } = await q.order("expected_foaling_date", { ascending: true }).limit(300);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ pregnancies: (data ?? []).map((row) => pregnancyOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/pregnancies",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.carryingHorseId ?? b.memberHorseId);
    if (!horse) return;
    const conception = asDay(b.conceptionDate);
    if (!conception) return bad(res, "Give the conception date.");
    const dates = pregnancyDates(conception);
    const { data, error } = await supabase
      .from("repro_pregnancies")
      .insert({
        stable_id: st(req).id,
        carrying_horse_id: horse.id,
        donor_horse_id: asUuid(b.donorHorseId),
        stallion_id: asUuid(b.stallionId),
        stallion_name: clip(b.stallionName, 120),
        cycle_id: asUuid(b.cycleId),
        embryo_transfer_id: asUuid(b.embryoTransferId),
        conception_date: conception,
        expected_foaling_date: asDay(b.expectedFoalingDate) ?? dates.expectedFoalingDate,
        foal_watch_start_date: asDay(b.foalWatchStartDate) ?? dates.foalWatchStartDate,
        status: typeof b.status === "string" ? b.status : "in_foal",
        notes: clip(b.notes, 4000),
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    const mare = await supabase.from("repro_mares").select("reproductive_status").eq("stable_id", st(req).id).eq("member_horse_id", horse.id).maybeSingle();
    if (mare.data && mare.data.reproductive_status !== "foal_watch") {
      await supabase.from("repro_mares").update({ reproductive_status: "in_foal", updated_at: new Date().toISOString() }).eq("stable_id", st(req).id).eq("member_horse_id", horse.id);
    }
    await insertMilestones({ stableId: st(req).id, horseId: horse.id as string, horseName: horseName(horse.inventory), kind: "pregnancy", at: new Date(`${conception}T12:00:00Z`), pregnancyId: data.id as string, cycleId: data.cycle_id as string | null, userId: me(req).id });
    res.status(201).json({ pregnancy: pregnancyOut(data as Record<string, unknown>) });
  }),
);

staff.get(
  "/pregnancies/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That pregnancy");
    const { data, error } = await supabase.from("repro_pregnancies").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That pregnancy");
    const [logs, foaling] = await Promise.all([
      supabase.from("repro_foal_watch_logs").select("*").eq("pregnancy_id", data.id).order("checked_at", { ascending: false }).limit(50),
      supabase.from("repro_foaling_records").select("*").eq("pregnancy_id", data.id).maybeSingle(),
    ]);
    res.json({
      pregnancy: pregnancyOut(data as Record<string, unknown>),
      watchLogs: (logs.data ?? []).map((row) => watchOut(row as Record<string, unknown>)),
      foaling: foaling.data ? foalingOut(foaling.data as Record<string, unknown>) : null,
    });
  }),
);

staff.patch(
  "/pregnancies/:id",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That pregnancy");
    const current = await supabase.from("repro_pregnancies").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (current.error) return missingSchema(res, current.error) ? undefined : unavailable(res);
    if (!current.data) return notFound(res, "That pregnancy");
    const b = bodyOf(req);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (typeof b.status === "string") patch.status = b.status;
    if (b.notes !== undefined) patch.notes = clip(b.notes, 4000);
    if (b.stallionName !== undefined) patch.stallion_name = clip(b.stallionName, 120);
    if (b.stallionId !== undefined) {
      if (b.stallionId !== null && b.stallionId !== "" && !asUuid(b.stallionId)) return bad(res, "Choose a stallion.");
      patch.stallion_id = b.stallionId === null || b.stallionId === "" ? null : asUuid(b.stallionId);
    }
    const conception = b.conceptionDate !== undefined ? asDay(b.conceptionDate) : null;
    if (b.conceptionDate !== undefined && !conception) return bad(res, "Give the conception date as YYYY-MM-DD.");
    if (conception) patch.conception_date = conception;
    const expected = b.expectedFoalingDate !== undefined ? asDay(b.expectedFoalingDate) : null;
    if (b.expectedFoalingDate !== undefined && !expected) return bad(res, "Give the expected foaling date as YYYY-MM-DD.");
    if (expected) patch.expected_foaling_date = expected;
    const watch = b.foalWatchStartDate !== undefined ? asDay(b.foalWatchStartDate) : null;
    if (b.foalWatchStartDate !== undefined && !watch) return bad(res, "Give the foal watch start date as YYYY-MM-DD.");
    if (watch) patch.foal_watch_start_date = watch;
    if (conception && !expected) {
      const dates = pregnancyDates(conception);
      patch.expected_foaling_date = dates.expectedFoalingDate;
      if (!watch) patch.foal_watch_start_date = dates.foalWatchStartDate;
    }
    let breedDates: string[] | undefined;
    if (b.breedDates !== undefined) {
      const parsed = parseBreedDates(b.breedDates);
      if ("error" in parsed) return bad(res, parsed.error);
      breedDates = parsed.dates;
    }
    const { data, error } = await supabase.from("repro_pregnancies").update(patch).eq("id", req.params.id).eq("stable_id", st(req).id).select("*").maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That pregnancy");
    const synced = await syncPregnancyCycle({
      stableId: st(req).id,
      horseId: data.carrying_horse_id as string,
      userId: me(req).id,
      pregnancyId: data.id as string,
      cycleId: (data.cycle_id as string | null) ?? null,
      stallionName: b.stallionName !== undefined ? clip(b.stallionName, 120) : undefined,
      stallionId: b.stallionId !== undefined ? ((patch.stallion_id as string | null) ?? null) : undefined,
      breedDates,
    });
    if (synced.error) return missingSchema(res, synced.error) ? undefined : unavailable(res);
    const refreshed = await supabase.from("repro_pregnancies").select("*").eq("id", data.id).eq("stable_id", st(req).id).maybeSingle();
    res.json({ pregnancy: pregnancyOut((refreshed.data ?? data) as Record<string, unknown>) });
  }),
);

staff.get(
  "/pregnancies/:id/watch-logs",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That pregnancy");
    const { data, error } = await supabase.from("repro_foal_watch_logs").select("*").eq("pregnancy_id", req.params.id).eq("stable_id", st(req).id).order("checked_at", { ascending: false }).limit(100);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ watchLogs: (data ?? []).map((row) => watchOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/pregnancies/:id/watch-logs",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That pregnancy");
    const pregnancy = await supabase.from("repro_pregnancies").select("id,carrying_horse_id").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (pregnancy.error) return missingSchema(res, pregnancy.error) ? undefined : unavailable(res);
    if (!pregnancy.data) return notFound(res, "That pregnancy");
    const b = bodyOf(req);
    const { data, error } = await supabase
      .from("repro_foal_watch_logs")
      .insert({
        stable_id: st(req).id,
        pregnancy_id: pregnancy.data.id,
        checked_at: asIso(b.checkedAt) ?? new Date().toISOString(),
        checked_by: me(req).id,
        udder_score: asInt(b.udderScore, 0, 5),
        waxing: asBool(b.waxing),
        milk_calcium_ppm: asInt(b.milkCalciumPpm, 0, 1000),
        milk_ph: asNum(b.milkPh, 4, 9),
        vulva_relaxation: asInt(b.vulvaRelaxation, 0, 5),
        tailhead_relaxation: asInt(b.tailheadRelaxation, 0, 5),
        temperature_f: asNum(b.temperatureF, 90, 110),
        alert_level: typeof b.alertLevel === "string" ? b.alertLevel : "normal",
        notes: clip(b.notes, 2000),
      })
      .select("*")
      .single();
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    if (data.alert_level === "imminent" || data.alert_level === "watching") {
      await supabase.from("repro_pregnancies").update({ status: "foal_watch", updated_at: new Date().toISOString() }).eq("id", pregnancy.data.id);
    }
    res.status(201).json({ watchLog: watchOut(data as Record<string, unknown>) });
  }),
);

staff.post(
  "/pregnancies/:id/foal",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That pregnancy");
    const pregnancy = await supabase.from("repro_pregnancies").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (pregnancy.error) return missingSchema(res, pregnancy.error) ? undefined : unavailable(res);
    if (!pregnancy.data) return notFound(res, "That pregnancy");
    const b = bodyOf(req);
    const { data, error } = await supabase
      .from("repro_foaling_records")
      .upsert(
        {
          stable_id: st(req).id,
          pregnancy_id: pregnancy.data.id,
          foaled_at: asIso(b.foaledAt) ?? new Date().toISOString(),
          presentation: clip(b.presentation, 80),
          assistance_needed: b.assistanceNeeded === true,
          foal_sex: b.foalSex === "colt" || b.foalSex === "filly" ? b.foalSex : "",
          foal_color: clip(b.foalColor, 40),
          foal_markings: clip(b.foalMarkings, 400),
          birth_weight_lbs: asNum(b.birthWeightLbs, 1, 250),
          placenta_passed_at: asIso(b.placentaPassedAt),
          placenta_intact: asBool(b.placentaIntact),
          stood_at: asIso(b.stoodAt),
          nursed_at: asIso(b.nursedAt),
          igg_level: asNum(b.iggLevel, 0, 4000),
          vet_notes: clip(b.vetNotes, 4000),
          created_by: me(req).id,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "pregnancy_id" },
      )
      .select("*")
      .single();
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    await supabase.from("repro_pregnancies").update({ status: "foaled", updated_at: new Date().toISOString() }).eq("id", pregnancy.data.id);
    await supabase.from("repro_mares").update({ reproductive_status: "foaled", updated_at: new Date().toISOString() }).eq("stable_id", st(req).id).eq("member_horse_id", pregnancy.data.carrying_horse_id);
    res.status(201).json({ foaling: foalingOut(data as Record<string, unknown>) });
  }),
);

staff.post(
  "/foalings/:id/create-foal",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That foaling record");
    const foaling = await supabase.from("repro_foaling_records").select("*").eq("id", req.params.id).eq("stable_id", st(req).id).maybeSingle();
    if (foaling.error) return missingSchema(res, foaling.error) ? undefined : unavailable(res);
    if (!foaling.data) return notFound(res, "That foaling record");
    if (foaling.data.created_member_horse_id) {
      return res.status(409).json({ error: "This foal is already on the horse list.", code: "already_created", memberHorseId: foaling.data.created_member_horse_id });
    }
    const pregnancy = await supabase.from("repro_pregnancies").select("*").eq("id", foaling.data.pregnancy_id).maybeSingle();
    if (!pregnancy.data) return notFound(res, "That pregnancy");
    const damId = (pregnancy.data.donor_horse_id as string) || (pregnancy.data.carrying_horse_id as string);
    const dam = await loadStableHorse(st(req).id, damId);
    const carrier = await loadStableHorse(st(req).id, pregnancy.data.carrying_horse_id as string);
    if (!dam.data || !carrier.data) return notFound(res, "The dam");
    const b = bodyOf(req);
    const own = horseOwnership(carrier.data.inventory);
    const foaledYear = Number(String(foaling.data.foaled_at).slice(0, 4));
    const sex = foaling.data.foal_sex === "colt" || foaling.data.foal_sex === "filly" ? foaling.data.foal_sex : "Not recorded";
    const inventory = {
      horseName: clip(b.name, 120) || `${horseName(dam.data.inventory)} foal`,
      breed: clip((dam.data.inventory as { breed?: unknown })?.breed, 80) || "Not recorded",
      age: 0,
      sex: sex === "colt" ? "Colt" : sex === "filly" ? "Filly" : "Not recorded",
      status: "Active",
      ownership: own.ownership,
      clientName: own.clientName,
      clientUserId: own.clientUserId,
      stable: "Stable",
      valueUsd: 0,
      acquiredAt: String(foaling.data.foaled_at).slice(0, 10),
      saddlecloth: 0,
      silksColor: "#365b43",
      coatColor: "#704a32",
      maneColor: "#2f261e",
      blaze: false,
      sire: clip(b.sire, 80) || pregnancy.data.stallion_name || "",
      dam: horseName(dam.data.inventory),
      foaledYear,
      color: foaling.data.foal_color || "",
    };
    const created = await supabase
      .from("member_horses")
      .insert({
        stable_id: st(req).id,
        created_by: me(req).id,
        inventory,
        tracking: { status: "Resting", condition: 0, trainer: "", jockey: "", form: "", lastWorkout: "", nextRace: null, location: "" },
      })
      .select("id,inventory,owner_horse_id")
      .single();
    if (created.error || !created.data) return unavailable(res);
    let ownerHorseId: string | null = null;
    if (dam.data.owner_horse_id) {
      const ownerHorse = await supabase.from("owner_horses").select("owner_id,breed").eq("id", dam.data.owner_horse_id).maybeSingle();
      if (ownerHorse.data?.owner_id) {
        const inserted = await supabase
          .from("owner_horses")
          .insert({
            owner_id: ownerHorse.data.owner_id,
            name: inventory.horseName.slice(0, 80),
            breed: clip(ownerHorse.data.breed, 60),
            sex: foaling.data.foal_sex || "",
            foaled_year: foaledYear >= 1980 && foaledYear <= 2100 ? foaledYear : null,
            color: clip(foaling.data.foal_color, 40),
            sire: clip(inventory.sire, 80),
            dam: clip(inventory.dam, 80),
            status: "breeding",
          })
          .select("id")
          .single();
        ownerHorseId = (inserted.data?.id as string | undefined) ?? null;
        if (ownerHorseId) await supabase.from("member_horses").update({ owner_horse_id: ownerHorseId }).eq("id", created.data.id);
      }
    }
    await supabase
      .from("repro_foaling_records")
      .update({ created_member_horse_id: created.data.id, created_owner_horse_id: ownerHorseId, updated_at: new Date().toISOString() })
      .eq("id", foaling.data.id);
    res.status(201).json({
      horse: { id: created.data.id, ...inventory, ownerHorseId },
      foaling: foalingOut({ ...foaling.data, created_member_horse_id: created.data.id, created_owner_horse_id: ownerHorseId } as Record<string, unknown>),
    });
  }),
);

staff.get(
  "/alert-recipients",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("repro_alert_recipients")
      .select("*")
      .eq("stable_id", st(req).id)
      .order("created_at", { ascending: true })
      .limit(200);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    const rows = (data ?? []) as Record<string, unknown>[];
    const loaded = await loadRecipientAccounts(rows.map((row) => String(row.user_id)));
    res.json({
      recipients: rows.map((row) => recipientOut(row, loaded.accounts.get(String(row.user_id)), loaded.ready.has(String(row.user_id)))),
    });
  }),
);

staff.post(
  "/alert-recipients",
  asyncRoute(async (req, res) => {
    if (!alertManagerOnly(req, res)) return;
    const parsed = alertRecipientWrite.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the foaling alert recipient fields.");
    if (!parsed.data.userId && !parsed.data.email) return bad(res, "Choose a Stayblz account by user id or email.");
    if (parsed.data.timezone && !validTimeZone(parsed.data.timezone)) return bad(res, "Choose a valid timezone.");
    const user = await resolveRecipientUser(parsed.data);
    if ("error" in user) return missingSchema(res, user.error) ? undefined : unavailable(res);
    if ("missing" in user) return notFound(res, "That Stayblz account");
    const sender = await senderOk(parsed.data.dmSenderId);
    if ("error" in sender) return unavailable(res);
    if ("missing" in sender) return notFound(res, "That DM sender");
    if (parsed.data.backupPhone && !normalizePhoneE164(parsed.data.backupPhone)) return bad(res, "Enter a valid backup phone number.");
    const inserted = await supabase
      .from("repro_alert_recipients")
      .insert({
        stable_id: st(req).id,
        user_id: user.id,
        role: parsed.data.role ?? "foaling_manager",
        push_reminders: parsed.data.pushReminders ?? true,
        daily_dm: parsed.data.dailyDm ?? true,
        dm_sender_id: parsed.data.dmSenderId ?? null,
        send_hour_local: parsed.data.sendHourLocal ?? 7,
        timezone: parsed.data.timezone ?? "America/Denver",
        summary_window_days: parsed.data.summaryWindowDays ?? 30,
        enabled: parsed.data.enabled ?? true,
        email_backup: parsed.data.emailBackup ?? true,
        sms_backup: parsed.data.smsBackup ?? true,
        backup_email: parsed.data.backupEmail ?? null,
        backup_phone: parsed.data.backupPhone ? normalizePhoneE164(parsed.data.backupPhone) : null,
      })
      .select("*")
      .maybeSingle();
    if (inserted.error) {
      if (inserted.error.code === "23505" || /duplicate key|unique/i.test(inserted.error.message ?? "")) {
        return bad(res, "That person is already a foaling alert recipient.", "already_exists");
      }
      return missingSchema(res, inserted.error) ? undefined : unavailable(res);
    }
    const loaded = await loadRecipientAccounts([user.id]);
    res.status(201).json({
      recipient: recipientOut(inserted.data as Record<string, unknown>, loaded.accounts.get(user.id), loaded.ready.has(user.id)),
    });
  }),
);

staff.get(
  "/alert-deliveries",
  asyncRoute(async (req, res) => {
    const { data, error } = await supabase
      .from("repro_alert_deliveries")
      .select("*")
      .eq("stable_id", st(req).id)
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({
      deliveries: (data ?? []).map((row) => ({
        id: row.id,
        recipientId: row.recipient_id,
        userId: row.user_id,
        alertKind: row.alert_kind,
        refId: row.ref_id,
        channel: row.channel,
        status: row.status,
        errorMessage: row.error_message,
        createdAt: row.created_at,
      })),
    });
  }),
);

staff.post(
  "/alert-recipients/:id/test-alert",
  asyncRoute(async (req, res) => {
    if (!alertManagerOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That recipient");
    const { data, error } = await supabase
      .from("repro_alert_recipients")
      .select("*")
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That recipient");
    const row = data as RecipientRow;
    const sent = await sendDailySummary(
      { ...row, last_daily_dm_date: row.last_daily_dm_date ? String(row.last_daily_dm_date).slice(0, 10) : null },
      { test: true },
    );
    const channels = sent.channels ?? {};
    res.json({
      push: channels.push ?? channelResult("failed", sent.ok ? "Push was not attempted." : sent.detail),
      dm: channels.dm ?? (sent.ok ? channelResult("sent", "Stayblz Chat DM sent.") : channelResult("failed", sent.detail)),
      email: channels.email ?? channelResult("failed", sent.ok ? "Email was not attempted." : sent.detail),
      sms: channels.sms ?? channelResult("failed", sent.ok ? "SMS was not attempted." : sent.detail),
    });
  }),
);

staff.post(
  "/alert-recipients/:id/test-summary",
  asyncRoute(async (req, res) => {
    if (!alertManagerOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That recipient");
    const { data, error } = await supabase
      .from("repro_alert_recipients")
      .select("*")
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That recipient");
    const row = data as RecipientRow;
    const sent = await sendDailySummary(
      { ...row, last_daily_dm_date: row.last_daily_dm_date ? String(row.last_daily_dm_date).slice(0, 10) : null },
      { test: true },
    );
    if (!sent.ok) return bad(res, sent.detail, "summary_not_sent");
    res.json({ ok: true, preview: sent.body, conversationId: sent.conversationId });
  }),
);

staff.patch(
  "/alert-recipients/:id",
  asyncRoute(async (req, res) => {
    if (!alertManagerOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That recipient");
    const parsed = alertRecipientWrite.safeParse(bodyOf(req));
    if (!parsed.success) return bad(res, "Check the foaling alert recipient fields.");
    if (parsed.data.timezone && !validTimeZone(parsed.data.timezone)) return bad(res, "Choose a valid timezone.");
    const sender = await senderOk(parsed.data.dmSenderId);
    if ("error" in sender) return unavailable(res);
    if ("missing" in sender) return notFound(res, "That DM sender");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (parsed.data.role !== undefined) patch.role = parsed.data.role;
    if (parsed.data.pushReminders !== undefined) patch.push_reminders = parsed.data.pushReminders;
    if (parsed.data.dailyDm !== undefined) patch.daily_dm = parsed.data.dailyDm;
    if (parsed.data.dmSenderId !== undefined) patch.dm_sender_id = parsed.data.dmSenderId;
    if (parsed.data.sendHourLocal !== undefined) patch.send_hour_local = parsed.data.sendHourLocal;
    if (parsed.data.timezone !== undefined) patch.timezone = parsed.data.timezone;
    if (parsed.data.summaryWindowDays !== undefined) patch.summary_window_days = parsed.data.summaryWindowDays;
    if (parsed.data.enabled !== undefined) patch.enabled = parsed.data.enabled;
    if (parsed.data.emailBackup !== undefined) patch.email_backup = parsed.data.emailBackup;
    if (parsed.data.smsBackup !== undefined) patch.sms_backup = parsed.data.smsBackup;
    if (parsed.data.backupEmail !== undefined) patch.backup_email = parsed.data.backupEmail;
    if (parsed.data.backupPhone !== undefined) {
      patch.backup_phone = parsed.data.backupPhone ? normalizePhoneE164(parsed.data.backupPhone) : null;
      if (parsed.data.backupPhone && !patch.backup_phone) return bad(res, "Enter a valid backup phone number.");
    }
    if (parsed.data.userId || parsed.data.email) {
      const user = await resolveRecipientUser(parsed.data);
      if ("error" in user) return missingSchema(res, user.error) ? undefined : unavailable(res);
      if ("missing" in user) return notFound(res, "That Stayblz account");
      patch.user_id = user.id;
    }
    const updated = await supabase
      .from("repro_alert_recipients")
      .update(patch)
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .select("*")
      .maybeSingle();
    if (updated.error) {
      if (updated.error.code === "23505" || /duplicate key|unique/i.test(updated.error.message ?? "")) {
        return bad(res, "That person is already a foaling alert recipient.", "already_exists");
      }
      return missingSchema(res, updated.error) ? undefined : unavailable(res);
    }
    if (!updated.data) return notFound(res, "That recipient");
    const userId = String((updated.data as Record<string, unknown>).user_id);
    const loaded = await loadRecipientAccounts([userId]);
    res.json({ recipient: recipientOut(updated.data as Record<string, unknown>, loaded.accounts.get(userId), loaded.ready.has(userId)) });
  }),
);

staff.delete(
  "/alert-recipients/:id",
  asyncRoute(async (req, res) => {
    if (!alertManagerOnly(req, res)) return;
    if (!isUuid(req.params.id)) return notFound(res, "That recipient");
    const removed = await supabase
      .from("repro_alert_recipients")
      .delete()
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .select("id")
      .maybeSingle();
    if (removed.error) return missingSchema(res, removed.error) ? undefined : unavailable(res);
    if (!removed.data) return notFound(res, "That recipient");
    res.json({ ok: true });
  }),
);

staff.get(
  "/shares",
  asyncRoute(async (req, res) => {
    let q = supabase.from("repro_client_shares").select("*").eq("stable_id", st(req).id);
    const horseId = asUuid(textParam(req.query.memberHorseId));
    if (horseId) q = q.eq("member_horse_id", horseId);
    const { data, error } = await q.order("created_at", { ascending: false }).limit(200);
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    res.json({ shares: (data ?? []).map((row) => shareOut(row as Record<string, unknown>)) });
  }),
);

staff.post(
  "/shares",
  asyncRoute(async (req, res) => {
    const b = bodyOf(req);
    const horse = await requireHorse(req, res, b.memberHorseId);
    if (!horse) return;
    const reportType = typeof b.reportType === "string" ? b.reportType : "update";
    if (!["update", "pregnancy_report", "foaling_report", "mare_check"].includes(reportType)) return bad(res, "Choose a report type.");
    const checkIds = Array.isArray(b.includedCheckIds) ? b.includedCheckIds.filter((id) => isUuid(id)) : [];
    const mediaIds = Array.isArray(b.includedMediaIds) ? b.includedMediaIds.filter((id) => isUuid(id)) : [];
    if (checkIds.length) {
      const checks = await supabase.from("repro_mare_checks").select("id").eq("stable_id", st(req).id).eq("member_horse_id", horse.id).in("id", checkIds);
      if ((checks.data ?? []).length !== checkIds.length) return bad(res, "Choose mare checks for this horse.");
    }
    if (mediaIds.length) {
      const media = await supabase.from("repro_ultrasound_media").select("id").eq("stable_id", st(req).id).eq("member_horse_id", horse.id).in("id", mediaIds);
      if ((media.data ?? []).length !== mediaIds.length) return bad(res, "Choose ultrasound images for this horse.");
    }
    const client = await resolveBillingClient(st(req).id, horse.id as string, asUuid(b.billingClientId));
    const email = clip(b.recipientEmail, 254) || (client?.email as string) || "";
    const phone = clip(b.recipientPhone, 40) || (client?.phone as string) || "";
    const sendEmail = b.sendEmail === true;
    const sendSms = b.sendSms === true;
    const sentVia = sendEmail && sendSms ? "both" : sendEmail ? "email" : sendSms ? "sms" : "link";
    const token = newShareToken();
    const { data, error } = await supabase
      .from("repro_client_shares")
      .insert({
        stable_id: st(req).id,
        member_horse_id: horse.id,
        billing_client_id: client?.id ?? asUuid(b.billingClientId),
        share_token: token,
        report_type: reportType,
        title: clip(b.title, 160) || `${horseName(horse.inventory)} update`,
        custom_note: clip(b.customNote, 4000),
        included_check_ids: checkIds,
        included_media_ids: mediaIds,
        pregnancy_id: asUuid(b.pregnancyId),
        foaling_record_id: asUuid(b.foalingRecordId),
        recipient_name: clip(b.recipientName, 120) || (client?.name as string) || "",
        recipient_email: email,
        recipient_phone: phone,
        sent_via: sentVia,
        expires_at: asIso(b.expiresAt),
        created_by: me(req).id,
      })
      .select("*")
      .single();
    if (error || !data) return missingSchema(res, error) ? undefined : unavailable(res);
    const sharePath = `/repro/share/${token}`;
    const shareUrl = `${siteOrigin()}${sharePath}`;
    let emailSent = false;
    let smsSent = false;
    if (sendEmail && email) {
      const title = String(data.title);
      const sent = await sendTransactionalEmail({
        to: email,
        subject: title,
        text: `${title}\n\n${clip(b.customNote, 4000)}\n\nView the report: ${shareUrl}`,
        html: stayblzEmailHtml({
          preview: title,
          kicker: "Barn update",
          title,
          bodyHtml: `<p>${escapeHtml(clip(b.customNote, 4000) || "Your barn shared a reproduction update.")}</p>`,
          buttonLabel: "View report",
          buttonUrl: shareUrl,
          footer: "This link was sent by your barn. It can expire or be turned off.",
        }),
      });
      emailSent = sent.sent;
    }
    if (sendSms && phone) {
      const sent = await sendAlertSms({ to: phone, text: `${horseName(horse.inventory)} update from the barn: ${shareUrl}` });
      smsSent = sent.sent;
    }
    if (emailSent || smsSent) {
      await supabase.from("repro_client_shares").update({ sent_at: new Date().toISOString() }).eq("id", data.id);
      data.sent_at = new Date().toISOString();
    }
    res.status(201).json({ share: shareOut(data as Record<string, unknown>), sharePath, emailSent, smsSent });
  }),
);

staff.post(
  "/shares/:id/revoke",
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.id)) return notFound(res, "That share");
    const { data, error } = await supabase
      .from("repro_client_shares")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", req.params.id)
      .eq("stable_id", st(req).id)
      .select("*")
      .maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That share");
    res.json({ share: shareOut(data as Record<string, unknown>) });
  }),
);

async function loadActiveShare(token: string) {
  if (!token || token.length < 24 || token.length > 80) return { error: "missing" as const };
  const { data, error } = await supabase.from("repro_client_shares").select("*").eq("share_token", token).maybeSingle();
  if (error) return { error: schemaMissing(error) ? ("schema" as const) : ("unavailable" as const) };
  if (!data || !shareIsActive(data as { revoked_at?: string | null; expires_at?: string | null })) return { error: "missing" as const };
  return { data };
}

publicShare.get(
  "/:token",
  asyncRoute(async (req, res) => {
    const loaded = await loadActiveShare(textParam(req.params.token));
    if ("error" in loaded) {
      if (loaded.error === "schema") return missingSchema(res, { code: "42P01" });
      if (loaded.error === "unavailable") return unavailable(res);
      return notFound(res, "That report");
    }
    const share = loaded.data as Record<string, unknown>;
    const horse = await supabase.from("member_horses").select("id,inventory").eq("id", share.member_horse_id).eq("stable_id", share.stable_id).maybeSingle();
    const stable = await supabase.from("member_stables").select("name").eq("id", share.stable_id).maybeSingle();
    const checkIds = Array.isArray(share.included_check_ids) ? (share.included_check_ids as string[]) : [];
    const mediaIds = Array.isArray(share.included_media_ids) ? (share.included_media_ids as string[]) : [];
    const checks = checkIds.length
      ? await supabase.from("repro_mare_checks").select("*").eq("stable_id", share.stable_id).eq("member_horse_id", share.member_horse_id).in("id", checkIds)
      : { data: [] };
    const media = mediaIds.length
      ? await supabase.from("repro_ultrasound_media").select("id,check_id,content_type,created_at").eq("stable_id", share.stable_id).in("id", mediaIds)
      : { data: [] };
    let pregnancy = null;
    if (share.pregnancy_id) {
      const row = await supabase.from("repro_pregnancies").select("*").eq("id", share.pregnancy_id).eq("stable_id", share.stable_id).maybeSingle();
      if (row.data) {
        pregnancy = {
          status: row.data.status,
          stallionName: row.data.stallion_name,
          conceptionDate: String(row.data.conception_date).slice(0, 10),
          expectedFoalingDate: String(row.data.expected_foaling_date).slice(0, 10),
          foalWatchStartDate: String(row.data.foal_watch_start_date).slice(0, 10),
        };
      }
    }
    let foaling = null;
    if (share.foaling_record_id) {
      const row = await supabase.from("repro_foaling_records").select("*").eq("id", share.foaling_record_id).eq("stable_id", share.stable_id).maybeSingle();
      if (row.data) {
        foaling = {
          foaledAt: row.data.foaled_at,
          foalSex: row.data.foal_sex,
          foalColor: row.data.foal_color,
          foalMarkings: row.data.foal_markings,
          birthWeightLbs: row.data.birth_weight_lbs == null ? null : Number(row.data.birth_weight_lbs),
          stoodAt: row.data.stood_at,
          nursedAt: row.data.nursed_at,
        };
      }
    }
    const cycle = await supabase
      .from("repro_cycles")
      .select("stallion_name,breeding_method,breeding_dates,ovulation_at")
      .eq("stable_id", share.stable_id)
      .eq("member_horse_id", share.member_horse_id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    await supabase
      .from("repro_client_shares")
      .update({ view_count: Number(share.view_count ?? 0) + 1 })
      .eq("id", share.id);
    const inventory = horse.data?.inventory as Record<string, unknown> | undefined;
    res.json({
      report: {
        title: share.title,
        reportType: share.report_type,
        customNote: share.custom_note,
        stableName: stable.data?.name ?? "Barn",
        mare: {
          name: horseName(inventory),
          breed: typeof inventory?.breed === "string" ? inventory.breed : "",
          color: typeof inventory?.color === "string" ? inventory.color : "",
        },
        breeding: cycle.data
          ? {
              stallionName: cycle.data.stallion_name,
              breedingMethod: cycle.data.breeding_method,
              breedingDates: cycle.data.breeding_dates ?? [],
              ovulationAt: cycle.data.ovulation_at,
            }
          : null,
        checks: (checks.data ?? []).map((row) => clientCheckOut(row as Record<string, unknown>)),
        pregnancy,
        foaling,
        media: (media.data ?? []).map((row) => ({
          id: row.id,
          checkId: row.check_id,
          contentType: row.content_type,
          createdAt: row.created_at,
          url: `/api/reproduction/share/${share.share_token}/media/${row.id}`,
        })),
        expiresAt: share.expires_at,
      },
    });
  }),
);

publicShare.get(
  "/:token/media/:mediaId",
  asyncRoute(async (req, res) => {
    const loaded = await loadActiveShare(textParam(req.params.token));
    if ("error" in loaded) {
      if (loaded.error === "schema") return missingSchema(res, { code: "42P01" });
      if (loaded.error === "unavailable") return unavailable(res);
      return notFound(res, "That image");
    }
    const share = loaded.data as Record<string, unknown>;
    const mediaId = textParam(req.params.mediaId);
    const included = Array.isArray(share.included_media_ids) ? (share.included_media_ids as string[]) : [];
    if (!isUuid(mediaId) || !included.includes(mediaId)) return notFound(res, "That image");
    const { data, error } = await supabase
      .from("repro_ultrasound_media")
      .select("path,content_type,file_name,member_horse_id")
      .eq("id", mediaId)
      .eq("stable_id", share.stable_id)
      .eq("member_horse_id", share.member_horse_id)
      .maybeSingle();
    if (error) return missingSchema(res, error) ? undefined : unavailable(res);
    if (!data) return notFound(res, "That image");
    await streamMedia(res, data as { path: string; content_type: string; file_name: string });
  }),
);

export const reproductionStaff = staff;
export const reproductionPublic = publicShare;
