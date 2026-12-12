import { readFileSync } from "node:fs";
import path from "node:path";
import { breedCode, registryForBreed, type RegistryCode } from "./careNetwork";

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

export function publicDocument(doc: RegistryDocument) {
  return {
    id: doc.id,
    registry: doc.registry,
    breed: doc.breed,
    title: doc.title,
    category: doc.category,
    whoSigns: doc.whoSigns,
    attachments: doc.attachments,
    deadlines: doc.deadlines,
    filing: doc.filing,
    destination: doc.destination,
    prefillFields: doc.prefillFields,
    fee: doc.feeStatus === "confirmed" ? doc.fee : "check current fee",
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
