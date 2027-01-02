/**
 * Admin registry evidence stores match confidence as 0–1.
 * A missing claim match used to leave 0 even when the filing itself was complete.
 * Read-time scoring fills that gap without rewriting stored rows.
 */
export function evidenceRecordConfidence(row: {
  registry?: unknown;
  registrationNumber?: unknown;
  registration_number?: unknown;
  ownerNameOnRecord?: unknown;
  owner_name_on_record?: unknown;
  matchConfidence?: unknown;
  match_confidence?: unknown;
}): number {
  const stored = Number(row.matchConfidence ?? row.match_confidence);
  if (Number.isFinite(stored) && stored > 0) return stored > 1 ? Math.min(1, stored / 100) : stored;
  const registry = String(row.registry ?? "").trim();
  const number = String(row.registrationNumber ?? row.registration_number ?? "").trim();
  const owner = String(row.ownerNameOnRecord ?? row.owner_name_on_record ?? "").trim();
  if (registry && number && owner) return 0.7;
  if (registry && number) return 0.5;
  if (registry || number) return 0.25;
  return 0;
}
