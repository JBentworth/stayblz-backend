import type { Resolved } from "./registryCatalog";
import { applyAnswerAliases } from "./registryAnswers";
import { cityState, cityStateZip, streetAddress, type OwnerContact } from "./registryOwner";

export type PrefillChoices = {
  rush?: boolean;
  overnight?: "us" | "international" | "two_day" | null;
  membership?: "12-month" | "36-month" | "life" | null;
};

export type PrefillOwner = {
  name?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  address?: string;
  address2?: string;
  city?: string;
  state?: string;
  zip?: string;
  phone?: string;
  country?: string;
  memberId?: string;
};

export type PrefillCard = {
  number?: string;
  exp?: string;
  name?: string;
  zip?: string;
  phone?: string;
  brand?: string;
};

export type PrefillBody = {
  proposedNames?: string[] | string;
  choices?: PrefillChoices;
  speed?: boolean | "rush" | "standard" | null;
  confirmedDates?: string[];
  confirmDate?: boolean;
  fillDate?: boolean;
  answers?: Record<string, string>;
  owners?: PrefillOwner[];
  paymentMethod?: "card" | "general_account" | "aqha_account" | "check" | "money_order" | "hand" | null;
  card?: PrefillCard;
  applySignature?: boolean;
  signedRoles?: string[];
  signedSpotIds?: string[];
  signatures?: { who: string; method: "typed" | "drawn"; typedName?: string; pngBase64?: string }[];
  breeding?: { mares?: { name?: string; registrationNumber?: string }[] };
  lease?: { lesseeName?: string; lesseeMemberId?: string };
};

const sexCode = (sex: string) => {
  const value = sex.toLowerCase();
  if (value === "stallion" || value === "colt") return "stallion";
  if (value === "mare" || value === "filly") return "mare";
  if (value === "gelding" || value === "ridgling") return "gelding";
  return "";
};

const sexLabel = (code: string) => (code === "stallion" ? "Stallion" : code === "mare" ? "Mare" : code === "gelding" ? "Gelding" : "");

const line = (name: string, number: string) => [name, number].filter(Boolean).join(" ").trim();

export function proposedNameList(value: PrefillBody["proposedNames"]) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\r?\n/) : [];
  return raw.map((name) => String(name).replace(/[\u0000-\u001f]/g, " ").trim()).filter(Boolean).slice(0, 3);
}

export function todayMdY(now = new Date()) {
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${month}/${day}/${now.getUTCFullYear()}`;
}

function ownerName(owner: PrefillOwner) {
  const joined = `${owner.firstName ?? ""} ${owner.lastName ?? ""}`.replace(/\s+/g, " ").trim();
  return (owner.name ?? "").trim() || joined;
}

function asContact(owner: PrefillOwner & { memberId?: string }): OwnerContact {
  return {
    name: ownerName(owner),
    firstName: owner.firstName ?? "",
    lastName: owner.lastName ?? "",
    email: owner.email ?? "",
    address: owner.address ?? "",
    address2: owner.address2 ?? "",
    city: owner.city ?? "",
    state: owner.state ?? "",
    zip: owner.zip ?? "",
    phone: owner.phone ?? "",
    country: owner.country ?? "",
    memberId: owner.memberId ?? "",
  };
}

function putOwner(values: Resolved, prefix: string, owner: OwnerContact) {
  values[`${prefix}.full_name`] = owner.name;
  values[`${prefix}.first_name`] = owner.firstName;
  values[`${prefix}.last_name`] = owner.lastName;
  values[`${prefix}.email`] = owner.email;
  values[`${prefix}.address`] = streetAddress(owner);
  values[`${prefix}.address_line2`] = owner.address2;
  values[`${prefix}.city`] = owner.city;
  values[`${prefix}.state`] = owner.state;
  values[`${prefix}.zip`] = owner.zip;
  values[`${prefix}.phone`] = owner.phone;
  values[`${prefix}.country`] = owner.country;
  values[`${prefix}.city_state`] = cityState(owner);
  values[`${prefix}.city_state_zip`] = cityStateZip(owner);
  values[`${prefix}.member_id`] = owner.memberId;
}

/** Facts already stored on the horse, the owner, a membership, or an open transfer. Nothing is invented. */
export function prefillValues(input: {
  horse: { name?: string; sex?: string; color?: string; sire?: string; dam?: string; location?: string; registration_number?: string; description?: string; foaled_year?: number | null; state_bred?: string | null; cover_date?: string | null };
  owner: { name: string; email: string; city: string } & Partial<OwnerContact>;
  ownerMemberId: string;
  microchip: string;
  buyer: { name: string; email: string; city: string; memberId: string } & Partial<OwnerContact>;
  owners?: PrefillOwner[];
  body: PrefillBody;
}): Resolved {
  const sex = sexCode(input.horse.sex ?? "");
  const names = proposedNameList(input.body.proposedNames);
  const mare = input.body.breeding?.mares?.[0];
  const choices = input.body.choices ?? {};
  const rush = choices.rush === true || input.body.speed === true || input.body.speed === "rush";
  const primary = asContact({
    ...input.owner,
    memberId: input.owner.memberId || input.ownerMemberId,
  });
  const extra = (input.body.owners ?? input.owners ?? []).map((owner) => asContact(owner)).filter((owner) => owner.name);
  const owners = extra.length ? extra : [primary];
  if (!owners[0].name) owners[0] = primary;
  owners[0] = {
    ...primary,
    ...owners[0],
    name: owners[0].name || primary.name,
    email: owners[0].email || primary.email,
    address: owners[0].address || primary.address,
    address2: owners[0].address2 || primary.address2,
    city: owners[0].city || primary.city,
    state: owners[0].state || primary.state,
    zip: owners[0].zip || primary.zip,
    phone: owners[0].phone || primary.phone,
    country: owners[0].country || primary.country,
    memberId: owners[0].memberId || primary.memberId,
  };
  const buyer = asContact({ ...input.buyer, memberId: input.buyer.memberId });
  const values: Resolved = {
    "horse.name": input.horse.name ?? "",
    "horse.registration_number": input.horse.registration_number ?? "",
    "horse.sex": sex,
    "horse.sex_label": sexLabel(sex),
    "horse.color": input.horse.color ?? "",
    "horse.sire_name": input.horse.sire ?? "",
    "horse.dam_name": input.horse.dam ?? "",
    "horse.sire_line": line(input.horse.sire ?? "", ""),
    "horse.dam_line": line(input.horse.dam ?? "", ""),
    "horse.foaling_state_country": (input.horse.state_bred ?? "").trim(),
    "horse.foaling_date": "",
    "horse.sire_reg": "",
    "horse.dam_reg": "",
    "horse.sire_owner": "",
    "horse.dam_owner": "",
    "horse.microchip": input.microchip,
    "breeding.year": (input.horse.cover_date ?? "").slice(0, 4),
    "breeding.cover_dates": input.horse.cover_date ?? "",
    "embryo.year": "",
    proposed_names: names.join("\n"),
    "lease.lessee_name": (input.body.lease?.lesseeName ?? "").trim(),
    "lease.lessee_member_id": (input.body.lease?.lesseeMemberId ?? "").trim(),
    "breeding.mare_name": (mare?.name ?? "").trim(),
    "breeding.mare_reg": (mare?.registrationNumber ?? "").trim(),
    signatures_required: "1",
  };
  putOwner(values, "owner", owners[0]);
  if (owners.length > 1) {
    values["owner.full_name"] = owners.map((owner) => owner.name).filter(Boolean).join(" and ");
    owners.forEach((owner, index) => putOwner(values, `owner.${index + 1}`, owner));
  }
  putOwner(values, "buyer", buyer);
  values["buyer.member_id"] = buyer.memberId;
  if (rush) values["choice.rush"] = "rush";
  if (choices.overnight) values["choice.overnight"] = choices.overnight;
  if (choices.membership) values["choice.membership"] = choices.membership;
  values["choice.fees"] = values["choice.fees"] ?? "";
  const payment = input.body.paymentMethod;
  if (payment === "card" || payment === "general_account" || payment === "aqha_account" || payment === "check" || payment === "money_order") {
    values["payment.method"] = payment === "aqha_account" ? "general_account" : payment;
  }
  if (input.body.confirmDate || input.body.fillDate || (input.body.confirmedDates ?? []).some((item) => item === "form.date" || item === "today" || item === "date")) {
    values["form.date"] = todayMdY();
  }
  const answers = input.body.answers ?? {};
  for (const [key, value] of Object.entries(answers)) {
    if (typeof value !== "string") continue;
    const clean = value.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 200);
    if (!clean) continue;
    values[key] = clean;
    if (key === "proposedNames" || key === "proposed_names") values.proposed_names = proposedNameList(clean).join("\n");
  }
  if (answers.proposedName1) values.proposed_names = proposedNameList([answers.proposedName1, answers.proposedName2 ?? "", answers.proposedName3 ?? ""]).join("\n");
  applyAnswerAliases(values);
  const recordedOwnerId = (input.owner.memberId || input.ownerMemberId || "").trim();
  const typedOwnerId = (answers["Owner AQHA Member ID"] ?? answers["owner.member_id"] ?? "").trim();
  if (typedOwnerId) values["owner.member_id"] = typedOwnerId;
  else if (recordedOwnerId) values["owner.member_id"] = recordedOwnerId;
  if (!values["horse.dam_owner"] && values["owner.full_name"]) values["horse.dam_owner"] = values["owner.full_name"];
  if (values["breeding.cover_dates"] && !values["breeding.year"]) {
    const year = values["breeding.cover_dates"].match(/(20\d{2})/);
    if (year) values["breeding.year"] = year[1];
  }
  if (values["embryo.year"] && /^\d{4}$/.test(values["breeding.year"] ?? "") && !values["embryo.lifetime"]) {
    values["embryo.year"] = values["embryo.year"] || values["breeding.year"];
  }
  const lifetime = `${values["embryo.lifetime"] ?? ""} ${values["Lifetime embryo enrollment (checkbox)"] ?? ""}`.toLowerCase();
  if (/life|yes|true|lifetime/.test(lifetime)) {
    values["embryo.lifetime"] = "lifetime";
    values["embryo.season"] = "";
  } else if (values["embryo.year"]) values["embryo.season"] = "annual";
  const method = (values["breeding.method"] ?? "").toLowerCase();
  if (method) {
    if (/live|pasture/.test(method)) values["breeding.method"] = "live";
    else if (/icsi/.test(method) && /frozen/.test(method)) values["breeding.method"] = "icsi frozen";
    else if (/icsi/.test(method)) values["breeding.method"] = "icsi fresh";
    else if (/transport/.test(method)) values["breeding.method"] = "transported";
    else if (/frozen/.test(method)) values["breeding.method"] = "frozen";
    else if (/fresh/.test(method)) values["breeding.method"] = "fresh";
  }
  const reason = (values["duplicate.reason"] ?? "").toLowerCase();
  if (reason) {
    if (/never/.test(reason)) values["duplicate.reason"] = "never received";
    else if (/aqha/.test(reason) && /mail|deliver/.test(reason)) values["duplicate.reason"] = "mailed to aqha";
    else if (/mail|deliver/.test(reason)) values["duplicate.reason"] = "mailed to";
    else if (/lost/.test(reason)) values["duplicate.reason"] = "lost";
    else values["duplicate.reason"] = "other";
  }
  return values;
}
