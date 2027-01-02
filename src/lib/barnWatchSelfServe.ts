/** Off unless the value is exactly "on". Self-serve camera pairing stays hidden otherwise. */
export function barnWatchSelfServeOn() {
  return (process.env.BARN_WATCH_SELF_SERVE ?? "").trim() === "on";
}

export function barnWatchMaxStreams() {
  const raw = Number(process.env.BARN_WATCH_MAX_STREAMS);
  if (!Number.isInteger(raw) || raw < 1) return null;
  return raw;
}

export function barnWatchBridgeOrigin() {
  return (process.env.BARN_WATCH_BRIDGE_ORIGIN ?? "").trim().replace(/\/+$/, "");
}
