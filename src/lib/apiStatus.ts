/** How GET /api/status reports the database. The rest of the JSON stays as it is. */

export type DatabaseState = "ok" | "slow" | "down";

export function statusResponse(database: DatabaseState): { httpStatus: 200 | 503; ok: boolean } {
  const down = database === "down";
  return { httpStatus: down ? 503 : 200, ok: !down };
}

/** A probe that never answered (abort or a dropped connection) can keep a recent good result. */
export function probeTimedOut(error: { message?: string } | null, status: number | undefined): boolean {
  if (!error) return false;
  if (status === 0) return true;
  return /timeout|aborted/i.test(String(error.message ?? ""));
}
