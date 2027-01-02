/** How GET /api/status reports the database. The rest of the JSON stays as it is. */

export type DatabaseState = "ok" | "slow" | "down";

export type StatusSpeed = { errorPercent: number; slowMs: number | null };

export type StatusProbe = { state?: string } | null | undefined;

const ERROR_PERCENT = 5;
const SLOW_MS = 5_000;

export function statusResponse(
  database: DatabaseState,
  speed?: StatusSpeed,
  probes?: { stallions?: StatusProbe; claimGame?: StatusProbe; raceBriefing?: StatusProbe; aiProvider?: StatusProbe },
): { httpStatus: 200 | 503; ok: boolean; status: "ok" | "degraded" } {
  const down = database === "down";
  const errors = (speed?.errorPercent ?? 0) >= ERROR_PERCENT;
  const latency = (speed?.slowMs ?? 0) >= SLOW_MS;
  const stallionsDown = probes?.stallions?.state === "failing";
  const claimGameDown = probes?.claimGame?.state === "failing";
  const briefingDown = probes?.raceBriefing?.state === "failing";
  const providerDown = probes?.aiProvider?.state === "failing"
    || probes?.aiProvider?.state === "payment_required"
    || probes?.aiProvider?.state === "quota";
  const degraded = database !== "ok" || errors || latency || stallionsDown || claimGameDown || briefingDown || providerDown;
  return { httpStatus: down ? 503 : 200, ok: !degraded, status: degraded ? "degraded" : "ok" };
}

/** A probe that never answered (abort or a dropped connection) can keep a recent good result. */
export function probeTimedOut(error: { message?: string } | null, status: number | undefined): boolean {
  if (!error) return false;
  if (status === 0) return true;
  return /timeout|aborted/i.test(String(error.message ?? ""));
}
