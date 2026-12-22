/**
 * PostGrid Print & Mail cheques. The API key and the bank-account id come from the environment.
 * This file never writes them to a log, an error message, or a stored row.
 */
import { letterPdf, memoLine } from "./nominationMailMath";

const CHEQUES = "https://api.postgrid.com/print-mail/v1/cheques";

export type ChequeRequest = {
  idempotencyKey: string;
  nominationCents: number;
  payee: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  zip: string;
  horseName: string;
  raceName: string;
  ownerName: string;
  amountLabel: string;
  formPdf: Buffer | null;
};

export type ChequeResult = {
  id: string;
  status: string | null;
  imbStatus: string | null;
  trackingNumber: string | null;
};

/** PostGrid certainly made no check in this try. Any other error leaves it unknown, and an unknown check is never refunded. */
export class ChequeNotCreated extends Error {}

/** Answers that refuse the request itself. Not 409 or 429, a server error, or a success without an id. */
const REFUSED = [400, 401, 403, 404, 422];

type FetchLike = typeof fetch;

export function postgridConfig(env: NodeJS.ProcessEnv = process.env) {
  const apiKey = (env.POSTGRID_API_KEY ?? "").trim();
  const bankAccountId = (env.POSTGRID_BANK_ACCOUNT_ID ?? "").trim();
  const webhookSecret = (env.POSTGRID_WEBHOOK_SECRET ?? "").trim();
  return {
    apiKey,
    bankAccountId,
    webhookSecret,
    ready: Boolean(apiKey && bankAccountId),
  };
}

export async function createPostgridCheque(input: ChequeRequest, fetchImpl: FetchLike = fetch, env: NodeJS.ProcessEnv = process.env): Promise<ChequeResult> {
  const config = postgridConfig(env);
  if (!config.ready) throw new ChequeNotCreated("PostGrid is not configured.");
  const pdf = await letterPdf({
    horse: input.horseName,
    race: input.raceName,
    owner: input.ownerName,
    amount: input.amountLabel,
    payee: input.payee,
    formPdf: input.formPdf,
  }).catch(() => {
    throw new ChequeNotCreated("The letter couldn't be made.");
  });
  const body = new FormData();
  body.set("bankAccount", config.bankAccountId);
  body.set("amount", String(input.nominationCents));
  body.set("currencyCode", "USD");
  body.set("memo", memoLine(input.horseName, input.raceName));
  body.set("to[companyName]", input.payee);
  body.set("to[addressLine1]", input.line1);
  if (input.line2) body.set("to[addressLine2]", input.line2);
  body.set("to[city]", input.city);
  body.set("to[provinceOrState]", input.state);
  body.set("to[postalOrZip]", input.zip);
  body.set("to[countryCode]", "US");
  body.set("mailingClass", "usps_first_class");
  body.set("letterPDF", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), "nomination.pdf");
  let response: Response;
  try {
    response = await fetchImpl(CHEQUES, {
      method: "POST",
      headers: {
        "x-api-key": config.apiKey,
        "Idempotency-Key": input.idempotencyKey,
      },
      body,
    });
  } catch {
    throw new Error("PostGrid could not be reached.");
  }
  const json = (await response.json().catch(() => null)) as { id?: string; status?: string; imbStatus?: string; trackingNumber?: string; error?: { message?: string } } | null;
  if (REFUSED.includes(response.status)) throw new ChequeNotCreated(`PostGrid refused the cheque (${response.status}).`);
  if (!response.ok || !json?.id) throw new Error(`PostGrid's answer doesn't say whether the cheque was made (${response.status}).`);
  return {
    id: json.id,
    status: json.status ?? null,
    imbStatus: json.imbStatus ?? null,
    trackingNumber: json.trackingNumber ?? null,
  };
}
