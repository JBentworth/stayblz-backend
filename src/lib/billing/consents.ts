import { supabase } from "../supabase";
import { BillingError } from "./errors";

export const CARD_SURCHARGE_TERMS_VERSION = "card-surcharge";
export const AUTOPAY_MANDATE_VERSION = "autopay-mandate-v1";
export const MERCHANT_TERMS_VERSION = "merchant-terms-v1";

export type ConsentKind =
  | "paid_feature"
  | "merchant_terms"
  | "pass_card_fees"
  | "card_surcharge"
  | "autopay_mandate"
  | "anna_action";

export interface ConsentWrite {
  userId: string;
  stableId?: string | null;
  consentKind: ConsentKind;
  featureKey?: string | null;
  termsVersion?: string | null;
  disclosureSummary?: string | null;
  amountCents?: number | null;
  surchargeCents?: number | null;
  paymentMethodLast4?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown>;
}

function missingConsents(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  const message = String(error.message ?? "");
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    (/user_billing_consents/i.test(message) && /does not exist|schema cache|Could not find the table/i.test(message))
  );
}

function clip(value: string | null | undefined, max: number) {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function last4(value: string | null | undefined) {
  if (!value) return null;
  const digits = value.replace(/\D/g, "").slice(-4);
  return digits.length === 4 ? digits : null;
}

export async function recordUserBillingConsent(input: ConsentWrite): Promise<void> {
  const { error } = await supabase.from("user_billing_consents").insert({
    user_id: input.userId,
    stable_id: input.stableId ?? null,
    consent_kind: input.consentKind,
    feature_key: clip(input.featureKey ?? null, 80),
    terms_version: clip(input.termsVersion ?? null, 40),
    disclosure_summary: clip(input.disclosureSummary ?? null, 500),
    amount_cents: input.amountCents ?? null,
    surcharge_cents: input.surchargeCents ?? null,
    payment_method_last4: last4(input.paymentMethodLast4),
    ip_address: clip(input.ip && input.ip !== "unknown" ? input.ip : null, 80),
    user_agent: clip(input.userAgent, 300),
    metadata: input.metadata ?? {},
  });
  if (error && !missingConsents(error)) {
    throw new BillingError(503, "consent_unavailable", "The authorization couldn't be saved. Try again.");
  }
}

export async function revokeUserBillingConsent(input: {
  userId: string;
  consentKind: ConsentKind;
  stableId?: string | null;
  featureKey?: string | null;
  revokedBy: string;
}): Promise<void> {
  let query = supabase
    .from("user_billing_consents")
    .update({ revoked_at: new Date().toISOString(), revoked_by: input.revokedBy })
    .eq("user_id", input.userId)
    .eq("consent_kind", input.consentKind)
    .is("revoked_at", null);
  if (input.stableId) query = query.eq("stable_id", input.stableId);
  if (input.featureKey) query = query.eq("feature_key", input.featureKey);
  const { error } = await query;
  if (error && !missingConsents(error)) {
    throw new BillingError(503, "consent_unavailable", "The authorization couldn't be updated. Try again.");
  }
}

export async function listUserBillingConsents(userId: string) {
  const { data, error } = await supabase
    .from("user_billing_consents")
    .select(
      "id,user_id,stable_id,consent_kind,feature_key,terms_version,disclosure_summary,amount_cents,surcharge_cents,payment_method_last4,accepted_at,revoked_at,revoked_by,metadata",
    )
    .eq("user_id", userId)
    .order("accepted_at", { ascending: false })
    .limit(200);
  if (error) {
    if (missingConsents(error)) return { consents: [] };
    throw new BillingError(503, "consent_unavailable", "Authorizations aren't ready yet.");
  }
  const stableIds = [...new Set((data ?? []).map((row) => row.stable_id).filter((id): id is string => typeof id === "string"))];
  const names = new Map<string, string>();
  if (stableIds.length) {
    const stables = await supabase.from("member_stables").select("id,name").in("id", stableIds);
    for (const row of stables.data ?? []) names.set(String(row.id), String(row.name ?? ""));
  }
  return {
    consents: (data ?? []).map((row) => {
      const kind = String(row.consent_kind);
      const title =
        kind === "paid_feature"
          ? String(row.disclosure_summary || row.feature_key || "Paid feature")
          : kind === "autopay_mandate"
            ? "Autopay mandate"
            : kind === "merchant_terms"
              ? "Payments terms"
              : kind === "pass_card_fees"
                ? "Pass card fees"
                : kind === "card_surcharge"
                  ? "Card processing fee"
                  : kind === "anna_action"
                    ? "Anna action"
                    : "Authorization";
      return {
        id: row.id,
        kind,
        type: kind,
        featureKey: row.feature_key,
        title,
        barn: row.stable_id ? names.get(String(row.stable_id)) ?? null : null,
        stableId: row.stable_id,
        stableName: row.stable_id ? names.get(String(row.stable_id)) ?? null : "Stayblz",
        amountCents: row.amount_cents,
        surchargeCents: row.surcharge_cents,
        priceSummary: row.disclosure_summary,
        termsVersion: row.terms_version,
        mandateVersion: kind === "autopay_mandate" ? row.terms_version : null,
        paymentMethodLast4: row.payment_method_last4,
        acceptedAt: row.accepted_at,
        createdAt: row.accepted_at,
        status: row.revoked_at ? "revoked" : "saved",
        revoked: !!row.revoked_at,
        revokedAt: row.revoked_at,
        metadata: row.metadata ?? {},
      };
    }),
  };
}
