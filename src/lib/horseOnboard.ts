/**
 * Bulk horse onboarding from owner-provided data.
 * Preview parses a pasted name list, a CSV/XLSX spreadsheet, or photos of
 * registration papers. Save writes reviewed rows through the same owner_horses
 * insert as Add Horse. A name alone is enough. Gemini, when used, reads only
 * the uploaded papers and never searches the web or fills from model memory.
 * Adding a horse is not proof of ownership.
 */
import { readSpreadsheet } from "./auction/xls";
import { detectDelimiter, parseDelimitedRecords } from "./quickbooksParse";
import { HORSE_COLUMNS, coOwnedIds, horseView } from "./communityHorses";
import { foldHorseName } from "./horseAiFill";
import { HORSE_SEXES, InputError } from "./communityInput";
import { normalizeHorseColor, normalizeSex } from "./stayblzAiPublicFacts";
import { rememberAuctionMatch } from "./auction/match";
import { suggestIndexForOwnerHorse } from "./workoutIndex";
import { noteHorseAdded } from "./alertTriggers";
import { supabase } from "./supabase";

const GEMINI_HOST = "https://generativelanguage.googleapis.com";
const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const GEMINI_NOT_FOUND_FALLBACK = "gemini-3.5-flash-lite";
const DEFAULT_TIMEOUT_MS = 40_000;
export const HORSE_ONBOARD_MAX_ROWS = 100;
export const HORSE_ONBOARD_MAX_IMAGES = 8;
export const HORSE_ONBOARD_MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export const HORSE_ONBOARD_OWNERSHIP_NOTE =
  "Adding a horse to Stayblz is not proof of ownership.";

function papersImageLooksRight(mime: string, file: Buffer) {
  if (mime === "image/jpeg") return file.length > 3 && file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff;
  if (mime === "image/png") return file.length > 8 && file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/webp") return file.length > 12 && file.subarray(0, 4).toString("ascii") === "RIFF" && file.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

const HEADER_ALIASES: Record<string, string> = {
  name: "name",
  horse: "name",
  horsename: "name",
  registeredname: "name",
  barnname: "name",
  breed: "breed",
  sex: "sex",
  gender: "sex",
  year: "foaledYear",
  foaled: "foaledYear",
  foaledyear: "foaledYear",
  foalingyear: "foaledYear",
  yob: "foaledYear",
  yearofbirth: "foaledYear",
  color: "color",
  colour: "color",
  sire: "sire",
  father: "sire",
  dam: "dam",
  mother: "dam",
  damsire: "damSire",
  broodmaresire: "damSire",
  trainer: "trainer",
  location: "location",
  farm: "location",
  registration: "registrationNumber",
  registrationnumber: "registrationNumber",
  regno: "registrationNumber",
  regnumber: "registrationNumber",
};

export type HorseOnboardFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type HorseOnboardDraft = {
  name: string;
  breed: string;
  sex: string;
  foaledYear: number | null;
  color: string;
  sire: string;
  dam: string;
  damSire: string;
  trainer: string;
  location: string;
  registrationNumber: string | null;
};

export type HorseOnboardPreviewRow = HorseOnboardDraft & {
  index: number;
  duplicateInBatch: boolean;
  duplicateOfExisting: { id: string; name: string } | null;
  canSave: boolean;
  issues: string[];
};

export type HorseOnboardPreview = {
  source: "names" | "spreadsheet" | "papers";
  ownershipNote: string;
  horses: HorseOnboardPreviewRow[];
  skipped: { line: number | null; reason: string }[];
  geminiUsed: boolean;
};

export type HorseOnboardSaveResult = {
  ownershipNote: string;
  saved: { horse: ReturnType<typeof horseView> }[];
  skipped: { name: string; reason: string }[];
};

type ExistingHorse = { id: string; name: string };

let fetcher: HorseOnboardFetch | null = null;

export function setHorseOnboardFetch(fn: HorseOnboardFetch | null) {
  fetcher = fn;
}

function clip(value: unknown, max: number) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

function emptyDraft(name = ""): HorseOnboardDraft {
  return {
    name,
    breed: "",
    sex: "",
    foaledYear: null,
    color: "",
    sire: "",
    dam: "",
    damSire: "",
    trainer: "",
    location: "",
    registrationNumber: null,
  };
}

function yearOf(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  const thisYear = new Date().getUTCFullYear();
  if (!Number.isInteger(n) || n < 1980 || n > thisYear) return null;
  return n;
}

function sexOf(value: unknown) {
  const raw = clip(value, 40).toLowerCase();
  if (!raw) return "";
  if ((HORSE_SEXES as readonly string[]).includes(raw)) return raw;
  return normalizeSex(raw) ?? "";
}

function colorOf(value: unknown) {
  const raw = clip(value, 40);
  if (!raw) return "";
  return normalizeHorseColor(raw) ?? raw;
}

function draftFromFields(fields: Record<string, unknown>): HorseOnboardDraft | null {
  const name = clip(fields.name, 80);
  if (!name) return null;
  const registration = clip(fields.registrationNumber, 40);
  return {
    name,
    breed: clip(fields.breed, 60),
    sex: sexOf(fields.sex),
    foaledYear: yearOf(fields.foaledYear),
    color: colorOf(fields.color),
    sire: clip(fields.sire, 80),
    dam: clip(fields.dam, 80),
    damSire: clip(fields.damSire, 80),
    trainer: clip(fields.trainer, 80),
    location: clip(fields.location, 80),
    registrationNumber: registration || null,
  };
}

function headerKey(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function looksLikeHeader(cells: string[]) {
  const keys = cells.map(headerKey).filter(Boolean);
  return keys.some((key) => HEADER_ALIASES[key] === "name") || keys.filter((key) => HEADER_ALIASES[key]).length >= 2;
}

export function parseHorseNameList(text: string): { drafts: HorseOnboardDraft[]; skipped: { line: number | null; reason: string }[] } {
  const skipped: { line: number | null; reason: string }[] = [];
  const drafts: HorseOnboardDraft[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const nonempty = lines.map((line, i) => ({ line: i + 1, text: line.trim() })).filter((row) => row.text);
  const pieces =
    nonempty.length === 1 && nonempty[0]!.text.includes(",") && !looksLikeHeader(nonempty[0]!.text.split(","))
      ? nonempty[0]!.text.split(",").map((part, i) => ({ line: i + 1, text: part.trim() }))
      : nonempty;
  for (const piece of pieces) {
    const name = clip(piece.text.replace(/^[-*•]\s*/, ""), 80);
    if (!name) {
      skipped.push({ line: piece.line, reason: "No horse name." });
      continue;
    }
    drafts.push(emptyDraft(name));
    if (drafts.length >= HORSE_ONBOARD_MAX_ROWS) break;
  }
  return { drafts, skipped };
}

function draftsFromGrid(rows: string[][]): { drafts: HorseOnboardDraft[]; skipped: { line: number | null; reason: string }[] } {
  const skipped: { line: number | null; reason: string }[] = [];
  const drafts: HorseOnboardDraft[] = [];
  const filled = rows.map((row, i) => ({ line: i + 1, cells: row.map((cell) => String(cell ?? "").trim()) })).filter((row) => row.cells.some(Boolean));
  if (!filled.length) return { drafts, skipped: [{ line: null, reason: "The spreadsheet is empty." }] };

  const header = filled[0]!;
  const mapped = header.cells.map((cell) => HEADER_ALIASES[headerKey(cell)] ?? "");
  const hasHeader = looksLikeHeader(header.cells);
  const nameCol = hasHeader ? mapped.indexOf("name") : 0;
  const start = hasHeader ? 1 : 0;
  if (hasHeader && nameCol < 0) {
    return { drafts, skipped: [{ line: header.line, reason: "The spreadsheet needs a horse name column." }] };
  }

  for (const row of filled.slice(start)) {
    if (drafts.length >= HORSE_ONBOARD_MAX_ROWS) {
      skipped.push({ line: row.line, reason: `Only the first ${HORSE_ONBOARD_MAX_ROWS} horses are previewed.` });
      break;
    }
    const fields: Record<string, unknown> = { name: row.cells[nameCol] ?? "" };
    if (hasHeader) {
      mapped.forEach((key, index) => {
        if (!key || key === "name") return;
        fields[key] = row.cells[index] ?? "";
      });
    }
    const draft = draftFromFields(fields);
    if (!draft) {
      skipped.push({ line: row.line, reason: "No horse name." });
      continue;
    }
    drafts.push(draft);
  }
  return { drafts, skipped };
}

export function parseHorseSpreadsheetText(text: string) {
  const delimiter = detectDelimiter(text);
  const records = parseDelimitedRecords(text, delimiter);
  return draftsFromGrid(records.map((row) => row.cells));
}

export function parseHorseSpreadsheetBytes(body: Buffer, filename: string) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || (body.length >= 2 && body[0] === 0x50 && body[1] === 0x4b)) {
    const grid = readSpreadsheet(body);
    return draftsFromGrid(grid.rows);
  }
  return parseHorseSpreadsheetText(body.toString("utf8"));
}

function decodeImage(raw: { mimeType?: unknown; dataBase64?: unknown; dataUrl?: unknown }) {
  let mime = typeof raw.mimeType === "string" ? raw.mimeType.trim().toLowerCase() : "";
  let data = typeof raw.dataBase64 === "string" ? raw.dataBase64.replace(/\s+/g, "") : "";
  if (typeof raw.dataUrl === "string") {
    const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(raw.dataUrl);
    if (!match) throw new InputError("Each papers photo must be a JPEG, PNG, or WebP image.");
    mime = (match[1] ?? "").toLowerCase();
    data = (match[2] ?? "").replace(/\s+/g, "");
  }
  if (mime === "image/jpg") mime = "image/jpeg";
  if ((mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/webp") || !data) {
    throw new InputError("Each papers photo must be a JPEG, PNG, or WebP image.");
  }
  let body: Buffer;
  try {
    body = Buffer.from(data, "base64");
  } catch {
    throw new InputError("Each papers photo must be a JPEG, PNG, or WebP image.");
  }
  if (!body.length || body.length > HORSE_ONBOARD_MAX_IMAGE_BYTES) throw new InputError("Each papers photo can be up to 6 MB.");
  if (!papersImageLooksRight(mime, body)) throw new InputError("Each papers photo must be a JPEG, PNG, or WebP image.");
  return { mimeType: mime, body, dataBase64: body.toString("base64") };
}

function geminiKey() {
  return (process.env.GEMINI_API_KEY ?? "").trim() || null;
}

function geminiModel() {
  return (process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim() || DEFAULT_GEMINI_MODEL;
}

function timeoutMs() {
  const raw = Number(process.env.HORSE_ONBOARD_GEMINI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 50 && raw <= 120_000 ? raw : DEFAULT_TIMEOUT_MS;
}

function papersPrompt() {
  return [
    "Read only the attached registration-paper photos.",
    "Extract horse identity fields that are visibly printed on those papers.",
    "Return JSON only: {\"horses\":[{\"name\":string,\"breed\":string|null,\"sex\":string|null,\"foaledYear\":number|null,\"color\":string|null,\"sire\":string|null,\"dam\":string|null,\"damSire\":string|null,\"registrationNumber\":string|null}]}",
    "Use null for any field that is not printed on the papers.",
    "Do not search the web. Do not use outside knowledge. Do not fill a blank from memory.",
    "Do not invent a horse, a pedigree, a year, a color, or a registration number.",
    "If a photo is unreadable, omit that horse.",
  ].join(" ");
}

function geminiTexts(body: Record<string, unknown>) {
  const texts: string[] = [];
  const candidates = Array.isArray(body.candidates) ? body.candidates : [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") continue;
    const content = (candidate as { content?: { parts?: unknown } }).content;
    const parts = Array.isArray(content?.parts) ? content!.parts : [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if ((part as { thought?: unknown }).thought) continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) texts.push(text);
    }
  }
  return texts;
}

function parsePapersJson(raw: string): HorseOnboardDraft[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  const rows = parsed && typeof parsed === "object" && Array.isArray((parsed as { horses?: unknown }).horses)
    ? (parsed as { horses: unknown[] }).horses
    : Array.isArray(parsed)
      ? parsed
      : [];
  const drafts: HorseOnboardDraft[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const draft = draftFromFields(row as Record<string, unknown>);
    if (draft) drafts.push(draft);
    if (drafts.length >= HORSE_ONBOARD_MAX_ROWS) break;
  }
  return drafts;
}

async function callGemini(model: string, parts: unknown[], key: string, signal: AbortSignal) {
  const send = fetcher ?? fetch;
  return send(`${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
      "User-Agent": "StayblzAI/1.0",
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: { maxOutputTokens: 4096, responseMimeType: "application/json" },
    }),
  });
}

export async function parseHorsePapersImages(images: unknown): Promise<{ drafts: HorseOnboardDraft[]; skipped: { line: number | null; reason: string }[] }> {
  if (!Array.isArray(images) || !images.length) throw new InputError("Add at least one photo of the registration papers.");
  if (images.length > HORSE_ONBOARD_MAX_IMAGES) throw new InputError(`Add up to ${HORSE_ONBOARD_MAX_IMAGES} papers photos.`);
  const decoded = images.map((image, index) => {
    if (!image || typeof image !== "object") throw new InputError("Each papers photo must be a JPEG, PNG, or WebP image.");
    try {
      return decodeImage(image as { mimeType?: unknown; dataBase64?: unknown; dataUrl?: unknown });
    } catch (error) {
      if (error instanceof InputError) throw new InputError(`Photo ${index + 1}: ${error.message}`);
      throw error;
    }
  });

  if (process.env.NODE_ENV === "test" && !fetcher) {
    throw new InputError("Papers photos need Gemini to read the uploaded image.");
  }
  const key = geminiKey();
  if (!key) throw new InputError("Papers photos need Gemini to read the uploaded image.");

  const parts: unknown[] = [{ text: papersPrompt() }];
  for (const image of decoded) parts.push({ inlineData: { mimeType: image.mimeType, data: image.dataBase64 } });

  const models = [geminiModel()];
  if (!(process.env.GEMINI_HORSE_SEARCH_MODEL || process.env.GEMINI_MODEL || "").trim() && models[0] === DEFAULT_GEMINI_MODEL) {
    models.push(GEMINI_NOT_FOUND_FALLBACK);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());
  try {
    let lastStatus = 0;
    for (const model of models) {
      const response = await callGemini(model, parts, key, controller.signal);
      lastStatus = response.status;
      if (response.status === 404 && model !== models[models.length - 1]) continue;
      if (!response.ok) throw new InputError("The papers photos could not be read. Try again.");
      const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!payload) throw new InputError("The papers photos could not be read. Try again.");
      const drafts = parsePapersJson(geminiTexts(payload).join("\n"));
      if (!drafts.length) return { drafts, skipped: [{ line: null, reason: "No horse name was printed on the papers." }] };
      return { drafts, skipped: [] };
    }
    throw new InputError(lastStatus ? "The papers photos could not be read. Try again." : "The papers photos could not be read. Try again.");
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("The papers photos could not be read. Try again.");
  } finally {
    clearTimeout(timer);
  }
}

async function existingHorses(ownerId: string): Promise<ExistingHorse[]> {
  const owned = await supabase.from("owner_horses").select("id,name").eq("owner_id", ownerId).limit(500);
  if (owned.error) throw owned.error;
  const rows: ExistingHorse[] = (owned.data ?? []).map((row) => ({ id: String(row.id), name: String(row.name ?? "") }));
  const sharedIds = await coOwnedIds(ownerId).catch(() => [] as string[]);
  if (sharedIds.length) {
    const shared = await supabase.from("owner_horses").select("id,name").in("id", sharedIds).neq("owner_id", ownerId);
    if (shared.error) throw shared.error;
    for (const row of shared.data ?? []) rows.push({ id: String(row.id), name: String(row.name ?? "") });
  }
  return rows;
}

function markDuplicates(drafts: HorseOnboardDraft[], existing: ExistingHorse[]): HorseOnboardPreviewRow[] {
  const seen = new Map<string, number>();
  const existingByFold = new Map<string, ExistingHorse>();
  for (const horse of existing) {
    const key = foldHorseName(horse.name);
    if (key && !existingByFold.has(key)) existingByFold.set(key, horse);
  }
  return drafts.map((draft, index) => {
    const key = foldHorseName(draft.name);
    const first = key ? seen.get(key) : undefined;
    if (key && first === undefined) seen.set(key, index);
    const duplicateInBatch = first !== undefined;
    const match = key ? existingByFold.get(key) ?? null : null;
    const issues: string[] = [];
    if (duplicateInBatch) issues.push("This name is repeated in the list.");
    if (match) issues.push("This name is already on your horses.");
    return {
      ...draft,
      index,
      duplicateInBatch,
      duplicateOfExisting: match,
      canSave: !duplicateInBatch && !match,
      issues,
    };
  });
}

export async function previewHorseOnboard(ownerId: string, body: Record<string, unknown>): Promise<HorseOnboardPreview> {
  const sourceRaw = typeof body.source === "string" ? body.source.trim() : "";
  let source: HorseOnboardPreview["source"];
  let parsed: { drafts: HorseOnboardDraft[]; skipped: { line: number | null; reason: string }[] };
  let geminiUsed = false;

  if (sourceRaw === "papers" || Array.isArray(body.images)) {
    source = "papers";
    parsed = await parseHorsePapersImages(body.images);
    geminiUsed = true;
  } else if (sourceRaw === "spreadsheet" || typeof body.bodyBase64 === "string" || (typeof body.filename === "string" && /\.(csv|tsv|txt|xlsx|xls)$/i.test(body.filename))) {
    source = "spreadsheet";
    const filename = typeof body.filename === "string" ? body.filename : "horses.csv";
    if (typeof body.bodyBase64 === "string" && body.bodyBase64.trim()) {
      parsed = parseHorseSpreadsheetBytes(Buffer.from(body.bodyBase64.replace(/\s+/g, ""), "base64"), filename);
    } else if (typeof body.text === "string") {
      parsed = filename.toLowerCase().match(/\.(xlsx|xls)$/)
        ? parseHorseSpreadsheetBytes(Buffer.from(body.text, "base64"), filename)
        : parseHorseSpreadsheetText(body.text);
    } else {
      throw new InputError("Paste the spreadsheet or upload a CSV or Excel file.");
    }
  } else if (sourceRaw === "names" || typeof body.text === "string" || Array.isArray(body.names)) {
    source = "names";
    if (Array.isArray(body.names)) {
      parsed = parseHorseNameList(body.names.map((name) => String(name ?? "")).join("\n"));
    } else if (typeof body.text === "string") {
      parsed = parseHorseNameList(body.text);
    } else {
      throw new InputError("Paste the horse names.");
    }
  } else {
    throw new InputError("Paste names, upload a spreadsheet, or add photos of registration papers.");
  }

  if (parsed.drafts.length > HORSE_ONBOARD_MAX_ROWS) parsed.drafts = parsed.drafts.slice(0, HORSE_ONBOARD_MAX_ROWS);
  const existing = await existingHorses(ownerId);
  return {
    source,
    ownershipNote: HORSE_ONBOARD_OWNERSHIP_NOTE,
    horses: markDuplicates(parsed.drafts, existing),
    skipped: parsed.skipped,
    geminiUsed,
  };
}

function saveDraft(raw: unknown): HorseOnboardDraft {
  if (!raw || typeof raw !== "object") throw new InputError("Check the horse list.");
  const draft = draftFromFields(raw as Record<string, unknown>);
  if (!draft) throw new InputError("Enter the horse's name.");
  return draft;
}

function horseInsert(draft: HorseOnboardDraft, ownerId: string) {
  const sex = draft.sex && (HORSE_SEXES as readonly string[]).includes(draft.sex) ? draft.sex : "";
  return {
    owner_id: ownerId,
    name: draft.name,
    breed: draft.breed,
    sex,
    foaled_year: draft.foaledYear,
    color: draft.color,
    sire: draft.sire,
    dam: draft.dam,
    dam_sire: draft.damSire || null,
    status: "racing",
    trainer: draft.trainer,
    location: draft.location,
    description: "",
    visibility: "inherit",
  };
}

export async function saveHorseOnboard(ownerId: string, body: Record<string, unknown>): Promise<HorseOnboardSaveResult> {
  if (!Array.isArray(body.horses) || !body.horses.length) throw new InputError("Choose at least one horse to save.");
  if (body.horses.length > HORSE_ONBOARD_MAX_ROWS) throw new InputError(`Save up to ${HORSE_ONBOARD_MAX_ROWS} horses at a time.`);

  const { count, error: countError } = await supabase
    .from("owner_horses")
    .select("id", { count: "exact", head: true })
    .eq("owner_id", ownerId);
  if (countError) throw countError;
  let remaining = 500 - (count ?? 0);

  const existing = await existingHorses(ownerId);
  const existingKeys = new Set(existing.map((horse) => foldHorseName(horse.name)).filter(Boolean));
  const batchKeys = new Set<string>();
  const saved: HorseOnboardSaveResult["saved"] = [];
  const skipped: HorseOnboardSaveResult["skipped"] = [];

  for (const raw of body.horses) {
    let draft: HorseOnboardDraft;
    try {
      draft = saveDraft(raw);
    } catch (error) {
      skipped.push({ name: clip((raw as { name?: unknown })?.name, 80), reason: error instanceof InputError ? error.message : "Check the horse list." });
      continue;
    }
    const saveAnyway = !!(raw && typeof raw === "object" && (raw as { saveAnyway?: unknown }).saveAnyway === true);
    const key = foldHorseName(draft.name);
    if (!saveAnyway && key && batchKeys.has(key)) {
      skipped.push({ name: draft.name, reason: "duplicate_batch" });
      continue;
    }
    if (!saveAnyway && key && existingKeys.has(key)) {
      skipped.push({ name: draft.name, reason: "duplicate_existing" });
      continue;
    }
    if (remaining <= 0) {
      skipped.push({ name: draft.name, reason: "limit" });
      continue;
    }
    const { data, error } = await supabase.from("owner_horses").insert(horseInsert(draft, ownerId)).select(HORSE_COLUMNS).single();
    if (error || !data) throw error ?? new Error("The horse could not be saved.");
    remaining -= 1;
    if (key) {
      batchKeys.add(key);
      existingKeys.add(key);
    }
    await suggestIndexForOwnerHorse({ id: data.id as string, name: String(data.name), breed: String(data.breed ?? "") }).catch(() => undefined);
    await rememberAuctionMatch("owner_horse", data.id);
    saved.push({ horse: horseView(data, undefined, { mine: true, showEarnings: true, imageCount: 0 }) });
    void noteHorseAdded(ownerId, { id: String(data.id), name: String(data.name), sire: data.sire, dam: data.dam }).catch(() => undefined);
  }

  return { ownershipNote: HORSE_ONBOARD_OWNERSHIP_NOTE, saved, skipped };
}
