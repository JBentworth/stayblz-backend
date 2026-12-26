import { supabase } from "./supabase";

export const MAX_SIGNATURE_PNG_BYTES = 1_500_000;
export const MAX_SIGNATURE_JSON_BYTES = 2 * 1024 * 1024;

export type SavedSignature = {
  method: "typed" | "drawn";
  typedName: string;
  pngBase64: string;
  updatedAt: string;
};

function missingRelation(error: { code?: string; message?: string } | null) {
  const message = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return /42p01|pgrst205|does not exist|schema cache|could not find/.test(message);
}

export function pngFromPayload(value: unknown): Buffer | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim().replace(/^data:image\/png;base64,/i, "");
  if (!/^[A-Za-z0-9+/=\s]+$/.test(raw) || raw.length > 2_100_000) return null;
  try {
    const bytes = Buffer.from(raw.replace(/\s+/g, ""), "base64");
    if (bytes.length < 24 || bytes.length > MAX_SIGNATURE_PNG_BYTES) return null;
    if (!bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null;
    return bytes;
  } catch {
    return null;
  }
}

export async function loadSignature(accountId: string): Promise<{ signature: SavedSignature | null; pending: boolean }> {
  const { data, error } = await supabase
    .from("account_registry_signatures")
    .select("method,typed_name,png_base64,updated_at")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error && missingRelation(error)) return { signature: null, pending: true };
  if (error) throw error;
  if (!data) return { signature: null, pending: false };
  return {
    pending: false,
    signature: {
      method: data.method === "drawn" ? "drawn" : "typed",
      typedName: data.typed_name ?? "",
      pngBase64: data.png_base64 ?? "",
      updatedAt: data.updated_at,
    },
  };
}

export async function saveSignature(accountId: string, input: { method: "typed" | "drawn"; typedName: string; pngBase64: string }) {
  const row = {
    account_id: accountId,
    method: input.method,
    typed_name: input.typedName,
    png_base64: input.pngBase64,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase.from("account_registry_signatures").upsert(row, { onConflict: "account_id" }).select("method,typed_name,png_base64,updated_at").single();
  if (error && missingRelation(error)) return { pending: true as const, signature: null };
  if (error || !data) throw error ?? new Error("signature_save_failed");
  return {
    pending: false as const,
    signature: {
      method: data.method === "drawn" ? "drawn" as const : "typed" as const,
      typedName: data.typed_name ?? "",
      pngBase64: data.png_base64 ?? "",
      updatedAt: data.updated_at,
    },
  };
}

export async function deleteSignature(accountId: string) {
  const { error } = await supabase.from("account_registry_signatures").delete().eq("account_id", accountId);
  if (error && missingRelation(error)) return { pending: true };
  if (error) throw error;
  return { pending: false };
}

export function signatureView(signature: SavedSignature | null) {
  if (!signature) return null;
  return {
    method: signature.method,
    typedName: signature.typedName || null,
    pngBase64: signature.method === "drawn" ? signature.pngBase64 : null,
    updatedAt: signature.updatedAt,
  };
}
