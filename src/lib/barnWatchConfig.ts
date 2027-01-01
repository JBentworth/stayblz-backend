/**
 * Barn Watch camera-map parsing. Invalid JSON or a bad camera upstream is
 * reported loudly. Values, URLs, and secrets are never written to logs.
 */
function barnWatchOn() {
  return (process.env.FEATURE_BARN_WATCH ?? "").trim() === "on";
}

const BARN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CAMERA_ID = /^[A-Za-z0-9._-]{1,64}$/;

export type BarnWatchConfigIssue = {
  barnId: string | null;
  cameraId: string | null;
  reason: string;
};

export type ParsedBarnCameras = {
  ok: boolean;
  present: boolean;
  length: number;
  barnCount: number;
  cameraCount: number;
  issues: BarnWatchConfigIssue[];
  barns: Record<string, unknown[]>;
};

let lastLogged = "";

function logConfigError(message: string) {
  if (process.env.NODE_ENV === "test") return;
  if (lastLogged === message) return;
  lastLogged = message;
  console.error("[barn-watch]", message);
}

export function resetBarnWatchConfigLog() {
  lastLogged = "";
}

function allowedUpstreamUrl(value: string) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && (process.env.NODE_ENV === "test" || parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
    return parsed;
  }
  return null;
}

export function parseBarnCamerasJson(raw = process.env.BARN_CAMERAS_JSON): ParsedBarnCameras {
  const text = (raw ?? "").trim();
  if (!text) {
    return { ok: true, present: false, length: 0, barnCount: 0, cameraCount: 0, issues: [], barns: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    logConfigError("BARN_CAMERAS_JSON is not valid JSON");
    return {
      ok: false,
      present: true,
      length: text.length,
      barnCount: 0,
      cameraCount: 0,
      issues: [{ barnId: null, cameraId: null, reason: "BARN_CAMERAS_JSON is not valid JSON" }],
      barns: {},
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    logConfigError("BARN_CAMERAS_JSON must be a map of barn id to cameras");
    return {
      ok: false,
      present: true,
      length: text.length,
      barnCount: 0,
      cameraCount: 0,
      issues: [{ barnId: null, cameraId: null, reason: "BARN_CAMERAS_JSON must be a map of barn id to cameras" }],
      barns: {},
    };
  }
  const barns: Record<string, unknown[]> = {};
  const issues: BarnWatchConfigIssue[] = [];
  let cameraCount = 0;
  for (const [barnId, list] of Object.entries(parsed as Record<string, unknown>)) {
    if (!BARN_ID.test(barnId)) {
      issues.push({ barnId: null, cameraId: null, reason: "camera map has an invalid barn id" });
      continue;
    }
    if (!Array.isArray(list)) {
      issues.push({ barnId, cameraId: null, reason: "barn cameras must be a list" });
      continue;
    }
    barns[barnId] = list;
    for (const row of list) {
      cameraCount += 1;
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        issues.push({ barnId, cameraId: null, reason: "camera entry is not an object" });
        continue;
      }
      const item = row as Record<string, unknown>;
      const cameraId = typeof item.id === "string" ? item.id : null;
      if (!cameraId || !CAMERA_ID.test(cameraId) || typeof item.name !== "string" || !item.name.trim()) {
        issues.push({ barnId, cameraId, reason: "camera id or name is invalid" });
        continue;
      }
      if (typeof item.barnId === "string" && item.barnId.trim() && item.barnId.trim() !== barnId) {
        issues.push({ barnId, cameraId, reason: "camera barnId does not match its barn" });
        continue;
      }
      const rawSub = typeof item.subUrl === "string" ? item.subUrl.trim()
        : typeof item.upstreamHlsUrl === "string" ? item.upstreamHlsUrl.trim()
        : "";
      if (!rawSub) {
        issues.push({ barnId, cameraId, reason: "camera has no upstream" });
        continue;
      }
      if (!allowedUpstreamUrl(rawSub)) {
        issues.push({ barnId, cameraId, reason: "camera upstream is invalid" });
      }
    }
  }
  if (issues.length) {
    logConfigError(`BARN_CAMERAS_JSON has ${issues.length} camera config problem${issues.length === 1 ? "" : "s"}`);
  }
  return {
    ok: issues.length === 0,
    present: true,
    length: text.length,
    barnCount: Object.keys(barns).length,
    cameraCount,
    issues,
    barns,
  };
}

export function configuredBarnIdsFromCameras() {
  return Object.keys(parseBarnCamerasJson().barns);
}

export function barnWatchConfigHealth() {
  const parsed = parseBarnCamerasJson();
  const keysRaw = (process.env.BARN_WATCH_DEVICE_KEYS_JSON ?? "").trim();
  let deviceKeysOk = true;
  let deviceKeyCount = 0;
  if (keysRaw) {
    try {
      const keys = JSON.parse(keysRaw) as unknown;
      if (!keys || typeof keys !== "object" || Array.isArray(keys)) deviceKeysOk = false;
      else deviceKeyCount = Object.keys(keys as Record<string, unknown>).length;
    } catch {
      deviceKeysOk = false;
      logConfigError("BARN_WATCH_DEVICE_KEYS_JSON is not valid JSON");
    }
  }
  const misconfiguredCount = parsed.issues.filter((issue) => issue.cameraId).length;
  const configOk = parsed.ok && deviceKeysOk;
  return {
    on: barnWatchOn(),
    configOk,
    camerasJsonPresent: parsed.present,
    camerasJsonParses: !parsed.issues.some((issue) => issue.reason === "BARN_CAMERAS_JSON is not valid JSON" || issue.reason === "BARN_CAMERAS_JSON must be a map of barn id to cameras"),
    barnCount: parsed.barnCount,
    cameraCount: parsed.cameraCount,
    misconfiguredCount,
    deviceKeysPresent: Boolean(keysRaw),
    deviceKeysParses: deviceKeysOk,
    deviceKeyCount,
    state: !barnWatchOn() ? "off" : configOk ? "ok" : "misconfigured",
  };
}

export function cameraConfigIssue(barnId: string, cameraId: string) {
  return parseBarnCamerasJson().issues.find((issue) => issue.barnId === barnId && issue.cameraId === cameraId) ?? null;
}
