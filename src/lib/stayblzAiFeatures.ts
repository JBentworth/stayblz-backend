import { supabase } from "./supabase";
import { schemaMissing } from "./schemaGap";
import { papersLabel } from "./inventoryTrainer";
import { isMareSex, isPlaceholderHorseName, foldPickerName } from "./inventoryMares";
import { isUuid, omittedStableId } from "../middleware/stable";
import { loadCommunityHorse } from "./communityHorses";
import { loadClaimValueProfile } from "./claimValueProfile";
import { loadPublicHorseFacts, type PublicFactsResult } from "./stayblzAiPublicFacts";
import {
  enteredListingFacts,
  enteredListingOverride,
  fallbackListingDraft,
  latestRaceText,
  listingDraftOmitsFacts,
  listingDraftPrompt,
  listingMissingFields,
  listingModelTimeoutMs,
  listingWriterTimeoutMs,
  parseListingModelDraft,
  remainingMs,
  withDeadline,
  type ListingDraftFacts,
  type ListingDraftFormat,
} from "./stayblzAiListingDraft";
import { draftListingWithGemini, listingGeminiKey } from "./stayblzAiListingGemini";
import {
  foldHorseName,
  hipSession,
  loadBarnClients,
  loadOpenInvoices,
  loadStoredRace,
  loadUpcomingEntries,
  matchNamed,
  suggestedBillToName,
} from "./stayblzAiGrounding";
import {
  assembleHipAnalysis,
  formatHipAnalysisMarkdown,
  hipAnalysisPrompt,
  loadHipAnalysisGround,
  STUD_FEE_NOT_ON_FILE,
} from "./stayblzAiHipAnalysis";
import {
  hipAnalysisGeminiOn,
  hipGeminiSpendAvailable,
  hipGeminiTryLaterMessage,
  instantHipGeminiAnalysis,
  readHipGeminiCache,
  takeHipGeminiUserSlot,
  type HipGeminiAnalysis,
  type HipGeminiFacts,
} from "./hipAnalysisGemini";
import { readHipAnalysisJob, startHipAnalysisJob, type HipAnalysisJobView } from "./hipAnalysisJob";
import { hipAiOffer, hipAiPaywallOn, noteHipAiEvent, redactHipAiBody, refundHipAiFailure, rememberHipAiViewer, settleHipAiSuccess } from "./hipAiPaywall";
import { recordHipAiAnalysis } from "./hipAiValue";
import { BRIEFING_FALLBACK_TIMEOUT_MS, BRIEFING_GATEWAY_TIMEOUT_MS, BRIEFING_STORED_TIMEOUT_MS, BRIEFING_TOTAL_TIMEOUT_MS, buildRaceBriefing, buildStoredRaceBriefing } from "./stayblzAiRaceBriefing";

import { BillingError } from "./billing/errors";
import type { User } from "../types";
import {
  GUARDRAILS,
  StayblzAiUnavailable,
  assertAccess,
  loadStatus,
  meterStayblzAiRun,
  runStayblzAi,
  stringList,
  usageSnapshot,
  type RunUsage,
  type StayblzAiFeature,
} from "./stayblzAiEngine";

/**
 * The six Stayblz AI features. Each one sends only rows this member can already see,
 * and none of them create an invoice or message a client.
 */

type Row = Record<string, any>;
type Answer = { status: number; body: Record<string, unknown> };

const INVOICE_CATEGORIES = ["training", "board", "vet", "farrier", "transport", "race_fees", "jockey", "supplies", "breeding", "sale", "other", "credit"] as const;
const INVOICE_DRAFT_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          description: { type: "string" },
          quantity: { type: "number" },
          unitPriceCents: { type: "integer" },
          category: { type: "string" },
        },
        required: ["description", "quantity", "unitPriceCents"],
      },
    },
    clientMessageDraft: { type: "string" },
    notChecked: { type: "array", items: { type: "string" } },
  },
  required: ["items"],
};

const BAD = (error: string, code: string, status = 400): Answer => ({ status, body: { error, code } });

function text(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

function optionalText(value: unknown, max: number) {
  if (value == null || value === "") return null;
  return text(value, max);
}

const MISSING_LABELS: Record<string, string> = {
  damSire: "Broodmare sire",
  damsire: "Broodmare sire",
  broodmareSire: "Broodmare sire",
  mareDamSire: "Broodmare sire",
  mareSire: "Mare sire",
  maxStudFee: "Max stud fee",
  maxStudFeeDollars: "Max stud fee",
  horsesOnFile: "Horses on file",
  clientsOnFile: "Clients on file",
  hipNumber: "Hip",
  horseName: "Horse",
  saleName: "Sale",
  coveringSire: "Covering sire",
  foaledYear: "Foaled year",
  horseId: "Horse",
};

function looksLikeFieldKey(value: string) {
  if (!value || value.length > 80) return false;
  const first = value.charCodeAt(0);
  if (first < 97 || first > 122) return false;
  let sawUpper = false;
  let sawUnderscore = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const lower = code >= 97 && code <= 122;
    const upper = code >= 65 && code <= 90;
    const digit = code >= 48 && code <= 57;
    if (upper) sawUpper = true;
    else if (code === 95) sawUnderscore = true;
    else if (!lower && !digit) return false;
  }
  return sawUpper || sawUnderscore;
}

function plainMissingLabel(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (MISSING_LABELS[trimmed]) return MISSING_LABELS[trimmed];
  if (looksLikeFieldKey(trimmed)) {
    const words = trimmed.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  return trimmed;
}

function mergeNotes(model: unknown, extra: string[], max = 12) {
  return stringList([...(Array.isArray(model) ? model : []), ...extra], max).map(plainMissingLabel).filter(Boolean);
}

async function tableRows(table: string, build: () => PromiseLike<{ data: Row[] | null; error: { code?: string; message?: string } | null }>) {
  const result = await build();
  if (result.error) {
    if (schemaMissing(result.error)) return [] as Row[];
    throw new StayblzAiUnavailable();
  }
  return (result.data ?? []) as Row[];
}

function horseFromOwner(row: Row) {
  return {
    id: String(row.id),
    source: "owner" as const,
    name: String(row.name ?? ""),
    breed: row.breed || null,
    sex: row.sex || null,
    foaledYear: row.foaled_year ?? null,
    color: row.color || null,
    sire: row.sire || null,
    dam: row.dam || null,
    damSire: row.dam_sire || null,
    status: row.status || null,
    trainer: row.trainer || null,
    location: row.location || null,
    ownershipLabel: papersLabel(row.ownership_status),
    description: typeof row.description === "string" && row.description.trim() ? row.description.trim().slice(0, 500) : null,
  };
}

function horseFromStable(row: Row, linked: Row | undefined) {
  const inventory = row.inventory && typeof row.inventory === "object" ? row.inventory : {};
  const trainer = inventory.trainer && typeof inventory.trainer === "object" ? inventory.trainer : {};
  const name = String(inventory.horseName || inventory.name || "").trim();
  return {
    id: String(row.id),
    source: "stable" as const,
    name,
    breed: inventory.breed || linked?.breed || null,
    sex: inventory.sex || linked?.sex || null,
    foaledYear: inventory.foalYear ?? inventory.foaledYear ?? linked?.foaled_year ?? null,
    color: inventory.color || trainer.color || null,
    sire: inventory.sire || trainer.sire || linked?.sire || null,
    dam: inventory.dam || trainer.dam || linked?.dam || null,
    damSire: inventory.damSire || trainer.damSire || linked?.dam_sire || null,
    status: inventory.status || linked?.status || null,
    trainer: trainer.barnName || inventory.trainerName || linked?.trainer || null,
    location: inventory.location || null,
    ownershipLabel: papersLabel(linked?.ownership_status),
    description: null,
    stableId: row.stable_id ?? null,
  };
}

async function loadHorses(userId: string) {
  const [owned, memberships, shares] = await Promise.all([
    tableRows("owner_horses", () =>
      supabase
        .from("owner_horses")
        .select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,trainer,location,description,ownership_status")
        .eq("owner_id", userId)
        .limit(40),
    ),
    tableRows("stable_memberships", () => supabase.from("stable_memberships").select("stable_id").eq("user_id", userId).limit(20)),
    tableRows("owner_horse_members", () => supabase.from("owner_horse_members").select("horse_id").eq("account_id", userId).eq("status", "accepted").limit(40)),
  ]);
  const horses = owned.map(horseFromOwner);
  const have = new Set(horses.map((horse) => horse.id));
  const shareIds = shares.map((row) => String(row.horse_id)).filter((id) => !have.has(id));
  if (shareIds.length) {
    const extra = await tableRows("owner_horses", () =>
      supabase
        .from("owner_horses")
        .select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,trainer,location,description,ownership_status")
        .in("id", shareIds)
        .limit(40),
    );
    for (const row of extra) {
      if (!have.has(String(row.id))) {
        horses.push(horseFromOwner(row));
        have.add(String(row.id));
      }
    }
  }
  const stableIds = [...new Set(memberships.map((row) => String(row.stable_id)).filter(Boolean))];
  let stableHorses: ReturnType<typeof horseFromStable>[] = [];
  if (stableIds.length) {
    const rows = await tableRows("member_horses", () => supabase.from("member_horses").select("id,stable_id,inventory,owner_horse_id").in("stable_id", stableIds).limit(80));
    const linkedIds = [...new Set(rows.map((row) => row.owner_horse_id).filter((id): id is string => typeof id === "string"))];
    const linked = linkedIds.length
      ? await tableRows("owner_horses", () => supabase.from("owner_horses").select("id,breed,sex,foaled_year,sire,dam,dam_sire,status,trainer,ownership_status").in("id", linkedIds).limit(80))
      : [];
    const byId = new Map(linked.map((row) => [String(row.id), row]));
    stableHorses = rows.map((row) => horseFromStable(row, row.owner_horse_id ? byId.get(String(row.owner_horse_id)) : undefined)).filter((horse) => horse.name);
  }
  return { horses, stableHorses, stableIds };
}

async function careFor(horseIds: string[]) {
  if (!horseIds.length) return [];
  const rows = await tableRows("care_records", () =>
    supabase.from("care_records").select("horse_id,kind,record_on,notes,shoe_type,next_due").in("horse_id", horseIds).order("record_on", { ascending: false }).limit(30),
  );
  return rows.map((row) => ({
    horseId: row.horse_id,
    kind: row.kind,
    recordOn: row.record_on,
    notes: typeof row.notes === "string" ? row.notes.slice(0, 400) : "",
    shoeType: row.shoe_type || null,
    nextDue: row.next_due || null,
  }));
}

async function billingSummary(stableIds: string[]) {
  if (!stableIds.length) return { openInvoices: 0, openBalanceCents: 0, unbilledCharges: 0, unbilledCents: 0 };
  const [invoices, charges] = await Promise.all([
    tableRows("billing_invoices", () => supabase.from("billing_invoices").select("status,total_cents,amount_paid_cents,issuer").in("stable_id", stableIds).limit(300)),
    tableRows("billing_charges", () => supabase.from("billing_charges").select("status,amount_cents").in("stable_id", stableIds).eq("status", "unbilled").limit(300)),
  ]);
  let openInvoices = 0;
  let openBalanceCents = 0;
  for (const row of invoices) {
    if (row.issuer !== "stable" || row.status !== "open") continue;
    openInvoices += 1;
    openBalanceCents += Math.max(0, Number(row.total_cents ?? 0) - Number(row.amount_paid_cents ?? 0));
  }
  const unbilledCents = charges.reduce((sum, row) => sum + Number(row.amount_cents ?? 0), 0);
  return { openInvoices, openBalanceCents, unbilledCharges: charges.length, unbilledCents };
}

async function recordsFor(horseId: string) {
  const rows = await tableRows("owner_horse_records", () =>
    supabase.from("owner_horse_records").select("race_date,track,race_name,finish,field_size,earnings_cents").eq("horse_id", horseId).order("race_date", { ascending: false }).limit(12),
  );
  return rows.map((row) => ({
    raceDate: row.race_date,
    track: row.track,
    raceName: row.race_name || null,
    finish: row.finish ?? null,
    fieldSize: row.field_size ?? null,
    earningsCents: Number(row.earnings_cents ?? 0),
  }));
}

function findHorse(bundle: Awaited<ReturnType<typeof loadHorses>>, horseId: string) {
  return bundle.horses.find((horse) => horse.id === horseId) ?? bundle.stableHorses.find((horse) => horse.id === horseId) ?? null;
}

function withUsage(body: Record<string, unknown>, usage: RunUsage): Answer {
  const missing = Array.isArray(body.notChecked) ? (body.notChecked as unknown[]).map((item) => plainMissingLabel(String(item ?? ""))).filter(Boolean) : [];
  return { status: 200, body: { ...body, missingFields: missing, missingInfo: missing, usage } };
}

const ACTION_TYPES = ["create_draft_invoice", "open_horse", "log_note"] as const;
type ActionType = (typeof ACTION_TYPES)[number];

function asRecord(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}

function fitScore(value: unknown) {
  const score = Number(value);
  if (!Number.isInteger(score) || score < 0 || score > 100) return null;
  return score;
}

function reasoningText(value: unknown) {
  if (typeof value === "string") return value.trim().slice(0, 400);
  if (!Array.isArray(value)) return "";
  return value
    .map((item) => String(item ?? "").trim())
    .filter(Boolean)
    .slice(0, 6)
    .join(" ")
    .slice(0, 400);
}

function invoiceCents(item: Row) {
  for (const key of ["unitPriceCents", "unitCents", "priceCents", "amountCents"]) {
    const value = item[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  }
  return null;
}

function copilotActions(
  model: unknown,
  horses: { id: string; name: string }[],
  invoices: { id: string; number: string | null; clientId: string | null; clientName: string | null }[],
) {
  const byId = new Map(horses.map((horse) => [horse.id, horse]));
  const byName = new Map(horses.map((horse) => [foldHorseName(horse.name), horse]));
  const actions: { type: ActionType; label: string; text: string; payload: Record<string, unknown> }[] = [];
  const seen = new Set<string>();
  const push = (type: ActionType, label: string, payload: Record<string, unknown>) => {
    const key = `${type}:${label}:${JSON.stringify(payload)}`;
    if (!label || seen.has(key) || actions.length >= 8) return;
    seen.add(key);
    actions.push({ type, label, text: label, payload });
  };
  const raw = Array.isArray(model) ? model : [];
  for (const item of raw) {
    if (typeof item === "string") {
      const label = item.trim().slice(0, 120);
      if (label) push("log_note", label, { note: label });
      continue;
    }
    const row = asRecord(item);
    if (!row) continue;
    const type = ACTION_TYPES.includes(row.type as ActionType) ? (row.type as ActionType) : null;
    const label = text(row.label ?? row.text, 120);
    if (!type || !label) continue;
    const payload = asRecord(row.payload) ?? {};
    if (type === "open_horse") {
      const horse = (typeof payload.horseId === "string" && byId.get(payload.horseId)) || (typeof payload.horseName === "string" ? byName.get(foldHorseName(payload.horseName)) : null);
      if (!horse) continue;
      push(type, label, { horseId: horse.id, horseName: horse.name });
      continue;
    }
    if (type === "create_draft_invoice") {
      push(type, label, {
        horseId: typeof payload.horseId === "string" && byId.has(payload.horseId) ? payload.horseId : null,
        horseName: text(payload.horseName, 80),
        clientId: typeof payload.clientId === "string" ? payload.clientId : invoices[0]?.clientId ?? null,
        clientName: text(payload.clientName, 120) ?? invoices[0]?.clientName ?? null,
        invoiceId: typeof payload.invoiceId === "string" ? payload.invoiceId : null,
      });
      continue;
    }
    push(type, label, { note: text(payload.note, 400) ?? label, horseId: typeof payload.horseId === "string" && byId.has(payload.horseId) ? payload.horseId : null });
  }
  if (!actions.length && horses[0]) push("open_horse", `Open ${horses[0].name}`, { horseId: horses[0].id, horseName: horses[0].name });
  if (!actions.some((action) => action.type === "log_note")) push("log_note", "Log a barn note", { note: "" });
  return actions;
}

export async function barnCopilot(user: User, body: Row): Promise<Answer> {
  const question = text(body.question ?? body.prompt, 2000);
  if (!question) return BAD("Ask a question about your barn or a horse.", "question_required");
  const context = optionalText(body.context, 2000);
  if (body.context != null && body.context !== "" && !context) return BAD("That note is too long.", "context_too_long");
  if (body.horseId != null && body.horseId !== "" && !isUuid(body.horseId)) return BAD("That horse was not found.", "horse_not_found", 404);
  const bundle = await loadHorses(user.id);
  const horse = body.horseId ? findHorse(bundle, String(body.horseId)) : null;
  if (body.horseId && !horse) return BAD("That horse was not found.", "horse_not_found", 404);
  const horses = horse ? [horse] : [...bundle.horses, ...bundle.stableHorses].slice(0, 40);
  const care = await careFor(horses.filter((item) => item.source === "owner").map((item) => item.id));
  const billing = await billingSummary(bundle.stableIds);
  const [entries, invoices, clients] = await Promise.all([
    loadUpcomingEntries(horses.map((item) => item.name)),
    loadOpenInvoices(bundle.stableIds),
    loadBarnClients(bundle.stableIds),
  ]);
  const gaps = [
    horses.length ? "" : "Horses on file",
    care.length ? "" : "care logs",
    bundle.stableIds.length ? "" : "barn billing",
    entries.length ? "" : "upcoming entries",
    invoices.length ? "" : "open draft or unpaid invoices",
    "vet records that are not already in these care logs",
    "sales results",
  ].filter(Boolean);
  const { json, usage } = await runStayblzAi(
    user,
    "barn_copilot",
    "Answer the member's barn question as JSON: { answer: string, suggestedActions: [{ type: create_draft_invoice|open_horse|log_note, label: string, payload: object }], notChecked: string[] }. Use only the horses, upcoming entries, and draft or unpaid invoices given. suggestedActions are things the member can do in Stayblz. They are not messages to send. Do not create or send an invoice.",
    { question, context, horses, careLogs: care, billingSummary: billing, upcomingEntries: entries, openInvoices: invoices, clients },
  );
  const answer = typeof json.answer === "string" ? json.answer.trim() : "";
  if (!answer) throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  return withUsage(
    {
      answer,
      suggestedActions: copilotActions(json.suggestedActions, horses, invoices),
      notChecked: mergeNotes(json.notChecked, gaps),
    },
    usage,
  );
}

const HIP_COLUMNS = "id,sale_id,hip,hip_num,horse_name,sire,dam,damsire,sex,color,foaling_year,consignor,barn,in_foal_to,source_pdf_url,extracted_text";

async function storedSaleHip(body: Row) {
  const hipId = typeof body.hipId === "string" && isUuid(body.hipId) ? body.hipId : null;
  const saleId = typeof body.saleId === "string" && isUuid(body.saleId) ? body.saleId : null;
  const hipNumber = body.hipNumber == null || body.hipNumber === "" ? null : text(String(body.hipNumber), 20);
  const saleName = optionalText(body.saleName ?? body.sale, 120);
  let hip: Row | null = null;
  if (hipId) {
    const found = await supabase.from("auction_hips").select(HIP_COLUMNS).eq("id", hipId).maybeSingle();
    if (found.error && !schemaMissing(found.error)) throw new StayblzAiUnavailable();
    hip = (found.data as Row | null) ?? null;
  } else if (hipNumber && saleId) {
    const found = await supabase.from("auction_hips").select(HIP_COLUMNS).eq("sale_id", saleId).eq("hip", hipNumber).maybeSingle();
    if (found.error && !schemaMissing(found.error)) throw new StayblzAiUnavailable();
    hip = (found.data as Row | null) ?? null;
  } else if (hipNumber && saleName) {
    const sales = await tableRows("auction_sales", () => supabase.from("auction_sales").select("id,name").ilike("name", saleName).limit(8));
    for (const sale of sales) {
      const found = await supabase.from("auction_hips").select(HIP_COLUMNS).eq("sale_id", sale.id).eq("hip", hipNumber).maybeSingle();
      if (found.error && !schemaMissing(found.error)) throw new StayblzAiUnavailable();
      if (found.data) {
        hip = found.data as Row;
        break;
      }
    }
  }
  if (!hip) return { hip: null, sale: null, salesHistory: [] as Row[], priorSales: [] as Row[], catalogText: "", catalogUrl: "", hipNum: null as number | null };
  const sale = await supabase.from("auction_sales").select("id,name,year,start_date").eq("id", hip.sale_id).maybeSingle();
  if (sale.error && !schemaMissing(sale.error)) throw new StayblzAiUnavailable();
  const history = await tableRows("sales_history", () =>
    supabase.from("sales_history").select("hip_id,sale_id,hip,status,price,buyer,sale_date").eq("hip_id", hip!.id).limit(4),
  );
  const priorSales: Row[] = [];
  const horseName = String(hip.horse_name ?? "").trim();
  const dam = String(hip.dam ?? "").trim();
  if (horseName && dam) {
    const others = await tableRows("auction_hips", () =>
      supabase.from("auction_hips").select("id,sale_id,hip,horse_name,dam").ilike("horse_name", horseName).ilike("dam", dam).limit(8),
    );
    const otherIds = others.map((row) => String(row.id)).filter((id) => id !== String(hip!.id));
    if (otherIds.length) {
      const rows = await tableRows("sales_history", () =>
        supabase.from("sales_history").select("hip_id,sale_id,hip,status,price,buyer,sale_date").in("hip_id", otherIds).limit(8),
      );
      priorSales.push(...rows);
    }
  }
  const saleRow = sale.data ? { id: sale.data.id, name: sale.data.name, year: sale.data.year, startDate: sale.data.start_date } : null;
  return {
    hip: {
      id: hip.id,
      hip: hip.hip,
      horseName: hip.horse_name || null,
      sire: hip.sire || null,
      dam: hip.dam || null,
      damsire: hip.damsire || null,
      broodmareSire: hip.damsire || null,
      sex: hip.sex || null,
      color: hip.color || null,
      year: hip.foaling_year ?? null,
      consignor: hip.consignor || null,
      barn: hip.barn || null,
      coveringSire: hip.in_foal_to || null,
      session: hipSession(saleRow?.name ?? null, saleRow?.year ?? null, hip.hip == null ? null : String(hip.hip)),
      catalogPageUrl: hip.source_pdf_url || null,
    },
    sale: saleRow,
    catalogText: typeof hip.extracted_text === "string" ? hip.extracted_text : "",
    catalogUrl: typeof hip.source_pdf_url === "string" ? hip.source_pdf_url : "",
    hipNum: Number.isInteger(Number(hip.hip_num)) ? Number(hip.hip_num) : null,
    salesHistory: history.map((row) => ({
      status: row.status || null,
      price: row.price ?? null,
      buyer: row.buyer || null,
      saleDate: row.sale_date || null,
      hip: row.hip || null,
    })),
    priorSales: priorSales.map((row) => ({
      status: row.status || null,
      price: row.price ?? null,
      buyer: row.buyer || null,
      saleDate: row.sale_date || null,
      hip: row.hip || null,
    })),
  };
}

export async function saleHipAnalyze(user: User, body: Row): Promise<Answer> {
  const stored = await storedSaleHip(body);
  const horseName = text(body.horseName ?? body.horse, 80) ?? optionalText(stored.hip?.horseName, 80);
  const hipNumber = body.hipNumber == null || body.hipNumber === "" ? optionalText(stored.hip?.hip, 20) : text(String(body.hipNumber), 20);
  if (!horseName && !hipNumber && !stored.hip) return BAD("Name the hip or the horse.", "hip_required");
  const fields = {
    hipNumber,
    saleName: optionalText(body.saleName ?? body.sale, 120) ?? optionalText(stored.sale?.name, 120),
    horseName,
    sire: optionalText(body.sire, 80) ?? optionalText(stored.hip?.sire, 80),
    dam: optionalText(body.dam, 80) ?? optionalText(stored.hip?.dam, 80),
    damSire: optionalText(body.damSire ?? body.damsire ?? body.broodmareSire, 80) ?? optionalText(stored.hip?.damsire, 80),
    sex: optionalText(body.sex, 40) ?? optionalText(stored.hip?.sex, 40),
    color: optionalText(body.color, 40) ?? optionalText(stored.hip?.color, 40),
    year: optionalText(body.year, 8) ?? (stored.hip?.year == null ? null : String(stored.hip.year)),
    consignor: optionalText(body.consignor, 120) ?? optionalText(stored.hip?.consignor, 120),
    coveringSire: optionalText(body.coveringSire ?? body.inFoalTo, 80) ?? optionalText(stored.hip?.coveringSire, 80),
    notes: optionalText(body.notes, 2000),
  };
  if (hipAnalysisGeminiOn()) {
    const early = await cachedHipAnswer(user, stored, fields, optionalText(body.saleId, 80));
    if (early) return early;
    const catalogPageText =
      typeof (body.catalogPageText ?? body.catalog_page_text) === "string"
        ? String(body.catalogPageText ?? body.catalog_page_text).trim().slice(0, 20_000) || null
        : stored.catalogText || null;
    const catalogPageNumber = body.catalogPageNumber == null || body.catalogPageNumber === "" ? null : Number(body.catalogPageNumber);
    const gemini = await geminiHipAnswer({
      user,
      fields,
      stored,
      ground: EMPTY_HIP_GROUND,
      missing: [],
      saleId: optionalText(body.saleId, 80),
      catalogPageText,
      prepare: async () => {
        const ground = await loadHipAnalysisGround({
          sire: fields.sire,
          dam: fields.dam,
          storedText: stored.catalogText,
          catalogPageUrl: optionalText(body.catalogPageUrl ?? body.catalog_page_url, 500) ?? stored.catalogUrl ?? stored.hip?.catalogPageUrl ?? null,
          catalogPageNumber: Number.isInteger(catalogPageNumber) ? catalogPageNumber : null,
          catalogPageText,
          hip: fields.hipNumber,
          hipNum: stored.hipNum,
          excludeHipId: stored.hip?.id ? String(stored.hip.id) : null,
        });
        return hipGeminiFacts(fields, stored, ground, optionalText(body.saleId, 80));
      },
    });
    if (gemini) return gemini;
  }
  const bundle = fields.horseName ? await loadHorses(user.id) : { horses: [], stableHorses: [], stableIds: [] };
  const onFile = fields.horseName
    ? [...bundle.horses, ...bundle.stableHorses].find((item) => item.name.toLowerCase() === fields.horseName!.toLowerCase()) ?? null
    : null;
  const raceRecords = onFile && onFile.source === "owner" ? await recordsFor(onFile.id) : [];
  const salesOnFile = [...stored.salesHistory, ...stored.priorSales];
  const catalogPageNumber = body.catalogPageNumber == null || body.catalogPageNumber === "" ? null : Number(body.catalogPageNumber);
  const ground = await loadHipAnalysisGround({
    sire: fields.sire,
    dam: fields.dam,
    storedText: stored.catalogText,
    catalogPageUrl: optionalText(body.catalogPageUrl ?? body.catalog_page_url, 500) ?? stored.catalogUrl ?? stored.hip?.catalogPageUrl ?? null,
    catalogPageNumber: Number.isInteger(catalogPageNumber) ? catalogPageNumber : null,
    catalogPageText:
      typeof (body.catalogPageText ?? body.catalog_page_text) === "string"
        ? String(body.catalogPageText ?? body.catalog_page_text).trim().slice(0, 20_000) || null
        : null,
    hip: fields.hipNumber,
    hipNum: stored.hipNum,
    excludeHipId: stored.hip?.id ? String(stored.hip.id) : null,
  });
  const missing = Object.entries(fields)
    .filter(([, value]) => !value)
    .map(([key]) => plainMissingLabel(key));
  if (!salesOnFile.length) missing.push("sales results");
  if (!raceRecords.length && !ground.catalog.textOnFile) missing.push("race record");
  if (!ground.catalog.textOnFile) missing.push("catalog page text");
  if (!ground.stallion.studFeeOnFile) missing.push(STUD_FEE_NOT_ON_FILE);
  if (!ground.saleComps.length) missing.push("sale comps");
  if (hipAnalysisGeminiOn()) {
    const gemini = await geminiHipAnswer({
      user,
      fields,
      stored,
      ground,
      missing,
      saleId: optionalText(body.saleId, 80),
    });
    if (gemini) return gemini;
  }
  const { json, usage } = await runStayblzAi(user, "sale_hip_analyze", hipAnalysisPrompt(), {
    suppliedByMember: fields,
    storedHip: stored.hip,
    saleOnFile: stored.sale,
    salesHistory: stored.salesHistory,
    priorSales: stored.priorSales,
    raceRecordsOnFile: raceRecords,
    catalog: {
      textOnFile: ground.catalog.textOnFile,
      source: ground.catalog.source,
      pageNumber: ground.catalog.pageNumber,
      excerpt: ground.catalog.excerpt,
      parsed: ground.catalog.parsed,
      firstDamText: ground.catalog.firstDamText,
      secondDamText: ground.catalog.secondDamText,
      subjectRaceText: ground.catalog.subjectRaceText,
      tracksNamed: ground.catalog.tracksNamed,
      unracedOrYearling: ground.catalog.unracedOrYearling,
    },
    stallion: ground.stallion,
    saleComps: ground.saleComps,
  });
  const sections = assembleHipAnalysis(json, ground, fields);
  const markdown =
    typeof json.markdown === "string" && json.markdown.trim() && /pedigree rundown/i.test(json.markdown)
      ? json.markdown.trim().slice(0, 8000)
      : formatHipAnalysisMarkdown(sections);
  const summary =
    (typeof json.summary === "string" && json.summary.trim()) ||
    sections.pedigreeRundown ||
    markdown;
  if (!summary) throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  const questionsToCheck = stringList(json.questionsToCheck).length ? stringList(json.questionsToCheck) : stringList(json.riskFlags);
  const suggestedWatchNote =
    typeof json.suggestedWatchNote === "string" && json.suggestedWatchNote.trim()
      ? json.suggestedWatchNote.trim().slice(0, 400)
      : [fields.horseName || (fields.hipNumber ? `Hip ${fields.hipNumber}` : "This hip"), fields.sire, fields.dam].filter(Boolean).join(" · ");
  return withUsage(
    {
      summary,
      pedigreeRundown: sections.pedigreeRundown,
      raceRecord: sections.raceRecord,
      sireAndStudFee: sections.sireAndStudFee,
      damsBreakdown: sections.damsBreakdown,
      estimatedValue: sections.estimatedValue,
      markdown,
      analysis: markdown,
      sections: [
        { label: "Pedigree rundown", body: sections.pedigreeRundown },
        { label: "Race record", body: sections.raceRecord },
        { label: "Sire and stud fee", body: sections.sireAndStudFee },
        { label: "1st and 2nd dam", body: sections.damsBreakdown },
        { label: "Estimated value", body: sections.estimatedValue.text },
      ],
      strengths: stringList(json.strengths),
      questionsToCheck,
      suggestedWatchNote,
      riskFlags: questionsToCheck,
      storedHip: stored.hip,
      saleOnFile: stored.sale,
      salesHistory: stored.salesHistory,
      priorSales: stored.priorSales,
      stallionOnFile: ground.stallion.stallionId
        ? {
            stallionId: ground.stallion.stallionId,
            name: ground.stallion.name,
            farm: ground.stallion.farm,
            location: ground.stallion.location,
            studFee: ground.stallion.studFee,
            studFeeOnFile: ground.stallion.studFeeOnFile,
          }
        : { name: fields.sire, studFee: STUD_FEE_NOT_ON_FILE, studFeeOnFile: false },
      saleComps: ground.saleComps,
      catalogPageOnFile: ground.catalog.textOnFile,
      notChecked: mergeNotes(json.notChecked, [...missing, "vet"], 16),
    },
    usage,
  );
}

function geminiMarkdown(analysis: HipGeminiAnalysis) {
  const sales = analysis.familySalesHistory
    .map((row) => {
      const price = row.rna ? "RNA" : row.price || "price not sourced";
      const year = row.year ? ` ${row.year}` : "";
      const mark = row.sourced ? "" : " (unsourced)";
      return `- ${row.horse} (${row.relation}): ${row.sale}${year}, ${price}${mark}`;
    })
    .join("\n");
  const why = analysis.estimatedValue.why.map((line) => `- ${line}`).join("\n");
  const sources = analysis.sources.map((source) => `- ${source.label}: ${source.url}`).join("\n");
  return [
    "## Pedigree rundown",
    analysis.pedigreeRundown,
    "",
    "## Race record",
    analysis.raceRecord,
    "",
    "## Sire and stud fee",
    analysis.sireAndStudFee,
    "",
    "## 1st and 2nd dam",
    analysis.damsBreakdown,
    "",
    "## Family sales history",
    sales || "No sourced family sales were found.",
    "",
    "## Estimated value",
    analysis.estimatedValue.range,
    `Confidence: ${analysis.estimatedValue.confidence}`,
    why,
    sources ? `\n## Sources\n${sources}` : "",
  ]
    .filter((line, index, all) => line !== "" || all[index - 1] !== "")
    .join("\n")
    .trim();
}

async function cachedHipAnswer(
  user: User,
  stored: Awaited<ReturnType<typeof storedSaleHip>>,
  fields: Record<string, string | null>,
  saleId: string | null,
): Promise<Answer | null> {
  const hipId = stored.hip?.id ? String(stored.hip.id) : null;
  if (!hipId) return null;
  const cached = await readHipGeminiCache({
    hipId,
    saleId: stored.sale?.id ? String(stored.sale.id) : saleId,
    hipNumber: fields.hipNumber,
    saleName: fields.saleName,
    horseName: fields.horseName,
    sire: fields.sire,
    dam: fields.dam,
    damSire: fields.damSire,
    sex: fields.sex,
    color: fields.color,
    year: fields.year,
    consignor: fields.consignor,
    coveringSire: fields.coveringSire,
    foalingDate: null,
    nominations: null,
    catalogExcerpt: null,
    studFeeOnFile: null,
    stallionName: fields.sire,
    stallionPlace: null,
    firstDamText: null,
    secondDamText: null,
    unracedOrYearling: false,
  });
  if (!cached) return null;
  const usage = await usageSnapshot(user, "sale_hip_analyze");
  return withUsage(
    { ...geminiBody(cached, stored, EMPTY_HIP_GROUND, fields, [], true), jobStatus: "done", pendingSections: [] },
    usage,
  );
}

function geminiBody(
  analysis: HipGeminiAnalysis,
  stored: Awaited<ReturnType<typeof storedSaleHip>>,
  ground: Awaited<ReturnType<typeof loadHipAnalysisGround>>,
  fields: Record<string, string | null>,
  missing: string[],
  cached: boolean,
) {
  const markdown = geminiMarkdown(analysis);
  return {
    summary: analysis.pedigreeRundown,
    pedigreeRundown: analysis.pedigreeRundown,
    pedigreePageRundown: analysis.pedigreeRundown,
    raceRecord: analysis.raceRecord,
    sireAndStudFee: analysis.sireAndStudFee,
    sireAndFee: analysis.sireAndStudFee,
    damsBreakdown: analysis.damsBreakdown,
    dams: analysis.damsBreakdown,
    familySalesHistory: analysis.familySalesHistory,
    estimatedValue: analysis.estimatedValue,
    estimatedValueRange: analysis.estimatedValue.range,
    estimatedValueWhy: analysis.estimatedValue.why,
    sources: analysis.sources,
    unsourced: analysis.unsourced,
    pedigreeSourced: analysis.pedigreeSourced,
    raceRecordSourced: analysis.raceRecordSourced,
    sireSourced: analysis.sireSourced,
    damsSourced: analysis.damsSourced,
    valueSourced: analysis.valueSourced,
    markdown,
    analysis: markdown,
    sections: [
      { label: "Pedigree rundown", body: analysis.pedigreeRundown },
      { label: "Race record", body: analysis.raceRecord },
      { label: "Sire and stud fee", body: analysis.sireAndStudFee },
      { label: "1st and 2nd dam", body: analysis.damsBreakdown },
      { label: "Family sales history", body: analysis.familySalesHistory.map((row) => `${row.horse} ${row.sale}`).join("\n") },
      { label: "Estimated value", body: analysis.estimatedValue.range },
    ],
    source: "gemini",
    cached,
    storedHip: stored.hip,
    saleOnFile: stored.sale,
    salesHistory: stored.salesHistory,
    priorSales: stored.priorSales,
    stallionOnFile: ground.stallion.stallionId
      ? {
          stallionId: ground.stallion.stallionId,
          name: ground.stallion.name,
          farm: ground.stallion.farm,
          location: ground.stallion.location,
          studFee: ground.stallion.studFee,
          studFeeOnFile: ground.stallion.studFeeOnFile,
        }
      : { name: fields.sire, studFee: STUD_FEE_NOT_ON_FILE, studFeeOnFile: false },
    saleComps: ground.saleComps,
    catalogPageOnFile: ground.catalog.textOnFile,
    notChecked: missing,
  };
}

function hipGeminiFacts(
  fields: Record<string, string | null>,
  stored: Awaited<ReturnType<typeof storedSaleHip>>,
  ground: Awaited<ReturnType<typeof loadHipAnalysisGround>>,
  saleId: string | null,
  catalogPageText?: string | null,
): HipGeminiFacts {
  const excerpt = ground.catalog.excerpt || catalogPageText || stored.catalogText || null;
  return {
    hipId: stored.hip?.id ? String(stored.hip.id) : null,
    saleId: stored.sale?.id ? String(stored.sale.id) : saleId,
    hipNumber: fields.hipNumber,
    saleName: fields.saleName,
    horseName: fields.horseName,
    sire: fields.sire,
    dam: fields.dam,
    damSire: fields.damSire,
    sex: fields.sex,
    color: fields.color,
    year: fields.year,
    consignor: fields.consignor,
    coveringSire: fields.coveringSire,
    foalingDate: ground.catalog.parsed?.foalingDate ?? null,
    nominations: ground.catalog.parsed?.flags?.length ? ground.catalog.parsed.flags.join(", ") : null,
    catalogExcerpt: excerpt,
    studFeeOnFile: ground.stallion.studFeeOnFile ? ground.stallion.studFee : null,
    stallionName: ground.stallion.name || fields.sire,
    stallionPlace: [ground.stallion.farm, ground.stallion.location].filter(Boolean).join(", ") || null,
    firstDamText: ground.catalog.firstDamText || null,
    secondDamText: ground.catalog.secondDamText || null,
    unracedOrYearling: ground.catalog.unracedOrYearling,
    saleCompsOnFile:
      ground.saleComps
        .slice(0, 6)
        .map((row) => `${row.saleName ?? "Sale"} ${row.saleYear ?? ""} $${row.price}`)
        .join("; ") || null,
  };
}

async function geminiHipAnswer(input: {
  user: User;
  fields: Record<string, string | null>;
  stored: Awaited<ReturnType<typeof storedSaleHip>>;
  ground: Awaited<ReturnType<typeof loadHipAnalysisGround>>;
  missing: string[];
  saleId: string | null;
  catalogPageText?: string | null;
  prepare?: () => Promise<HipGeminiFacts>;
}): Promise<Answer | null> {
  const facts = hipGeminiFacts(input.fields, input.stored, input.ground, input.saleId, input.catalogPageText);
  try {
    const hipKey = facts.hipId || `${facts.saleId ?? ""}:${facts.hipNumber ?? ""}`;
    if (hipAiPaywallOn() && hipKey) {
      rememberHipAiViewer({ id: input.user.id, emailVerified: input.user.emailVerified === true });
      const offer = await hipAiOffer(input.user.id, hipKey, facts.saleId ?? "");
      if (offer.paywall) {
        await noteHipAiEvent(input.user.id, "hip_ai_paywall_shown", hipKey);
        const instant = instantHipGeminiAnalysis(facts);
        const usage = await usageSnapshot(input.user, "sale_hip_analyze");
        return withUsage(
          {
            ...redactHipAiBody(geminiBody(instant, input.stored, input.ground, input.fields, input.missing, false)),
            jobStatus: "done",
            pendingSections: [],
            paywall: offer,
          },
          usage,
        );
      }
    }
    const cached = await readHipGeminiCache(facts);
    if (cached) {
      if (hipKey) await recordHipAiAnalysis(input.user.id, hipKey, true);
      if (hipAiPaywallOn() && hipKey) await settleHipAiSuccess(input.user.id, hipKey, facts.saleId ?? "");
      const usage = await usageSnapshot(input.user, "sale_hip_analyze");
      return withUsage(
        { ...geminiBody(cached, input.stored, input.ground, input.fields, input.missing, true), jobStatus: "done", pendingSections: [], paywall: hipAiPaywallOn() && hipKey ? await hipAiOffer(input.user.id, hipKey, facts.saleId ?? "") : undefined },
        usage,
      );
    }
    if (!hipGeminiSpendAvailable()) {
      const instant = instantHipGeminiAnalysis(facts);
      const usage = await usageSnapshot(input.user, "sale_hip_analyze");
      return withUsage(
        {
          ...geminiBody(instant, input.stored, input.ground, input.fields, input.missing, false),
          jobStatus: "done",
          pendingSections: [],
          source: "catalog",
          tryLater: hipGeminiTryLaterMessage(),
        },
        usage,
      );
    }
    if (!takeHipGeminiUserSlot(input.user.id)) {
      const instant = instantHipGeminiAnalysis(facts);
      const usage = await usageSnapshot(input.user, "sale_hip_analyze");
      return withUsage(
        { ...geminiBody(instant, input.stored, input.ground, input.fields, input.missing, false), jobStatus: "done", pendingSections: [], source: "catalog" },
        usage,
      );
    }
    const job = startHipAnalysisJob(input.user.id, facts, input.prepare);
    const usage = await usageSnapshot(input.user, "sale_hip_analyze");
    return withUsage(hipJobBody(job, input.stored, input.ground, input.fields, input.missing), usage);
  } catch (error) {
    if (error instanceof StayblzAiUnavailable || error instanceof BillingError) throw error;
    return null;
  }
}

function hipJobBody(
  job: HipAnalysisJobView,
  stored: Awaited<ReturnType<typeof storedSaleHip>>,
  ground: Awaited<ReturnType<typeof loadHipAnalysisGround>>,
  fields: Record<string, string | null>,
  missing: string[],
) {
  return {
    ...geminiBody(job.analysis, stored, ground, fields, missing, job.cached),
    jobId: job.jobId,
    jobStatus: job.jobStatus,
    pendingSections: job.pendingSections,
  };
}

const EMPTY_HIP_STORED = {
  hip: null,
  sale: null,
  salesHistory: [] as Row[],
  priorSales: [] as Row[],
  catalogText: "",
  catalogUrl: "",
  hipNum: null as number | null,
};

const EMPTY_HIP_GROUND = {
  catalog: {
    textOnFile: false,
    source: null,
    pageNumber: null,
    excerpt: "",
    parsed: null,
    firstDamText: "",
    secondDamText: "",
    subjectRaceText: "",
    tracksNamed: [] as string[],
    unracedOrYearling: false,
  },
  stallion: {
    stallionId: "",
    name: "",
    farm: null,
    location: null,
    region: null,
    feeCents: null,
    feeCurrency: null,
    feeTerms: null,
    studFee: "",
    studFeeOnFile: false,
  },
  saleComps: [],
};

export async function hipAnalysisJobStatus(user: User, jobId: string): Promise<Answer> {
  const job = readHipAnalysisJob(jobId, user.id);
  if (!job) return { status: 404, body: { error: "That hip analysis is no longer available. Try again.", code: "hip_job_missing" } };
  const body = {
    ...geminiBody(job.analysis, EMPTY_HIP_STORED, EMPTY_HIP_GROUND, {}, [], job.cached),
    jobId: job.jobId,
    jobStatus: job.jobStatus,
    pendingSections: job.pendingSections,
  };
  const hipKey = job.hipId;
  if (hipAiPaywallOn() && hipKey) rememberHipAiViewer({ id: user.id, emailVerified: user.emailVerified === true });
  if (hipKey && job.jobStatus === "done" && job.sectionsFound > 0) await recordHipAiAnalysis(user.id, hipKey, job.cached);
  if (hipAiPaywallOn() && hipKey && job.jobStatus === "done") {
    if (job.sectionsFound > 0) await settleHipAiSuccess(user.id, hipKey, job.saleId);
    else await refundHipAiFailure(user.id, hipKey);
  }
  if (job.jobStatus === "done" && job.sectionsFound > 0 && !job.cached) {
    job.cached = true;
    const usage = await meterStayblzAiRun(
      user,
      "sale_hip_analyze",
      { inputTokens: job.inputTokens, outputTokens: job.outputTokens },
      job.analysis.model,
    );
    return withUsage({ ...body, cached: false }, usage);
  }
  const usage = await usageSnapshot(user, "sale_hip_analyze");
  return withUsage(body, usage);
}

function regionMatches(row: Row, region: string) {
  const want = region.trim();
  const code = String(row.region ?? "");
  if (/^[A-Za-z]{2}(-[A-Za-z]{2})?$/.test(want)) {
    const left = want.toUpperCase();
    const right = code.toUpperCase();
    return right === left || right.startsWith(`${left}-`) || left.startsWith(`${right}-`);
  }
  return `${row.location ?? ""} ${row.farm ?? ""} ${code}`.toLowerCase().includes(want.toLowerCase());
}

type StallionCandidate = {
  stallionId: string;
  name: string;
  breed: string | null;
  feeCents: number;
  region: string | null;
  location: string | null;
  farm: string | null;
  sire: string | null;
  dam: string | null;
  damSire: string | null;
  availability: string | null;
};

function mareOnFile(bundle: Awaited<ReturnType<typeof loadHorses>>, horseId: string | null, mareName: string | null) {
  if (horseId) {
    const found = findHorse(bundle, horseId);
    if (found) return found;
  }
  if (!mareName) return null;
  const want = foldHorseName(mareName);
  const hits = [...bundle.horses, ...bundle.stableHorses].filter((horse) => foldHorseName(horse.name) === want);
  hits.sort((a, b) => Number(!!b.sire) + Number(!!b.damSire) - (Number(!!a.sire) + Number(!!a.damSire)) || a.id.localeCompare(b.id));
  return hits[0] ?? null;
}

function rankCandidates(candidates: StallionCandidate[], mareSire: string | null) {
  const want = mareSire ? foldHorseName(mareSire) : "";
  return [...candidates].sort((a, b) => {
    const nickA = want && a.damSire && foldHorseName(a.damSire) === want ? 0 : 1;
    const nickB = want && b.damSire && foldHorseName(b.damSire) === want ? 0 : 1;
    return nickA - nickB || a.feeCents - b.feeCents || a.name.localeCompare(b.name) || a.stallionId.localeCompare(b.stallionId);
  });
}

function matchFromCandidate(found: StallionCandidate, fit: number | null, reasoning: string) {
  return {
    stallionId: found.stallionId,
    stallionName: found.name,
    name: found.name,
    studFee: found.feeCents / 100,
    feeCents: found.feeCents,
    farmName: found.farm || found.location || null,
    farm: found.farm,
    region: found.region,
    fitScore: fit,
    reasoning,
    reason: reasoning,
  };
}

function deterministicMatches(candidates: StallionCandidate[], mareSire: string | null) {
  return rankCandidates(candidates, mareSire)
    .slice(0, 8)
    .map((found, index) => {
      const nick = mareSire && found.damSire && foldHorseName(found.damSire) === foldHorseName(mareSire);
      const reasoning = nick
        ? `${found.name} is a published stallion on file. His dam's sire matches this mare's sire.`
        : `${found.name} is a published stallion on file within the facts given.`;
      return matchFromCandidate(found, Math.max(40, 90 - index * 5), reasoning);
    });
}

export async function listAiMares(user: User) {
  const bundle = await loadHorses(user.id);
  const ranked = [...bundle.horses, ...bundle.stableHorses].sort(
    (a, b) => Number(!!b.sire) + Number(!!b.damSire) - (Number(!!a.sire) + Number(!!a.damSire)) || a.id.localeCompare(b.id),
  );
  const seenId = new Set<string>();
  const seenName = new Set<string>();
  const mares = [];
  for (const horse of ranked) {
    if (isPlaceholderHorseName(horse.name)) continue;
    if (horse.sex && !isMareSex(horse.sex)) continue;
    const name = foldPickerName(horse.name);
    if (!name || seenId.has(horse.id) || seenName.has(name)) continue;
    seenId.add(horse.id);
    seenName.add(name);
    mares.push({
      id: horse.id,
      key: horse.id,
      name: horse.name,
      breed: horse.breed,
      sex: horse.sex,
      sire: horse.sire,
      dam: horse.dam,
      damSire: horse.damSire,
      broodmareSire: horse.damSire,
    });
  }
  mares.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { mares, horses: mares };
}

export async function stallionMatch(user: User, body: Row): Promise<Answer> {
  const mareNameGiven = text(body.mareName ?? body.mare, 80);
  const stallionName = text(body.stallionName ?? body.stallion, 80);
  const horseId = typeof body.horseId === "string" && isUuid(body.horseId) ? body.horseId : null;
  if (!mareNameGiven && !stallionName && !horseId) return BAD("Name the mare.", "mare_required");
  const feeGiven = body.maxStudFee != null && body.maxStudFee !== "";
  const maxStudFee = feeGiven ? Number(body.maxStudFee) : null;
  if (feeGiven && (!Number.isInteger(maxStudFee) || maxStudFee! < 0 || maxStudFee! > 10_000_000)) return BAD("Enter a stud-fee budget in dollars.", "stud_fee_required");
  const region = optionalText(body.region, 80);
  const breed = optionalText(body.breed, 40);
  const bundle = await loadHorses(user.id);
  const storedMare = mareOnFile(bundle, horseId, mareNameGiven);
  const mareName = storedMare?.name || mareNameGiven;
  const mareSire = optionalText(storedMare?.sire, 80) ?? optionalText(body.mareSire ?? body.sire, 80);
  const mareDamSire = optionalText(storedMare?.damSire, 80) ?? optionalText(body.mareDamSire ?? body.damSire ?? body.broodmareSire, 80);
  const published = await tableRows("stallions", () =>
    supabase
      .from("stallions")
      .select("id,name,breed,location,region,farm,fee_cents,fee_currency,fee_terms,availability,status,pedigree,season_year")
      .eq("status", "published")
      .limit(200),
  );
  const cap = maxStudFee == null ? null : maxStudFee * 100;
  let privateFees = 0;
  let outsideBudget = 0;
  let outsideRegion = 0;
  const candidates: StallionCandidate[] = [];
  for (const row of published) {
    if (stallionName && String(row.name ?? "").toLowerCase() !== stallionName.toLowerCase()) continue;
    if (breed && !String(row.breed ?? "").toLowerCase().includes(breed.toLowerCase()) && breed.toLowerCase() !== "tb") continue;
    if (row.fee_cents == null) {
      privateFees += 1;
      continue;
    }
    if (cap != null && Number(row.fee_cents) > cap) {
      outsideBudget += 1;
      continue;
    }
    if (region && !regionMatches(row, region)) {
      outsideRegion += 1;
      continue;
    }
    const pedigree = row.pedigree && typeof row.pedigree === "object" ? row.pedigree : {};
    candidates.push({
      stallionId: String(row.id),
      name: String(row.name ?? ""),
      breed: row.breed ?? null,
      feeCents: Number(row.fee_cents),
      region: row.region ?? null,
      location: row.location ?? null,
      farm: row.farm || null,
      sire: pedigree.s || null,
      dam: pedigree.d || null,
      damSire: pedigree.ds || null,
      availability: row.availability ?? null,
    });
  }
  const ranked = rankCandidates(candidates, mareSire);
  const { json, usage } = await runStayblzAi(
    user,
    "stallion_match",
    "Choose matches only from candidates. Do not add a stallion that is not in that list. If candidates is not empty, return at least one match from that list. JSON: { matches: [{ stallionId: string, stallionName: string, fitScore: integer, reasoning: string }], summary: string, reasoning: string, notChecked: string[] }. fitScore is 0 to 100 from the facts given.",
    {
      mare: {
        name: mareName,
        sire: mareSire,
        damSire: mareDamSire,
        broodmareSire: mareDamSire,
      },
      stallionNamed: stallionName,
      maxStudFeeDollars: maxStudFee,
      region,
      goals: optionalText(body.goals, 1000),
      candidates: ranked.slice(0, 40),
    },
  );
  const byId = new Map(ranked.map((row) => [String(row.stallionId), row]));
  const byName = new Map(ranked.map((row) => [foldHorseName(String(row.name ?? "")), row]));
  const raw = Array.isArray(json.matches) ? json.matches : [];
  const seen = new Set<string>();
  const matches = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = String((item as Row).stallionId ?? (item as Row).id ?? "");
    const named = foldHorseName(String((item as Row).stallionName ?? (item as Row).name ?? ""));
    const found = byId.get(id) ?? (named ? byName.get(named) : undefined);
    if (!found || seen.has(found.stallionId)) continue;
    seen.add(found.stallionId);
    const reasoning = reasoningText((item as Row).reasoning ?? (item as Row).reason);
    matches.push(matchFromCandidate(found, fitScore((item as Row).fitScore), reasoning));
  }
  const dropped = raw.length > matches.length;
  if (!matches.length && ranked.length) matches.push(...deterministicMatches(ranked, mareSire));
  matches.sort((a, b) => (b.fitScore ?? -1) - (a.fitScore ?? -1) || a.name.localeCompare(b.name) || a.stallionId.localeCompare(b.stallionId));
  const gaps = [
    privateFees ? "private stud fees" : "",
    outsideBudget ? "stallions above the stud-fee budget" : "",
    maxStudFee == null ? "Max stud fee" : "",
    mareName ? "" : "mare",
    stallionName && !ranked.length ? "that stallion is not a published stallion on file" : "",
    outsideRegion ? "stallions outside that region" : "",
    dropped ? "a name that is not a published stallion on file" : "",
    "vet",
    "sales",
    mareSire ? "" : "Mare sire",
    mareDamSire ? "" : "Broodmare sire",
  ].filter(Boolean);
  const reasoning = typeof json.reasoning === "string" ? json.reasoning.trim() : typeof json.summary === "string" ? json.summary.trim() : "";
  const summary =
    typeof json.summary === "string" && json.summary.trim()
      ? json.summary.trim()
      : reasoning || (matches.length ? `${matches[0].name} is a published stallion on file for this mare.` : "No published stallion on file fits the facts given.");
  if (!summary) throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  return withUsage({ matches, reasoning: reasoning || summary, summary, notChecked: mergeNotes(json.notChecked, gaps) }, usage);
}

function briefingTimeout(ms: number) {
  return new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error("briefing_timeout")), ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

async function storedBriefingAnswer(user: User, input: {
  horseName: string | null;
  trackName: string;
  raceDate: string;
  raceNumber: number;
  mode: "pre_race" | "post_race";
}): Promise<Answer> {
  try {
    const built = await Promise.race([
      buildStoredRaceBriefing(user, input),
      briefingTimeout(BRIEFING_STORED_TIMEOUT_MS),
    ]);
    return withUsage(
      {
        headline: built.headline,
        briefing: built.briefing,
        summary: built.summary,
        markdown: built.markdown,
        raceOverview: built.raceOverview,
        projectedOrder: built.projectedOrder,
        runners: built.runners,
        betStructures: built.betStructures,
        disclosure: built.disclosure,
        sections: built.sections,
        modelTrackRecord: built.modelTrackRecord,
        angles: built.angles,
        keyContenders: built.keyContenders,
        paceScenario: built.paceScenario,
        valueAngles: built.valueAngles,
        watchouts: ["Live search unavailable — showing Stayblz data"],
        fallback: true,
        source: "stored_facts",
        fallbackNote: built.fallbackNote,
        factsOnly: true,
        cached: false,
        degraded: true,
        notice: "Live search unavailable — showing Stayblz data",
        storedRace: built.storedRace,
      },
      built.usage,
    );
  } catch {
    const usage = await usageSnapshot(user, "race_briefing").catch(() => null);
    const body = {
      headline: `${input.trackName} race ${input.raceNumber} — stored-fact briefing`,
      briefing: "Live briefing unavailable, and the stored race card could not be read in time.",
      summary: "Live briefing unavailable, and the stored race card could not be read in time.",
      markdown: "Live briefing unavailable, and the stored race card could not be read in time.",
      fallback: true,
      source: "stored_facts",
      degraded: true,
      notice: "Live search unavailable — showing Stayblz data",
      factsOnly: true,
    };
    return usage ? withUsage(body, usage) : { status: 200, body };
  }
}

export async function raceBriefing(user: User, body: Row): Promise<Answer> {
  // Stay well under the 25s API timeout. A hung stored read falls back inside 3s; a slow model still falls back before the gateway.
  const budgetMs = Math.min(
    BRIEFING_STORED_TIMEOUT_MS + BRIEFING_TOTAL_TIMEOUT_MS + BRIEFING_FALLBACK_TIMEOUT_MS,
    BRIEFING_GATEWAY_TIMEOUT_MS - 1_000,
  );
  try {
    return await Promise.race([
      raceBriefingWork(user, body),
      briefingTimeout(budgetMs),
    ]);
  } catch (error) {
    if (error instanceof Error && error.message === "briefing_timeout") {
      const trackName = text(body.trackName ?? body.track, 80);
      const raceDate = text(String(body.raceDate ?? body.date ?? "").slice(0, 10), 10);
      const raceNumber = Number(body.raceNumber ?? body.race_number);
      const mode = body.mode === "pre_race" || body.mode === "post_race" ? body.mode : "pre_race";
      if (trackName && raceDate && Number.isInteger(raceNumber)) {
        return storedBriefingAnswer(user, {
          horseName: text(body.horseName ?? body.horse, 80),
          trackName,
          raceDate,
          raceNumber,
          mode,
        });
      }
    }
    throw error;
  }
}

async function raceBriefingWork(user: User, body: Row): Promise<Answer> {
  const horseGiven = (body.horseName ?? body.horse) != null && String(body.horseName ?? body.horse).trim() !== "";
  const horseName = horseGiven ? text(body.horseName ?? body.horse, 80) : null;
  const trackName = text(body.trackName ?? body.track, 80);
  const raceDate = text(String(body.raceDate ?? body.date ?? "").slice(0, 10), 10);
  const raceNumber = Number(body.raceNumber ?? body.race_number);
  const mode = body.mode === "pre_race" || body.mode === "post_race" ? body.mode : body.mode == null || body.mode === "" ? "pre_race" : null;
  if ((horseGiven && !horseName) || !trackName || !raceDate || !/^\d{4}-\d{2}-\d{2}$/.test(raceDate) || !Number.isInteger(raceNumber) || raceNumber < 1 || raceNumber > 99 || !mode) {
    return BAD("Name the track, date, race number, and whether this is pre_race or post_race. A horse name, when given, has to be 80 characters or fewer.", "race_required");
  }
  const form = sanitizeForm(body.form ?? body.race);
  const factsOnly = body.factsOnly === true || body.facts_only === true;
  let preloadedRace: Awaited<ReturnType<typeof loadStoredRace>> | undefined;
  try {
    preloadedRace = await Promise.race([
      loadStoredRace(trackName, raceDate, raceNumber),
      briefingTimeout(BRIEFING_STORED_TIMEOUT_MS),
    ]);
  } catch {
    const usage = await usageSnapshot(user, "race_briefing").catch(() => null);
    const body = {
      headline: `${trackName} race ${raceNumber} — stored-fact briefing`,
      briefing: "Live briefing unavailable, and the stored race card could not be read in time.",
      summary: "Live briefing unavailable, and the stored race card could not be read in time.",
      markdown: "Live briefing unavailable, and the stored race card could not be read in time.",
      fallback: true,
      source: "stored_facts",
      degraded: true,
      notice: "Live search unavailable — showing Stayblz data",
      factsOnly: true,
    };
    return usage ? withUsage(body, usage) : { status: 200, body };
  }
  let horse: { name: string; source?: string; id: string } | null = null;
  let records: unknown[] = [];
  try {
    const bundle = horseName
      ? await Promise.race([loadHorses(user.id), briefingTimeout(BRIEFING_STORED_TIMEOUT_MS)])
      : { horses: [], stableHorses: [], stableIds: [] };
    horse = horseName ? [...bundle.horses, ...bundle.stableHorses].find((item) => item.name.toLowerCase() === horseName.toLowerCase()) ?? null : null;
    records = horse && horse.source === "owner" ? await recordsFor(horse.id) : [];
  } catch {
    horse = null;
    records = [];
  }
  const briefingInput = {
    horseName,
    trackName,
    raceDate,
    raceNumber,
    mode,
    form,
    horseOnFile: horse,
    recordsOnFile: records,
    factsOnly,
    storedRace: preloadedRace,
  };
  let built: Awaited<ReturnType<typeof buildRaceBriefing>>;
  try {
    built = await Promise.race([
      buildRaceBriefing(user, briefingInput),
      briefingTimeout(BRIEFING_TOTAL_TIMEOUT_MS),
    ]);
  } catch {
    return storedBriefingAnswer(user, { horseName, trackName, raceDate, raceNumber, mode });
  }
  const storedRace = built.storedRace;
  const gaps = [
    horseName ? (horse ? "" : "this horse is not on the member's horses") : "no horse was named",
    storedRace ? "" : "race card on file",
    storedRace?.runners.length ? "" : "runners on file",
    records.length ? "" : "race records on file",
    built.pastPerformancesOnFile ? "" : "past performances are not on file yet",
    built.morningLineOnFile ? "" : "morning-line odds are not on file yet",
    form ? "" : mode === "post_race" ? "chart or result" : "",
    built.publicSearchUsed ? "" : "public web search",
    "vet",
    built.runners.some((runner) => runner.history.sales.length) ? "" : "sales",
  ].filter(Boolean);
  const watchouts = mergeNotes(built.modelWatchouts, [
    built.pastPerformancesOnFile ? "" : "Past performances are not on file yet.",
    built.morningLineOnFile ? "" : "Morning-line odds are not on file yet.",
    storedRace ? "" : "This race card is not on file yet.",
  ]);
  return withUsage(
    {
      headline: built.headline,
      briefing: built.briefing,
      summary: built.summary,
      markdown: built.markdown,
      raceOverview: built.raceOverview,
      projectedOrder: built.projectedOrder,
      runners: built.runners,
      betStructures: built.betStructures,
      disclosure: built.disclosure,
      sections: built.sections,
      modelTrackRecord: built.modelTrackRecord,
      angles: built.angles,
      keyContenders: built.keyContenders,
      paceScenario: built.paceScenario,
      valueAngles: built.valueAngles,
      watchouts,
      fallback: built.fallback,
      source: built.source,
      fallbackNote: built.fallbackNote,
      factsOnly: built.factsOnly,
      cached: built.cached,
      degraded: !!built.fallback,
      notice: built.fallback ? "Live search unavailable — showing Stayblz data" : null,
      storedRace: storedRace
        ? {
            trackName: storedRace.trackName,
            raceDate: storedRace.raceDate,
            raceNumber: storedRace.raceNumber,
            raceName: storedRace.raceName,
            surface: storedRace.surface,
            distance: storedRace.distance,
            purse: storedRace.purse,
            claimingPrice: storedRace.claimingPrice,
            postTime: storedRace.postTime,
            postTimeLocal: built.postTimeLocal,
            timezone: storedRace.timezone,
            trackCondition: storedRace.trackCondition,
            conditions: storedRace.conditions,
            runners: storedRace.runners,
          }
        : null,
      notChecked: mergeNotes(built.modelNotChecked, gaps),
    },
    built.usage,
  );
}

function sanitizeForm(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, item] of Object.entries(value as Row).slice(0, 40)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key)) continue;
    if (item == null || typeof item === "boolean") out[key] = item;
    else if (typeof item === "number" && Number.isFinite(item)) out[key] = item;
    else if (typeof item === "string") out[key] = item.slice(0, 500);
  }
  return Object.keys(out).length ? out : null;
}

function invoiceStableId(body: Row, memberships: string[]) {
  const requested = typeof body.stableId === "string" && isUuid(body.stableId) ? body.stableId : null;
  if (requested) return memberships.includes(requested) ? requested : null;
  return memberships.length === 1 ? memberships[0] : null;
}

export async function invoiceDraft(user: User, body: Row): Promise<Answer> {
  const note = text(body.note, 4000);
  if (!note) return BAD("Add the barn note to turn into a draft.", "note_required");
  const clientName = optionalText(body.clientName, 120);
  const horseName = optionalText(body.horseName, 80);
  const bundle = await loadHorses(user.id);
  const stableId = invoiceStableId(body, bundle.stableIds);
  const horses = [...bundle.horses, ...bundle.stableHorses].map((horse) => ({ id: horse.id, name: horse.name }));
  const clients = stableId ? await loadBarnClients([stableId]) : [];
  const horse = matchNamed(horses, horseName, note);
  const suggested = clientName ?? suggestedBillToName(note);
  const client = matchNamed(clients, suggested, note);
  let json: Record<string, unknown>;
  let usage: RunUsage;
  try {
    const completed = await runStayblzAi(
      user,
      "invoice_draft",
      "Draft invoice lines from the note. Integer cents only. Do not invent prices. JSON only.",
      { note },
      { timeoutMs: 8000, jsonSchema: INVOICE_DRAFT_SCHEMA },
    );
    json = completed.json;
    usage = completed.usage;
  } catch (error) {
    if (error instanceof StayblzAiUnavailable) {
      throw new StayblzAiUnavailable(
        "invoice_draft_unavailable",
        "Stayblz AI is temporarily unavailable, so the invoice draft couldn't be generated. You can create the invoice manually.",
      );
    }
    throw error;
  }
  const items = [];
  const raw = Array.isArray(json.items) ? json.items : [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const description = text((item as Row).description, 200);
    const quantity = Number((item as Row).quantity);
    const unitPriceCents = invoiceCents(item as Row);
    const rawCategory = String((item as Row).category ?? "");
    const category = (INVOICE_CATEGORIES as readonly string[]).includes(rawCategory) ? rawCategory : "other";
    if (!description || !Number.isFinite(quantity) || quantity <= 0 || quantity > 10000) continue;
    if (unitPriceCents == null || unitPriceCents < -100_000_000 || unitPriceCents > 100_000_000) continue;
    if (category !== "credit" && unitPriceCents < 0) continue;
    const totalCents = Math.round(quantity * unitPriceCents);
    items.push({ description, quantity, unitCents: unitPriceCents, unitPriceCents, totalCents, category });
    if (items.length >= 40) break;
  }
  const clientMessageDraft = typeof json.clientMessageDraft === "string" ? json.clientMessageDraft.trim().slice(0, 2000) : "";
  return withUsage(
    {
      items,
      summary: clientMessageDraft,
      clientMessageDraft,
      horseId: horse?.id ?? null,
      horseName: horse?.name ?? horseName,
      clientId: client?.id ?? null,
      clientName: client?.name ?? null,
      suggestedClientName: client ? null : suggested,
      draft: true,
      sent: false,
      requiresOwnerApproval: true,
      notChecked: mergeNotes(json.notChecked, [horses.length ? "" : "Horses on file", "this draft was not sent", "prices the note did not state"].filter(Boolean)),
    },
    usage,
  );
}

function horseFromCommunity(horse: Row) {
  const race = horse.raceData && typeof horse.raceData === "object" ? horse.raceData : null;
  return {
    id: String(horse.id),
    source: "community" as const,
    name: String(horse.name ?? ""),
    breed: horse.breed || null,
    sex: horse.sex || null,
    foaledYear: horse.foaledYear ?? null,
    color: horse.color || null,
    sire: horse.sire || null,
    dam: horse.dam || null,
    damSire: horse.damSire || null,
    status: horse.status || null,
    trainer: horse.trainer || null,
    location: horse.location || null,
    ownershipLabel: horse.registryDocumented ? "Registry papers on file" : papersLabel(horse.ownershipStatus),
    description: typeof horse.description === "string" && horse.description.trim() ? horse.description.trim().slice(0, 500) : null,
    formfavName: race?.name || null,
    formfavCode: race?.code || null,
  };
}

async function raceLinkFor(horseId: string) {
  const row = await tableRows("owner_horses", () =>
    supabase.from("owner_horses").select("id,formfav_name,formfav_code").eq("id", horseId).limit(1),
  );
  const horse = row[0];
  if (!horse) return { formfavName: null as string | null, formfavCode: null as string | null };
  return {
    formfavName: typeof horse.formfav_name === "string" && horse.formfav_name.trim() ? horse.formfav_name.trim() : null,
    formfavCode: typeof horse.formfav_code === "string" && horse.formfav_code.trim() ? horse.formfav_code.trim() : null,
  };
}

async function ownedListingHorse(userId: string, horseId: string) {
  const rows = await tableRows("owner_horses", () =>
    supabase
      .from("owner_horses")
      .select("id,name,breed,sex,foaled_year,color,sire,dam,dam_sire,status,trainer,location,description,ownership_status,formfav_name,formfav_code")
      .eq("id", horseId)
      .eq("owner_id", userId)
      .limit(1),
  );
  const row = rows[0];
  if (!row) return null;
  const records = await recordsFor(horseId);
  return {
    horse: {
      ...horseFromOwner(row),
      formfavName: typeof row.formfav_name === "string" && row.formfav_name.trim() ? row.formfav_name.trim() : null,
      formfavCode: typeof row.formfav_code === "string" && row.formfav_code.trim() ? row.formfav_code.trim() : null,
    },
    records,
  };
}

async function visibleListingHorse(userId: string, horseId: string) {
  const owned = await ownedListingHorse(userId, horseId);
  if (owned) return owned;
  const bundle = await loadHorses(userId);
  const onFile = findHorse(bundle, horseId);
  if (onFile) {
    const link = onFile.source === "owner" ? await raceLinkFor(onFile.id) : { formfavName: null, formfavCode: null };
    const records = onFile.source === "owner" ? await recordsFor(onFile.id) : [];
    return { horse: { ...onFile, ...link }, records };
  }
  const community = await loadCommunityHorse(userId, horseId);
  if (!community) return null;
  const horse = horseFromCommunity(community as Row);
  const records = Array.isArray((community as Row).records)
    ? ((community as Row).records as Row[]).slice(0, 12).map((row) => ({
        raceDate: row.raceDate ?? row.race_date ?? null,
        track: row.track ?? null,
        raceName: row.raceName ?? row.race_name ?? null,
        finish: row.finish ?? null,
        fieldSize: row.fieldSize ?? row.field_size ?? null,
        earningsCents: Number(row.earningsCents ?? row.earnings_cents ?? 0),
      }))
    : await recordsFor(horse.id);
  return { horse, records };
}

function listingFormat(kind: string): ListingDraftFormat | null {
  if (kind === "sale_listing" || kind === "listing" || kind === "sale") return "sale_listing";
  if (kind === "syndicate_update" || kind === "syndicate" || kind === "update" || kind === "feed" || kind === "horse_update" || kind === "feed_draft") return "syndicate_update";
  if (kind === "share_post" || kind === "share") return "share_post";
  return null;
}

function draftFactsFrom(
  format: ListingDraftFormat,
  onFile: Row | null,
  entered: ReturnType<typeof enteredListingFacts>,
  records: Array<{ raceDate?: unknown; track?: unknown; raceName?: unknown; finish?: unknown }>,
  publicFacts: PublicFactsResult,
): ListingDraftFacts {
  const foaledYear = entered.foaledYear ?? (typeof onFile?.foaledYear === "number" ? onFile.foaledYear : null);
  return {
    format,
    name: String(entered.name ?? onFile?.name ?? ""),
    breed: entered.breed ?? onFile?.breed ?? publicFacts.profileFields.breed ?? null,
    sex: entered.sex ?? onFile?.sex ?? publicFacts.profileFields.sex ?? null,
    color: entered.color ?? onFile?.color ?? publicFacts.profileFields.color ?? null,
    age: entered.age ?? (foaledYear != null ? Math.max(0, new Date().getUTCFullYear() - foaledYear) : null),
    foaledYear,
    sire: entered.sire ?? onFile?.sire ?? publicFacts.profileFields.sire ?? null,
    dam: entered.dam ?? onFile?.dam ?? publicFacts.profileFields.dam ?? null,
    damSire: entered.damSire ?? onFile?.damSire ?? publicFacts.profileFields.damSire ?? null,
    location: entered.location ?? onFile?.location ?? publicFacts.profileFields.location ?? null,
    price: entered.price,
    trainer: entered.trainer ?? onFile?.trainer ?? publicFacts.profileFields.trainer ?? null,
    status: entered.status ?? onFile?.status ?? null,
    description: entered.description ?? onFile?.description ?? null,
    category: entered.category,
    discipline: entered.discipline,
    height: entered.height,
    notes: entered.notes,
    careerRecord: publicFacts.careerRecord,
    careerEarnings: publicFacts.careerEarnings,
    latestRace: latestRaceText(records.length ? records : publicFacts.records),
  };
}

async function listingPublicFacts(
  query: Parameters<typeof loadPublicHorseFacts>[0],
  deadline: number,
): Promise<PublicFactsResult> {
  try {
    return await withDeadline(loadPublicHorseFacts(query), Math.max(50, remainingMs(deadline)), "listing_facts_timeout");
  } catch {
    return loadPublicHorseFacts({ name: "" });
  }
}

async function draftListingModel(
  user: User,
  instructions: string,
  facts: unknown,
  timeoutMs: number,
): Promise<{ json: Row; usage: RunUsage }> {
  if (listingGeminiKey()) {
    const status = await loadStatus(user);
    assertAccess(status);
    const gemini = await draftListingWithGemini(`${GUARDRAILS} ${instructions}`, facts, timeoutMs);
    if (gemini) {
      const usage = await meterStayblzAiRun(user, "listing_writer", gemini, gemini.model);
      return { json: gemini.json, usage };
    }
  }
  return runStayblzAi(user, "listing_writer", instructions, facts, { timeoutMs });
}

export async function listingWriter(user: User, body: Row): Promise<Answer> {
  const deadline = Date.now() + listingWriterTimeoutMs();
  try {
    return await withDeadline(writeListingDraft(user, body, deadline), listingWriterTimeoutMs(), "listing_timeout");
  } catch (error) {
    if (error instanceof StayblzAiUnavailable) throw error;
    const entered = enteredListingFacts(body);
    const name = entered.name;
    if (!name && !(typeof body.horseId === "string" && isUuid(body.horseId))) {
      throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
    }
    const format = listingFormat(String(body.format ?? body.kind ?? "listing").trim().toLowerCase().replace(/-/g, "_")) ?? "sale_listing";
    const facts = draftFactsFrom(format, null, { ...entered, name: entered.name ?? name }, [], await loadPublicHorseFacts({ name: "" }));
    const draft = fallbackListingDraft(facts);
    const usage = await withDeadline(usageSnapshot(user, "listing_writer"), 2_000, "listing_usage_timeout");
    return withUsage(
      {
        title: facts.name || "Stayblz draft",
        body: draft,
        summary: draft,
        description: draft,
        highlights: [],
        facts: [],
        sources: [],
        raceHistory: [],
        suggestedBio: null,
        referenceLinks: [],
        breeder: null,
        foaledIn: null,
        foalingDate: null,
        careerRecord: null,
        careerEarnings: null,
        peakSpeedFigure: null,
        fallback: true,
        notChecked: listingMissingFields(facts),
      },
      usage,
    );
  }
}

async function writeListingDraft(user: User, body: Row, deadline: number): Promise<Answer> {
  // An owner, admin, or typed horse name does not need a stable. Blank means use that horse's owner.
  if (omittedStableId(body.stableId)) delete body.stableId;
  if (omittedStableId(body.stable_id)) delete body.stable_id;
  if (omittedStableId(body.stable)) delete body.stable;
  const kind = String(body.format ?? body.kind ?? "").trim().toLowerCase().replace(/-/g, "_");
  const format = listingFormat(kind);
  if (!format) return BAD("Choose sale_listing, syndicate_update, update, or share_post.", "format_required");
  const entered = enteredListingFacts(body);
  const typedOverride = enteredListingOverride(entered);
  const horseId = typeof body.horseId === "string" && isUuid(body.horseId) ? body.horseId : null;
  const visible = horseId ? await withDeadline(visibleListingHorse(user.id, horseId), Math.max(50, remainingMs(deadline)), "listing_horse_timeout") : null;
  const onFile = visible?.horse ?? null;
  if (!onFile && !entered.name) {
    if (body.horseId != null && body.horseId !== "") return BAD("That horse was not found.", "horse_not_found", 404);
    return BAD("Choose a horse or enter the horse's name.", "horse_required");
  }
  const records = visible?.records ?? [];
  const earningsOnFile = records.reduce((sum, row) => sum + row.earningsCents, 0);
  const identityName = entered.name ?? onFile?.name ?? "";
  const identitySire = entered.sire ?? onFile?.sire ?? null;
  const identityDam = entered.dam ?? onFile?.dam ?? null;
  const publicFacts = await listingPublicFacts(
    {
      name: String(identityName),
      sire: identitySire,
      dam: identityDam,
      year: entered.foaledYear ?? onFile?.foaledYear ?? null,
      breed: entered.breed ?? onFile?.breed ?? null,
      formfavName: onFile && "formfavName" in onFile ? (onFile as Row).formfavName : optionalText(body.formfavName ?? body.formfav_name, 120),
      formfavCode: onFile && "formfavCode" in onFile ? (onFile as Row).formfavCode : optionalText(body.formfavCode ?? body.formfav_code, 20),
    },
    deadline,
  );
  const facts = draftFactsFrom(format, onFile, entered, records, publicFacts);
  const fallback = fallbackListingDraft(facts);
  let json: Row = {};
  let usage: RunUsage;
  let fallbackUsed = false;
  try {
    const modeled = await draftListingModel(
      user,
      listingDraftPrompt(format),
      {
        format,
        facts,
        onFile: onFile ? { ...onFile, records, earningsCentsOnFile: records.length ? earningsOnFile : null } : null,
        enteredByMember: onFile && !typedOverride ? null : entered,
        publicFacts: publicFacts.facts,
        raceHistory: publicFacts.raceHistory,
        suggestedBio: publicFacts.suggestedBio,
        referenceLinks: publicFacts.referenceLinks,
      },
      listingModelTimeoutMs(remainingMs(deadline)),
    );
    json = modeled.json;
    usage = modeled.usage;
  } catch (error) {
    if (!(error instanceof StayblzAiUnavailable) || (error.code !== "ai_unavailable" && error.code !== "ai_not_configured")) throw error;
    fallbackUsed = true;
    usage = await usageSnapshot(user, "listing_writer");
  }
  const parsed = parseListingModelDraft(json, facts.name);
  const title = parsed.title || facts.name;
  let draft = parsed.body;
  if (!draft || listingDraftOmitsFacts(draft, facts)) {
    draft = fallback;
    fallbackUsed = true;
  }
  draft = draft.slice(0, 2000);
  if (!title || !draft) throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  const gaps = [
    ...listingMissingFields(facts),
    records.length || publicFacts.records.length ? "" : "race records on file",
    "vet",
    publicFacts.facts.some((fact) => /sale/i.test(fact.label)) ? "" : "sales",
    onFile?.ownershipLabel ? "" : "registry papers",
    fallbackUsed ? "Stayblz AI used the facts on file for this draft" : "",
  ].filter(Boolean);
  const highlights = [...new Set([...stringList(json.highlights), ...publicFacts.highlights])].slice(0, 12);
  if (/\(wyoming bred\)/i.test(facts.name) && !highlights.some((line) => /wyoming bred/i.test(line))) highlights.unshift("Wyoming Bred");
  return withUsage(
    {
      title,
      body: draft,
      summary: draft,
      description: draft,
      highlights: highlights.slice(0, 12),
      facts: publicFacts.facts,
      sources: publicFacts.sources,
      raceHistory: publicFacts.raceHistory,
      suggestedBio: publicFacts.suggestedBio,
      referenceLinks: publicFacts.referenceLinks,
      breeder: publicFacts.breeder,
      foaledIn: publicFacts.foaledIn,
      foalingDate: publicFacts.foalingDate,
      careerRecord: publicFacts.careerRecord,
      careerEarnings: publicFacts.careerEarnings,
      peakSpeedFigure: publicFacts.peakSpeedFigure,
      fallback: fallbackUsed,
      notChecked: mergeNotes([], gaps),
    },
    usage,
  );
}

export async function claimingValue(user: User, body: Row): Promise<Answer> {
  const entryId = typeof body.entryId === "string" && isUuid(body.entryId) ? body.entryId : null;
  const horseId = optionalText(body.horseId ?? body.horse_id, 400);
  const horseName = optionalText(body.horseName ?? body.horse, 200);
  const raceDate = optionalText(body.raceDate, 10);
  const trackName = optionalText(body.trackName, 120);
  if (!entryId && !horseId && !horseName) return BAD("Choose the horse.", "horse_required");
  assertAccess(await loadStatus(user));
  const profile = await loadClaimValueProfile({ entryId, horseId, horseName, raceDate, trackName });
  if (!profile) return BAD("That horse has no saved claiming value.", "claim_value_not_stored", 404);
  if (profile.unavailable) throw new StayblzAiUnavailable("claim_value_unavailable", "Claiming value isn't ready yet.");
  if (!profile.stored || !profile.entries.length) return BAD("That horse has no saved claiming value.", "claim_value_not_stored", 404);
  const entry = profile.entries[0];
  const storedFacts = {
    horseName: profile.horseName,
    nameLine: profile.nameLine,
    pedigree: profile.pedigree,
    sex: profile.sex,
    sexLine: profile.sexLine,
    breedingFutureLabel: profile.breedingFutureLabel,
    gelding: profile.gelding,
    age: profile.age,
    raceDate: entry.raceDate,
    trackName: entry.trackName,
    raceNumber: entry.raceNumber,
    claimingPrice: entry.claimingPrice,
    ownBlackType: entry.ownBlackType.text,
    firstDamBlackType: entry.firstDamBlackType.text,
    record: entry.record,
    earningsUsd: entry.earningsUsd,
    earningsToTag: entry.earningsToTag,
    earningsComparedWithTag: entry.earningsComparedWithTag,
    salesHistory: entry.salesHistory,
    saleToTag: entry.saleToTag,
    saleComparedWithTag: entry.saleComparedWithTag,
    whyValue: entry.whyValue,
    riskFlags: entry.riskFlags,
    scratched: entry.scratched,
    alsoEligible: entry.alsoEligible,
    longLayoff: entry.longLayoff,
    vetsListStatus: entry.vetsList.status,
    notChecked: entry.notChecked,
  };
  const geldingLine = profile.gelding === true
    ? 'The first sentence must include the exact words "GELDING — NO BREEDING FUTURE" and say Stayblz is looking for fillies, mares, and colts with a breeding future.'
    : "Do not call this horse a gelding.";
  const { json, usage } = await runStayblzAi(
    user,
    "claiming_value",
    `Explain this horse's claiming value compared with its claiming price, and the risks on the stored facts. Use only storedFacts. Do not invent earnings, a sale price, black type, a vet result, or a layoff. Where a stored fact is null or "Not checked", say Not checked. ${geldingLine} This is a draft for review, not a claim recommendation and not a message to anyone. JSON: { headline: string, explanation: string, risks: string[], notChecked: string[] }.`,
    { storedFacts },
  );
  const headline = typeof json.headline === "string" ? json.headline.trim() : "";
  const explanation = typeof json.explanation === "string" ? json.explanation.trim() : "";
  if (!headline || !explanation) throw new StayblzAiUnavailable("ai_unavailable", "Stayblz AI couldn't finish that. Try again.");
  return withUsage(
    {
      draft: true,
      requiresReview: true,
      horseName: profile.horseName,
      nameLine: profile.nameLine,
      pedigree: profile.pedigree,
      breedingFutureLabel: profile.breedingFutureLabel,
      headline,
      explanation,
      valueVersusTag: [entry.earningsComparedWithTag, entry.saleComparedWithTag].filter((line): line is string => !!line),
      risks: stringList(json.risks),
      notChecked: mergeNotes(json.notChecked, entry.notChecked),
      entryId: entry.id,
    },
    usage,
  );
}

export const FEATURE_HANDLERS: Record<StayblzAiFeature, (user: User, body: Row) => Promise<Answer>> = {
  barn_copilot: barnCopilot,
  sale_hip_analyze: saleHipAnalyze,
  stallion_match: stallionMatch,
  race_briefing: raceBriefing,
  invoice_draft: invoiceDraft,
  listing_writer: listingWriter,
  claiming_value: claimingValue,
};
