/**
 * Trainer details for one barn horse. Stored on the existing member_horses.inventory JSON
 * under `trainer`. Nothing here emails a client. Blank fields are omitted from the response.
 */

const STATUSES = ["In training", "Racing", "Layup", "Turned out", "Shipped", "Resting"] as const;

const LIMITS: Record<string, number> = {
  barnName: 120,
  color: 80,
  markings: 400,
  registrationNumber: 40,
  microchip: 40,
  tattoo: 40,
  sire: 80,
  dam: 80,
  damSire: 80,
  phone: 40,
  email: 120,
  stall: 80,
  billingNote: 400,
  feedAm: 200,
  feedPm: 200,
  hay: 200,
  supplements: 300,
  allergies: 300,
  turnout: 300,
  farrierLast: 10,
  farrierNext: 10,
  farrierNotes: 400,
  cogginsOn: 10,
  cogginsExpires: 10,
  healthCertOn: 10,
  vaccinations: 400,
  deworming: 200,
  dental: 200,
  medications: 400,
  vetName: 120,
  vetPhone: 40,
  emergency: 400,
  discipline: 80,
  trainingNotes: 800,
  tack: 400,
  recentWork: 400,
  trainerNotes: 2000,
  status: 40,
};

const DATES = new Set(["farrierLast", "farrierNext", "cogginsOn", "cogginsExpires", "healthCertOn"]);

export function trainerInput(value: unknown) {
  if (value === undefined || value === null) return {} as Record<string, string | number | null>;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_input");
  const src = value as Record<string, unknown>;
  const out: Record<string, string | number | null> = {};
  for (const key of Object.keys(LIMITS)) {
    if (src[key] === undefined) continue;
    if (src[key] === null || src[key] === "") {
      out[key] = "";
      continue;
    }
    if (typeof src[key] !== "string") throw new Error("invalid_input");
    const trimmed = src[key].trim();
    if (trimmed.length > LIMITS[key]) throw new Error("invalid_input");
    if (DATES.has(key) && !/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) throw new Error("invalid_input");
    if (key === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) throw new Error("invalid_input");
    if (key === "status" && !STATUSES.includes(trimmed as (typeof STATUSES)[number])) throw new Error("invalid_input");
    if (trimmed.toLowerCase() === "verified owner") throw new Error("invalid_input");
    out[key] = trimmed;
  }
  if (src.foalYear !== undefined) {
    if (src.foalYear === null || src.foalYear === "") out.foalYear = null;
    else if (typeof src.foalYear !== "number" || !Number.isInteger(src.foalYear) || src.foalYear < 1980 || src.foalYear > 2100) throw new Error("invalid_input");
    else out.foalYear = src.foalYear;
  }
  return out;
}

export function mergeTrainer(current: unknown, patch: unknown) {
  const base = trainerInput(current && typeof current === "object" ? current : {});
  return { ...base, ...trainerInput(patch) };
}

/** Drops blanks. Never includes a "Verified owner" label. */
export function presentTrainer(value: unknown) {
  let parsed: Record<string, string | number | null>;
  try {
    parsed = trainerInput(value ?? {});
  } catch {
    return {};
  }
  const shown: Record<string, string | number> = {};
  for (const [key, item] of Object.entries(parsed)) {
    if (item === "" || item === null) continue;
    if (typeof item === "string" && item.toLowerCase() === "verified owner") continue;
    shown[key] = item;
  }
  return shown;
}

export function papersLabel(status: unknown) {
  return status === "registry_documented" ? "Registry papers on file" : null;
}
