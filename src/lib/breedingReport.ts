import { catalogDocument, publicFees, submissionMethods } from "./registryCatalog";

export const REPORT_STATUSES = ["draft", "downloaded", "signed_uploaded", "submitted", "accepted", "returned"] as const;

/** Official facts only. Dollar amounts stay in the catalog with their source URL. */
export const REPORT_SOURCES = {
  AQHA: {
    documentKey: "aqha_stallion_breeding_report",
    form: "STALLION BREEDING REPORT",
    deadline: "November 30 of the breeding year. June 30 if the stallion stands south of the equator.",
    deadlineSource: "https://www.aqha.com/-/how-to-file-a-stallion-breeding-report-online",
    methods: ["live_cover", "cooled", "frozen"] as const,
  },
  JC: {
    documentKey: "jc_report_of_mares_bred",
    form: "Report of Mares Bred",
    deadline: "August 1 of the breeding year. Mares bred on Southern Hemisphere time should be reported as soon as possible.",
    deadlineSource: "https://www.registry.jockeyclub.com/registryIncludes/pdfs/rule_book.pdf",
    onlineUrl: "https://registry.jockeyclub.com",
    methods: ["live_cover"] as const,
  },
} as const;

export type ReportBreed = "quarter_horse" | "thoroughbred";

export function reportRoute(breed: string): { registry: "AQHA" | "JC"; breed: ReportBreed } | null {
  if (breed === "quarter_horse") return { registry: "AQHA", breed };
  if (breed === "thoroughbred") return { registry: "JC", breed };
  return null;
}

export type MareRow = {
  name: string;
  registrationNumber: string;
  ownerOfRecord: string;
  coverStart: string | null;
  coverEnd: string | null;
  method: string;
  confirmed: boolean;
  datesConfirmed?: boolean;
  inquiryId?: string | null;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Confirmed rows only. A date is kept only when the reporter marked it confirmed. */
export function confirmedMares(rows: unknown, breed: ReportBreed): MareRow[] {
  if (!Array.isArray(rows)) return [];
  const allowed = new Set<string>(REPORT_SOURCES[breed === "quarter_horse" ? "AQHA" : "JC"].methods);
  const out: MareRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const item = row as MareRow;
    if (item.confirmed !== true) continue;
    const method = typeof item.method === "string" ? item.method : "";
    if (!allowed.has(method)) continue;
    const datesOk = item.datesConfirmed === true && DAY.test(item.coverStart ?? "") && DAY.test(item.coverEnd ?? "");
    out.push({
      name: String(item.name ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 80),
      registrationNumber: String(item.registrationNumber ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 40),
      ownerOfRecord: String(item.ownerOfRecord ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 120),
      coverStart: datesOk ? item.coverStart! : null,
      coverEnd: datesOk ? item.coverEnd! : null,
      method,
      confirmed: true,
      inquiryId: typeof item.inquiryId === "string" ? item.inquiryId : null,
    });
  }
  return out.filter((row) => row.name);
}

export function reportDocument(registry: "AQHA" | "JC", horseName: string) {
  const facts = REPORT_SOURCES[registry];
  const doc = catalogDocument(facts.documentKey);
  const fees = doc ? publicFees(doc) : { fees: [], feeNote: "Check current fee" as string | null };
  return {
    documentKey: facts.documentKey,
    form: facts.form,
    deadline: facts.deadline,
    deadlineSource: facts.deadlineSource,
    onlineUrl: registry === "JC" ? REPORT_SOURCES.JC.onlineUrl : doc?.online_option_url ?? null,
    fillable: registry === "AQHA",
    breedingMethods: [...new Set(facts.methods)],
    fees: fees.fees,
    feeNote: fees.feeNote,
    submission: doc
      ? {
          methods: submissionMethods(doc, horseName),
          steps: submissionMethods(doc, horseName).flatMap((method) => method.steps),
          mailAddress: doc.submission.mail_address ?? null,
          email: submissionMethods(doc, horseName).find((method) => method.type === "email")?.to ?? null,
        }
      : null,
  };
}
