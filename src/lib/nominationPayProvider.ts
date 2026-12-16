/**
 * Payment hook for a later per-check processor.
 * Any adapter that prices each payment on its own can implement this
 * (for example a mailed check, a digital check, or a pay-by-card service).
 * The interface does not assume a monthly platform fee, and it does not name a vendor.
 * Nothing in this file calls a network. Stayblz does not hold or move the nomination money.
 * No adapter is registered.
 */
export type NominationPaymentStatus = "unstarted" | "created" | "pending" | "canceled";

/** Who the nomination payment is made out to. A name, and an email or address, is enough. */
export type NominationPayeeContact = {
  name: string;
  email?: string;
  addressLines?: string[];
};

/**
 * What createPayment would hand an adapter.
 * Bank account numbers, card numbers, and tax ids are not included.
 */
export type NominationPaymentRequest = {
  paymentId: string;
  filledFormId: string;
  amountCents: number;
  currency: string;
  /** Stayblz's fee for this payment, from NOMINATION_CHECK_FEE_CENTS. Null when that config is unset. */
  stayblzFeeCents: number | null;
  payee: NominationPayeeContact;
  /** Optional PDF of the kit, when the processor can attach one. */
  attachmentPdf?: Uint8Array;
  memo?: string;
};

export interface NominationPaymentProvider {
  /** Stable id the adapter chooses, such as "lob" or "plastiq", once one is registered. */
  readonly id: string;
  createPayment(input: NominationPaymentRequest): Promise<{
    providerRef: string;
    status: NominationPaymentStatus;
    providerCostCents: number | null;
  }>;
  getStatus(providerRef: string): Promise<{ status: NominationPaymentStatus; providerCostCents: number | null }>;
  webhook(body: unknown, headers: Record<string, string | undefined>): Promise<{ status: NominationPaymentStatus }>;
}

/** No adapter is registered, so no check is created. */
export function nominationPaymentProvider(): NominationPaymentProvider | null {
  return null;
}

/** Stayblz's per-check fee, in cents, from NOMINATION_CHECK_FEE_CENTS. Unset means no fee is recorded. */
export function nominationCheckFeeCents(): number | null {
  const raw = (process.env.NOMINATION_CHECK_FEE_CENTS ?? "").trim();
  if (!/^\d+$/.test(raw)) return null;
  const cents = Number(raw);
  return cents <= 2_000_000_000 ? cents : null;
}
