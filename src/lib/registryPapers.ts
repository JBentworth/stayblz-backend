import { randomUUID } from "node:crypto";
import { supabase } from "./supabase";
import { communityStorage } from "./communityStorage";
import { MAX_PAPERS_PER_HORSE, PAPER_FILE_TYPES } from "./horsePapers";

export type PaperFile = { body: Buffer; type: string; name: string };

function missingColumn(error: { code?: string; message?: string } | null) {
  const message = `${error?.code ?? ""} ${error?.message ?? ""}`.toLowerCase();
  return /42703|pgrst204|column|schema cache/.test(message);
}

/** Keep the signed PDF Stayblz emailed to AQHA on the horse's Registration & papers list. */
export async function storeSubmittedCopy(input: {
  horseId: string;
  ownerId: string;
  documentKey: string;
  title: string;
  file: PaperFile;
  number?: string;
}) {
  const title = asString(input.title);
  if (!title) throw new Error("bad_paper_type");
  return storeReturnedPaper({
    horseId: input.horseId,
    ownerId: input.ownerId,
    documentKey: input.documentKey,
    file: input.file,
    label: `Submitted ${title}`.slice(0, 80),
    number: input.number,
    markAccepted: false,
  });
}

function asString(value: unknown) {
  return typeof value === "string" ? value : null;
}

export function paperFileOf(body: Buffer, type: string, name: string): PaperFile | null {
  const fileType = asString(type);
  const fileName = asString(name);
  if (!fileType || fileName === null) return null;
  if (!Buffer.isBuffer(body) || !body.length) return null;
  const bytes = Buffer.from(body);
  const allowed = PAPER_FILE_TYPES[fileType];
  if (!allowed || !allowed.looksRight(bytes)) return null;
  return { body: bytes, type: fileType, name: fileName.slice(0, 120) || `registration.${allowed.extension}` };
}

/** Store a processed registration paper on the horse and mark the filing accepted. */
export async function storeReturnedPaper(input: {
  horseId: string;
  ownerId: string;
  documentKey: string;
  file: PaperFile;
  label?: string;
  number?: string;
  markAccepted?: boolean;
}) {
  const horseId = asString(input.horseId);
  const ownerId = asString(input.ownerId);
  const documentKey = asString(input.documentKey);
  const fileType = asString(input.file.type);
  const fileName = asString(input.file.name);
  const label = input.label === undefined ? undefined : asString(input.label);
  const number = input.number === undefined ? undefined : asString(input.number);
  if (!horseId || !ownerId || !documentKey || !fileType || fileName === null) throw new Error("bad_paper_type");
  if (input.label !== undefined && label === null) throw new Error("bad_paper_type");
  if (input.number !== undefined && number === null) throw new Error("bad_paper_type");
  const allowed = PAPER_FILE_TYPES[fileType];
  if (!allowed) throw new Error("bad_paper_type");
  if (!Buffer.isBuffer(input.file.body) || !input.file.body.length) throw new Error("bad_paper_type");
  const body = Buffer.from(input.file.body);
  const { count } = await supabase.from("owner_horse_papers").select("id", { count: "exact", head: true }).eq("horse_id", horseId);
  if ((count ?? 0) >= MAX_PAPERS_PER_HORSE) {
    const error = new Error("too_many") as Error & { code: string };
    error.code = "too_many";
    throw error;
  }
  const path = `papers/${horseId}/${randomUUID()}.${allowed.extension}`;
  await communityStorage.upload(path, body, fileType);
  const size = body.length;
  const { data: paper, error } = await supabase
    .from("owner_horse_papers")
    .insert({
      horse_id: horseId,
      added_by: ownerId,
      kind: "registration",
      label: (label || "AQHA registration papers").slice(0, 80),
      number: (number || "").slice(0, 40),
      notes: input.markAccepted === false ? "Signed copy emailed to AQHA" : "Processed papers returned for a registry filing",
      file_path: path,
      file_name: fileName,
      file_type: fileType,
      file_size: size,
    })
    .select("id,kind,label,number,file_name,file_type,file_size,created_at")
    .single();
  if (error || !paper) {
    await communityStorage.remove([path]).catch(() => undefined);
    throw error ?? new Error("paper_save_failed");
  }
  if (input.markAccepted === false) return paper;
  const now = new Date().toISOString();
  const patch = {
    horse_id: horseId,
    document_key: documentKey,
    status: "accepted",
    papers_received_at: now,
    paper_id: paper.id,
    updated_by: ownerId,
    updated_at: now,
  };
  const { data: existing } = await supabase.from("registry_document_filings").select("id").eq("horse_id", horseId).eq("document_key", documentKey).maybeSingle();
  const saved = existing
    ? await supabase.from("registry_document_filings").update(patch).eq("id", existing.id).select("*").maybeSingle()
    : await supabase.from("registry_document_filings").insert(patch).select("*").maybeSingle();
  if (saved.error && missingColumn(saved.error)) {
    const fallback = { horse_id: horseId, document_key: documentKey, status: "accepted", updated_by: ownerId, updated_at: now };
    if (existing) await supabase.from("registry_document_filings").update(fallback).eq("id", existing.id);
    else await supabase.from("registry_document_filings").insert(fallback);
  }
  return paper;
}

export function decodeAttachment(raw: unknown): PaperFile | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as { filename?: string; name?: string; content?: string; contentType?: string; content_type?: string; type?: string };
  const rawType = asString(row.contentType) ?? asString(row.content_type) ?? asString(row.type) ?? "";
  const type = rawType.split(";")[0].trim().toLowerCase();
  const name = asString(row.filename) ?? asString(row.name) ?? "registration.pdf";
  const content = asString(row.content)?.replace(/^data:[^;]+;base64,/, "") ?? "";
  if (!content) return null;
  try {
    return paperFileOf(Buffer.from(content, "base64"), type || guessType(name), name);
  } catch {
    return null;
  }
}

function guessType(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}
