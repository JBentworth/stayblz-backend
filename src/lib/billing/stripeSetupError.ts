import { BillingError } from "./errors";

/** Secret-shaped fragments that must never reach logs or API answers. */
const SECRETISH = /\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+|\bwhsec_[A-Za-z0-9]+|\bBearer\s+\S+/gi;

export interface StripeSetupLog {
  type?: string;
  code?: string;
  param?: string;
  statusCode?: number;
  requestId?: string;
  message?: string;
}

const clip = (value: string, max: number) => value.replace(SECRETISH, "[redacted]").slice(0, max);

/** Stripe (and Stayblz setup) error fields that are safe to print. Never keys, tokens, or stack traces. */
export function stripeSetupLog(error: unknown): StripeSetupLog {
  if (!error || typeof error !== "object") {
    return { message: clip(String(error ?? "unknown"), 300) };
  }
  const e = error as Record<string, unknown>;
  const rawMessage = typeof e.message === "string" ? e.message : "";
  return {
    ...(typeof e.type === "string" ? { type: clip(e.type, 80) } : {}),
    ...(typeof e.code === "string" ? { code: clip(e.code, 80) } : {}),
    ...(typeof e.param === "string" ? { param: clip(e.param, 120) } : {}),
    ...(typeof e.statusCode === "number" ? { statusCode: e.statusCode } : {}),
    ...(typeof e.requestId === "string" ? { requestId: clip(e.requestId, 80) } : {}),
    ...(rawMessage ? { message: clip(rawMessage, 300) } : {}),
  };
}

export function logStripeSetupFailure(step: string, error: unknown) {
  console.error(`[billing] Stripe ${step} failed`, stripeSetupLog(error));
}

const CONNECT_NOT_READY = new Set([
  "accounts_v2_access_blocked",
  "account_create_required",
  "cannot_create_connected_account",
  "cannot_create_new_rejected",
  "account_creation_blocked_due_to_suspicious_activity",
  "account_creation_identity_verification_incomplete",
  "account_creation_invalid",
  "creation_liability_unacknowledged",
  "creation_liability_unacknowledged_and_identity_verification_incomplete",
  "creation_losses_collector_unavailable",
  "creation_requirement_collection_and_liability_unacknowledged",
  "creation_requirement_collection_and_liability_unacknowledged_identity_verification_incomplete",
  "creation_requirement_collection_unacknowledged",
  "creation_requirement_collection_unacknowledged_and_identity_verification_incomplete",
  "platform_account_required",
  "account_controller_express_without_application_losses_or_fees",
]);

const EMAIL_REQUIRED = "Enter an email address. Stripe needs it to set up this stable's payments account.";
const CONNECT_WORDS = "Stripe Connect isn't ready for Stayblz yet. Contact Stayblz support.";
const PERMISSION_WORDS = "Stayblz's Stripe key isn't allowed to create this barn's payments account. Contact Stayblz support.";
const INVALID_WORDS = "Stripe refused these payment settings. Check the business details and try again.";

function ownerSafeStripeText(details: StripeSetupLog) {
  const bits = [
    details.param ? `field ${details.param}` : "",
    details.code ? details.code : "",
    details.message ?? "",
    details.requestId ? `Stripe request ${details.requestId}` : "",
  ].filter(Boolean);
  return bits.join(". ");
}
const UNAVAILABLE_WORDS = "The payment processor isn't answering. Try again in a minute.";

function looksLikeEmailProblem(details: StripeSetupLog) {
  const param = (details.param ?? "").toLowerCase();
  const message = (details.message ?? "").toLowerCase();
  return (
    details.code === "contact_email_required" ||
    param.includes("contact_email") ||
    param === "email" ||
    message.includes("contact_email") ||
    message.includes("contact email")
  );
}

function looksLikeConnectProblem(details: StripeSetupLog) {
  if (details.code && CONNECT_NOT_READY.has(details.code)) return true;
  const message = (details.message ?? "").toLowerCase();
  return /accounts v2 is not enabled|connect is not enabled|platform profile|cannot create connected accounts|liability unacknowledged/.test(message);
}

function looksLikePermissionProblem(details: StripeSetupLog) {
  if (details.statusCode === 403 || details.statusCode === 401) return true;
  if (details.type === "StripePermissionError" || details.type === "StripeAuthenticationError") return true;
  const message = (details.message ?? "").toLowerCase();
  return /permission denied|does not have permission|api key does not have permission/.test(message);
}

/**
 * A processor setup failure → a BillingError the owner can act on.
 * Known Stripe refusals keep a distinct code; outages stay `billing_unavailable`.
 * The HTTP body never includes Stripe's own wording.
 */
export function billingErrorFromStripeSetup(error: unknown): BillingError {
  if (error instanceof BillingError) return error;
  const details = stripeSetupLog(error);
  if (looksLikeEmailProblem(details)) return new BillingError(400, "billing_email_required", EMAIL_REQUIRED);
  // 424, not 503: the website treats 503 as a Stayblz outage.
  if (looksLikePermissionProblem(details)) return new BillingError(424, "stripe_key_permission", PERMISSION_WORDS);
  if (looksLikeConnectProblem(details)) return new BillingError(503, "stripe_connect_not_ready", CONNECT_WORDS);
  const status = details.statusCode ?? 0;
  const definite = status >= 400 && status < 500 && status !== 409 && status !== 429;
  if (definite) {
    const detail = ownerSafeStripeText(details);
    return new BillingError(400, "stripe_setup_invalid", detail ? `${INVALID_WORDS} ${detail}` : INVALID_WORDS, {
      stripeParam: details.param ?? null,
      stripeCode: details.code ?? null,
      stripeMessage: details.message ?? null,
      stripeRequestId: details.requestId ?? null,
    });
  }
  return new BillingError(503, "billing_unavailable", UNAVAILABLE_WORDS);
}
