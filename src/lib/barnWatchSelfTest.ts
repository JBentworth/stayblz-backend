/**
 * Post-deploy Barn Watch self-test. Runs the dry-run pipeline against the real
 * barn config and never sends SMS, calls, or push.
 */
import { barnIdForDeviceKey, camerasForBarn } from "./barnWatch";
import { runBarnWatchDryRun } from "./barnWatchDryRun";
import { barnWatchHeartbeatTablesReady, hydrateBarnWatchHeartbeatStore } from "./barnWatchHeartbeatStore";

export function barnWatchSelfTestToken() {
  return (process.env.BARN_WATCH_SELF_TEST_TOKEN ?? "").trim();
}

export function barnWatchSelfTestAuthorized(sent: string) {
  if (!sent) return { ok: false as const, barnId: null as string | null };
  const barnId = barnIdForDeviceKey(sent);
  if (barnId) return { ok: true as const, barnId };
  const token = barnWatchSelfTestToken();
  if (token && sent === token) return { ok: true as const, barnId: null as string | null };
  return { ok: false as const, barnId: null as string | null };
}

function configuredBarnIds() {
  const ids = new Set<string>();
  try {
    const parsed = JSON.parse(process.env.BARN_CAMERAS_JSON || "{}") as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const id of Object.keys(parsed)) ids.add(id);
    }
  } catch {
    // Ignore a malformed camera map; the dry-run step will fail closed.
  }
  try {
    const keys = JSON.parse(process.env.BARN_WATCH_DEVICE_KEYS_JSON || "{}") as Record<string, unknown>;
    if (keys && typeof keys === "object" && !Array.isArray(keys)) {
      for (const id of Object.keys(keys)) ids.add(id);
    }
  } catch {
    // Ignore a malformed device-key map.
  }
  return [...ids];
}

export async function runBarnWatchSelfTest(input: { barnId?: string | null; deviceBarnId?: string | null }) {
  await hydrateBarnWatchHeartbeatStore();
  const barnId = input.deviceBarnId || input.barnId || configuredBarnIds()[0] || "";
  const steps = [];
  steps.push({
    name: "barn_config",
    ok: Boolean(barnId && camerasForBarn(barnId).length),
    detail: barnId ? `${camerasForBarn(barnId).length} cameras for barn` : "no barn cameras configured",
  });
  steps.push({
    name: "heartbeat_store",
    ok: true,
    detail: barnWatchHeartbeatTablesReady() ? "dead-man tables reachable" : "dead-man tables not applied; using process memory",
  });
  if (!barnId || !camerasForBarn(barnId).length) {
    return { ok: false, dryRun: true as const, sent: false as const, barnId: barnId || null, steps, pipeline: null };
  }
  const camera = camerasForBarn(barnId)[0];
  const pipeline = await runBarnWatchDryRun({
    barnId,
    cameraId: camera.id,
    type: "down_long",
    severity: "critical",
  });
  steps.push(...pipeline.steps);
  return {
    ok: steps.every((row) => row.ok) && pipeline.sent === false && pipeline.dryRun === true,
    dryRun: true as const,
    sent: false as const,
    barnId,
    cameraId: camera.id,
    steps,
    pipeline,
  };
}
