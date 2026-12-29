/**
 * QuickBooks Online OAuth and Barn Office import.
 * Read-only accounting scope. Tokens stay encrypted. Import is idempotent and undoable.
 * Imported invoices stay open or paid and are not sent.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { decryptQuickbooksToken, encryptQuickbooksToken, quickbooksCryptoReady } from "./quickbooksCrypto";
import {
  categoryForItem,
  isoDay,
  normalizeImportName,
  parseQuickbooksCsv,
  parseQuickbooksGrid,
  parseQuickbooksIif,
  previewSummary,
  enrichPreview,
  previewCreatesSomething,
  STAYBLZ_INVOICE_TEMPLATE_CSV,
  type QbColumnMapping,
  type QbPreview,
} from "./quickbooksParse";
import { readSpreadsheet } from "./auction/xls";
import { siteOrigin } from "./site";
import { denverToday } from "./collectionsMath";
import { payInvoice } from "./billing/engine";

const AUTH = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const SCOPE = "com.intuit.quickbooks.accounting";

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function missing(error: { code?: string; message?: string } | null) {
  if (!schemaMissing(error)) return false;
  warnOnce("quickbooks-schema", "[quickbooks] tables are not available yet.");
  return true;
}

export function quickbooksConfigured() {
  return !!(process.env.QUICKBOOKS_CLIENT_ID ?? "").trim() && !!(process.env.QUICKBOOKS_CLIENT_SECRET ?? "").trim() && quickbooksCryptoReady();
}

export function getQuickbooksStatus() {
  return { onlineConfigured: quickbooksConfigured() };
}

export function stayblzInvoiceTemplateCsv() {
  return STAYBLZ_INVOICE_TEMPLATE_CSV;
}

function dbMessage(error: { message?: string; code?: string } | null | undefined) {
  return (error?.message || error?.code || "the database refused the row").slice(0, 240);
}

function uniqueClash(error: { message?: string; code?: string } | null | undefined) {
  return error?.code === "23505" || /duplicate|unique|billing_invoices_number/i.test(error?.message ?? "");
}

function redirectUri() {
  return (process.env.QUICKBOOKS_REDIRECT_URI ?? "").trim() || `${siteOrigin()}/api/workspace/billing/quickbooks/callback`;
}

export async function startQuickbooksConnect(stableId: string, userId: string) {
  if (!quickbooksConfigured()) throw new BillingError(503, "quickbooks_unavailable", "QuickBooks isn't set up on this server yet.");
  const state = randomBytes(24).toString("hex");
  const { error } = await supabase.from("quickbooks_oauth_states").insert({
    state,
    stable_id: stableId,
    user_id: userId,
    expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  });
  if (error) {
    if (missing(error)) throw new BillingError(503, "quickbooks_unavailable", "QuickBooks isn't ready yet.");
    throw error;
  }
  const url = new URL(AUTH);
  url.searchParams.set("client_id", process.env.QUICKBOOKS_CLIENT_ID!.trim());
  url.searchParams.set("redirect_uri", redirectUri());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPE);
  url.searchParams.set("state", state);
  return { url: url.toString() };
}

async function exchangeCode(code: string) {
  if (!quickbooksConfigured()) throw new BillingError(503, "quickbooks_unavailable", "QuickBooks isn't set up on this server yet.");
  const basic = Buffer.from(`${process.env.QUICKBOOKS_CLIENT_ID!.trim()}:${process.env.QUICKBOOKS_CLIENT_SECRET!.trim()}`).toString("base64");
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  const response = await fetch(TOKEN, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw new BillingError(502, "quickbooks_oauth", "QuickBooks did not finish the connection.");
  return (await response.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
}

export async function finishQuickbooksConnect(userId: string, code: string, state: string, realmId: string) {
  const { data } = await supabase.from("quickbooks_oauth_states").delete().eq("state", state).select("*").maybeSingle();
  if (!data || Date.parse(String(data.expires_at)) < Date.now()) throw new BillingError(400, "quickbooks_state", "That QuickBooks connection expired. Start again.");
  if (String(data.user_id) !== userId) throw new BillingError(403, "quickbooks_state", "That QuickBooks connection belongs to another sign-in.");
  const stableId = String(data.stable_id);
  const { data: member } = await supabase.from("stable_memberships").select("role").eq("stable_id", stableId).eq("user_id", userId).maybeSingle();
  if (!member || !["owner", "manager"].includes(String(member.role))) {
    throw new BillingError(403, "billing_staff_only", "Only this stable's owner and managers can connect QuickBooks.");
  }
  const tokens = await exchangeCode(code);
  if (!tokens.access_token || !tokens.refresh_token) throw new BillingError(502, "quickbooks_oauth", "QuickBooks did not return tokens.");
  const { error } = await supabase.from("quickbooks_connections").upsert({
    stable_id: stableId,
    realm_id: realmId.slice(0, 40),
    access_token_enc: encryptQuickbooksToken(tokens.access_token),
    refresh_token_enc: encryptQuickbooksToken(tokens.refresh_token),
    access_expires_at: new Date(Date.now() + Math.max(60, Number(tokens.expires_in) || 3600) * 1000).toISOString(),
    connected_by: userId,
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
  return { connected: true, stableId };
}

async function refreshIfNeeded(stableId: string) {
  const { data } = await supabase.from("quickbooks_connections").select("*").eq("stable_id", stableId).maybeSingle();
  if (!data) throw new BillingError(409, "quickbooks_not_connected", "Connect QuickBooks first.");
  if (Date.parse(String(data.access_expires_at)) > Date.now() + 60_000) {
    return { realmId: String(data.realm_id), access: decryptQuickbooksToken(String(data.access_token_enc)) };
  }
  const refresh = decryptQuickbooksToken(String(data.refresh_token_enc));
  const basic = Buffer.from(`${process.env.QUICKBOOKS_CLIENT_ID!.trim()}:${process.env.QUICKBOOKS_CLIENT_SECRET!.trim()}`).toString("base64");
  const response = await fetch(TOKEN, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
  });
  if (!response.ok) throw new BillingError(502, "quickbooks_oauth", "QuickBooks needs to be connected again.");
  const tokens = (await response.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!tokens.access_token) throw new BillingError(502, "quickbooks_oauth", "QuickBooks needs to be connected again.");
  await supabase.from("quickbooks_connections").update({
    access_token_enc: encryptQuickbooksToken(tokens.access_token),
    refresh_token_enc: encryptQuickbooksToken(tokens.refresh_token || refresh),
    access_expires_at: new Date(Date.now() + Math.max(60, Number(tokens.expires_in) || 3600) * 1000).toISOString(),
    updated_at: new Date().toISOString(),
  }).eq("stable_id", stableId);
  return { realmId: String(data.realm_id), access: tokens.access_token };
}

async function qboQuery(stableId: string, query: string) {
  const { realmId, access } = await refreshIfNeeded(stableId);
  const base = (process.env.QUICKBOOKS_API_BASE ?? "").trim() || "https://quickbooks.api.intuit.com";
  const url = `${base}/v3/company/${encodeURIComponent(realmId)}/query?query=${encodeURIComponent(query)}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${access}`, Accept: "application/json" } });
  if (!response.ok) throw new BillingError(502, "quickbooks_read", "QuickBooks could not be read.");
  return (await response.json()) as { QueryResponse?: Record<string, unknown> };
}

export async function previewFromQuickbooks(stableId: string): Promise<QbPreview> {
  const customers = await qboQuery(stableId, "select * from Customer maxresults 1000");
  const invoices = await qboQuery(stableId, "select * from Invoice where Balance > '0' maxresults 1000");
  const items = await qboQuery(stableId, "select * from Item maxresults 1000");
  const payments = await qboQuery(stableId, "select * from Payment maxresults 1000").catch(() => ({ QueryResponse: {} as Record<string, unknown> }));
  const recurring = await qboQuery(stableId, "select * from RecurringTransaction maxresults 1000").catch(() => ({ QueryResponse: {} as Record<string, unknown> }));
  const preview: QbPreview = { clients: [], horses: [], invoices: [], items: [], payments: [], schedules: [], duplicates: [], ambiguous: [], skipped: [] };
  for (const row of ((customers.QueryResponse?.Customer as Record<string, unknown>[]) ?? [])) {
    const name = text(row.DisplayName) || text(row.FullyQualifiedName);
    const parent = row.ParentRef && typeof row.ParentRef === "object" ? text((row.ParentRef as { name?: string }).name) : "";
    if (parent || row.Job === true) {
      preview.horses.push({ externalId: `qbo-horse:${text(row.Id)}`, name, ownerName: parent || null });
    } else {
      preview.clients.push({
        externalId: `qbo-cust:${text(row.Id)}`,
        name,
        email: text((row.PrimaryEmailAddr as { Address?: string } | undefined)?.Address),
        phone: text((row.PrimaryPhone as { FreeFormNumber?: string } | undefined)?.FreeFormNumber),
        parentName: null,
      });
    }
  }
  for (const row of ((invoices.QueryResponse?.Invoice as Record<string, unknown>[]) ?? [])) {
    const clientName = text((row.CustomerRef as { name?: string } | undefined)?.name);
    const balance = Math.round(Number(row.Balance) * 100) || 0;
    preview.invoices.push({
      externalId: `qbo-inv:${text(row.Id)}`,
      number: text(row.DocNumber) || text(row.Id),
      clientName,
      horseName: clientName.includes(":") ? clientName.split(":")[1] : null,
      issuedOn: text(row.TxnDate) || null,
      dueOn: text(row.DueDate) || null,
      totalCents: Math.round(Number(row.TotalAmt) * 100) || balance,
      balanceCents: balance,
    });
  }
  for (const row of ((items.QueryResponse?.Item as Record<string, unknown>[]) ?? [])) {
    preview.items.push({
      externalId: `qbo-item:${text(row.Id)}`,
      name: text(row.Name),
      rateCents: row.UnitPrice == null ? null : Math.round(Number(row.UnitPrice) * 100),
    });
  }
  for (const row of ((payments.QueryResponse?.Payment as Record<string, unknown>[]) ?? [])) {
    preview.payments.push({
      externalId: `qbo-pay:${text(row.Id)}`,
      clientName: text((row.CustomerRef as { name?: string } | undefined)?.name),
      invoiceNumber: null,
      amountCents: Math.round(Number(row.TotalAmt) * 100) || 0,
      paidOn: isoDay(text(row.TxnDate)),
    });
  }
  for (const row of ((recurring.QueryResponse?.RecurringTransaction as Record<string, unknown>[]) ?? [])) {
    const name = text(row.Name) || text((row.RecurringInfo as { Name?: string } | undefined)?.Name);
    if (!name) continue;
    preview.schedules.push({
      externalId: `qbo-sched:${text(row.Id) || name.toLowerCase()}`,
      name,
      dayOfMonth: 1,
      amountCents: Math.round(Number((row.Invoice as { TotalAmt?: number } | undefined)?.TotalAmt) * 100) || 0,
      category: categoryForItem(name),
    });
  }
  return enrichPreview(preview);
}

export function previewFromUpload(filename: string, body: string, bodyBase64?: string, mapping?: QbColumnMapping) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    if (!bodyBase64) throw new BillingError(400, "excel_file", "Upload the Excel file again.");
    try {
      return parseQuickbooksGrid(readSpreadsheet(Buffer.from(bodyBase64, "base64")).rows, mapping);
    } catch {
      throw new BillingError(400, "excel_file", "That Excel file couldn't be read. Save it as CSV and upload that.");
    }
  }
  if (lower.endsWith(".iif") || body.startsWith("!CUST") || body.includes("\nCUST\t")) return parseQuickbooksIif(body);
  return parseQuickbooksCsv(body, mapping);
}

export async function savePreview(stableId: string, userId: string, source: "qbo" | "desktop", preview: QbPreview) {
  const ready = enrichPreview(preview);
  const summary = { ...ready, sentence: previewSummary(ready) };
  const { data, error } = await supabase
    .from("quickbooks_import_batches")
    .insert({ stable_id: stableId, source, status: "preview", summary, created_by: userId })
    .select("id")
    .single();
  if (error) {
    if (missing(error)) throw new BillingError(503, "quickbooks_unavailable", "QuickBooks import isn't ready yet.");
    throw error;
  }
  return {
    batchId: String(data.id),
    summary: previewSummary(ready),
    preview: ready,
    reconciliation: ready.reconciliation,
    previewInvoices: ready.previewInvoices,
  };
}

export async function applyImport(stableId: string, userId: string, batchId: string, confirmed: boolean) {
  if (!confirmed) throw new BillingError(400, "confirm_required", "Review the QuickBooks card and confirm before anything is imported.");
  const { data: batch } = await supabase.from("quickbooks_import_batches").select("*").eq("id", batchId).eq("stable_id", stableId).maybeSingle();
  if (!batch) throw new BillingError(404, "not_found", "That import wasn't found.");
  if (batch.status === "imported") return { ok: true, alreadyImported: true };
  const preview = enrichPreview(batch.summary as QbPreview);
  if (!previewCreatesSomething(preview)) {
    throw new BillingError(400, "nothing_to_import", "This upload has nothing to import. Check the skipped rows and try another QuickBooks file.");
  }
  const skipped: string[] = [...(preview.skipped ?? [])];
  const conflicts: string[] = [];
  const clientIds = new Map<string, string>();
  const horseIds = new Map<string, string>();
  const { data: barnClients, error: clientReadError } = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId);
  if (clientReadError && !missing(clientReadError)) throw clientReadError;
  for (const row of barnClients ?? []) clientIds.set(normalizeImportName(String(row.name)), String(row.id));
  const { data: barnHorses, error: horseReadError } = await supabase.from("member_horses").select("id,inventory").eq("stable_id", stableId);
  if (horseReadError && !missing(horseReadError)) throw horseReadError;
  for (const row of barnHorses ?? []) {
    const name = String((row.inventory as { horseName?: string } | null)?.horseName ?? "");
    if (name) horseIds.set(normalizeImportName(name), String(row.id));
  }
  for (const client of preview.clients ?? []) {
    const key = normalizeImportName(client.name);
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "client").eq("external_id", client.externalId).maybeSingle();
    if (existing?.local_id) {
      clientIds.set(key, String(existing.local_id));
      continue;
    }
    if (clientIds.has(key)) continue;
    const inserted = await supabase.from("billing_clients").insert({
      stable_id: stableId,
      name: client.name.slice(0, 120),
      email: (client.email || "").slice(0, 254),
      phone: (client.phone || "").slice(0, 40),
      created_by: userId,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      skipped.push(`Client ${client.name} could not be saved: ${dbMessage(inserted.error)}.`);
      continue;
    }
    clientIds.set(key, String(inserted.data.id));
    const mapped = await supabase.from("quickbooks_import_rows").upsert({
      batch_id: batchId,
      stable_id: stableId,
      kind: "client",
      external_id: client.externalId,
      local_id: inserted.data.id,
      payload: client,
    }, { onConflict: "stable_id,kind,external_id" });
    if (mapped.error) skipped.push(`Client ${client.name} was saved, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
  }
  for (const invoice of preview.invoices ?? []) {
    const key = normalizeImportName(invoice.clientName);
    if (!key || clientIds.has(key)) continue;
    const inserted = await supabase.from("billing_clients").insert({
      stable_id: stableId,
      name: invoice.clientName.slice(0, 120),
      email: "",
      phone: "",
      created_by: userId,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      skipped.push(`Client ${invoice.clientName} could not be saved: ${dbMessage(inserted.error)}.`);
      continue;
    }
    clientIds.set(key, String(inserted.data.id));
    const mapped = await supabase.from("quickbooks_import_rows").upsert({
      batch_id: batchId,
      stable_id: stableId,
      kind: "client",
      external_id: `cust:${key}`,
      local_id: inserted.data.id,
      payload: { name: invoice.clientName },
    }, { onConflict: "stable_id,kind,external_id" });
    if (mapped.error) skipped.push(`Client ${invoice.clientName} was saved, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
  }
  for (const horse of preview.horses ?? []) {
    const key = normalizeImportName(horse.name);
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "horse").eq("external_id", horse.externalId).maybeSingle();
    if (existing?.local_id) {
      horseIds.set(key, String(existing.local_id));
      continue;
    }
    if (horseIds.has(key)) continue;
    const inserted = await supabase.from("member_horses").insert({
      stable_id: stableId,
      created_by: userId,
      inventory: { horseName: horse.name },
      tracking: {},
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      skipped.push(`Horse ${horse.name} could not be saved: ${dbMessage(inserted.error)}.`);
      continue;
    }
    horseIds.set(key, String(inserted.data.id));
    const ownerId = horse.ownerName ? clientIds.get(normalizeImportName(horse.ownerName)) : undefined;
    if (ownerId) {
      const owned = await supabase.from("billing_horse_owners").upsert({
        horse_id: inserted.data.id,
        client_id: ownerId,
        stable_id: stableId,
        share_bps: 10000,
      });
      if (owned.error) skipped.push(`Horse ${horse.name} was saved, but the owner link could not be stored: ${dbMessage(owned.error)}.`);
    }
    const mapped = await supabase.from("quickbooks_import_rows").upsert({
      batch_id: batchId,
      stable_id: stableId,
      kind: "horse",
      external_id: horse.externalId,
      local_id: inserted.data.id,
      payload: horse,
    }, { onConflict: "stable_id,kind,external_id" });
    if (mapped.error) skipped.push(`Horse ${horse.name} was saved, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
  }
  for (const item of preview.items ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "item").eq("external_id", item.externalId).maybeSingle();
    if (existing?.local_id || !item.rateCents || item.rateCents <= 0) continue;
    const inserted = await supabase.from("billing_charges").insert({
      stable_id: stableId,
      category: categoryForItem(item.name),
      description: item.name.slice(0, 200),
      quantity: 1,
      unit_cents: item.rateCents,
      amount_cents: item.rateCents,
      service_on: denverToday(),
      status: "unbilled",
      created_by: userId,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      skipped.push(`Item ${item.name} could not be saved: ${dbMessage(inserted.error)}.`);
      continue;
    }
    const mapped = await supabase.from("quickbooks_import_rows").upsert({
      batch_id: batchId,
      stable_id: stableId,
      kind: "item",
      external_id: item.externalId,
      local_id: inserted.data.id,
      payload: item,
    }, { onConflict: "stable_id,kind,external_id" });
    if (mapped.error) skipped.push(`Item ${item.name} was saved, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
  }
  for (const schedule of preview.schedules ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "schedule").eq("external_id", schedule.externalId).maybeSingle();
    if (existing?.local_id || schedule.amountCents <= 0) continue;
    const inserted = await supabase.from("barn_billing_schedules").insert({
      stable_id: stableId,
      created_by: userId,
      day_of_month: schedule.dayOfMonth,
      category: ["training", "board", "vet", "farrier", "other"].includes(schedule.category) ? schedule.category : "other",
      description: schedule.name.slice(0, 200),
      quantity: 1,
      unit_cents: schedule.amountCents,
      send_invoices: false,
      active: true,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      skipped.push(`Schedule ${schedule.name} could not be saved: ${dbMessage(inserted.error)}.`);
      continue;
    }
    const mapped = await supabase.from("quickbooks_import_rows").upsert({
      batch_id: batchId,
      stable_id: stableId,
      kind: "schedule",
      external_id: schedule.externalId,
      local_id: inserted.data.id,
      payload: schedule,
    }, { onConflict: "stable_id,kind,external_id" });
    if (mapped.error) skipped.push(`Schedule ${schedule.name} was saved, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
  }
  for (const invoice of preview.invoices ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "invoice").eq("external_id", invoice.externalId).maybeSingle();
    if (existing?.local_id) continue;
    const { data: clash } = await supabase.from("billing_invoices").select("id").eq("stable_id", stableId).eq("number", invoice.number.slice(0, 40)).maybeSingle();
    if (clash?.id) {
      conflicts.push(`Invoice ${invoice.number} is already in this barn.`);
      continue;
    }
    const clientId = clientIds.get(normalizeImportName(invoice.clientName)) ?? null;
    const horseId = invoice.horseName ? horseIds.get(normalizeImportName(invoice.horseName)) ?? null : null;
    const paid = invoice.status === "paid" || invoice.balanceCents <= 0;
    const amountPaid = paid ? invoice.totalCents : Math.max(0, invoice.totalCents - invoice.balanceCents);
    const issuedOn = isoDay(invoice.issuedOn);
    const memo = [invoice.memo, "Imported from QuickBooks. Not sent."].filter(Boolean).join(" ").slice(0, 1000);
    const inserted = await supabase.from("billing_invoices").insert({
      issuer: "stable",
      stable_id: stableId,
      kind: "stable",
      client_id: clientId,
      bill_to: { name: invoice.clientName },
      status: paid ? "paid" : "open",
      number: invoice.number.slice(0, 40),
      subtotal_cents: invoice.totalCents,
      total_cents: invoice.totalCents,
      amount_paid_cents: Math.min(amountPaid, invoice.totalCents),
      due_on: isoDay(invoice.dueOn),
      issued_at: issuedOn ? `${issuedOn}T12:00:00.000Z` : null,
      paid_at: paid ? (issuedOn ? `${issuedOn}T12:00:00.000Z` : new Date().toISOString()) : null,
      period_start: invoice.periodStart ? `${invoice.periodStart}T12:00:00.000Z` : null,
      period_end: invoice.periodEnd ? `${invoice.periodEnd}T12:00:00.000Z` : null,
      memo,
    }).select("id").single();
    if (inserted.error || !inserted.data?.id) {
      const message = `Invoice ${invoice.number} could not be saved: ${dbMessage(inserted.error)}.`;
      if (uniqueClash(inserted.error)) conflicts.push(message);
      else skipped.push(message);
      continue;
    }
    const line = await supabase.from("billing_invoice_lines").insert({
      invoice_id: inserted.data.id,
      position: 0,
      category: "other",
      description: "Imported QuickBooks balance",
      quantity: 1,
      unit_cents: invoice.totalCents,
      amount_cents: invoice.totalCents,
      horse_id: horseId,
      horse_name: invoice.horseName || "",
    });
    if (line.error) skipped.push(`Invoice ${invoice.number} was saved, but its line could not be stored: ${dbMessage(line.error)}.`);
    const mapped = await supabase.from("quickbooks_import_rows").upsert({
      batch_id: batchId,
      stable_id: stableId,
      kind: "invoice",
      external_id: invoice.externalId,
      local_id: inserted.data.id,
      payload: invoice,
    }, { onConflict: "stable_id,kind,external_id" });
    if (mapped.error) skipped.push(`Invoice ${invoice.number} was saved, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
  }
  for (const payment of preview.payments ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "payment").eq("external_id", payment.externalId).maybeSingle();
    if (existing?.local_id || payment.amountCents <= 0) continue;
    let invoiceId: string | null = null;
    if (payment.invoiceNumber) {
      const { data: invoice } = await supabase.from("billing_invoices").select("id").eq("stable_id", stableId).eq("number", payment.invoiceNumber).maybeSingle();
      invoiceId = invoice?.id ? String(invoice.id) : null;
    }
    if (!invoiceId) {
      skipped.push(`Payment for ${payment.clientName} could not be matched to an invoice in this barn.`);
      continue;
    }
    const { data: merchant } = await supabase.from("billing_merchants").select("test").eq("stable_id", stableId).maybeSingle();
    const { data: settings } = await supabase.from("billing_settings").select("mode").eq("id", true).maybeSingle();
    const testMode = merchant ? merchant.test === true : settings?.mode !== "live";
    const key = `qb-${payment.externalId}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 120).padEnd(8, "0");
    try {
      const recorded = await payInvoice({
        invoiceId,
        payerId: null,
        actorId: userId,
        channel: "offline",
        method: { kind: "offline", offlineKind: "other", reference: "QuickBooks import", amountCents: payment.amountCents },
        key,
      });
      if (!recorded.payment?.id) {
        skipped.push(`Payment for ${payment.clientName} could not be recorded.`);
        continue;
      }
      const labeled = await supabase.from("billing_payments").update({ test: testMode }).eq("id", recorded.payment.id).eq("stable_id", stableId);
      if (labeled.error) skipped.push(`Payment for ${payment.clientName} was recorded, but the barn mode could not be stored: ${dbMessage(labeled.error)}.`);
      const mapped = await supabase.from("quickbooks_import_rows").upsert({
        batch_id: batchId,
        stable_id: stableId,
        kind: "payment",
        external_id: payment.externalId,
        local_id: recorded.payment.id,
        payload: payment,
      }, { onConflict: "stable_id,kind,external_id" });
      if (mapped.error) skipped.push(`Payment for ${payment.clientName} was recorded, but the import record could not be stored: ${dbMessage(mapped.error)}.`);
    } catch (error) {
      skipped.push(`Payment for ${payment.clientName} could not be recorded: ${error instanceof Error ? error.message : "the billing ledger refused it"}.`);
    }
  }
  const summary = { ...(batch.summary as Record<string, unknown>), skipped, applySkipped: skipped, applyConflicts: conflicts };
  const finished = await supabase.from("quickbooks_import_batches").update({
    status: "imported",
    imported_at: new Date().toISOString(),
    summary,
  }).eq("id", batchId).eq("stable_id", stableId);
  if (finished.error) throw finished.error;
  return { ok: true, alreadyImported: false, skipped, conflicts };
}

export async function undoImport(stableId: string, batchId: string, confirmed: boolean) {
  if (!confirmed) throw new BillingError(400, "confirm_required", "Confirm undo before removing an imported QuickBooks batch.");
  const { data: batch } = await supabase.from("quickbooks_import_batches").select("*").eq("id", batchId).eq("stable_id", stableId).maybeSingle();
  if (!batch) throw new BillingError(404, "not_found", "That import wasn't found.");
  const { data: rows } = await supabase.from("quickbooks_import_rows").select("kind,local_id").eq("batch_id", batchId).eq("stable_id", stableId);
  for (const row of rows ?? []) {
    if (!row.local_id) continue;
    if (row.kind === "payment") {
      await supabase.from("billing_payments").delete().eq("id", row.local_id).eq("stable_id", stableId);
    } else if (row.kind === "invoice") {
      await supabase.from("billing_payments").delete().eq("invoice_id", row.local_id).eq("stable_id", stableId);
      await supabase.from("billing_invoice_lines").delete().eq("invoice_id", row.local_id);
      await supabase.from("billing_invoices").delete().eq("id", row.local_id).eq("stable_id", stableId);
    } else if (row.kind === "item") {
      await supabase.from("billing_charges").delete().eq("id", row.local_id).eq("stable_id", stableId);
    } else if (row.kind === "schedule") {
      await supabase.from("barn_billing_schedules").delete().eq("id", row.local_id).eq("stable_id", stableId);
    } else if (row.kind === "horse") {
      await supabase.from("billing_horse_owners").delete().eq("horse_id", row.local_id).eq("stable_id", stableId);
      await supabase.from("member_horses").delete().eq("id", row.local_id).eq("stable_id", stableId);
    } else if (row.kind === "client") {
      await supabase.from("billing_clients").delete().eq("id", row.local_id).eq("stable_id", stableId);
    }
  }
  await supabase.from("quickbooks_import_rows").delete().eq("batch_id", batchId).eq("stable_id", stableId);
  await supabase.from("quickbooks_import_batches").update({ status: "undone", undone_at: new Date().toISOString() }).eq("id", batchId).eq("stable_id", stableId);
  return { ok: true };
}

export async function disconnectQuickbooks(stableId: string) {
  const { data } = await supabase.from("quickbooks_connections").select("refresh_token_enc").eq("stable_id", stableId).maybeSingle();
  if (data?.refresh_token_enc && quickbooksConfigured()) {
    try {
      const refresh = decryptQuickbooksToken(String(data.refresh_token_enc));
      const basic = Buffer.from(`${process.env.QUICKBOOKS_CLIENT_ID!.trim()}:${process.env.QUICKBOOKS_CLIENT_SECRET!.trim()}`).toString("base64");
      await fetch("https://developer.api.intuit.com/v2/oauth2/tokens/revoke", {
        method: "POST",
        headers: { Authorization: `Basic ${basic}`, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ token: refresh }),
      });
    } catch {
      /* Local disconnect still proceeds if Intuit cannot be reached. */
    }
  }
  await supabase.from("quickbooks_connections").delete().eq("stable_id", stableId);
  return { ok: true };
}
