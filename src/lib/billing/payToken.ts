import { randomBytes } from "node:crypto";
import { supabase } from "../supabase";
import { schemaMissing } from "../schemaGap";

/** Existing pay links: 32 random bytes as 64 hex characters (256 bits). */
export const LEGACY_PAY_TOKEN = /^[0-9a-f]{64}$/;
/** New pay links: 16 random bytes as unpadded base64url (128 bits, 22 characters). */
export const SHORT_PAY_TOKEN = /^[A-Za-z0-9_-]{22}$/;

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

/** Short token after the migration; otherwise a working 64-character token. */
export async function issuePayToken(): Promise<string> {
  return (await shortPayLinksReady()) ? newPayToken() : legacyPayToken();
}

/**
 * After Save and send, swap the SQL 64-character token for a short one when the
 * migration is present. If the swap fails, keep the working 64-character token.
 */
export async function preferShortPayToken(invoiceId: string, current: string | null | undefined): Promise<string> {
  const token = typeof current === "string" ? current : "";
  if (!token || SHORT_PAY_TOKEN.test(token) || !(await shortPayLinksReady())) return token;
  const next = newPayToken();
  const { data, error } = await supabase
    .from("billing_invoices")
    .update({ pay_token: next, updated_at: new Date().toISOString() })
    .eq("id", invoiceId)
    .eq("pay_token", token)
    .select("id")
    .maybeSingle();
  if (error || !data) return token;
  return next;
}

type PreviewInvoice = {
  from?: { name?: string } | null;
  stableName?: string | null;
};

/** Barn name for a link preview. Falls back to the pay-link read when the preview function is not migrated yet. */
export async function readPayPreview(token: string): Promise<{ barnName: string } | null> {
  const preview = await supabase.rpc("billing_pay_preview", { p_token: token });
  if (!preview.error) {
    const barn = preview.data && typeof preview.data === "object" ? String((preview.data as { barnName?: unknown }).barnName ?? "").trim() : "";
    return barn ? { barnName: barn.slice(0, 80) } : null;
  }
  if (!schemaMissing(preview.error as { code?: string; message?: string })) throw preview.error;
  const view = await supabase.rpc("billing_by_token", { p_token: token });
  if (view.error) throw view.error;
  const invoice = view.data as PreviewInvoice | null;
  if (!invoice) return null;
  const barn = String(invoice.from?.name || invoice.stableName || "a barn").replace(/\s+/g, " ").trim() || "a barn";
  return { barnName: barn.slice(0, 80) };
}
