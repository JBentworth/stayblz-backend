import type { Resolved } from "./registryCatalog";

export type PrefillChoices = {
  rush?: boolean;
  overnight?: "us" | "international" | "two_day" | null;
  membership?: "12-month" | "36-month" | "life" | null;
};

export type PrefillBody = {
  proposedNames?: string[];
  choices?: PrefillChoices;
  confirmedDates?: string[];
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

/** Facts already stored on the horse, the owner, a membership, or an open transfer. Nothing is invented. */
export function prefillValues(input: {
  horse: { name?: string; sex?: string; color?: string; sire?: string; dam?: string; location?: string; registration_number?: string; description?: string };
  owner: { name: string; email: string; city: string };
  ownerMemberId: string;
  microchip: string;
  buyer: { name: string; email: string; city: string; memberId: string };
  body: PrefillBody;
}): Resolved {
  const sex = sexCode(input.horse.sex ?? "");
  const names = (input.body.proposedNames ?? []).map((name) => name.replace(/[\u0000-\u001f]/g, " ").trim()).filter(Boolean).slice(0, 3);
  const mare = input.body.breeding?.mares?.[0];
  const choices = input.body.choices ?? {};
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
    "horse.foaling_state_country": "",
    "horse.microchip": input.microchip,
    "owner.full_name": input.owner.name,
    "owner.email": input.owner.email,
    "owner.city": input.owner.city,
    "owner.city_state": input.owner.city,
    "owner.member_id": input.ownerMemberId,
    "buyer.full_name": input.buyer.name,
    "buyer.email": input.buyer.email,
    "buyer.city": input.buyer.city,
    "buyer.city_state": input.buyer.city,
    "buyer.member_id": input.buyer.memberId,
    proposed_names: names.join("\n"),
    "lease.lessee_name": (input.body.lease?.lesseeName ?? "").trim(),
    "lease.lessee_member_id": (input.body.lease?.lesseeMemberId ?? "").trim(),
    "breeding.mare_name": (mare?.name ?? "").trim(),
    "breeding.mare_reg": (mare?.registrationNumber ?? "").trim(),
  };
  if (choices.rush) values["choice.rush"] = "rush";
  if (choices.overnight) values["choice.overnight"] = choices.overnight;
  if (choices.membership) values["choice.membership"] = choices.membership;
  return values;
}
