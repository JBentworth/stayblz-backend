export type LifetimeRecord = {
  starts: number;
  wins: number;
  places: number;
  shows: number;
  earnings: number | null;
  source: string | null;
};

function whole(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function money(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** One lifetime record. The fullest start count wins; earnings stay with that same record. */
export function pickLifetimeRecord(
  candidates: Array<{ starts?: number | null; wins?: number | null; places?: number | null; shows?: number | null; earnings?: number | null; source?: string | null } | null | undefined>,
): LifetimeRecord | null {
  let best: LifetimeRecord | null = null;
  for (const row of candidates) {
    const starts = whole(row?.starts);
    if (starts == null || starts < 0) continue;
    const next: LifetimeRecord = {
      starts,
      wins: whole(row?.wins) ?? 0,
      places: whole(row?.places) ?? 0,
      shows: whole(row?.shows) ?? 0,
      earnings: money(row?.earnings),
      source: typeof row?.source === "string" ? row.source : null,
    };
    if (!best || next.starts > best.starts || (next.starts === best.starts && (next.earnings ?? -1) > (best.earnings ?? -1))) {
      best = next;
    }
  }
  return best;
}
