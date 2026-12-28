/**
 * Spoken US racing distances for Stayblz copy.
 * FormFav stores North American trips in metres ("1308m"). US cards use furlongs,
 * miles, or yards. Compact card labels such as "6½f" stay on the race-data path.
 */

export type UsDistanceContext = {
  breed?: string | null;
  country?: string | null;
  timezone?: string | null;
};

const YARD_METERS = 0.9144;
const FURLONG_METERS = 201.168;
const MILE_METERS = 1609.344;
const SNAP_METERS = 12;
const QH_MAX_YARDS = 870;
const QH_MAX_METERS = 796;

const STANDARD: Array<{ meters: number; label: string }> = [
  { meters: 1006, label: "5 furlongs" },
  { meters: 1106, label: "5.5 furlongs" },
  { meters: 1207, label: "6 furlongs" },
  { meters: 1308, label: "6.5 furlongs" },
  { meters: 1408, label: "7 furlongs" },
  { meters: 1509, label: "7.5 furlongs" },
  { meters: 1609, label: "1 mile" },
  { meters: 1673, label: "1 mile 70 yards" },
  { meters: 1710, label: "1 1/16 miles" },
  { meters: 1811, label: "1 1/8 miles" },
  { meters: 1911, label: "1 3/16 miles" },
  { meters: 2012, label: "1 1/4 miles" },
  { meters: 2213, label: "1 3/8 miles" },
  { meters: 2414, label: "1 1/2 miles" },
];

function fold(value: string | null | undefined) {
  return (value ?? "").trim().toLowerCase();
}

export function isQuarterHorseBreed(breed: string | null | undefined) {
  const value = fold(breed).replace(/[_-]+/g, " ");
  return value === "qh" || value.includes("quarter");
}

export function isNorthAmericanRace(context: UsDistanceContext = {}) {
  const country = fold(context.country).toUpperCase();
  if (country && !["US", "CA", "USA", "CAN"].includes(country)) return false;
  const timezone = context.timezone ?? "";
  if (/^(Australia|Pacific\/Auckland|Asia\/|Europe\/|Africa\/)/.test(timezone)) return false;
  return true;
}

function parseMixedNumber(raw: string) {
  const cleaned = raw.replace(/½/g, ".5").replace(/¼/g, ".25").replace(/¾/g, ".75").trim();
  const mixed = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/.exec(cleaned);
  if (mixed) {
    const den = Number(mixed[3]);
    if (!den) return null;
    return Number(mixed[1]) + Number(mixed[2]) / den;
  }
  const fraction = /^(\d+)\s*\/\s*(\d+)$/.exec(cleaned);
  if (fraction) {
    const den = Number(fraction[2]);
    if (!den) return null;
    return Number(fraction[1]) / den;
  }
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

export function metersFromDistance(distance: string | null | undefined) {
  if (!distance) return null;
  const raw = distance.trim();
  if (!raw) return null;
  const meters = /^(\d+(?:\.\d+)?)\s*(?:m|meters?)$/i.exec(raw);
  if (meters && Number(meters[1]) >= 100) return Number(meters[1]);
  const yards = /^(\d+(?:\.\d+)?)\s*(?:y|yd|yards?)$/i.exec(raw);
  if (yards) return Number(yards[1]) * YARD_METERS;
  const furlongs = /^(.+?)\s*f(?:urlongs?)?$/i.exec(raw);
  if (furlongs) {
    const value = parseMixedNumber(furlongs[1]);
    return value == null || value <= 0 ? null : value * FURLONG_METERS;
  }
  if (/^1\s*(?:m|mile)\s*70\s*(?:y|yd|yards?)?$/i.test(raw)) return 1673;
  const miles = /^(.+?)\s*(?:mi|miles?)$/i.exec(raw) ?? /^(\d+(?:\.\d+)?|\d+\s+\d+\s*\/\s*\d+)\s*m$/i.exec(raw);
  if (miles) {
    const value = parseMixedNumber(miles[1]);
    if (value == null || value <= 0 || value >= 100) return null;
    return value * MILE_METERS;
  }
  return null;
}

function snapStandard(meters: number) {
  let best: { meters: number; label: string } | null = null;
  for (const row of STANDARD) {
    const delta = Math.abs(row.meters - meters);
    if (delta <= SNAP_METERS && (!best || delta < Math.abs(best.meters - meters))) best = row;
  }
  return best?.label ?? null;
}

function halfFurlongLabel(meters: number) {
  const halves = Math.round((meters / FURLONG_METERS) * 2) / 2;
  if (halves === 1) return "1 furlong";
  return `${halves} furlongs`;
}

function quarterHorseYards(meters: number) {
  const yards = meters / YARD_METERS;
  return Math.max(5, Math.round(yards / 5) * 5);
}

function useQuarterHorseYards(meters: number, context: UsDistanceContext) {
  const yards = meters / YARD_METERS;
  if (yards > QH_MAX_YARDS && meters > QH_MAX_METERS) return false;
  if (isQuarterHorseBreed(context.breed)) return true;
  if (fold(context.breed)) return false;
  return meters <= QH_MAX_METERS || yards <= QH_MAX_YARDS;
}

export function formatUsRaceDistance(distance: string | null | undefined, context: UsDistanceContext = {}) {
  if (!distance) return null;
  const raw = distance.trim();
  if (!raw) return null;
  if (!isNorthAmericanRace(context)) return raw;
  const meters = metersFromDistance(raw);
  if (meters == null) return raw;
  if (useQuarterHorseYards(meters, context)) return `${quarterHorseYards(meters)} yards`;
  return snapStandard(meters) ?? halfFurlongLabel(meters);
}

export function rewriteMeterDistances(value: string, context: UsDistanceContext = {}) {
  if (!value || !isNorthAmericanRace(context)) return value;
  return value.replace(/\b(\d{3,5}(?:\.\d+)?)\s*(?:m|meters?)\b/gi, (match, amount) => {
    return formatUsRaceDistance(`${amount}m`, context) ?? match;
  });
}
