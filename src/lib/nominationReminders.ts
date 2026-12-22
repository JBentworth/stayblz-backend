/**
 * Nomination reminders. Bell and Web Push only, through notify().
 * Automatic reminders go out at 9 AM in the person's timezone (America/Denver when they have not chosen one),
 * 14, 7, and 1 days before an unpaid deadline. Each person, deadline, and offset is sent once.
 * Extra reminders are rows the person sets, claimed by sent_at before they are sent.
 */
import { nominationsOn } from "./features";
import { NO_REMINDER_PAY, NominationError, POINTED, loadCatalog, openHorse, reminderDays } from "./nominations";
import { notify } from "./notify";
import { supabase } from "./supabase";
import { isUuid } from "../middleware/stable";
import { seedRace } from "./nominationStakesSeed";

const DAY = 86_400_000;
const LEAD_DAYS = [14, 7, 2, 1, 0];
const DEFAULT_DAYS = [14, 7, 1];
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10);

export function zoneParts(now: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return { today: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
}

export function zoneOk(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** 9:00 on a calendar day in a timezone, as an ISO instant. */
export function nineAm(day: string, timeZone: string) {
  const guess = Date.parse(`${day}T09:00:00Z`);
  const parts = zoneParts(guess, timeZone);
  const got = Date.parse(`${parts.today}T${String(parts.hour).padStart(2, "0")}:00:00Z`);
  const want = Date.parse(`${day}T09:00:00Z`);
  return new Date(guess + (want - got)).toISOString();
}

type Row = Record<string, unknown>;
type Page = PromiseLike<{ data: unknown; error: unknown }>;
const PAGE = 1000;
const IDS = 100;

/** Every row, 1,000 at a time. Throws when a page fails, so a reminder is never decided on half the marks. */
async function readAll(page: (from: number, to: number) => Page): Promise<Row[]> {
  const rows: Row[] = [];
  for (;;) {
    const { data, error } = await page(rows.length, rows.length + PAGE - 1);
    if (error) throw error;
    const got = (data ?? []) as Row[];
    rows.push(...got);
    if (got.length < PAGE) return rows;
  }
}

/** readAll for a list of ids, 100 ids a request so the address stays short. */
async function readFor(ids: string[], page: (ids: string[], from: number, to: number) => Page): Promise<Row[]> {
  const rows: Row[] = [];
  for (let at = 0; at < ids.length; at += IDS) {
    const some = ids.slice(at, at + IDS);
    rows.push(...(await readAll((from, to) => page(some, from, to))));
  }
  return rows;
}

const idsOf = (rows: Row[], column: string) => [...new Set(rows.map((row) => row[column] as string))];

/** Nothing is sent after a failed read. The timer tries again in 15 minutes, and a sent step is never repeated. */
function skipped(part: string) {
  return (error: unknown) => {
    console.error(`[nomination-reminders] ${part} skipped`, (error as { message?: string } | null)?.message ?? "read failed");
    return 0;
  };
}

function stepFor(due: string, today: string, days: number[]) {
  for (const offset of LEAD_DAYS) {
    if (!days.includes(offset)) continue;
    if (shift(due, -offset) === today) return { step: `d${offset}`, offset };
  }
  return null;
}

function eventStep(due: string, today: string) {
  for (const offset of [7, 1] as const) if (shift(due, -offset) === today) return { step: `d${offset}`, offset };
  return null;
}

/** One pass. Returns how many reminders were claimed. */
export async function runNominationReminders(now = Date.now()): Promise<number> {
  if (!nominationsOn()) return 0;
  let sent = await automatic(now).catch(skipped("automatic reminders"));
  sent += await extras(now).catch(skipped("extra reminders"));
  return sent + (await seedExtras(now).catch(skipped("seed and season reminders")));
}

async function automatic(now: number) {
  const nominations = await readAll((from, to) =>
    supabase.from("horse_nominations").select("id,horse_id,race_id,subject,foal_year,status").in("status", [...POINTED]).order("id").range(from, to),
  );
  if (!nominations.length) return 0;
  const raceIds = idsOf(nominations, "race_id");
  const horseIds = idsOf(nominations, "horse_id");
  const nomIds = idsOf(nominations, "id");
  const [races, deadlines, horses, payments, members, prefs, trainers] = await Promise.all([
    readFor(raceIds, (ids, from, to) => supabase.from("nomination_races").select("id,name,status").in("id", ids).eq("status", "published").order("id").range(from, to)),
    readFor(raceIds, (ids, from, to) => supabase.from("nomination_deadlines").select("id,race_id,label,due_on,status,verification").in("race_id", ids).eq("status", "published").eq("verification", "verified").order("id").range(from, to)),
    readFor(horseIds, (ids, from, to) => supabase.from("owner_horses").select("id,owner_id,name").in("id", ids).order("id").range(from, to)),
    readFor(nomIds, (ids, from, to) => supabase.from("horse_nomination_payments").select("nomination_id,deadline_id,status").in("nomination_id", ids).order("id").range(from, to)),
    readFor(horseIds, (ids, from, to) => supabase.from("owner_horse_members").select("horse_id,account_id").in("horse_id", ids).eq("status", "accepted").order("horse_id").order("account_id").range(from, to)),
    readAll((from, to) => supabase.from("nomination_reminder_prefs").select("account_id,enabled,timezone,days_before").order("account_id").range(from, to)),
    readFor(horseIds, (ids, from, to) => supabase.from("care_providers").select("horse_id,account_id,provider_type,access,status").in("horse_id", ids).eq("status", "active").eq("provider_type", "trainer").order("id").range(from, to)),
  ]);
  const raceById = new Map(races.map((row) => [row.id as string, row]));
  const horseById = new Map(horses.map((row) => [row.id as string, row]));
  const prefById = new Map(prefs.map((row) => [row.account_id as string, row]));
  const statusOf = new Map(payments.map((row) => [`${row.nomination_id}:${row.deadline_id}`, String(row.status)]));
  const prefFor = (accountId: string) => {
    const row = prefById.get(accountId);
    return {
      enabled: !row || row.enabled !== false,
      timezone: (row?.timezone as string) || "America/Denver",
      days: row ? reminderDays(row.days_before) : [...DEFAULT_DAYS],
    };
  };
  let sent = 0;
  for (const nomination of nominations) {
    const race = raceById.get(nomination.race_id as string);
    const horse = horseById.get(nomination.horse_id as string);
    if (!race || !horse) continue;
    const coowners = members.filter((row) => row.horse_id === horse.id).map((row) => row.account_id as string);
    const editors = trainers
      .filter((row) => row.horse_id === horse.id && (row.access === "edit_records" || row.access === "edit_records_and_bill"))
      .map((row) => row.account_id as string);
    const recipients = [horse.owner_id as string, ...coowners, ...editors].filter((id) => prefFor(id).enabled);
    const label = nomination.subject === "expected_foal" ? `${horse.name} ${nomination.foal_year} foal` : String(horse.name);
    for (const deadline of deadlines.filter((row) => row.race_id === race.id)) {
      if (NO_REMINDER_PAY.has(statusOf.get(`${nomination.id}:${deadline.id}`) ?? "")) continue;
      const due = deadline.due_on ? String(deadline.due_on).slice(0, 10) : null;
      if (!due) continue;
      for (const accountId of new Set(recipients)) {
        const pref = prefFor(accountId);
        const zone = zoneOk(pref.timezone) ? pref.timezone : "America/Denver";
        const local = zoneParts(now, zone);
        if (local.hour < 9) continue;
        const step = stepFor(due, local.today, pref.days);
        if (!step) continue;
        const claimed = await supabase
          .from("nomination_reminders_sent")
          .insert({ account_id: accountId, horse_id: horse.id, deadline_id: deadline.id, step: step.step })
          .select("account_id")
          .maybeSingle();
        if (claimed.error || !claimed.data) continue;
        notify({
          kind: "nomination",
          to: [accountId],
          actor: null,
          title: step.offset === 0 ? "A nomination payment is due today" : step.offset === 1 ? "A nomination payment is due tomorrow" : "A nomination payment is coming up",
          body: step.offset === 0
            ? `${label}: ${deadline.label || "payment"} is due today.`
            : `${label}: ${deadline.label || "payment"} is due in ${step.offset} day${step.offset === 1 ? "" : "s"}.`,
          link: `/nominations/races/${race.id}`,
          ref: `nomdue:${accountId}:${deadline.id}:${step.step}`,
        });
        sent += 1;
      }
    }
  }
  const publishedRaceIds = [...raceById.keys()];
  if (!publishedRaceIds.length) return sent;
  let events: Row[] = [];
  try {
    events = await readFor(publishedRaceIds, (ids, from, to) => supabase.from("nomination_race_events").select("id,race_id,kind,event_date").in("race_id", ids).eq("status", "published").order("id").range(from, to));
  } catch (error) {
    skipped("trial and final reminders")(error);
  }
  for (const event of events.filter((row) => row.kind === "trial" || row.kind === "final")) {
    const race = raceById.get(event.race_id as string);
    const due = event.event_date ? String(event.event_date).slice(0, 10) : "";
    if (!race || !/^\d{4}-\d{2}-\d{2}/.test(due)) continue;
    const names = new Map<string, string[]>();
    for (const nomination of nominations.filter((row) => row.race_id === race.id)) {
      const horse = horseById.get(nomination.horse_id as string);
      if (!horse) continue;
      const label = nomination.subject === "expected_foal" ? `${horse.name} ${nomination.foal_year} foal` : String(horse.name);
      const coowners = members.filter((row) => row.horse_id === horse.id).map((row) => row.account_id as string);
      const editors = trainers
        .filter((row) => row.horse_id === horse.id && (row.access === "edit_records" || row.access === "edit_records_and_bill"))
        .map((row) => row.account_id as string);
      for (const accountId of new Set([horse.owner_id as string, ...coowners, ...editors].filter((id) => prefFor(id).enabled))) {
        const list = names.get(accountId) ?? [];
        if (!list.includes(label)) list.push(label);
        names.set(accountId, list);
      }
    }
    for (const [accountId, labels] of names) {
      const pref = prefFor(accountId);
      const zone = zoneOk(pref.timezone) ? pref.timezone : "America/Denver";
      const local = zoneParts(now, zone);
      if (local.hour < 9) continue;
      const step = eventStep(due, local.today);
      if (!step) continue;
      const claimed = await supabase
        .from("nomination_event_reminders_sent")
        .insert({ account_id: accountId, event_id: event.id, step: step.step })
        .select("account_id")
        .maybeSingle();
      if (claimed.error || !claimed.data) continue;
      const title = event.kind === "final"
        ? (step.offset === 1 ? "The final is tomorrow" : "The final is in 7 days")
        : (step.offset === 1 ? "Trials are tomorrow" : "Trials are in 7 days");
      notify({
        kind: "nomination",
        to: [accountId],
        actor: null,
        title,
        body: `${labels.slice(0, 3).join(", ")}: ${race.name}.`,
        link: `/nominations/races/${race.id}`,
        ref: `nomevent:${accountId}:${event.id}:${step.step}`,
      });
      sent += 1;
    }
  }
  return sent;
}

/**
 * Where a reminder points, and what it adds. A member can open a race only while it is in the member catalog; a seed
 * race counts when staff have published it as a real race. Otherwise the reminder names the race and says so.
 */
function destination(catalog: Awaited<ReturnType<typeof loadCatalog>>, raceId: string, raceName: string) {
  const lead = seedRace(raceId, catalog);
  const openId = catalog.races.some((race) => race.id === raceId) ? raceId : lead?.publishedId;
  if (openId) return { link: `/nominations/races/${openId}`, unlisted: "" };
  const name = (lead?.name || raceName || "This race").slice(0, 60);
  return { link: "/nominations", unlisted: ` ${name} isn't listed on Stayblz now. Check its official form.` };
}

/** Puts a full stop between the member's note and the sentence after it. */
const sentence = (note: string) => (/[.!?]$/.test(note) ? note : `${note}.`);

async function extras(now: number) {
  const due = await readAll((from, to) => supabase.from("nomination_reminders").select("*").is("sent_at", null).lte("remind_at", new Date(now).toISOString()).order("id").range(from, to));
  if (!due.length) return 0;
  const nominations = await readFor(idsOf(due, "horse_id"), (ids, from, to) => supabase.from("horse_nominations").select("id,horse_id").in("horse_id", ids).order("id").range(from, to));
  const payments = await readFor(idsOf(nominations, "id"), (ids, from, to) => supabase.from("horse_nomination_payments").select("nomination_id,deadline_id,status").in("nomination_id", ids).order("id").range(from, to));
  const horseOf = new Map(nominations.map((row) => [row.id as string, row.horse_id as string]));
  // A paid one stays unsent, so these are settled here instead of filling up a page and holding back the rest.
  const settled = new Set(payments.filter((row) => NO_REMINDER_PAY.has(String(row.status))).map((row) => `${horseOf.get(row.nomination_id as string)}:${row.deadline_id}`));
  // Read before anything is claimed: when it fails, these reminders wait for the next pass.
  const catalog = await loadCatalog(false);
  let sent = 0;
  for (const row of due) {
    if (settled.has(`${row.horse_id}:${row.deadline_id}`)) continue;
    const claimed = await supabase
      .from("nomination_reminders")
      .update({ sent_at: new Date(now).toISOString() })
      .eq("id", row.id as string)
      .is("sent_at", null)
      .select("id")
      .maybeSingle();
    if (claimed.error || !claimed.data) continue;
    const horse = await supabase.from("owner_horses").select("name").eq("id", row.horse_id as string).maybeSingle();
    const deadline = await supabase.from("nomination_deadlines").select("race_id").eq("id", row.deadline_id as string).maybeSingle();
    const stored = deadline.data ? await supabase.from("nomination_races").select("name").eq("id", deadline.data.race_id).maybeSingle() : null;
    // The catalog's race id first: a duplicate race is shown to members under the one that was kept.
    const listed = catalog.deadlines.find((item) => item.id === row.deadline_id);
    const { link, unlisted } = destination(catalog, String(listed?.race_id ?? deadline.data?.race_id ?? ""), String(stored?.data?.name ?? ""));
    const note = String(row.note || "a payment reminder you set.");
    notify({
      kind: "nomination",
      to: [row.user_id as string],
      actor: null,
      title: "Nomination reminder",
      body: `${horse.data?.name ?? "Your horse"}: ${unlisted ? sentence(note) + unlisted : note}`,
      link,
      ref: `nomextra:${row.id}`,
    });
    sent += 1;
  }
  return sent;
}

let timer: NodeJS.Timeout | null = null;

export function startNominationReminders(): boolean {
  if (timer || process.env.NOMINATION_REMINDERS === "off" || !nominationsOn()) return false;
  const tick = () => void runNominationReminders().catch(() => undefined);
  timer = setTimeout(() => {
    tick();
    timer = setInterval(tick, 15 * 60_000);
    timer.unref();
  }, 90_000);
  timer.unref();
  return true;
}

async function editable(viewer: string, horseId: string) {
  const opened = await openHorse(horseId, viewer);
  if (opened.level !== "edit") throw new NominationError(403, "You can look, not change nominations.", "nomination_access");
  return opened;
}

const SEED_ON = "nomination.seed_reminder";
const SEED_OFF = "nomination.seed_reminder_off";
const SEASON_ON = "nomination.season_watch";
/** Written once a seed or season reminder goes out. The alert itself is deleted after 30 days, so it can't be the record. */
const SEED_SENT = "nomination.seed_reminder_sent";

type SeedEvent = { id?: unknown; account_id?: unknown; event?: unknown; detail?: Record<string, unknown> | null };

function seedDetail(row: SeedEvent) {
  const detail = row.detail ?? {};
  const id = typeof detail.id === "string" ? detail.id : "";
  const horseId = typeof detail.horseId === "string" ? detail.horseId : "";
  const deadlineId = typeof detail.deadlineId === "string" ? detail.deadlineId : "";
  const remindAt = typeof detail.remindAt === "string" ? detail.remindAt : "";
  const raceId = typeof detail.raceId === "string" ? detail.raceId : "";
  const note = typeof detail.note === "string" && detail.note ? detail.note : null;
  const horseName = typeof detail.horseName === "string" ? detail.horseName : "";
  const raceName = typeof detail.raceName === "string" ? detail.raceName : "";
  return { id, horseId, deadlineId, remindAt, raceId, note, horseName, raceName };
}

async function seedEvents(userId: string): Promise<SeedEvent[]> {
  const { data, error } = await supabase.from("account_events").select("id,account_id,event,detail").eq("account_id", userId).in("event", [SEED_ON, SEED_OFF, SEASON_ON]).order("id", { ascending: false }).limit(1000);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return (data ?? []) as SeedEvent[];
}

function activeSeed(rows: SeedEvent[], horseId: string, deadlineId: string) {
  const off = new Set(rows.filter((row) => row.event === SEED_OFF).map((row) => seedDetail(row).id).filter(Boolean));
  return rows
    .filter((row) => row.event === SEED_ON)
    .map((row) => ({ row, detail: seedDetail(row) }))
    .filter((item) => item.detail.id && !off.has(item.detail.id) && item.detail.horseId === horseId && item.detail.deadlineId === deadlineId);
}

function seedView(detail: ReturnType<typeof seedDetail>) {
  return {
    id: detail.id,
    horseId: detail.horseId,
    deadlineId: detail.deadlineId,
    remindAt: detail.remindAt,
    note: detail.note,
    sentAt: null,
  };
}

async function seedDeadline(deadlineId: string) {
  const catalog = await loadCatalog(false);
  const row = catalog.deadlines.find((item) => item.id === deadlineId);
  const race = row ? catalog.races.find((item) => item.id === row.race_id) : undefined;
  if (!row || !race || race.seed !== true) return null;
  const form = typeof race.form_url === "string" && race.form_url.startsWith("https://") ? race.form_url : null;
  return {
    dueOn: row.due_on ?? null,
    raceId: String(race.id),
    formUrl: form,
  };
}

async function seedExtras(now: number) {
  const rows = (await readAll((from, to) =>
    supabase.from("account_events").select("id,account_id,event,detail").in("event", [SEED_ON, SEED_OFF, SEASON_ON, SEED_SENT]).order("id").range(from, to),
  )) as SeedEvent[];
  const done = new Set(rows.filter((row) => row.event === SEED_OFF || row.event === SEED_SENT).map((row) => seedDetail(row).id).filter(Boolean));
  const due = rows
    .filter((row) => (row.event === SEED_ON || row.event === SEASON_ON) && typeof row.account_id === "string")
    .map((row) => ({ accountId: row.account_id as string, season: row.event === SEASON_ON, detail: seedDetail(row) }))
    .filter(({ detail }) => detail.id && !done.has(detail.id) && Date.parse(detail.remindAt) <= now);
  if (!due.length) return 0;
  const catalog = await loadCatalog(false);
  let sent = 0;
  for (const { accountId, season, detail } of due) {
    const saved = await supabase.from("account_events").insert({ account_id: accountId, actor_id: null, event: SEED_SENT, detail: { id: detail.id } });
    if (saved.error) continue;
    const { link, unlisted } = destination(catalog, detail.raceId, detail.raceName);
    const note = detail.note || "a payment reminder you set.";
    notify({
      kind: "nomination",
      to: [accountId],
      actor: null,
      title: "Nomination reminder",
      body: `${detail.horseName || "Your horse"}: ${unlisted ? sentence(note) + unlisted : note}`,
      link,
      ref: season ? `nomseason:${detail.id}` : `nomseed:${detail.id}`,
    });
    sent += 1;
  }
  return sent;
}

export async function listExtraReminders(viewer: string, horseId: string, deadlineId: string) {
  await openHorse(horseId, viewer);
  if (!isUuid(deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const { data, error } = await supabase
    .from("nomination_reminders")
    .select("*")
    .eq("user_id", viewer)
    .eq("horse_id", horseId)
    .eq("deadline_id", deadlineId)
    .order("remind_at")
    .limit(5);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const seed = activeSeed(await seedEvents(viewer), horseId, deadlineId).map((item) => seedView(item.detail));
  return { reminders: (data ?? []).map(extraView).concat(seed) };
}

function extraView(row: Record<string, unknown>) {
  return {
    id: row.id,
    horseId: row.horse_id,
    deadlineId: row.deadline_id,
    remindAt: row.remind_at,
    note: row.note ?? null,
    sentAt: row.sent_at ?? null,
  };
}

async function chosenRemindAt(viewer: string, dueOn: unknown, body: Record<string, unknown>) {
  if (typeof body.remindAt === "string" && !Number.isNaN(Date.parse(body.remindAt))) return new Date(body.remindAt).toISOString();
  const due = typeof dueOn === "string" ? dueOn.slice(0, 10) : "";
  if ([14, 7, 1].includes(Number(body.daysBefore)) && /^\d{4}-\d{2}-\d{2}$/.test(due)) {
    const prefs = await supabase.from("nomination_reminder_prefs").select("timezone").eq("account_id", viewer).maybeSingle();
    const zone = zoneOk(String(prefs.data?.timezone ?? "")) ? String(prefs.data?.timezone) : "America/Denver";
    return nineAm(shift(due, -Number(body.daysBefore)), zone);
  }
  throw new NominationError(400, "Choose 14, 7, or 1 day before, or an exact time.", "invalid");
}

export async function addExtraReminder(viewer: string, horseId: string, deadlineId: string, body: Record<string, unknown>) {
  const opened = await editable(viewer, horseId);
  if (!isUuid(deadlineId)) throw new NominationError(404, "That deadline was not found.", "not_found");
  const deadline = await supabase.from("nomination_deadlines").select("id,due_on,status,verification").eq("id", deadlineId).maybeSingle();
  if (deadline.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 200) : null;
  if (deadline.data && deadline.data.status === "published" && deadline.data.verification === "verified") {
    const existing = await supabase.from("nomination_reminders").select("id").eq("user_id", viewer).eq("deadline_id", deadlineId).limit(6);
    if ((existing.data ?? []).length >= 5) throw new NominationError(409, "You can set 5 reminders on a deadline.", "limit");
    const remindAt = await chosenRemindAt(viewer, deadline.data.due_on, body);
    const { data, error } = await supabase
      .from("nomination_reminders")
      .insert({ user_id: viewer, horse_id: horseId, deadline_id: deadlineId, remind_at: remindAt, note })
      .select("*")
      .single();
    if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
    return { reminder: extraView(data) };
  }
  const seed = await seedDeadline(deadlineId);
  if (!seed) throw new NominationError(404, "That deadline was not found.", "not_found");
  const mine = activeSeed(await seedEvents(viewer), horseId, deadlineId);
  if (mine.length >= 5) throw new NominationError(409, "You can set 5 reminders on a deadline.", "limit");
  const remindAt = await chosenRemindAt(viewer, seed.dueOn, body);
  const id = crypto.randomUUID();
  const detail = {
    id,
    horseId,
    horseName: String(opened.horse.name ?? ""),
    deadlineId,
    remindAt,
    note,
    raceId: seed.raceId,
  };
  const saved = await supabase.from("account_events").insert({ account_id: viewer, actor_id: viewer, event: SEED_ON, detail });
  if (saved.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { reminder: seedView(seedDetail({ detail })), seedOnly: true, formUrl: seed.formUrl };
}

export async function deleteExtraReminder(viewer: string, horseId: string, deadlineId: string, reminderId: string) {
  await editable(viewer, horseId);
  if (!isUuid(reminderId)) throw new NominationError(404, "That reminder was not found.", "not_found");
  const { data, error } = await supabase
    .from("nomination_reminders")
    .delete()
    .eq("id", reminderId)
    .eq("user_id", viewer)
    .eq("horse_id", horseId)
    .eq("deadline_id", deadlineId)
    .select("id")
    .maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (data) return { ok: true };
  const match = activeSeed(await seedEvents(viewer), horseId, deadlineId).find((item) => item.detail.id === reminderId);
  if (!match) throw new NominationError(404, "That reminder was not found.", "not_found");
  const off = await supabase.from("account_events").insert({
    account_id: viewer,
    actor_id: viewer,
    event: SEED_OFF,
    detail: { id: reminderId, horseId, deadlineId },
  });
  if (off.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { ok: true };
}

/** A reminder for a season that has no published deadline yet. It does not invent a payment date. */
export async function addSeasonReminder(viewer: string, horseId: string, raceId: string, body: Record<string, unknown>) {
  const opened = await editable(viewer, horseId);
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const catalog = await loadCatalog(false);
  const race = catalog.races.find((row) => row.id === raceId);
  if (!race) throw new NominationError(404, "That race was not found.", "not_found");
  const days = Number(body.daysFromNow);
  let remindAt: string;
  if (typeof body.remindAt === "string" && !Number.isNaN(Date.parse(body.remindAt))) remindAt = new Date(body.remindAt).toISOString();
  else if (days === 14 || days === 7 || days === 1) remindAt = new Date(Date.now() + days * 86_400_000).toISOString();
  else throw new NominationError(400, "Choose 14, 7, or 1 day from today, or an exact time.", "invalid");
  const id = crypto.randomUUID();
  const detail = { id, horseId, horseName: String(opened.horse.name ?? ""), raceId, raceName: String(race.name ?? ""), remindAt };
  const saved = await supabase.from("account_events").insert({ account_id: viewer, actor_id: viewer, event: SEASON_ON, detail });
  if (saved.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { reminder: { id, horseId, raceId, remindAt } };
}
