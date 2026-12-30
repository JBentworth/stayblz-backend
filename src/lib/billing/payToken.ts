import { randomBytes } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";
import { BillingError } from "./errors";

/** Existing pay links: 32 random bytes as 64 hex characters (256 bits). */
export const LEGACY_PAY_TOKEN = /^[0-9a-f]{64}$/;
/** New pay links: 16 random bytes as unpadded base64url (128 bits, 22 characters). */
export const SHORT_PAY_TOKEN = /^[A-Za-z0-9_-]{22}$/;

export const DEFAULT_PAY_PREVIEW_MESSAGE = "Thank you for your business.";
export const PAY_PREVIEW_MESSAGE_MAX = 80;

const PREVIEW_STATUSES = new Set(["open", "paid", "void", "cancelled"]);

export type PayPreviewStatus = "open" | "paid" | "void" | "cancelled";

export type PayPreview = {
  barnName: string;
  invoiceNumber: string;
  amountDueCents: number;
  dueOn: string | null;
  status: PayPreviewStatus;
  message: string;
};

export function isPayToken(value: unknown): value is string {
  return typeof value === "string" && (LEGACY_PAY_TOKEN.test(value) || SHORT_PAY_TOKEN.test(value));
}

/** 128 bits of randomness, short enough to sit on one line in iMessage. */
export function newPayToken(): string {
  return randomBytes(16).toString("base64url");
}

/** The token the currently deployed API and the pre-migration lookup both accept. */
export function legacyPayToken(): string {
  return randomBytes(32).toString("hex");
}

/** True once migration 202701010006 has added the preview function. */
export async function shortPayLinksReady(): Promise<boolean> {
  const { error } = await supabase.rpc("billing_pay_preview", { p_token: "0".repeat(64) });
  if (!error) return true;
  return !schemaMissing(error as { code?: string; message?: string });
}

/** True once migration 202701070001 has added pay_token_legacy. */
export async function legacyPayAliasReady(): Promise<boolean> {
  const read = await supabase.from("billing_invoices").select("pay_token_legacy").limit(1);
  if (read.error) {
    if (schemaMissing(read.error as { code?: string; message?: string })) return false;
    throw read.error;
  }
  const row = Array.isArray(read.data) ? read.data[0] : read.data;
  // The test adapter selects every column, so a missing field means the migration is not applied.
  if (row && !("pay_token_legacy" in row)) return false;
  return true;
}

/** Short token after the migration; otherwise a working 64-character token. */
export async function issuePayToken(): Promise<string> {
  return (await shortPayLinksReady()) ? newPayToken() : legacyPayToken();
}

function uniqueViolation(error: { code?: string; message?: string } | null | undefined) {
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? "");
  return code === "23505" || /duplicate key|unique constraint/i.test(message);
}

type TokenRow = {
  id?: string;
  stable_id?: string | null;
  status?: string | null;
  pay_token?: string | null;
  pay_token_legacy?: string | null;
};

async function readTokenRow(invoiceId: string, stableId?: string | null): Promise<TokenRow | null> {
  const alias = await legacyPayAliasReady();
  const columns = alias ? "id,stable_id,status,pay_token,pay_token_legacy" : "id,stable_id,status,pay_token";
  let query = supabase.from("billing_invoices").select(columns).eq("id", invoiceId);
  if (stableId) query = query.eq("stable_id", stableId);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return (data as TokenRow | null) ?? null;
}

async function writeShortAlias(invoiceId: string, legacy: string, stableId?: string | null): Promise<string> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const next = newPayToken();
    // Keep updated_at unchanged. Invoice edit treats that timestamp as the
    // concurrency token, and handing out a short link is not a barn edit.
    let query = supabase
      .from("billing_invoices")
      .update({ pay_token: next, pay_token_legacy: legacy })
      .eq("id", invoiceId)
      .eq("pay_token", legacy)
      .is("pay_token_legacy", null);
    if (stableId) query = query.eq("stable_id", stableId);
    const { data, error } = await query.select("pay_token").maybeSingle();
    if (error && uniqueViolation(error as { code?: string; message?: string })) continue;
    if (error) throw error;
    if (typeof data?.pay_token === "string" && SHORT_PAY_TOKEN.test(data.pay_token)) return data.pay_token;
    const raced = await readTokenRow(invoiceId, stableId);
    if (typeof raced?.pay_token === "string" && SHORT_PAY_TOKEN.test(raced.pay_token)) return raced.pay_token;
    if (typeof raced?.pay_token === "string" && raced.pay_token) return raced.pay_token;
  }
  return legacy;
}

async function mintMissingToken(invoiceId: string, stableId?: string | null): Promise<string> {
  const token = await issuePayToken();
  let query = supabase
    .from("billing_invoices")
    .update({ pay_token: token })
    .eq("id", invoiceId)
    .eq("status", "open")
    .is("pay_token", null);
  if (stableId) query = query.eq("stable_id", stableId);
  const { data, error } = await query.select("pay_token").maybeSingle();
  if (error && uniqueViolation(error as { code?: string; message?: string })) {
    const raced = await readTokenRow(invoiceId, stableId);
    return typeof raced?.pay_token === "string" ? raced.pay_token : "";
  }
  if (error) throw error;
  if (typeof data?.pay_token === "string" && data.pay_token) return data.pay_token;
  const raced = await readTokenRow(invoiceId, stableId);
  return typeof raced?.pay_token === "string" ? raced.pay_token : "";
}

/**
 * Token the barn should copy, text, email, or remind with. After the alias
 * migration, a stored 64-character token stays valid and a stable short token
 * is added. Before that migration, the stored token is returned unchanged.
 */
export async function sharePayToken(invoiceId: string, stableId?: string | null): Promise<string> {
  const row = await readTokenRow(invoiceId, stableId);
  if (!row) return "";
  const status = String(row.status ?? "");
  if (status !== "open" && status !== "paid") return "";
  const current = typeof row.pay_token === "string" ? row.pay_token : "";
  if (SHORT_PAY_TOKEN.test(current)) return current;
  if (!current) {
    if (status !== "open") return "";
    return mintMissingToken(invoiceId, stableId);
  }
  if (!LEGACY_PAY_TOKEN.test(current)) return isPayToken(current) ? current : "";
  if (!(await shortPayLinksReady()) || !(await legacyPayAliasReady())) return current;
  return writeShortAlias(invoiceId, current, stableId);
}

/** Put the share token on a barn invoice payload without changing other fields. */
export async function withSharePayToken<T extends { id?: string; payToken?: string; status?: string }>(
  invoice: T,
  stableId: string,
): Promise<T> {
  if (!invoice?.id) return invoice;
  const token = await sharePayToken(invoice.id, stableId);
  if (!token) return invoice;
  return { ...invoice, payToken: token };
}

/**
 * After Save and send, swap the SQL 64-character token for a short one when the
 * short-link migration is present. That SQL token was never handed out. If the
 * swap fails, keep the working 64-character token.
 */
export async function preferShortPayToken(invoiceId: string, current: string | null | undefined): Promise<string> {
  const token = typeof current === "string" ? current : "";
  if (!token || SHORT_PAY_TOKEN.test(token) || !(await shortPayLinksReady())) return token;
  const next = newPayToken();
  // Keep updated_at unchanged. Invoice edit treats that timestamp as the
  // concurrency token, and this swap is part of send, not a barn edit.
  const { data, error } = await supabase
    .from("billing_invoices")
    .update({ pay_token: next })
    .eq("id", invoiceId)
    .eq("pay_token", token)
    .select("id")
    .maybeSingle();
  if (error || !data) return token;
  return next;
}

/** New pay link. Clears the legacy alias when that column exists, so both old links stop. */
export async function replacePayToken(invoiceId: string, stableId: string): Promise<string> {
  const token = await issuePayToken();
  const alias = await legacyPayAliasReady();
  const patch = alias
    ? { pay_token: token, pay_token_legacy: null, updated_at: new Date().toISOString() }
    : { pay_token: token, updated_at: new Date().toISOString() };
  const { data, error } = await supabase
    .from("billing_invoices")
    .update(patch)
    .eq("id", invoiceId)
    .eq("stable_id", stableId)
    .eq("status", "open")
    .select("id")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new BillingError(409, "invoice_not_payable", "Only unpaid invoices have a pay link.");
  return token;
}

/** Plain text, one line, at most 80 characters. Empty hides the preview message. */
export function sanitizePayPreviewMessage(value: unknown): string {
  if (typeof value !== "string") throw new BillingError(400, "invalid_input", "The preview message must be text.");
  if (/[\r\n]/.test(value)) throw new BillingError(400, "invalid_input", "The preview message is one line.");
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (clean.length > PAY_PREVIEW_MESSAGE_MAX)
    throw new BillingError(400, "invalid_input", `The preview message can be up to ${PAY_PREVIEW_MESSAGE_MAX} characters.`);
  return clean;
}

function dueOnDay(value: unknown): string | null {
  if (value == null || value === "") return null;
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function remainingCents(status: string, total: unknown, paid: unknown): number {
  if (status !== "open") return 0;
  const due = Math.round(Number(total) || 0) - Math.round(Number(paid) || 0);
  return due > 0 ? due : 0;
}

async function barnNameForStable(stableId: string | null): Promise<string> {
  if (!stableId) return "a barn";
  const [merchant, stable] = await Promise.all([
    supabase.from("billing_merchants").select("legal_name").eq("stable_id", stableId).maybeSingle(),
    supabase.from("member_stables").select("name").eq("id", stableId).maybeSingle(),
  ]);
  if (merchant.error) throw merchant.error;
  if (stable.error) throw stable.error;
  const barn = String(merchant.data?.legal_name || stable.data?.name || "a barn")
    .replace(/\s+/g, " ")
    .trim();
  return (barn || "a barn").slice(0, 80);
}

/** Stored barn message, or the default when the column is not migrated yet. */
export async function readPayPreviewMessage(stableId: string | null): Promise<string> {
  if (!stableId) return DEFAULT_PAY_PREVIEW_MESSAGE;
  const read = await supabase.from("billing_merchants").select("pay_preview_message").eq("stable_id", stableId).maybeSingle();
  if (read.error) {
    if (schemaMissing(read.error as { code?: string; message?: string })) return DEFAULT_PAY_PREVIEW_MESSAGE;
    throw read.error;
  }
  if (!read.data || !("pay_preview_message" in read.data) || read.data.pay_preview_message == null) return DEFAULT_PAY_PREVIEW_MESSAGE;
  return String(read.data.pay_preview_message);
}

export async function payPreviewMessageColumnReady(): Promise<boolean> {
  const read = await supabase.from("billing_merchants").select("pay_preview_message").limit(1);
  if (read.error) {
    if (schemaMissing(read.error as { code?: string; message?: string })) return false;
    throw read.error;
  }
  const row = Array.isArray(read.data) ? read.data[0] : read.data;
  // The test adapter selects every column, so a missing field means the migration is not applied.
  if (row && !("pay_preview_message" in row)) return false;
  return true;
}

/**
 * Safe invoice-card fields for a pay link. Reads invoice number, remaining
 * balance, due date, status, barn name, and the barn preview message. Does not
 * load client details, line items, or the memo, and does not change the invoice.
 */
async function previewInvoiceByToken(token: string) {
  const columns = "number,status,total_cents,amount_paid_cents,due_on,stable_id";
  const primary = await supabase.from("billing_invoices").select(columns).eq("pay_token", token).maybeSingle();
  if (primary.error) throw primary.error;
  if (primary.data) return primary.data;
  if (!(await legacyPayAliasReady())) return null;
  const legacy = await supabase.from("billing_invoices").select(columns).eq("pay_token_legacy", token).maybeSingle();
  if (legacy.error) throw legacy.error;
  return legacy.data;
}

export async function readPayPreview(token: string): Promise<PayPreview | null> {
  const invoice = (await previewInvoiceByToken(token)) as
    | {
        number?: string | null;
        status?: string | null;
        total_cents?: number | string | null;
        amount_paid_cents?: number | string | null;
        due_on?: string | null;
        stable_id?: string | null;
      }
    | null;
  if (!invoice) return null;
  const status = String(invoice.status ?? "");
  if (!PREVIEW_STATUSES.has(status)) return null;
  const stableId = invoice.stable_id ?? null;
  const [barnName, message] = await Promise.all([barnNameForStable(stableId), readPayPreviewMessage(stableId)]);
  return {
    barnName,
    invoiceNumber: String(invoice.number ?? ""),
    amountDueCents: remainingCents(status, invoice.total_cents, invoice.amount_paid_cents),
    dueOn: dueOnDay(invoice.due_on),
    status: status as PayPreviewStatus,
    message,
  };
}
