/** How GET /api/status reports the database. The rest of the JSON stays as it is. */

export type DatabaseState = "ok" | "slow" | "down";

export type StatusSpeed = { errorPercent: number; slowMs: number | null };

const ERROR_PERCENT = 5;
const SLOW_MS = 5_000;

export function statusResponse(database: DatabaseState, speed?: StatusSpeed): { httpStatus: 200 | 503; ok: boolean; status: "ok" | "degraded" } {
  const down = database === "down";
  const errors = (speed?.errorPercent ?? 0) >= ERROR_PERCENT;
  const latency = (speed?.slowMs ?? 0) >= SLOW_MS;
  const degraded = database !== "ok" || errors || latency;
  return { httpStatus: down ? 503 : 200, ok: !degraded, status: degraded ? "degraded" : "ok" };
}

/** A probe that never answered (abort or a dropped connection) can keep a recent good result. */
export function probeTimedOut(error: { message?: string } | null, status: number | undefined): boolean {
  if (!error) return false;
  if (status === 0) return true;
  return /timeout|aborted/i.test(String(error.message ?? ""));
}
