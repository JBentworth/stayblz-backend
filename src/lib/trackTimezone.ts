/**
 * IANA timezone for a North American track.
 * Unknown United States tracks stay on America/New_York. Unknown Canadian tracks use America/Toronto.
 */

const ZONES: Record<string, string> = {
  "parx-racing": "America/New_York",
  parx: "America/New_York",
  "gulfstream-park": "America/New_York",
  gulfstream: "America/New_York",
  "tampa-bay-downs": "America/New_York",
  "mahoning-valley": "America/New_York",
  "turfway-park": "America/New_York",
  "belmont-park": "America/New_York",
  aqueduct: "America/New_York",
  saratoga: "America/New_York",
  "laurel-park": "America/New_York",
  laurel: "America/New_York",
  "penn-national": "America/New_York",
  "charles-town": "America/New_York",
  "churchill-downs": "America/New_York",
  churchill: "America/New_York",
  keeneland: "America/New_York",
  "finger-lakes": "America/New_York",
  "delaware-park": "America/New_York",
  monmouth: "America/New_York",
  "monmouth-park": "America/New_York",
  "presque-isle-downs": "America/New_York",
  "mountaineer-park": "America/New_York",
  thistledown: "America/New_York",
  "indiana-grand": "America/New_York",
  "horseshoe-indianapolis": "America/New_York",
  "ellis-park": "America/Chicago",
  "fair-grounds": "America/Chicago",
  "oaklawn-park": "America/Chicago",
  oaklawn: "America/Chicago",
  "delta-downs": "America/Chicago",
  delta: "America/Chicago",
  "evangeline-downs": "America/Chicago",
  "louisiana-downs": "America/Chicago",
  "sam-houston": "America/Chicago",
  "sam-houston-park": "America/Chicago",
  "sam-houston-race-park": "America/Chicago",
  "lone-star-park": "America/Chicago",
  "remington-park": "America/Chicago",
  "will-rogers-downs": "America/Chicago",
  hawthorne: "America/Chicago",
  "fairmount-park": "America/Chicago",
  "fonner-park": "America/Chicago",
  "canterbury-park": "America/Chicago",
  "prairie-meadows": "America/Chicago",
  "sunland-park": "America/Denver",
  albuquerque: "America/Denver",
  "down-at-santa-fe": "America/Denver",
  "santa-fe": "America/Denver",
  "ruperto-j-sanchez": "America/Denver",
  "arapaho-park": "America/Denver",
  "wyoming-downs": "America/Denver",
  "turf-paradise": "America/Phoenix",
  "santa-anita": "America/Los_Angeles",
  "santa-anita-park": "America/Los_Angeles",
  "los-alamitos": "America/Los_Angeles",
  "golden-gate": "America/Los_Angeles",
  "golden-gate-fields": "America/Los_Angeles",
  "del-mar": "America/Los_Angeles",
  "emerald-downs": "America/Los_Angeles",
  "pleasanton": "America/Los_Angeles",
  "fresno": "America/Los_Angeles",
  woodbine: "America/Toronto",
  "woodbine-mohawk": "America/Toronto",
  mohawk: "America/Toronto",
  meadowlands: "America/New_York",
  "fort-erie": "America/Toronto",
  "hastings-park": "America/Vancouver",
  "century-mile": "America/Edmonton",
  "century-downs": "America/Edmonton",
  "assiniboia-downs": "America/Winnipeg",
};

/** Zones a North American track can publish. The meetings query still uses only New York and Los Angeles. */
export const TRACK_TIMEZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Phoenix",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Vancouver",
  "America/Edmonton",
  "America/Winnipeg",
] as const;

function fold(value: string) {
  const dashed = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  let start = 0;
  let end = dashed.length;
  while (start < end && dashed.charCodeAt(start) === 45) start += 1;
  while (end > start && dashed.charCodeAt(end - 1) === 45) end -= 1;
  return dashed.slice(start, end);
}

/** Track local time. `slug` may be the HRN slug or the published track name. */
export function trackTimezone(slugOrName: string, country: "us" | "ca" = "us") {
  const key = fold(slugOrName);
  if (ZONES[key]) return ZONES[key];
  return country === "ca" ? "America/Toronto" : "America/New_York";
}
