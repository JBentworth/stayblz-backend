/**
 * Exclusive file lease so foaling alert jobs run on exactly one Stayblz API
 * process. holder.json is created with O_EXCL. A heartbeat file proves the
 * holder is alive. A dead pid or a stale heartbeat can be stolen.
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type JobLeaseRecord = {
  token: string;
  pid: number;
  color: string;
  holder: string;
  acquiredAt: number;
  heartbeatAt: number;
};

export type JobLeaseOptions = {
  dir?: string;
  now?: number;
  ttlMs?: number;
  pid?: number;
  color?: string;
  holder?: string;
};

const DEFAULT_TTL_MS = 15_000;

export function jobLeaseEnabled() {
  if (process.env.NODE_ENV === "test") return process.env.STAYBLZ_JOB_LEASE === "on";
  if ((process.env.STAYBLZ_JOB_LEASE ?? "").trim().toLowerCase() === "off") return false;
  if ((process.env.STAYBLZ_JOB_LEASE ?? "").trim().toLowerCase() === "on") return true;
  return Boolean((process.env.STAYBLZ_COLOR ?? "").trim());
}

export function jobLeaseDir(override?: string) {
  if (override) return override;
  const fromEnv = (process.env.STAYBLZ_JOB_LEASE_DIR ?? "").trim();
  if (fromEnv) return fromEnv;
  return path.join(process.cwd(), ".stayblz-job-lease");
}

export function jobLeaseTtlMs(override?: number) {
  if (override && override > 0) return override;
  const raw = Number(process.env.STAYBLZ_JOB_LEASE_TTL_MS);
  if (Number.isFinite(raw) && raw >= 200) return raw;
  return DEFAULT_TTL_MS;
}

function holderPath(dir: string) {
  return path.join(dir, "holder.json");
}

function beatPath(dir: string, token: string) {
  return path.join(dir, `beat.${token}`);
}

export function pidAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readJobLease(dir = jobLeaseDir()): JobLeaseRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(holderPath(dir), "utf8")) as JobLeaseRecord;
    if (!parsed || typeof parsed.token !== "string" || !parsed.token) return null;
    if (!Number.isInteger(parsed.pid)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function beatAt(dir: string, record: JobLeaseRecord) {
  try {
    const raw = fs.readFileSync(beatPath(dir, record.token), "utf8").trim();
    const stamped = Number(raw);
    if (Number.isFinite(stamped) && stamped > 0) return stamped;
  } catch {
    // Fall through to the holder record.
  }
  return record.heartbeatAt;
}

export function jobLeaseExpired(record: JobLeaseRecord, now = Date.now(), ttlMs = jobLeaseTtlMs(), dir = jobLeaseDir()) {
  if (!pidAlive(record.pid)) return true;
  return now - beatAt(dir, record) > ttlMs;
}

function writeExclusive(file: string, body: string) {
  const fd = fs.openSync(file, "wx");
  try {
    fs.writeFileSync(fd, body);
  } finally {
    fs.closeSync(fd);
  }
}

function writeBeat(dir: string, token: string, now: number) {
  fs.writeFileSync(beatPath(dir, token), `${now}\n`);
}

function removeBeat(dir: string, token: string) {
  try {
    fs.unlinkSync(beatPath(dir, token));
  } catch {
    // Already gone.
  }
}

function makeRecord(opts: JobLeaseOptions, now: number): JobLeaseRecord {
  return {
    token: randomBytes(16).toString("hex"),
    pid: opts.pid ?? process.pid,
    color: opts.color ?? (process.env.STAYBLZ_COLOR ?? "single"),
    holder: opts.holder ?? (process.env.STAYBLZ_APP_NAME ?? `pid-${opts.pid ?? process.pid}`),
    acquiredAt: now,
    heartbeatAt: now,
  };
}

function stealExpired(dir: string, current: JobLeaseRecord, pid: number) {
  const stale = path.join(dir, `holder.stale.${pid}.${Date.now()}`);
  try {
    fs.renameSync(holderPath(dir), stale);
  } catch {
    return false;
  }
  try {
    fs.unlinkSync(stale);
  } catch {
    // Best-effort cleanup.
  }
  removeBeat(dir, current.token);
  return true;
}

export function tryAcquireJobLease(opts: JobLeaseOptions = {}): JobLeaseRecord | null {
  const dir = jobLeaseDir(opts.dir);
  const now = opts.now ?? Date.now();
  const ttlMs = jobLeaseTtlMs(opts.ttlMs);
  const pid = opts.pid ?? process.pid;
  fs.mkdirSync(dir, { recursive: true });

  const current = readJobLease(dir);
  if (current && current.pid === pid && !jobLeaseExpired(current, now, ttlMs, dir)) {
    writeBeat(dir, current.token, now);
    return { ...current, heartbeatAt: now };
  }
  if (current && !jobLeaseExpired(current, now, ttlMs, dir)) return null;
  if (current && jobLeaseExpired(current, now, ttlMs, dir)) {
    if (!stealExpired(dir, current, pid)) return null;
  }

  const record = makeRecord({ ...opts, pid }, now);
  try {
    writeExclusive(holderPath(dir), `${JSON.stringify(record)}\n`);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code) : "";
    if (code === "EEXIST") return null;
    throw error;
  }
  writeBeat(dir, record.token, now);
  const held = readJobLease(dir);
  if (!held || held.token !== record.token || held.pid !== pid) {
    removeBeat(dir, record.token);
    return null;
  }
  return record;
}

export function heartbeatJobLease(token: string, opts: JobLeaseOptions = {}) {
  const dir = jobLeaseDir(opts.dir);
  const now = opts.now ?? Date.now();
  const pid = opts.pid ?? process.pid;
  const current = readJobLease(dir);
  if (!current || current.token !== token || current.pid !== pid) return false;
  writeBeat(dir, token, now);
  const after = readJobLease(dir);
  return Boolean(after && after.token === token && after.pid === pid);
}

export function releaseJobLease(token: string, opts: JobLeaseOptions = {}) {
  const dir = jobLeaseDir(opts.dir);
  const pid = opts.pid ?? process.pid;
  const current = readJobLease(dir);
  if (!current || current.token !== token || current.pid !== pid) return false;
  try {
    fs.unlinkSync(holderPath(dir));
  } catch {
    return false;
  }
  removeBeat(dir, token);
  return true;
}

export function jobLeaseHolder(opts: JobLeaseOptions = {}) {
  const dir = jobLeaseDir(opts.dir);
  const current = readJobLease(dir);
  if (!current) return null;
  if (jobLeaseExpired(current, opts.now ?? Date.now(), jobLeaseTtlMs(opts.ttlMs), dir)) return null;
  return current;
}
