import { breedCode, normalizeRegistry, type RegistryCode } from "./careNetwork";

/** What a registration certificate is expected to show. A future OCR adapter returns the same shape. */
export interface CertificateFields {
  registry: RegistryCode | null;
  registrationNumber: string;
  horseName: string;
  breed: string;
  sire: string;
  dam: string;
  foalYear: number | null;
  recordedOwner: string;
}

export interface CertificateExtractor {
  extract(file: Buffer, contentType: string): Promise<CertificateFields | null>;
}

const LABELS: Record<string, keyof CertificateFields> = {
  registry: "registry",
  registration: "registrationNumber",
  "registration number": "registrationNumber",
  horse: "horseName",
  "horse name": "horseName",
  breed: "breed",
  sire: "sire",
  dam: "dam",
  "foal year": "foalYear",
  "foaled year": "foalYear",
  owner: "recordedOwner",
  "recorded owner": "recordedOwner",
};

/** Reads labeled lines out of a text PDF or a photo whose text was already recognized. */
export const labeledCertificateExtractor: CertificateExtractor = {
  async extract(file) {
    const text = file.toString("latin1");
    const found: Partial<CertificateFields> = {};
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*([A-Za-z][A-Za-z ]{0,40})\s*:\s*(.+?)\s*$/.exec(line);
      if (!match) continue;
      const key = LABELS[match[1].toLowerCase()];
      if (!key) continue;
      const value = match[2].trim();
      if (key === "foalYear") {
        const year = Number(value);
        if (Number.isInteger(year)) found.foalYear = year;
      } else if (key === "registry") {
        found.registry = normalizeRegistry(value);
      } else {
        (found as Record<string, string>)[key] = value;
      }
    }
    if (!found.registrationNumber && !found.horseName) return null;
    return {
      registry: found.registry ?? null,
      registrationNumber: found.registrationNumber ?? "",
      horseName: found.horseName ?? "",
      breed: found.breed ?? "",
      sire: found.sire ?? "",
      dam: found.dam ?? "",
      foalYear: found.foalYear ?? null,
      recordedOwner: found.recordedOwner ?? "",
    };
  },
};

export async function extractCertificate(file: Buffer, contentType: string): Promise<CertificateFields | null> {
  const extracted = await labeledCertificateExtractor.extract(file, contentType);
  if (!extracted) return null;
  if (extracted.breed && !breedCode(extracted.breed) && extracted.registry) {
    extracted.breed = extracted.registry === "JC" ? "Thoroughbred" : "Quarter Horse";
  }
  return extracted;
}
