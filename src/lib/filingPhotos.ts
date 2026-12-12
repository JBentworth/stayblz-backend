import Anthropic from "@anthropic-ai/sdk";

/** The four sides a registry filing must have. A three-quarter photo is optional. */
export const REQUIRED_PHOTO_ANGLES = ["front", "rear", "left", "right"] as const;
export const PHOTO_ANGLES = [...REQUIRED_PHOTO_ANGLES, "three_quarter"] as const;
export type PhotoAngle = (typeof PHOTO_ANGLES)[number];

export const PHOTO_ISSUES = ["legs_hidden", "face_hidden", "dirty_or_blanketed", "blurry", "too_dark", "wrong_angle"] as const;
export type PhotoIssue = (typeof PHOTO_ISSUES)[number];

export function isPhotoAngle(value: unknown): value is PhotoAngle {
  return typeof value === "string" && (PHOTO_ANGLES as readonly string[]).includes(value);
}

export function missingPhotoAngles(angles: Iterable<string | null | undefined>) {
  const have = new Set(angles);
  return REQUIRED_PHOTO_ANGLES.filter((angle) => !have.has(angle));
}

const ISSUE_PATTERNS: [PhotoIssue, RegExp][] = [
  ["legs_hidden", /\blegs_hidden\b|\blegs?\b[^.]{0,24}\bhidden\b/],
  ["face_hidden", /\bface_hidden\b|\bface\b[^.]{0,24}\bhidden\b/],
  ["dirty_or_blanketed", /\bdirty_or_blanketed\b|\bblanket\b|\bwraps?\b|\bboots?\b|\bfly mask\b|\bheavy mud\b|\bmud\b/],
  ["blurry", /\bblurry\b|\bblur\b/],
  ["too_dark", /\btoo_dark\b|\btoo dark\b|\bdark\b/],
  ["wrong_angle", /\bwrong_angle\b|\bwrong angle\b/],
];

/** Turns a model's notes into the fixed issue list. Blanket, wraps, boots, a fly mask, and heavy mud are one issue. */
export function parsePhotoIssues(text: string): PhotoIssue[] {
  const lower = text.toLowerCase();
  return PHOTO_ISSUES.filter((issue) => ISSUE_PATTERNS.find(([name]) => name === issue)?.[1].test(lower));
}

/** Same key as the stallion writer. Tests never call it. */
export const filingPhotoAiAvailable = () =>
  !!process.env.ANTHROPIC_API_KEY && (process.env.NODE_ENV !== "test" || process.env.STALLION_AI_IN_TESTS === "1");

const MODEL = process.env.STALLION_AI_MODEL || "claude-haiku-5-5";
let client: Anthropic | null = null;
const api = () => (client ??= new Anthropic({ maxRetries: 1 }));

export async function visionText(photos: { file: Buffer; contentType: string }[], instruction: string, maxTokens = 400) {
  const response = await api().messages.create({
    model: MODEL,
    max_tokens: maxTokens,
    messages: [{
      role: "user",
      content: [
        ...photos.map((photo) => ({
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: (photo.contentType === "image/png" || photo.contentType === "image/webp" || photo.contentType === "image/gif" ? photo.contentType : "image/jpeg") as "image/jpeg",
            data: photo.file.toString("base64"),
          },
        })),
        { type: "text" as const, text: instruction },
      ],
    }],
  });
  return response.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

async function look(photos: { file: Buffer; contentType: string }[], instruction: string) {
  return visionText(photos, instruction, 400);
}

export async function checkFilingPhoto(file: Buffer, contentType: string, angle: PhotoAngle) {
  if (!filingPhotoAiAvailable()) return { ok: true, issues: [] as PhotoIssue[], skipped: true as const };
  const text = await look(
    [{ file, contentType }],
    `This photo was declared as the horse's ${angle.replace("_", "-")} view. Reply with only the issue codes that apply, comma-separated, or the word none. Codes: legs_hidden, face_hidden, dirty_or_blanketed (a blanket, wraps, boots, a fly mask, or heavy mud), blurry, too_dark, wrong_angle.`,
  );
  const issues = /\bnone\b/i.test(text) && !PHOTO_ISSUES.some((issue) => text.includes(issue)) ? [] : parsePhotoIssues(text);
  return { ok: issues.length === 0, issues, skipped: false as const };
}

/** A drawing of the markings is a draft for the owner. It is never saved as fact. */
export async function extractMarkings(files: { file: Buffer; contentType: string; angle: PhotoAngle }[]) {
  if (!filingPhotoAiAvailable() || !files.length) return null;
  const text = await look(
    files,
    `These are the horse's ${files.map((item) => item.angle).join(", ")} photos. Describe the white markings in one or two plain sentences. Do not invent brands or scars you cannot see.`,
  );
  const description = text.replace(/\s+/g, " ").trim().slice(0, 500);
  if (!description) return null;
  return { description, status: "needs_owner_confirmation" as const };
}

export function markingsReady(rows: { angle?: string | null; check_ok?: boolean | null; check_skipped?: boolean | null }[]) {
  return REQUIRED_PHOTO_ANGLES.every((angle) => rows.some((row) => row.angle === angle && row.check_ok === true && row.check_skipped !== true));
}
