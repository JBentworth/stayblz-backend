/**
 * Post times as exact moments (UTC), for GET /api/public/racing/meetings (docs/public-racing.md): `postTimeUtc` from a
 * track's local clock (racing tables, postTimeUtc below) and from a provider's own timestamp (FormFav, instantUtc).
 *
 * A race's `postTime` is the track's local clock ("13:40") on the meeting's local date, with no time zone stored.
 * To turn it into one exact moment we need the track's IANA time zone, which nothing in the racing tables records.
 * The only safe source today is the track's country, and only for countries that have one time zone for all their
 * racing. Anything else (US, Canada, Australia, Brazil, Mexico, a blank country…) stays unknown: no guessing.
 */

/** Track country (ISO 3166 alpha-2) → its one IANA time zone. Add a country only if one zone covers all of it. */
export const TRACK_TIME_ZONES: Readonly<Record<string, string>> = {
  GB: "Europe/London",
  IE: "Europe/Dublin",
  FR: "Europe/Paris",
  HK: "Asia/Hong_Kong",
};

/** The IANA time zone for a track's country, or null when it can't be known from the country alone. */
export function trackTimeZone(country: unknown): string | null {
  if (typeof country !== "string") return null;
  return Object.prototype.hasOwnProperty.call(TRACK_TIME_ZONES, country) ? TRACK_TIME_ZONES[country] : null;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Same rule as racing_races.post_time and the admin form: 24-hour, the hour may be one digit ("9:05").
const TIME = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
/** Throws RangeError for a zone the runtime doesn't know; callers catch it. */
function formatter(zone: string) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, f);
  }
  return f;
}

/** The wall clock in `zone` at instant `ms`, read back as if it were UTC (milliseconds). */
function wallClock(ms: number, zone: string) {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = Number(p.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/**
 * A local date ("2099-06-01") and local post time ("13:40") at a track in `zone` ("Europe/London") → the exact moment
 * as ISO 8601 UTC ("2099-06-01T12:40:00.000Z"). Daylight saving time comes from the IANA zone rules.
 *
 * Returns null, never throws, when anything is missing or wrong: no zone, an unknown zone, a blank or malformed time,
 * an impossible date, or a clock time that doesn't exist (skipped when clocks go forward) or happens twice (when
 * clocks go back) on that date, since picking one of two moments would be a guess.
 */
export function postTimeUtc(date: unknown, time: unknown, zone: unknown): string | null {
  if (typeof date !== "string" || typeof time !== "string" || typeof zone !== "string" || !zone) return null;
  const d = DATE.exec(date);
  const t = TIME.exec(time.trim());
  if (!d || !t) return null;
  const [year, month, day, hour, minute] = [Number(d[1]), Number(d[2]), Number(d[3]), Number(t[1]), Number(t[2])];
  const target = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(target);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  try {
    // The zone's UTC offset a day either side of the target covers any change of clocks near it. Every offset gives
    // a candidate moment; keep the ones whose local clock really reads the target.
    const offsets = new Set([target - DAY_MS, target, target + DAY_MS].map((ms) => wallClock(ms, zone) - ms));
    const moments = new Set<number>();
    for (const offset of offsets) {
      const ms = target - offset;
      if (wallClock(ms, zone) === target) moments.add(ms);
    }
    return moments.size === 1 ? new Date([...moments][0]).toISOString() : null;
  } catch {
    return null; // An unknown time zone (RangeError) or anything else unexpected: unknown, not an error answer.
  }
}

// ISO 8601 date-time that names its own offset: "2026-12-10T17:50:00Z", "2026-12-10T12:50:00-05:00", "…T12:50-0500".
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))$/i;

/**
 * An exact moment as a provider wrote it (FormFav's `startTime`) → ISO 8601 UTC ("2026-12-10T17:50:00.000Z").
 * Only text that states its offset (Z or ±hh:mm) is accepted: a time without one would be read in this server's own
 * zone, which is a guess. Impossible dates and times (30 February, 25:00) give null too, where Date.parse would
 * quietly roll them over. Never throws.
 */
export function instantUtc(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = INSTANT.exec(value.trim());
  if (!m) return null;
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(m[i]));
  const second = m[6] === undefined ? 0 : Number(m[6]);
  const ms = m[7] === undefined ? 0 : Math.floor(Number(`0.${m[7]}`) * 1000);
  const offsetMinutes = m[8] ? 0 : (m[9] === "-" ? -1 : 1) * (Number(m[10]) * 60 + Number(m[11]));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  if (!m[8] && (Number(m[10]) > 23 || Number(m[11]) > 59)) return null;
  const local = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(local);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  const at = local - offsetMinutes * 60_000;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}
