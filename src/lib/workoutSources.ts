const OFF = new Set(["off", "false", "0", "no"]);

/** Env wins over the admin toggle. WORKOUTS_SOURCE_LOSALAMITOS=off hides that source immediately. */
export function sourceLive(key: string, adminEnabled: boolean, env: NodeJS.ProcessEnv = process.env) {
  const flag = (env[`WORKOUTS_SOURCE_${key.toUpperCase()}`] ?? "").trim().toLowerCase();
  if (OFF.has(flag)) return false;
  return adminEnabled;
}
