/**
 * QuickBooks Online OAuth and Barn Office import.
 * Read-only accounting scope. Tokens stay encrypted. Import is idempotent and undoable.
 * Imported invoices stay open and are not sent.
 */
import { randomBytes } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { BillingError } from "./billing/errors";
import { decryptQuickbooksToken, encryptQuickbooksToken, quickbooksCryptoReady } from "./quickbooksCrypto";
import { parseQuickbooksCsv, parseQuickbooksIif, previewSummary, type QbPreview } from "./quickbooksParse";
import { siteOrigin } from "./site";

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

export async function finishQuickbooksConnect(stableId: string, userId: string, code: string, state: string, realmId: string) {
  const { data } = await supabase.from("quickbooks_oauth_states").select("*").eq("state", state).eq("stable_id", stableId).eq("user_id", userId).maybeSingle();
  if (!data || Date.parse(String(data.expires_at)) < Date.now()) throw new BillingError(400, "quickbooks_state", "That QuickBooks connection expired. Start again.");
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
  await supabase.from("quickbooks_oauth_states").delete().eq("state", state);
  return { connected: true };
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
  const preview: QbPreview = { clients: [], horses: [], invoices: [], items: [], payments: [], duplicates: [], ambiguous: [] };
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
  return preview;
}

export function previewFromUpload(filename: string, body: string) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    throw new BillingError(400, "excel_csv", "Save the Excel file as CSV, then upload that CSV.");
  }
  if (lower.endsWith(".iif") || body.startsWith("!CUST") || body.includes("\nCUST\t")) return parseQuickbooksIif(body);
  return parseQuickbooksCsv(body);
}

export async function savePreview(stableId: string, userId: string, source: "qbo" | "desktop", preview: QbPreview) {
  const summary = { ...preview, sentence: previewSummary(preview) };
  const { data, error } = await supabase
    .from("quickbooks_import_batches")
    .insert({ stable_id: stableId, source, status: "preview", summary, created_by: userId })
    .select("id")
    .single();
  if (error) {
    if (missing(error)) throw new BillingError(503, "quickbooks_unavailable", "QuickBooks import isn't ready yet.");
    throw error;
  }
  return { batchId: String(data.id), summary: previewSummary(preview), preview };
}

export async function applyImport(stableId: string, userId: string, batchId: string) {
  const { data: batch } = await supabase.from("quickbooks_import_batches").select("*").eq("id", batchId).eq("stable_id", stableId).maybeSingle();
  if (!batch) throw new BillingError(404, "not_found", "That import wasn't found.");
  if (batch.status === "imported") return { ok: true, alreadyImported: true };
  const preview = batch.summary as QbPreview;
  const clientIds = new Map<string, string>();
  for (const client of preview.clients ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "client").eq("external_id", client.externalId).maybeSingle();
    if (existing?.local_id) {
      clientIds.set(client.name.toLowerCase(), String(existing.local_id));
      continue;
    }
    const inserted = await supabase.from("billing_clients").insert({
      stable_id: stableId,
      name: client.name.slice(0, 120),
      email: (client.email || "").slice(0, 254),
      phone: (client.phone || "").slice(0, 40),
      created_by: userId,
    }).select("id").single();
    if (inserted.data?.id) {
      clientIds.set(client.name.toLowerCase(), String(inserted.data.id));
      await supabase.from("quickbooks_import_rows").upsert({
        batch_id: batchId,
        stable_id: stableId,
        kind: "client",
        external_id: client.externalId,
        local_id: inserted.data.id,
        payload: client,
      }, { onConflict: "stable_id,kind,external_id" });
    }
  }
  for (const horse of preview.horses ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "horse").eq("external_id", horse.externalId).maybeSingle();
    if (existing?.local_id) continue;
    const inserted = await supabase.from("member_horses").insert({
      stable_id: stableId,
      created_by: userId,
      inventory: { horseName: horse.name },
      tracking: {},
    }).select("id").single();
    if (inserted.data?.id) {
      await supabase.from("quickbooks_import_rows").upsert({
        batch_id: batchId,
        stable_id: stableId,
        kind: "horse",
        external_id: horse.externalId,
        local_id: inserted.data.id,
        payload: horse,
      }, { onConflict: "stable_id,kind,external_id" });
    }
  }
  for (const invoice of preview.invoices ?? []) {
    const { data: existing } = await supabase.from("quickbooks_import_rows").select("local_id").eq("stable_id", stableId).eq("kind", "invoice").eq("external_id", invoice.externalId).maybeSingle();
    if (existing?.local_id) continue;
    const clientId = clientIds.get(invoice.clientName.toLowerCase()) ?? null;
    const paid = Math.max(0, invoice.totalCents - invoice.balanceCents);
    const inserted = await supabase.from("billing_invoices").insert({
      issuer: "stable",
      stable_id: stableId,
      kind: "stable",
      client_id: clientId,
      bill_to: { name: invoice.clientName },
      status: "open",
      number: invoice.number.slice(0, 40),
      subtotal_cents: invoice.totalCents,
      total_cents: invoice.totalCents,
      amount_paid_cents: paid,
      due_on: invoice.dueOn,
      memo: "Imported from QuickBooks. Not sent.",
    }).select("id").single();
    if (inserted.data?.id) {
      await supabase.from("billing_invoice_lines").insert({
        invoice_id: inserted.data.id,
        position: 0,
        category: "other",
        description: "Imported QuickBooks balance",
        quantity: 1,
        unit_cents: invoice.totalCents,
        amount_cents: invoice.totalCents,
        horse_name: invoice.horseName || "",
      });
      await supabase.from("quickbooks_import_rows").upsert({
        batch_id: batchId,
        stable_id: stableId,
        kind: "invoice",
        external_id: invoice.externalId,
        local_id: inserted.data.id,
        payload: invoice,
      }, { onConflict: "stable_id,kind,external_id" });
    }
  }
  await supabase.from("quickbooks_import_batches").update({ status: "imported", imported_at: new Date().toISOString() }).eq("id", batchId).eq("stable_id", stableId);
  return { ok: true, alreadyImported: false };
}

export async function undoImport(stableId: string, batchId: string) {
  const { data: batch } = await supabase.from("quickbooks_import_batches").select("*").eq("id", batchId).eq("stable_id", stableId).maybeSingle();
  if (!batch) throw new BillingError(404, "not_found", "That import wasn't found.");
  const { data: rows } = await supabase.from("quickbooks_import_rows").select("kind,local_id").eq("batch_id", batchId).eq("stable_id", stableId);
  for (const row of rows ?? []) {
    if (!row.local_id) continue;
    if (row.kind === "invoice") {
      await supabase.from("billing_invoice_lines").delete().eq("invoice_id", row.local_id);
      await supabase.from("billing_invoices").delete().eq("id", row.local_id).eq("stable_id", stableId);
    } else if (row.kind === "horse") {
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
