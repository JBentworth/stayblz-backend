import { createHash } from "node:crypto";
import { communityStorage } from "./communityStorage";
import { supabase } from "./supabase";
import type { PhotoAngle } from "./filingPhotos";

const EXTENSION: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

/**
 * One object per horse and angle, in the same private filing store the photo check already uses.
 * Every filing for that horse points at this object.
 */
export async function storeSharedAnglePhoto(input: {
  horseId: string;
  angle: PhotoAngle;
  body: Buffer;
  contentType: string;
  filingId?: string;
  checkOk: boolean | null;
  checkIssues: string[];
  checkSkipped: boolean;
}) {
  const extension = EXTENSION[input.contentType] ?? "jpg";
  const path = `filings/${input.horseId}/${createHash("sha256").update(input.body).digest("hex").slice(0, 16)}-${input.angle}.${extension}`;
  await communityStorage.upload(path, input.body, input.contentType);
  await rememberAngle({
    horseId: input.horseId,
    angle: input.angle,
    path,
    fileName: `${input.angle}.${extension}`,
    contentType: input.contentType,
    size: input.body.length,
    filingId: input.filingId,
    checkOk: input.checkOk,
    checkIssues: input.checkIssues,
    checkSkipped: input.checkSkipped,
  });
  return path;
}

/** Point the horse, and every filing, at a file that is already in the filing store. */
export async function rememberAngle(input: {
  horseId: string;
  angle: PhotoAngle;
  path: string;
  fileName: string;
  contentType: string;
  size: number;
  filingId?: string;
  checkOk: boolean | null;
  checkIssues: string[];
  checkSkipped: boolean;
}) {
  const previous = await supabase.from("horse_registration_photos").select("id,path").eq("horse_id", input.horseId).eq("angle", input.angle).maybeSingle();
  const others = await supabase.from("registry_filing_files").select("path").eq("horse_id", input.horseId).eq("angle", input.angle);
  const row = {
    horse_id: input.horseId,
    angle: input.angle,
    path: input.path,
    file_name: input.fileName,
    content_type: input.contentType,
    size_bytes: input.size,
    check_ok: input.checkOk,
    check_issues: input.checkIssues,
    check_skipped: input.checkSkipped,
    updated_at: new Date().toISOString(),
  };
  const saved = previous.data
    ? await supabase.from("horse_registration_photos").update(row).eq("id", previous.data.id)
    : await supabase.from("horse_registration_photos").insert(row);
  if (saved.error) throw saved.error;
  if (input.filingId) {
    const mine = await supabase.from("registry_filing_files").select("id").eq("filing_id", input.filingId).eq("angle", input.angle);
    if (mine.data?.length) {
      await supabase.from("registry_filing_files").update({
        path: input.path,
        file_name: input.fileName,
        content_type: input.contentType,
        size_bytes: input.size,
        check_ok: input.checkOk,
        check_issues: input.checkIssues,
        check_skipped: input.checkSkipped,
      }).eq("filing_id", input.filingId).eq("angle", input.angle);
    } else {
      await supabase.from("registry_filing_files").insert({
        filing_id: input.filingId,
        horse_id: input.horseId,
        path: input.path,
        file_name: input.fileName,
        content_type: input.contentType,
        size_bytes: input.size,
        angle: input.angle,
        check_ok: input.checkOk,
        check_issues: input.checkIssues,
        check_skipped: input.checkSkipped,
      });
    }
  }
  await supabase.from("registry_filing_files").update({
    path: input.path,
    file_name: input.fileName,
    content_type: input.contentType,
    size_bytes: input.size,
  }).eq("horse_id", input.horseId).eq("angle", input.angle);
  const stale = new Set<string>();
  if (previous.data?.path && previous.data.path !== input.path) stale.add(previous.data.path);
  for (const file of others.data ?? []) {
    if (file.path && file.path !== input.path) stale.add(file.path as string);
  }
  if (stale.size) await communityStorage.remove([...stale]).catch(() => undefined);
}
