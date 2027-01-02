/** Wizard answers arrive as catalog labels, Stayblz source keys, or both. Map every known label onto the source the PDF maps read. */

const LABEL_SOURCE: Record<string, string> = {
  "horse name": "horse.name",
  "horse's name": "horse.name",
  "horse's current name": "horse.name",
  "mare's name": "horse.name",
  "stallion name": "horse.name",
  "registration number": "horse.registration_number",
  "horse registration number": "horse.registration_number",
  "foal details (if not yet registered): birthdate": "horse.foaling_date",
  "date of birth (mm/dd/yyyy)": "horse.foaling_date",
  "date of birth": "horse.foaling_date",
  "state/country born": "horse.foaling_state_country",
  "state born": "horse.foaling_state_country",
  "sire name": "horse.sire_name",
  "sire": "horse.sire_name",
  "sire reg no": "horse.sire_reg",
  "sire registration number": "horse.sire_reg",
  "sire owner's name": "horse.sire_owner",
  "dam name": "horse.dam_name",
  "dam": "horse.dam_name",
  "dam reg no": "horse.dam_reg",
  "dam registration number": "horse.dam_reg",
  "dam owner's name": "horse.dam_owner",
  "foal details: dam's name and registration number": "horse.dam_line",
  "foal details: sire's name and registration number": "horse.sire_line",
  "color (check one)": "horse.color",
  "color of horse": "horse.color",
  "gender (stallion/mare/gelding)": "horse.sex",
  "breeding dates": "breeding.cover_dates",
  "breeding method (live cover/transported/frozen/icsi/embryo...)": "breeding.method",
  "breeding year": "breeding.year",
  "date of sale / date possession of horse actually changed (mm/dd/yyyy)": "sale.date",
  "date of sale": "sale.date",
  "sold to: name of buyer": "buyer.full_name",
  "buyer aqha member id": "buyer.member_id",
  "buyer address": "buyer.address",
  "buyer city, state": "buyer.city_state",
  "buyer city": "buyer.city",
  "buyer state": "buyer.state",
  "buyer zip code": "buyer.zip",
  "buyer phone number": "buyer.phone",
  "buyer email address": "buyer.email",
  "seller aqha member id": "owner.member_id",
  "seller printed name": "owner.full_name",
  "seller address": "owner.address",
  "seller city, state": "owner.city_state",
  "seller zip code": "owner.zip",
  "seller phone number": "owner.phone",
  "seller email address": "owner.email",
  "owner phone": "owner.phone",
  "daytime telephone number": "owner.phone",
  "owner email": "owner.email",
  "email address": "owner.email",
  "email": "owner.email",
  "owner address": "owner.address",
  "address": "owner.address",
  "owner zip": "owner.zip",
  "zip code": "owner.zip",
  "owner city and state": "owner.city_state",
  "city, state": "owner.city_state",
  "city, state, country": "owner.city_state",
  "owner aqha id": "owner.member_id",
  "aqha id number": "owner.member_id",
  "aqha id": "owner.member_id",
  "aqha id (each signer)": "owner.member_id",
  "aqha membership id": "owner.member_id",
  "aqha member id": "owner.member_id",
  "owner name": "owner.full_name",
  "name of owner": "owner.full_name",
  "name of lessee": "lease.lessee_name",
  "lessee aqha member id": "lease.lessee_member_id",
  "owner aqha member id": "owner.member_id",
  "lessee address": "lease.lessee_address",
  "lessee city, state": "lease.lessee_city_state",
  "lessee zip code": "lease.lessee_zip",
  "lease dates (from - to)": "lease.dates",
  "lease dates": "lease.dates",
  "registered name of mare(s) bred": "breeding.mare_name",
  "mare registration #": "breeding.mare_reg",
  "dates mare was exposed (mm/dd - mm/dd)": "breeding.exposure_dates",
  "breeding method (live cover/transported semen/frozen semen/icsi/embryo in vivo or in vitro)": "breeding.method",
  "color - correct horse color": "correction.color",
  "gender - correct horse gender": "correction.gender",
  "brand": "correction.brand",
  "microchip - correct number": "correction.microchip",
  "markings - correct markings": "correction.markings",
  "other - specify": "correction.other",
  "written description - head": "horse.markings_head",
  "written description - left fore leg": "horse.markings_lf",
  "written description - right fore leg": "horse.markings_rf",
  "written description - left hind leg": "horse.markings_lh",
  "written description - right hind leg": "horse.markings_rh",
  "color of mane and tail": "horse.mane_tail",
  "left eye color": "horse.left_eye",
  "right eye color": "horse.right_eye",
  "microchip number": "horse.microchip",
  "scars/brands, microchip number, other unusual markings": "horse.marks_notes",
  "scars and/or brands - location on horse": "horse.brands",
  "part 1: what happened to the certificate (lost / never received / mailed to aqha / mailed to other individual / other)": "duplicate.reason",
  "part 1: name and address of secondary party (if given to someone)": "duplicate.secondary",
  "secondary party name": "duplicate.secondary_name",
  "secondary party address": "duplicate.secondary_address",
  "location of microchip (left nuchal ligament / right nuchal ligament / upper lip / other)": "horse.microchip_location",
  "demographics: breeding intention": "choice.demographics",
  "markings: no markings / dorsal stripe / excessive white": "choice.markings",
  "rush / overnight options": "choice.rush_label",
  "stallion stands south of the equator (checkbox)": "choice.hemisphere",
  "fee selections (stallion fee, per-mare fee, late fee, 12-month membership)": "choice.fees",
  "lifetime embryo enrollment (checkbox)": "embryo.lifetime",
  "embryo enrollment for one breeding season: breeding year": "embryo.year",
  "genetic testing selections (dna/pv, panel, hypp, coat color)": "choice.genetic",
  "membership selection (3 year/12 month/life)": "choice.membership",
  "fee selections: transfer fee / 12-month membership / youth membership / rush / shipping": "choice.fees",
  "areas of interest (marketing checkboxes)": "choice.interests",
  "permit number(s) (if permits used)": "breeding.permit",
  "reserved name box (name already reserved)": "choice.reserved_name",
};

const SOURCE_ALIAS: Record<string, string[]> = {
  "buyer.city": ["buyer.city_state"],
  "buyer.city_state": ["buyer.city"],
  "owner.city": ["owner.city_state"],
  "lease.lessee_name": ["buyer.full_name"],
  "lease.lessee_member_id": ["buyer.member_id"],
  "lease.lessee_address": ["buyer.address"],
  "lease.lessee_city_state": ["buyer.city_state", "buyer.city"],
  "lease.lessee_zip": ["buyer.zip"],
  "horse.sire_line": ["horse.sire_name"],
  "horse.dam_line": ["horse.dam_name"],
};

export function normalizeLabel(label: string) {
  return label.replace(/\s+/g, " ").trim().toLowerCase();
}

export function sourceForAnswerKey(key: string) {
  if (!key) return "";
  if (key.startsWith("field:")) return key;
  if (/^[a-z]+(?:\.[a-z0-9_]+)+$/.test(key)) return key;
  return LABEL_SOURCE[normalizeLabel(key)] ?? "";
}

export function applyAnswerAliases(values: Record<string, string>) {
  for (const [key, value] of Object.entries({ ...values })) {
    if (!value) continue;
    const source = sourceForAnswerKey(key);
    if (source && !values[source]) values[source] = value;
    for (const alias of SOURCE_ALIAS[source] ?? SOURCE_ALIAS[key] ?? []) {
      if (!values[alias]) values[alias] = value;
    }
  }
  if (values["buyer.city"] && values["buyer.state"]) {
    const combined = `${values["buyer.city"].replace(/,\s*[A-Z]{2}$/i, "").trim()}, ${values["buyer.state"]}`;
    if (!values["buyer.city_state"] || !values["buyer.city_state"].includes(values["buyer.state"]) || values["buyer.city_state"] === values["buyer.city"]) {
      values["buyer.city_state"] = combined;
    }
  }
  if (values["buyer.city_state"] && !values["buyer.city"]) values["buyer.city"] = values["buyer.city_state"];
  if (values["horse.sire_name"] && values["horse.sire_reg"]) {
    values["horse.sire_line"] = `${values["horse.sire_name"]} ${values["horse.sire_reg"]}`.trim();
  }
  if (values["horse.dam_name"] && values["horse.dam_reg"]) {
    values["horse.dam_line"] = `${values["horse.dam_name"]} ${values["horse.dam_reg"]}`.trim();
  }
  if (values["lease.lessee_name"] && !values["buyer.full_name"]) values["buyer.full_name"] = values["lease.lessee_name"];
  if (values["buyer.full_name"] && !values["lease.lessee_name"]) values["lease.lessee_name"] = values["buyer.full_name"];
  const secondary = (values["duplicate.secondary"] ?? "").trim();
  if (secondary && !values["duplicate.secondary_name"]) {
    const split = secondary.split(/\n|,(?=\s*\d)|\s{2,}/).map((part) => part.trim()).filter(Boolean);
    values["duplicate.secondary_name"] = split[0] ?? secondary;
    if (!values["duplicate.secondary_address"] && split.length > 1) values["duplicate.secondary_address"] = split.slice(1).join(", ");
  }
  const membership = (values["choice.membership"] ?? "").toLowerCase();
  if (membership) {
    if (/3\s*year|36/.test(membership)) values["choice.membership"] = "36-month";
    else if (/12/.test(membership)) values["choice.membership"] = "12-month";
    else if (/life/.test(membership)) values["choice.membership"] = "life";
  }
  const hemisphere = (values["choice.hemisphere"] ?? "").toLowerCase();
  if (/yes|south|true|equator/.test(hemisphere)) values["choice.hemisphere"] = "south";
  const microchip = (values["horse.microchip_location"] ?? "").toLowerCase();
  if (microchip) {
    if (/left/.test(microchip)) values["horse.microchip_location"] = "left";
    else if (/right/.test(microchip)) values["horse.microchip_location"] = "right";
    else if (/lip/.test(microchip)) values["horse.microchip_location"] = "lip";
    else if (/other/.test(microchip)) values["horse.microchip_location"] = "other";
  }
  const rush = (values["choice.rush_label"] ?? "").toLowerCase();
  if (/rush/.test(rush)) values["choice.rush"] = "rush";
  if (/overnight/.test(rush) && /international/.test(rush)) values["choice.overnight"] = "international";
  else if (/2-?day|two/.test(rush)) values["choice.overnight"] = "two_day";
  else if (/overnight/.test(rush)) values["choice.overnight"] = "us";
  if (values["buyer.member_id"] && !values["lease.lessee_member_id"]) values["lease.lessee_member_id"] = values["buyer.member_id"];
  if (values["buyer.address"] && !values["lease.lessee_address"]) values["lease.lessee_address"] = values["buyer.address"];
  if ((values["buyer.city_state"] || values["buyer.city"]) && !values["lease.lessee_city_state"]) {
    values["lease.lessee_city_state"] = values["buyer.city_state"] || values["buyer.city"];
  }
  if (values["buyer.zip"] && !values["lease.lessee_zip"]) values["lease.lessee_zip"] = values["buyer.zip"];
  return values;
}

const MONTHS: Record<string, string> = {
  jan: "01", january: "01", feb: "02", february: "02", mar: "03", march: "03", apr: "04", april: "04",
  may: "05", jun: "06", june: "06", jul: "07", july: "07", aug: "08", august: "08", sep: "09", sept: "09",
  september: "09", oct: "10", october: "10", nov: "11", november: "11", dec: "12", december: "12",
};

export function parseFormDate(value: string): { month: string; day: string; year: string; mdy: string } | null {
  const raw = value.replace(/\s+/g, " ").trim();
  if (!raw) return null;
  let match = raw.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (match) {
    const year = match[3].length === 2 ? `20${match[3]}` : match[3];
    const month = match[1].padStart(2, "0");
    const day = match[2].padStart(2, "0");
    return { month, day, year, mdy: `${month}/${day}/${year}` };
  }
  match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) return { month: match[2], day: match[3], year: match[1], mdy: `${match[2]}/${match[3]}/${match[1]}` };
  match = raw.match(/^([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (match) {
    const month = MONTHS[match[1].toLowerCase()];
    if (!month) return null;
    const day = match[2].padStart(2, "0");
    return { month, day, year: match[3], mdy: `${month}/${day}/${match[3]}` };
  }
  return null;
}

export function parseDateRange(value: string): { start: string; end: string } | null {
  const raw = value.replace(/\s+/g, " ").trim();
  const parts = raw.split(/\s*(?:-|–|to)\s*/i).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const start = parseFormDate(parts[0]);
    const end = parseFormDate(parts[1]);
    if (start && end) return { start: start.mdy, end: end.mdy };
  }
  const one = parseFormDate(raw);
  return one ? { start: one.mdy, end: "" } : null;
}
