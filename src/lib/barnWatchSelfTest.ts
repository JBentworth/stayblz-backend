/**
 * Post-deploy Barn Watch self-test. Runs the dry-run pipeline against the real
 * barn config and never sends SMS, calls, or push.
 */
import {
  BARN_WATCH_PROBE_TIMEOUT_MS,
  barnIdForDeviceKey,
  cameraForBarn,
  camerasForBarn,
  probeCamera,
} from "./barnWatch";
import { parseBarnCamerasJson } from "./barnWatchConfig";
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

function cameraMapParses(parsed: ReturnType<typeof parseBarnCamerasJson>) {
  return !parsed.issues.some((issue) => (
    issue.reason === "BARN_CAMERAS_JSON is not valid JSON"
    || issue.reason === "BARN_CAMERAS_JSON must be a map of barn id to cameras"
  ));
}

function configuredBarnIds() {
  const ids = new Set<string>();
  const cameras = parseBarnCamerasJson();
  for (const id of Object.keys(cameras.barns)) ids.add(id);
  const rawKeys = (process.env.BARN_WATCH_DEVICE_KEYS_JSON ?? "").trim();
  if (rawKeys) {
    try {
      const keys = JSON.parse(rawKeys) as Record<string, unknown>;
      if (keys && typeof keys === "object" && !Array.isArray(keys)) {
        for (const id of Object.keys(keys)) ids.add(id);
      } else if (process.env.NODE_ENV !== "test") {
        console.error("[barn-watch] BARN_WATCH_DEVICE_KEYS_JSON must be a map of barn id to device key");
      }
    } catch {
      if (process.env.NODE_ENV !== "test") {
        console.error("[barn-watch] BARN_WATCH_DEVICE_KEYS_JSON is not valid JSON");
      }
    }
  }
  return { ids: [...ids], cameras };
}

async function streamAnswers(barnId: string, cameraId: string) {
  const camera = cameraForBarn(barnId, cameraId);
  if (!camera || camera.misconfigured || !camera.upstreamHlsUrl) {
    return { ok: false, detail: "no valid upstream" };
  }
  try {
    const ok = await Promise.race([
      probeCamera(barnId, camera),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), BARN_WATCH_PROBE_TIMEOUT_MS + 250)),
    ]);
    return { ok, detail: ok ? "stream answered" : "stream did not answer" };
  } catch {
    return { ok: false, detail: "stream probe failed" };
  }
}

export async function runBarnWatchSelfTest(input: { barnId?: string | null; deviceBarnId?: string | null }) {
  await hydrateBarnWatchHeartbeatStore();
  const configured = configuredBarnIds();
  const barnId = input.deviceBarnId || input.barnId || configured.ids[0] || "";
  const mapOk = cameraMapParses(configured.cameras);
  const steps: Array<{ name: string; ok: boolean; detail: string; blocking?: boolean }> = [];
  steps.push({
    name: "camera_map",
    ok: mapOk,
    detail: configured.cameras.present
      ? (mapOk ? `${configured.cameras.barnCount} barns in camera map` : "camera map did not parse")
      : "BARN_CAMERAS_JSON is unset",
  });
  steps.push({
    name: "barn_config",
    ok: Boolean(barnId && camerasForBarn(barnId).length),
    detail: barnId ? `${camerasForBarn(barnId).length} cameras for barn` : "no barn cameras configured",
  });
  const cameras = barnId ? camerasForBarn(barnId) : [];
  for (const camera of cameras) {
    const valid = Boolean(!camera.misconfigured && (camera.isTest || camera.upstreamHlsUrl));
    steps.push({
      name: `upstream:${camera.id}`,
      ok: valid,
      detail: valid ? (camera.isTest ? "test stream configured" : "valid upstream") : "camera has no valid upstream",
    });
  }
  steps.push({
    name: "heartbeat_store",
    ok: true,
    detail: barnWatchHeartbeatTablesReady() ? "dead-man tables reachable" : "dead-man tables not applied; using process memory",
  });
  if (!barnId || !cameras.length || !mapOk) {
    return { ok: false, dryRun: true as const, sent: false as const, barnId: barnId || null, steps, pipeline: null };
  }
  const camera = cameras[0];
  const pipeline = await runBarnWatchDryRun({
    barnId,
    cameraId: camera.id,
    type: "down_long",
    severity: "critical",
  });
  steps.push(...pipeline.steps);
  for (const row of cameras) {
    const probed = await streamAnswers(barnId, row.id);
    steps.push({
      name: `stream:${row.id}`,
      ok: probed.ok,
      blocking: false,
      detail: probed.detail,
    });
  }
  const blocking = steps.filter((row) => row.blocking !== false);
  return {
    ok: blocking.every((row) => row.ok) && pipeline.sent === false && pipeline.dryRun === true,
    dryRun: true as const,
    sent: false as const,
    barnId,
    cameraId: camera.id,
    steps,
    pipeline,
  };
}
