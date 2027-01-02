import { createPrivateKey, createSign } from "node:crypto";
import { AppleIapError, readAppleTransaction } from "./appleIap";
import { BillingError } from "./billing/errors";
import {
  aiCreditPackByAppleProductId,
  aiPaidRunsOn,
  appleCreditsBundleId,
  appleCreditsIssuerId,
  appleCreditsKeyId,
  appleCreditsPrivateKey,
} from "./aiPaidRunsConfig";
import { grantPurchasedRuns, reversePurchasedRuns } from "./aiCreditLedger";
import { supabase } from "./supabase";

function appleApiHost(environment: string) {
  return environment === "Production" ? "https://api.storekit.itunes.apple.com" : "https://api.storekit-sandbox.itunes.apple.com";
}

function appleApiToken() {
  const issuer = appleCreditsIssuerId();
  const keyId = appleCreditsKeyId();
  const pem = appleCreditsPrivateKey();
  if (!issuer || !keyId || !pem) return null;
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: keyId, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: issuer,
    iat: now,
    exp: now + 1200,
    aud: "appstoreconnect-v1",
    bid: appleCreditsBundleId(),
  })).toString("base64url");
  const signer = createSign("SHA256");
  signer.update(`${header}.${payload}`);
  signer.end();
  const der = signer.sign(createPrivateKey(pem));
  return `${header}.${payload}.${Buffer.from(der).toString("base64url")}`;
}

async function confirmWithAppStore(transactionId: string, environment: string) {
  const token = appleApiToken();
  if (!token) return null;
  if (process.env.NODE_ENV === "test" && (process.env.APPLE_IAP_TEST_MODE ?? "").trim() === "on") return null;
  const response = await fetch(`${appleApiHost(environment)}/inApps/v1/transactions/${encodeURIComponent(transactionId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
  const body = (await response.json()) as { signedTransactionInfo?: string };
  if (typeof body.signedTransactionInfo !== "string") {
    throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
  }
  return readAppleTransaction(body.signedTransactionInfo);
}

export async function verifyAppleAiCreditPurchase(memberId: string, signedTransaction: string) {
  if (!aiPaidRunsOn()) throw new BillingError(404, "route_not_found", "Route not found.");
  const tx = readAppleTransaction(signedTransaction);
  if (tx.bundleId !== appleCreditsBundleId()) {
    throw new AppleIapError(401, "iap_invalid", "That purchase is not for Stayblz.");
  }
  const pack = aiCreditPackByAppleProductId(tx.productId);
  if (!pack) throw new AppleIapError(400, "iap_unknown_product", "That App Store product is not a Stayblz AI run pack.");
  const confirmed = await confirmWithAppStore(tx.transactionId, tx.environment);
  if (confirmed) {
    if (confirmed.transactionId !== tx.transactionId || confirmed.productId !== tx.productId || confirmed.bundleId !== appleCreditsBundleId()) {
      throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
    }
  }
  if (tx.revocationDate) {
    await reverseAppleAiCreditGrant(memberId, tx.transactionId, pack.runs, pack.id);
    return { ok: true, revoked: true, transactionId: tx.transactionId, packId: pack.id };
  }
  const existing = await supabase.from("ai_credit_ledger").select("member_id").eq("external_id", `apple:${tx.transactionId}`).maybeSingle();
  if (existing.data && existing.data.member_id !== memberId) {
    throw new AppleIapError(409, "iap_already_used", "That purchase is already on another Stayblz account.");
  }
  await grantPurchasedRuns({
    memberId,
    runs: pack.runs,
    source: "apple",
    externalId: `apple:${tx.transactionId}`,
    packId: pack.id,
    amountCents: pack.priceCents,
  });
  return { ok: true, revoked: false, transactionId: tx.transactionId, packId: pack.id, runs: pack.runs };
}

export async function reverseAppleAiCreditGrant(memberId: string, transactionId: string, runs: number, packId: string) {
  await reversePurchasedRuns({
    memberId,
    runs,
    source: "apple",
    externalId: `apple_refund:${transactionId}`,
    packId,
  });
}

export async function handleAppleAiCreditNotification(signedPayload: string) {
  if (!aiPaidRunsOn()) throw new BillingError(404, "route_not_found", "Route not found.");
  if (typeof signedPayload !== "string" || signedPayload.split(".").length !== 3) {
    throw new AppleIapError(400, "iap_invalid", "The notification could not be read.");
  }
  let payload: { notificationType?: string; data?: { signedTransactionInfo?: string }; test?: boolean };
  try {
    payload = JSON.parse(Buffer.from(signedPayload.split(".")[1], "base64url").toString("utf8")) as typeof payload;
  } catch {
    throw new AppleIapError(400, "iap_invalid", "The notification could not be read.");
  }
  if (process.env.NODE_ENV !== "test" && payload.test === true) {
    throw new AppleIapError(401, "iap_invalid", "The notification could not be confirmed.");
  }
  if (process.env.NODE_ENV !== "test") {
    readAppleTransaction(signedPayload);
  }
  const signedTransaction = payload.data?.signedTransactionInfo;
  if (payload.notificationType !== "REFUND" || typeof signedTransaction !== "string") {
    return { ok: true, type: payload.notificationType ?? "unknown", reversed: false };
  }
  const tx = readAppleTransaction(signedTransaction);
  const pack = aiCreditPackByAppleProductId(tx.productId);
  if (!pack) return { ok: true, type: "REFUND", reversed: false };
  const grant = await supabase.from("ai_credit_ledger").select("member_id,delta").eq("external_id", `apple:${tx.transactionId}`).maybeSingle();
  if (!grant.data?.member_id) return { ok: true, type: "REFUND", reversed: false };
  await reverseAppleAiCreditGrant(String(grant.data.member_id), tx.transactionId, pack.runs, pack.id);
  return { ok: true, type: "REFUND", reversed: true };
}
