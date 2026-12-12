import { readFileSync } from "node:fs";
import path from "node:path";
import { breedCode, registryForBreed, type RegistryCode } from "./careNetwork";
import { featureOn } from "./features";

export type RegistryDocument = {
  id: string;
  registry: RegistryCode;
  breed: "thoroughbred" | "quarter_horse";
  title: string;
  category: string;
  whoSigns: string;
  attachments: string[];
  deadlines: string;
  filing: { online: boolean; paper: boolean; portal: string };
  destination: { portal: string; mail: string; email: string };
  prefillFields: string[];
  fee: string;
  feeStatus: "confirmed" | "unconfirmed";
  excluded: boolean;
  notes: string[];
};

const documents = (
  JSON.parse(readFileSync(path.resolve(__dirname, "../../data/registry-documents.json"), "utf8")) as { documents: RegistryDocument[] }
).documents;

export function documentsForBreed(breedText: string): RegistryDocument[] {
  const breed = breedCode(breedText);
  if (!breed) return [];
  return documents.filter((doc) => doc.breed === breed && doc.registry === registryForBreed(breed) && !doc.excluded);
}

export function documentById(id: string): RegistryDocument | undefined {
  return documents.find((doc) => doc.id === id);
}

export type MembershipStanding = "current" | "expiring" | "lapsed" | "none";

const AQHA_RENEW_URL = "https://www.aqha.com/aqha-fees";
const JC_RENEW_URL = "https://registry.jockeyclub.com";

export function membershipStanding(expiresOn: string | null, term: string, today = new Date()): MembershipStanding {
  if (term === "life") return "current";
  const day = typeof expiresOn === "string" ? expiresOn.slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return "lapsed";
  const end = Date.parse(`${day}T00:00:00Z`);
  const start = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const days = Math.round((end - start) / 86400000);
  if (days < 0) return "lapsed";
  if (days <= 30) return "expiring";
  return "current";
}

function money(fee: string, kind: "member" | "non-member") {
  if (kind === "member") {
    const found = fee.match(/\$[\d,]+(?:\.\d+)?(?=\s*(?:\(member\)|member\b))/i);
    return found ? `${found[0]} member` : null;
  }
  const found = fee.match(/\$[\d,]+(?:\.\d+)?(?=\s*non-?member)/i);
  return found ? `${found[0]} non-member` : null;
}

export function aqhaRenewal() {
  const doc = documentById("aqha-membership");
  const confirmed = doc?.feeStatus === "confirmed";
  return {
    cost: confirmed ? "12-month $70; 36-month $180" : "check current fee",
    savings: confirmed
      ? "A current membership uses the member fee instead of the non-member fee. 12 months is $70 and 36 months is $180."
      : "check current fee",
    url: AQHA_RENEW_URL,
    feeStatus: confirmed ? "confirmed" : "unconfirmed",
  };
}

export function feeForMember(doc: RegistryDocument, standing: MembershipStanding) {
  if (doc.feeStatus !== "confirmed") return null;
  const picked = money(doc.fee, standing === "current" ? "member" : "non-member");
  return picked ?? doc.fee;
}

const BREED_NAME = { thoroughbred: "Thoroughbred", quarter_horse: "Quarter Horse" } as const;

/** A rush add-on only when the confirmed schedule states the dollar amount. */
export function rushFee(doc: RegistryDocument): { usd: number; feeStatus: "confirmed" } | null {
  if (doc.feeStatus !== "confirmed") return null;
  const match = /Rush \+\$(\d+)/.exec(doc.fee);
  if (!match) return null;
  return { usd: Number(match[1]), feeStatus: "confirmed" };
}

function officialLink(doc: RegistryDocument) {
  const blob = `${doc.destination.portal} ${doc.filing.portal} ${doc.notes.join(" ")}`;
  const found = blob.match(/https?:\/\/[^\s)]+/);
  if (found) return found[0].replace(/[.,;]+$/, "");
  return doc.registry === "AQHA" ? AQHA_RENEW_URL : JC_RENEW_URL;
}

export function publicDocument(doc: RegistryDocument, standing: MembershipStanding = "none") {
  const memberships = featureOn("registryMemberships");
  const renewal = doc.registry === "AQHA" ? aqhaRenewal() : { cost: "check current fee", savings: "check current fee", url: JC_RENEW_URL, feeStatus: "unconfirmed" as const };
  const fee = memberships ? feeForMember(doc, standing) : doc.feeStatus === "confirmed" ? doc.fee : null;
  return {
    id: doc.id,
    registry: doc.registry,
    breed: BREED_NAME[doc.breed],
    document: doc.title,
    title: doc.title,
    category: doc.category,
    officialLink: officialLink(doc),
    whoSigns: doc.whoSigns,
    attachments: doc.attachments,
    deadlines: doc.deadlines,
    filing: doc.filing,
    destination: doc.destination,
    prefillFields: doc.prefillFields,
    fees: fee,
    fee,
    confidence: doc.feeStatus === "confirmed" ? "confirmed" : "unconfirmed",
    rush: rushFee(doc),
    ...(memberships
      ? { membershipStatus: standing, renewal: standing === "lapsed" || standing === "expiring" ? renewal : null }
      : {}),
    notes: doc.notes,
  };
}

/** Fill what the horse profile already knows. The owner reviews the rest before signing. */
export function prefillFromHorse(
  doc: RegistryDocument,
  horse: { name?: string; sex?: string; foaled_year?: number | null; color?: string; sire?: string; dam?: string; location?: string; registration_number?: string },
  ownerName: string,
) {
  const out: Record<string, string> = {};
  for (const label of doc.prefillFields) {
    const key = label.toLowerCase();
    let value = "";
    if (key.includes("registered name") || key.includes("horse name") || key.includes("name of horse")) value = horse.name ?? "";
    else if (key.includes("registration") || key.includes("number")) value = horse.registration_number ?? "";
    else if (key.includes("sex") || key.includes("gender")) value = horse.sex ?? "";
    else if (key.includes("foal") || key.includes("year")) value = horse.foaled_year ? String(horse.foaled_year) : "";
    else if (key.includes("sire")) value = horse.sire ?? "";
    else if (key.includes("dam") && !key.includes("sire")) value = horse.dam ?? "";
    else if (key.includes("color") || key.includes("colour")) value = horse.color ?? "";
    else if (key.includes("owner") || key.includes("breeder") || key.includes("buyer") || key.includes("seller") || key.includes("mailing")) value = ownerName;
    else if (key.includes("address") || key.includes("state") || key.includes("location")) value = horse.location ?? "";
    out[label] = value;
  }
  return out;
}
