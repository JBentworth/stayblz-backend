/**
 * Payments an owner recorded outside Stayblz, and the installment timeline those records update.
 * Off unless FEATURE_NOMINATION_MANUAL_PAYMENTS is exactly "on".
 */
import { isUuid } from "../middleware/stable";
import { utahToday } from "./appTime";
import { nominationManualPaymentsOn } from "./features";
import {
  DEFAULT_REMINDER_DAYS,
  REMINDER_DAY_CHOICES,
  buildTimeline,
  daysBetween,
  installmentKey,
  installmentTitle,
  nextInstallment,
  reminderHits,
  reminderKey,
  shiftDay,
  stayblzDeadlineIds,
  type InstallmentRow,
  type PaidFact,
  type TimelineItem,
} from "./nominationInstallments";
import { NominationError, dbProblem } from "./nominations";
import { notify } from "./notify";
import { supabase } from "./supabase";

const METHODS = ["check", "track_website", "cash", "wire", "other"] as const;
const POINTED = new Set(["nominated", "late_nominated", "supplemented"]);
type ManualMethod = (typeof METHODS)[number];

export type ManualPayment = {
  id: string;
  userId: string;
  horseId: string;
  deadlineId: string;
  installmentKey: string;
  raceId: string | null;
  amountCents: number;
  paidOn: string;
  method: ManualMethod;
  reference: string;
  note: string;
  receiptUrl: string;
  createdAt: string;
  updatedAt: string;
  mine: boolean;
};

const day = (value: unknown) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
const text = (value: unknown, max: number) => {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw.length > max) throw new NominationError(400, "That note is too long.", "invalid");
  return raw;
};

function present(row: Record<string, unknown>, viewer: string): ManualPayment {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    horseId: String(row.horse_id),
    deadlineId: String(row.deadline_id),
    installmentKey: String(row.installment_key ?? ""),
    raceId: row.race_id == null ? null : String(row.race_id),
    amountCents: Number(row.amount_cents),
    paidOn: String(row.paid_on).slice(0, 10),
    method: String(row.method) as ManualMethod,
    reference: String(row.reference ?? ""),
    note: String(row.note ?? ""),
    receiptUrl: String(row.receipt_url ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
    mine: String(row.user_id) === viewer,
  };
}

function quietMissing(error: { code?: string; message?: string } | null) {
  return dbProblem(error) === "missing";
}

async function openOwned(horseId: string, viewer: string) {
  const { openHorse } = await import("./nominations.js");
  return openHorse(horseId, viewer);
}

function requireFlag() {
  if (!nominationManualPaymentsOn()) throw new NominationError(404, "Route not found.", "route_not_found");
}

async function rowsForHorse(horseId: string) {
  const found = await supabase.from("nomination_manual_payments").select("*").eq("horse_id", horseId).order("paid_on", { ascending: false }).limit(200);
  if (found.error) {
    if (quietMissing(found.error)) return [];
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  return found.data ?? [];
}

async function deadlineOf(deadlineId: string) {
  const found = await supabase
    .from("nomination_deadlines")
    .select("id,race_id,kind,seq,label,due_on,amount_cents")
    .eq("id", deadlineId)
    .maybeSingle();
  if (found.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!found.data) throw new NominationError(404, "That stakes payment was not found.", "not_found");
  return found.data as { id: string; race_id: string | null; kind: string; seq: number; label: string; due_on: string | null; amount_cents: number | null };
}

function inputOf(body: Record<string, unknown>, deadline: { id: string; kind: string; seq: number; amount_cents: number | null }, today: string) {
  const key = installmentKey(String(deadline.kind), Number(deadline.seq) || 1);
  const sentKey = body.installmentKey == null || body.installmentKey === "" ? key : text(body.installmentKey, 80);
  if (sentKey !== key) throw new NominationError(400, "That installment does not match the schedule.", "invalid");
  const amount = body.amountCents == null || body.amountCents === "" ? deadline.amount_cents : Number(body.amountCents);
  if (amount == null) throw new NominationError(400, "That amount is not on the schedule.", "invalid");
  if (!Number.isInteger(amount) || amount < 0 || amount > 100_000_000) throw new NominationError(400, "Amount is cents.", "invalid");
  const paidOn = body.paidOn == null || body.paidOn === "" ? today : day(body.paidOn);
  if (!paidOn) throw new NominationError(400, "Paid on is YYYY-MM-DD.", "invalid");
  const method = text(body.method, 40);
  if (!METHODS.includes(method as ManualMethod)) throw new NominationError(400, "Method is check, track website, cash, wire, or other.", "invalid");
  const reference = body.reference == null ? "" : text(body.reference, 80);
  const note = body.note == null ? "" : text(body.note, 500);
  const receiptUrl = body.receiptUrl == null ? "" : text(body.receiptUrl, 500);
  if (receiptUrl && !/^https:\/\//i.test(receiptUrl) && !receiptUrl.startsWith("doc:")) {
    throw new NominationError(400, "A receipt link starts with https://.", "invalid");
  }
  const deadlineId = text(body.deadlineId ?? deadline.id, 80);
  if (!isUuid(deadlineId) || deadlineId !== deadline.id) throw new NominationError(400, "Choose the stakes payment.", "invalid");
  return { deadlineId, installmentKey: key, amountCents: amount, paidOn, method: method as ManualMethod, reference, note, receiptUrl };
}

export async function listManualPayments(viewer: string, horseId: string) {
  requireFlag();
  await openOwned(horseId, viewer);
  const rows = await rowsForHorse(horseId);
  const payments = rows.map((row) => present(row, viewer));
  return { payments, totalCents: payments.reduce((sum, row) => sum + row.amountCents, 0) };
}

export async function createManualPayment(viewer: string, horseId: string, body: Record<string, unknown>) {
  requireFlag();
  const opened = await openOwned(horseId, viewer);
  if (opened.level !== "edit") throw new NominationError(403, "You can look, not change nominations.", "nomination_access");
  const deadlineId = typeof body.deadlineId === "string" ? body.deadlineId : "";
  if (!isUuid(deadlineId)) throw new NominationError(400, "Choose the stakes payment.", "invalid");
  const deadline = await deadlineOf(deadlineId);
  const input = inputOf(body, deadline, utahToday());
  const now = new Date().toISOString();
  const saved = await supabase
    .from("nomination_manual_payments")
    .insert({
      id: crypto.randomUUID(),
      user_id: viewer,
      horse_id: horseId,
      deadline_id: input.deadlineId,
      installment_key: input.installmentKey,
      race_id: deadline.race_id,
      amount_cents: input.amountCents,
      paid_on: input.paidOn,
      method: input.method,
      reference: input.reference,
      note: input.note,
      receipt_url: input.receiptUrl,
      created_at: now,
      updated_at: now,
    })
    .select("*")
    .single();
  if (saved.error || !saved.data) {
    if (dbProblem(saved.error) === "duplicate") throw new NominationError(409, "That installment is already recorded.", "already_paid");
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  return { payment: present(saved.data, viewer) };
}

async function ownRow(viewer: string, paymentId: string) {
  if (!isUuid(paymentId)) throw new NominationError(404, "That payment was not found.", "not_found");
  const found = await supabase.from("nomination_manual_payments").select("*").eq("id", paymentId).maybeSingle();
  if (found.error) {
    if (quietMissing(found.error)) throw new NominationError(404, "That payment was not found.", "not_found");
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  if (!found.data || found.data.user_id !== viewer) throw new NominationError(404, "That payment was not found.", "not_found");
  return found.data as Record<string, unknown>;
}

export async function updateManualPayment(viewer: string, paymentId: string, body: Record<string, unknown>) {
  requireFlag();
  const current = await ownRow(viewer, paymentId);
  const deadline = await deadlineOf(String(current.deadline_id));
  const nextId = typeof body.deadlineId === "string" && body.deadlineId ? body.deadlineId : deadline.id;
  const target = nextId === deadline.id ? deadline : await deadlineOf(nextId);
  const input = inputOf({ ...body, deadlineId: target.id }, target, utahToday());
  const saved = await supabase
    .from("nomination_manual_payments")
    .update({
      deadline_id: input.deadlineId,
      installment_key: input.installmentKey,
      race_id: target.race_id,
      amount_cents: input.amountCents,
      paid_on: input.paidOn,
      method: input.method,
      reference: input.reference,
      note: input.note,
      receipt_url: input.receiptUrl,
      updated_at: new Date().toISOString(),
    })
    .eq("id", paymentId)
    .eq("user_id", viewer)
    .select("*")
    .single();
  if (saved.error || !saved.data) {
    if (dbProblem(saved.error) === "duplicate") throw new NominationError(409, "That installment is already recorded.", "already_paid");
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  return { payment: present(saved.data, viewer) };
}

export async function deleteManualPayment(viewer: string, paymentId: string) {
  requireFlag();
  await ownRow(viewer, paymentId);
  const removed = await supabase.from("nomination_manual_payments").delete().eq("id", paymentId).eq("user_id", viewer);
  if (removed.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { ok: true };
}

type HorseRow = { id: string; name: string; owner_id: string };
type RaceRow = { id: string; name: string; track_id: string | null };
type DeadlineRow = InstallmentRow & { status: string; verification: string };

async function loadBundle(horseIds: string[]) {
  if (!horseIds.length) {
    return { nominations: [], deadlines: [] as DeadlineRow[], payments: [] as { nomination_id: string; deadline_id: string; status: string }[], manual: [] as Record<string, unknown>[], mailings: [] as { horse_id: string; race_id: string; nomination_cents: number; status: string }[], races: [] as RaceRow[], tracks: new Map<string, string>() };
  }
  const nominations = await supabase.from("horse_nominations").select("id,horse_id,race_id,status").in("horse_id", horseIds).limit(500);
  if (nominations.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const pointed = (nominations.data ?? []).filter((row) => POINTED.has(String(row.status)));
  const raceIds = [...new Set(pointed.map((row) => String(row.race_id)))];
  const nomIds = pointed.map((row) => String(row.id));
  const [deadlines, payments, manual, mailings, races] = await Promise.all([
    raceIds.length
      ? supabase.from("nomination_deadlines").select("id,race_id,kind,seq,label,due_on,amount_cents,condition,status,verification").in("race_id", raceIds).limit(2000)
      : Promise.resolve({ data: [], error: null }),
    nomIds.length
      ? supabase.from("horse_nomination_payments").select("nomination_id,deadline_id,status").in("nomination_id", nomIds).limit(2000)
      : Promise.resolve({ data: [], error: null }),
    supabase.from("nomination_manual_payments").select("*").in("horse_id", horseIds).limit(1000),
    supabase.from("nomination_mailings").select("horse_id,race_id,nomination_cents,status").in("horse_id", horseIds).limit(500),
    raceIds.length
      ? supabase.from("nomination_races").select("id,name,track_id").in("id", raceIds).limit(500)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (deadlines.error || payments.error || races.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const manualRows = manual.error && quietMissing(manual.error) ? [] : manual.data ?? [];
  if (manual.error && !quietMissing(manual.error)) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const mailingRows = mailings.error && quietMissing(mailings.error) ? [] : mailings.data ?? [];
  if (mailings.error && !quietMissing(mailings.error)) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const trackIds = [...new Set((races.data ?? []).map((row) => row.track_id).filter((id): id is string => typeof id === "string"))];
  const tracks = trackIds.length
    ? await supabase.from("nomination_tracks").select("id,name").in("id", trackIds).limit(200)
    : { data: [], error: null };
  if (tracks.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return {
    nominations: pointed,
    deadlines: (deadlines.data ?? []) as DeadlineRow[],
    payments: (payments.data ?? []) as { nomination_id: string; deadline_id: string; status: string }[],
    manual: manualRows as Record<string, unknown>[],
    mailings: (mailingRows ?? []) as { horse_id: string; race_id: string; nomination_cents: number; status: string }[],
    races: (races.data ?? []) as RaceRow[],
    tracks: new Map((tracks.data ?? []).map((row) => [String(row.id), String(row.name ?? "")])),
  };
}

function rowsForRace(deadlines: DeadlineRow[], raceId: string): InstallmentRow[] {
  return deadlines
    .filter((row) => String((row as { race_id?: string }).race_id ?? row.raceId) === raceId)
    .filter((row) => row.status === "published" && row.verification === "verified")
    .map((row) => {
      const raw = row as DeadlineRow & { race_id?: string; due_on?: string | null; amount_cents?: number | null };
      return {
        id: String(raw.id),
        raceId,
        kind: String(raw.kind),
        seq: Number(raw.seq) || 1,
        label: String(raw.label ?? ""),
        dueOn: raw.dueOn ?? (raw.due_on ? String(raw.due_on).slice(0, 10) : null),
        amountCents: typeof raw.amountCents === "number" ? raw.amountCents : typeof raw.amount_cents === "number" ? raw.amount_cents : null,
        condition: String(raw.condition ?? "always"),
      };
    });
}

function timelineForHorse(
  horseId: string,
  bundle: Awaited<ReturnType<typeof loadBundle>>,
  today: string,
) {
  const raceIds = [...new Set(bundle.nominations.filter((row) => row.horse_id === horseId).map((row) => String(row.race_id)))];
  const nomIds = new Set(bundle.nominations.filter((row) => row.horse_id === horseId).map((row) => String(row.id)));
  const stakes = raceIds.map((raceId) => {
    const installments = rowsForRace(bundle.deadlines, raceId);
    const stayblz = stayblzDeadlineIds({
      payments: bundle.payments
        .filter((row) => nomIds.has(String(row.nomination_id)))
        .map((row) => ({ deadlineId: String(row.deadline_id), status: String(row.status) })),
      mailings: bundle.mailings
        .filter((row) => row.horse_id === horseId && row.race_id === raceId)
        .map((row) => ({ raceId, nominationCents: Number(row.nomination_cents), status: String(row.status) })),
      installments: installments.map((row) => ({ id: row.id, raceId, amountCents: row.amountCents })),
    });
    const paid: PaidFact[] = [
      ...[...stayblz].map((deadlineId) => ({ deadlineId, source: "stayblz" as const })),
      ...bundle.manual
        .filter((row) => String(row.horse_id) === horseId)
        .map((row) => ({ deadlineId: String(row.deadline_id), source: "manual" as const, paymentId: String(row.id) })),
    ];
    const items = buildTimeline(installments, paid, today).map((item) => {
      const row = bundle.manual.find((payment) => String(payment.horse_id) === horseId && String(payment.deadline_id) === item.id);
      return {
        ...item,
        record: row
          ? {
              id: String(row.id),
              amountCents: Number(row.amount_cents),
              paidOn: String(row.paid_on).slice(0, 10),
              method: String(row.method),
              reference: String(row.reference ?? ""),
              note: String(row.note ?? ""),
              receiptUrl: String(row.receipt_url ?? ""),
            }
          : null,
      };
    });
    const race = bundle.races.find((row) => row.id === raceId);
    return {
      raceId,
      raceName: race?.name ?? "",
      trackName: race?.track_id ? bundle.tracks.get(race.track_id) ?? "" : "",
      installments: items,
    };
  });
  return stakes.filter((stake) => stake.installments.length > 0);
}

function viewItem(horse: HorseRow, stake: { raceId: string; raceName: string; trackName: string }, item: TimelineItem, today: string) {
  return {
    horseId: horse.id,
    horseName: horse.name,
    raceId: stake.raceId,
    raceName: stake.raceName,
    trackName: stake.trackName,
    deadlineId: item.id,
    installmentKey: item.key,
    label: item.label,
    kind: item.kind,
    dueOn: item.dueOn,
    amountCents: item.amountCents,
    status: item.status,
    paymentId: item.paymentId,
    daysLeft: item.dueOn ? daysBetween(today, item.dueOn) : null,
  };
}

export async function horseTimeline(viewer: string, horseId: string, today = utahToday()) {
  requireFlag();
  const opened = await openOwned(horseId, viewer);
  const horse = { id: String(opened.horse.id), name: String(opened.horse.name ?? "Horse"), owner_id: String(opened.horse.owner_id) };
  const bundle = await loadBundle([horse.id]);
  const stakes = timelineForHorse(horse.id, bundle, today);
  const flat = stakes.flatMap((stake) => stake.installments.map((item) => viewItem(horse, stake, item, today)));
  const next = nextInstallment(stakes.flatMap((stake) => stake.installments));
  const nextView = next
    ? flat.find((item) => item.deadlineId === next.id) ?? null
    : null;
  return { stakes, next: nextView, totalCents: flat.filter((item) => item.status === "paid_manual").reduce((sum, item) => sum + (item.amountCents ?? 0), 0) };
}

export async function upcomingPayments(viewer: string, today = utahToday()) {
  requireFlag();
  const owned = await supabase.from("owner_horses").select("id,name,owner_id").eq("owner_id", viewer).limit(80);
  if (owned.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const horses = (owned.data ?? []) as HorseRow[];
  const bundle = await loadBundle(horses.map((horse) => horse.id));
  const flat = horses.flatMap((horse) => {
    const stakes = timelineForHorse(horse.id, bundle, today);
    return stakes.flatMap((stake) => stake.installments.map((item) => viewItem(horse, stake, item, today)));
  });
  const end = shiftDay(today, 30);
  const payments = flat
    .filter((item) => item.status === "due" && item.dueOn && item.dueOn >= today && item.dueOn <= end)
    .sort((a, b) => String(a.dueOn).localeCompare(String(b.dueOn)) || a.horseName.localeCompare(b.horseName));
  const known = payments.filter((item) => item.amountCents != null);
  return {
    payments,
    totalCents: known.reduce((sum, item) => sum + (item.amountCents ?? 0), 0),
    hiddenAmounts: payments.length - known.length,
    windowDays: 30,
  };
}

/** Mail and pay stop when the installment they would charge is already paid or no longer eligible. */
export async function mailBlocked(horseId: string, raceId: string) {
  if (!nominationManualPaymentsOn() || !isUuid(horseId) || !isUuid(raceId)) return false;
  const bundle = await loadBundle([horseId]).catch(() => null);
  if (!bundle) return false;
  const stakes = timelineForHorse(horseId, bundle, utahToday());
  const items = stakes.find((stake) => stake.raceId === raceId)?.installments ?? [];
  const target = items.find((item) => item.amountCents != null && item.amountCents > 0) ?? items[0];
  return !!target && target.status !== "due" && target.status !== "missed";
}

const DAY_SET = new Set<number>(REMINDER_DAY_CHOICES);

function cleanDays(value: unknown) {
  const raw = Array.isArray(value) ? value.map(Number) : [...DEFAULT_REMINDER_DAYS];
  const days = [...new Set(raw.filter((day) => DAY_SET.has(day)))].sort((a, b) => b - a);
  return days.length ? days : [...DEFAULT_REMINDER_DAYS];
}

async function reminderPrefs(userId: string, horseId: string) {
  const found = await supabase
    .from("nomination_installment_reminder_prefs")
    .select("deadline_id,enabled,days")
    .eq("user_id", userId)
    .eq("horse_id", horseId)
    .limit(500);
  const map = new Map<string, { enabled: boolean; days: number[] }>();
  if (found.error) {
    if (quietMissing(found.error)) return map;
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  for (const row of found.data ?? []) {
    map.set(String(row.deadline_id), { enabled: row.enabled !== false, days: cleanDays(row.days) });
  }
  return map;
}

export async function reminderBoard(viewer: string, horseId: string, today = utahToday()) {
  const owned = await supabase.from("owner_horses").select("id,name,owner_id").eq("owner_id", viewer).limit(80);
  if (owned.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  let horses = (owned.data ?? []) as HorseRow[];
  if (horseId) {
    if (!isUuid(horseId)) throw new NominationError(400, "Horse was not found.", "invalid");
    await openOwned(horseId, viewer);
    horses = horses.filter((horse) => horse.id === horseId);
  }
  const bundle = horses.length ? await loadBundle(horses.map((horse) => horse.id)) : null;
  const rows = [];
  for (const horse of horses) {
    const prefs = await reminderPrefs(viewer, horse.id);
    const stakes = bundle ? timelineForHorse(horse.id, bundle, today) : [];
    for (const stake of stakes) {
      let sustaining = 0;
      for (const item of stake.installments) {
        if (item.kind === "sustaining") sustaining += 1;
        const pref = prefs.get(item.id);
        rows.push({
          horseId: horse.id,
          horseName: horse.name,
          raceId: stake.raceId,
          raceName: stake.raceName,
          trackName: stake.trackName,
          deadlineId: item.id,
          kind: item.kind,
          title: installmentTitle(item.kind, sustaining),
          amountCents: item.amountCents,
          dueOn: item.dueOn,
          daysLeft: item.dueOn ? daysBetween(today, item.dueOn) : null,
          status: item.status,
          reminder: item.status === "due" ? { enabled: pref?.enabled ?? true, days: pref?.days ?? [...DEFAULT_REMINDER_DAYS] } : null,
        });
      }
    }
  }
  rows.sort((a, b) => String(a.dueOn ?? "9999").localeCompare(String(b.dueOn ?? "9999")) || a.horseName.localeCompare(b.horseName));
  return { rows };
}

export async function saveReminderPref(viewer: string, body: Record<string, unknown>) {
  const horseId = typeof body.horseId === "string" ? body.horseId : "";
  const deadlineId = typeof body.deadlineId === "string" ? body.deadlineId : "";
  if (!isUuid(horseId) || !isUuid(deadlineId)) throw new NominationError(400, "That installment was not found.", "invalid");
  await openOwned(horseId, viewer);
  const enabled = body.enabled !== false;
  const days = cleanDays(body.days);
  const saved = await supabase
    .from("nomination_installment_reminder_prefs")
    .upsert({ user_id: viewer, horse_id: horseId, deadline_id: deadlineId, enabled, days }, { onConflict: "user_id,horse_id,deadline_id" })
    .select("enabled,days")
    .maybeSingle();
  if (saved.error) {
    if (quietMissing(saved.error)) throw new NominationError(503, "Reminders aren't ready yet.", "unavailable");
    throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  }
  return { enabled, days };
}

export async function runInstallmentReminders(today = utahToday()) {
  if (!nominationManualPaymentsOn()) return 0;
  const nominations = await supabase.from("horse_nominations").select("horse_id").in("status", [...POINTED]).limit(500);
  if (nominations.error || !nominations.data?.length) return 0;
  const horseIds = [...new Set(nominations.data.map((row) => String(row.horse_id)))];
  const horses = await supabase.from("owner_horses").select("id,name,owner_id").in("id", horseIds).limit(500);
  if (horses.error) return 0;
  const bundle = await loadBundle(horseIds).catch(() => null);
  if (!bundle) return 0;
  let sent = 0;
  for (const horse of (horses.data ?? []) as HorseRow[]) {
    const stakes = timelineForHorse(horse.id, bundle, today);
    const prefs = await reminderPrefs(horse.owner_id, horse.id);
    const hits = reminderHits(stakes.flatMap((stake) => stake.installments), today, (deadlineId) => {
      const pref = prefs.get(deadlineId);
      if (!pref) return undefined;
      return pref.enabled ? pref.days : [];
    });
    for (const hit of hits) {
      const claimed = await supabase
        .from("nomination_installment_reminders")
        .insert({ account_id: horse.owner_id, horse_id: horse.id, deadline_id: hit.deadlineId, step: hit.step })
        .select("account_id")
        .maybeSingle();
      if (claimed.error || !claimed.data) continue;
      const item = stakes.flatMap((stake) => stake.installments.map((row) => ({ stake, row }))).find((entry) => entry.row.id === hit.deadlineId);
      notify({
        kind: "nomination",
        to: [horse.owner_id],
        actor: null,
        title: "A nomination payment is coming up",
        body: `${horse.name}: ${item?.stake.raceName || "A stakes"} at ${item?.stake.trackName || "the track"}. ${item?.row.label || "Payment"} is due in ${hit.offset} days.`,
        link: `/community/horses/${horse.id}#nominations`,
        ref: `manualdue:${reminderKey(horse.owner_id, horse.id, hit.deadlineId, hit.step)}`,
      });
      sent += 1;
    }
  }
  return sent;
}
