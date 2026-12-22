/**
 * The fill-and-mail kit. A signature drawing is painted onto the PDF for this request
 * and is not saved.
 */
import { NominationError, loadCatalog, openHorse } from "./nominations";
import { utahToday } from "./appTime";
import { calendarDay, paymentBlock } from "./nominationSeason";
import {
  FILL_KEYS,
  buildKit,
  coverFrom,
  emptyFacts,
  listAcroFields,
  parseFieldMap,
  type FillFacts,
  type FormTemplate,
  type MappedField,
} from "./nominationFill";
import { nominationCheckFeeCents } from "./nominationPayProvider";
import { supabase } from "./supabase";
import { accountStore } from "./accounts";
import { isUuid } from "../middleware/stable";

const MAIL = ["", "mail", "certified", "registered", "email", "fax"];

let bytesOf: ((path: string) => Promise<Buffer | null>) | null = null;

export function setNominationFormBytes(next: ((path: string) => Promise<Buffer | null>) | null) {
  bytesOf = next;
}

async function fileBytes(path: string) {
  if (bytesOf) return bytesOf(path);
  const { data, error } = await supabase.storage.from("nomination-documents").download(path);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

function templateOf(row: Record<string, unknown> | null): FormTemplate | null {
  if (!row) return null;
  let fields: MappedField[] = [];
  try {
    fields = parseFieldMap(row.field_map).fields;
  } catch {
    fields = [];
  }
  const mail = MAIL.includes(String(row.mail_method)) ? (row.mail_method as FormTemplate["mailMethod"]) : "";
  return {
    strategy: row.strategy === "acroform" || row.strategy === "overlay" ? row.strategy : "sheet",
    fields,
    mailMethod: mail,
    contactEmail: String(row.contact_email ?? ""),
    contactFax: String(row.contact_fax ?? ""),
  };
}

async function factsFor(horseId: string, viewer: string): Promise<{ facts: FillFacts; horseId: string }> {
  const opened = await openHorse(horseId, viewer);
  if (opened.level !== "edit") throw new NominationError(403, "You can look, not prepare this form.", "nomination_access");
  const extra = await supabase.from("owner_horses").select("color,registration_number").eq("id", horseId).maybeSingle();
  const owner = await accountStore.load(opened.horse.owner_id as string).catch(() => null);
  const facts = emptyFacts();
  facts.horseName = String(opened.horse.name ?? "");
  facts.sire = String(opened.horse.sire ?? "");
  facts.dam = String(opened.horse.dam ?? "");
  facts.foalYear = opened.horse.foaled_year == null ? "" : String(opened.horse.foaled_year);
  facts.color = String(extra.data?.color ?? "");
  facts.sex = String(opened.horse.sex ?? "");
  facts.registrationNumber = String(extra.data?.registration_number ?? "");
  facts.ownerName = owner ? `${owner.first_name} ${owner.last_name}`.trim() : "";
  facts.ownerAddress = owner ? [owner.city, owner.country].filter(Boolean).join(", ") : "";
  facts.ownerPhone = "";
  facts.ownerEmail = owner?.email ?? "";
  return { facts, horseId: opened.horse.id as string };
}

async function officialForm(raceId: string, documentId: string) {
  if (!isUuid(raceId) || !isUuid(documentId)) throw new NominationError(404, "That form was not found.", "not_found");
  const race = await supabase.from("nomination_races").select("id,status,payee_id,name").eq("id", raceId).maybeSingle();
  if (race.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!race.data || race.data.status !== "published") throw new NominationError(404, "That race was not found.", "not_found");
  const doc = await supabase.from("nomination_documents").select("*").eq("id", documentId).eq("race_id", raceId).maybeSingle();
  if (doc.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!doc.data || !doc.data.verified_at || doc.data.kind !== "nomination_form") {
    throw new NominationError(404, "That form is not a verified official form.", "not_found");
  }
  return { race: race.data, document: doc.data };
}

async function refuseClosed(raceId: string, deadlineId: string | null) {
  const catalog = await loadCatalog(false);
  const race = catalog.races.find((row) => row.id === raceId);
  const deadlines = catalog.deadlines.filter((row) => row.race_id === raceId);
  const chosen = deadlineId ? deadlines.find((row) => row.id === deadlineId) : deadlines[0];
  const block = paymentBlock(race ?? { id: raceId }, deadlines, calendarDay(chosen?.due_on), utahToday());
  if (block) throw new NominationError(409, block.message, block.code);
}

async function deadlineOf(raceId: string, deadlineId: string | null) {
  if (!deadlineId) return null;
  if (!isUuid(deadlineId)) throw new NominationError(400, "That deadline was not found.", "invalid");
  const { data, error } = await supabase.from("nomination_deadlines").select("*").eq("id", deadlineId).eq("race_id", raceId).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!data || data.verification !== "verified") throw new NominationError(400, "That deadline is not verified yet.", "invalid");
  return data;
}

async function templateRow(documentId: string) {
  const { data, error } = await supabase.from("nomination_form_templates").select("*").eq("document_id", documentId).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return data;
}

function pngOf(value: unknown) {
  if (typeof value !== "string" || !value.trim()) throw new NominationError(400, "Sign the form to print the kit.", "invalid");
  const raw = value.includes(",") ? value.slice(value.indexOf(",") + 1) : value;
  const body = Buffer.from(raw, "base64");
  if (body.length < 8 || body.length > 1_500_000 || body[0] !== 0x89 || body.toString("ascii", 1, 4) !== "PNG") {
    throw new NominationError(400, "The signature must be a PNG drawing.", "invalid");
  }
  return body;
}

export async function previewKit(viewer: string, raceId: string, horseId: string, documentId: string, deadlineId: string | null) {
  const { facts } = await factsFor(horseId, viewer);
  const { race, document } = await officialForm(raceId, documentId);
  const deadline = await deadlineOf(raceId, deadlineId);
  const template = templateOf(await templateRow(documentId));
  const payee = race.payee_id
    ? await supabase.from("nomination_payees").select("*").eq("id", race.payee_id).maybeSingle()
    : { data: null };
  const cover = coverFrom({ payee: payee.data, deadline, template });
  const original = await fileBytes(String(document.storage_path));
  const names = original ? await listAcroFields(original) : [];
  const strategy = template?.strategy === "acroform" && names.length ? "acroform" : template?.strategy === "overlay" ? "overlay" : "sheet";
  return {
    facts,
    strategy,
    cover,
    blocked: ["cardNumber", "ssn", "taxId", "signature"],
    document: { id: document.id, title: document.title },
  };
}

const FACT_MAX = 90;
/** What the kit's font can print. */
const PRINTABLE = /^[\x20-\x7E\xA0-\xFF\u2013\u2014\u2018\u2019\u201C\u201D]*$/;
/** A Social Security number, or a card number. The kit never prints either. */
const PRIVATE_NUMBER = /\b\d{3}-\d{2}-\d{4}\b|\b(?:\d[ -]?){14,18}\d\b/;

/**
 * What the member typed on Review replaces the stored facts, for this kit only. Nothing here is saved.
 * Only changed values are checked, so a stored one is printed as before. Other keys are ignored.
 */
function withTyped(stored: FillFacts, typed: unknown): FillFacts {
  if (!typed || typeof typed !== "object" || Array.isArray(typed)) return stored;
  const facts = { ...stored };
  for (const key of FILL_KEYS) {
    const value = (typed as Record<string, unknown>)[key];
    if (typeof value !== "string" || value === stored[key]) continue;
    const clean = value.replace(/\s+/g, " ").trim();
    if (clean.length > FACT_MAX) throw new NominationError(400, `Each detail can be up to ${FACT_MAX} characters.`, "invalid");
    if (PRIVATE_NUMBER.test(clean)) throw new NominationError(400, "Don't put a Social Security or card number in the details.", "invalid");
    if (!PRINTABLE.test(clean)) throw new NominationError(400, "The details have a letter or symbol the kit can't print. Use plain letters.", "invalid");
    facts[key] = clean;
  }
  return facts;
}

export async function createKit(viewer: string, raceId: string, body: Record<string, unknown>) {
  const horseId = typeof body.horseId === "string" ? body.horseId : "";
  const documentId = typeof body.documentId === "string" ? body.documentId : "";
  const deadlineId = typeof body.deadlineId === "string" ? body.deadlineId : null;
  const facts = withTyped((await factsFor(horseId, viewer)).facts, body.facts);
  const { race, document } = await officialForm(raceId, documentId);
  const deadline = await deadlineOf(raceId, deadlineId);
  const row = await templateRow(documentId);
  const template = templateOf(row);
  const payee = race.payee_id
    ? await supabase.from("nomination_payees").select("*").eq("id", race.payee_id).maybeSingle()
    : { data: null };
  const cover = coverFrom({ payee: payee.data, deadline, template });
  const signature = pngOf(body.signaturePng);
  const original = await fileBytes(String(document.storage_path));
  const kit = await buildKit({ original, facts, template, cover, signaturePng: signature });
  const { data, error } = await supabase
    .from("nomination_filled_forms")
    .insert({
      account_id: viewer,
      horse_id: horseId,
      race_id: raceId,
      document_id: document.id,
      template_id: row?.id ?? null,
      deadline_id: deadline?.id ?? null,
      strategy: kit.strategy,
      signed_at: new Date().toISOString(),
    })
    .select("id,strategy,signed_at")
    .single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return {
    filledForm: { id: data.id, strategy: data.strategy, signedAt: data.signed_at },
    cover,
    pdfBase64: kit.pdf.toString("base64"),
  };
}

function mailOf(value: unknown) {
  const mail = typeof value === "string" ? value : "";
  if (!MAIL.includes(mail)) throw new NominationError(400, "Mail method is mail, certified, registered, email, or fax.", "invalid");
  return mail;
}

export async function saveTemplate(adminId: string, body: Record<string, unknown>, templateId: string | null) {
  const documentId = typeof body.documentId === "string" ? body.documentId : "";
  if (!templateId && !isUuid(documentId)) throw new NominationError(404, "That form was not found.", "not_found");
  let fieldMap = { fields: [] as MappedField[] };
  if ("fieldMap" in body) {
    try {
      fieldMap = parseFieldMap(body.fieldMap);
    } catch {
      throw new NominationError(400, "The field map can name horse and owner facts only.", "invalid");
    }
  }
  const strategy = body.strategy === "acroform" || body.strategy === "overlay" || body.strategy === "sheet" ? body.strategy : "sheet";
  if (templateId) {
    if (!isUuid(templateId)) throw new NominationError(404, "That template was not found.", "not_found");
    const fields: Record<string, unknown> = { strategy, updated_at: new Date().toISOString() };
    if ("fieldMap" in body) fields.field_map = fieldMap;
    if ("mailMethod" in body) fields.mail_method = mailOf(body.mailMethod);
    if ("contactEmail" in body) fields.contact_email = String(body.contactEmail ?? "").trim().slice(0, 120);
    if ("contactFax" in body) fields.contact_fax = String(body.contactFax ?? "").trim().slice(0, 40);
    const { data, error } = await supabase.from("nomination_form_templates").update(fields).eq("id", templateId).select("*").single();
    if (error || !data) throw new NominationError(404, "That template was not found.", "not_found");
    return { template: presentTemplate(data) };
  }
  const doc = await supabase.from("nomination_documents").select("id,race_id").eq("id", documentId).maybeSingle();
  if (!doc.data) throw new NominationError(404, "That form was not found.", "not_found");
  const { data, error } = await supabase
    .from("nomination_form_templates")
    .insert({
      document_id: documentId,
      race_id: doc.data.race_id,
      strategy,
      field_map: fieldMap,
      mail_method: mailOf(body.mailMethod ?? ""),
      contact_email: String(body.contactEmail ?? "").trim().slice(0, 120),
      contact_fax: String(body.contactFax ?? "").trim().slice(0, 40),
      created_by: adminId,
    })
    .select("*")
    .single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { template: presentTemplate(data) };
}

function presentTemplate(row: Record<string, unknown>) {
  return {
    id: row.id,
    documentId: row.document_id,
    raceId: row.race_id,
    strategy: row.strategy,
    fieldMap: row.field_map,
    mailMethod: row.mail_method,
    contactEmail: row.contact_email,
    contactFax: row.contact_fax,
  };
}

export async function listTemplates(raceId: string) {
  if (!isUuid(raceId)) throw new NominationError(404, "That race was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_form_templates").select("*").eq("race_id", raceId).limit(50);
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  return { templates: (data ?? []).map(presentTemplate) };
}

export async function templateFields(templateId: string) {
  if (!isUuid(templateId)) throw new NominationError(404, "That template was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_form_templates").select("document_id").eq("id", templateId).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!data) throw new NominationError(404, "That template was not found.", "not_found");
  const doc = await supabase.from("nomination_documents").select("storage_path").eq("id", data.document_id).maybeSingle();
  const bytes = doc.data ? await fileBytes(String(doc.data.storage_path)) : null;
  return { fields: bytes ? await listAcroFields(bytes) : [] };
}

const PRIVATE = /card|cvv|cvc|ssn|social|tax|account|routing|iban|signature/i;

export async function createPaymentHook(viewer: string, filledFormId: string, body: Record<string, unknown>) {
  if (!isUuid(filledFormId)) throw new NominationError(404, "That form was not found.", "not_found");
  if (Object.keys(body).some((key) => PRIVATE.test(key))) {
    throw new NominationError(400, "Card numbers, tax ids, and signatures are not stored.", "invalid");
  }
  const form = await supabase.from("nomination_filled_forms").select("id,account_id,horse_id,deadline_id").eq("id", filledFormId).maybeSingle();
  if (form.error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!form.data) throw new NominationError(404, "That form was not found.", "not_found");
  const opened = await openHorse(form.data.horse_id as string, viewer);
  if (opened.level !== "edit") throw new NominationError(403, "You can look, not prepare this form.", "nomination_access");
  const filledDeadline = typeof form.data.deadline_id === "string" ? form.data.deadline_id : null;
  const raceRow = filledDeadline
    ? await supabase.from("nomination_deadlines").select("race_id").eq("id", filledDeadline).maybeSingle()
    : { data: null };
  if (raceRow.data?.race_id) await refuseClosed(String(raceRow.data.race_id), filledDeadline);
  const deadline = form.data.deadline_id
    ? await supabase.from("nomination_deadlines").select("amount_cents").eq("id", form.data.deadline_id).maybeSingle()
    : { data: null };
  const amount = deadline.data?.amount_cents == null ? null : Number(deadline.data.amount_cents);
  const { data, error } = await supabase
    .from("nomination_payments")
    .insert({
      filled_form_id: filledFormId,
      amount_cents: Number.isFinite(amount) ? amount : null,
      provider_cost_cents: null,
      stayblz_fee_cents: nominationCheckFeeCents(),
      currency: "usd",
      provider: "",
      provider_ref: "",
      status: "unstarted",
    })
    .select("id,status,provider,provider_ref,amount_cents,provider_cost_cents,stayblz_fee_cents,currency")
    .single();
  if (error || !data) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  // nominationPaymentProvider() is null. This row is a record only. No processor is called.
  return { payment: presentPayment(data) };
}

export async function paymentStatus(viewer: string, paymentId: string) {
  if (!isUuid(paymentId)) throw new NominationError(404, "That payment was not found.", "not_found");
  const { data, error } = await supabase.from("nomination_payments").select("id,status,provider,provider_ref,filled_form_id,amount_cents,provider_cost_cents,stayblz_fee_cents,currency").eq("id", paymentId).maybeSingle();
  if (error) throw new NominationError(503, "Nominations are unavailable.", "unavailable");
  if (!data) throw new NominationError(404, "That payment was not found.", "not_found");
  const form = await supabase.from("nomination_filled_forms").select("horse_id").eq("id", data.filled_form_id).maybeSingle();
  if (!form.data) throw new NominationError(404, "That payment was not found.", "not_found");
  await openHorse(form.data.horse_id as string, viewer);
  return { payment: presentPayment(data) };
}

function presentPayment(row: Record<string, unknown>) {
  return {
    id: row.id,
    status: row.status,
    provider: row.provider || null,
    providerRef: row.provider_ref || null,
    amountCents: row.amount_cents ?? null,
    providerCostCents: row.provider_cost_cents ?? null,
    stayblzFeeCents: row.stayblz_fee_cents ?? null,
    currency: row.currency ?? "usd",
  };
}
