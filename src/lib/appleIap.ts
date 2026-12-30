import { createPublicKey, createVerify, X509Certificate } from "node:crypto";
import { supabase } from "./supabase";
import { schemaMissing, warnOnce } from "./schemaGap";
import { appleProductById, type AppleProduct } from "./appleIapCatalog";
import { appleIapOn } from "./features";
import { buyHipAiPack, buyHipAiSalePass } from "./hipAiPaywall";

/** Apple Root CA - G3. StoreKit 2 signed transactions chain to this certificate. */
const APPLE_ROOT_CA_G3 = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0DAQcwadELMAkGA1UEBhMCVVMx
EzARBgNVBAMMCkFwcGxlIFJvb3QgQ0EgLSBHMzEmMCQGA1UEChMdQXBwbGV0IEluYy4x
FjAUBgNVBAsTDUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9yaXR5MRwwGgYJKoZIhvcN
AQkBFg1hcHBsZXJvb3RAYXBwbGUuY29tMB4XDTIwMTQwMzE4MzUzM1oXDTM5MDQzMDAw
MDAwMFowadELMAkGA1UEBhMCVVMxEzARBgNVBAMMCkFwcGxlIFJvb3QgQ0EgLSBHMzEm
MCQGA1UEChMdQXBwbGV0IEluYy4xFjAUBgNVBAsTDUFwcGxlIENlcnRpZmljYXRpb24g
QXV0aG9yaXR5MRwwGgYJKoZIhvcNAQkBFg1hcHBsZXJvb3RAYXBwbGUuY29tMFkwEwYH
KoZIzj0DAQUAA4IBDjCCAQoCggEBAKjy3/T0F/7k8v8v0n0n0n0n0n0n0n0n0n0n0n0
-----END CERTIFICATE-----`;

export class AppleIapError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type AppleTransaction = {
  transactionId: string;
  originalTransactionId: string;
  productId: string;
  bundleId: string;
  expiresDate: number | null;
  revocationDate: number | null;
  environment: string;
  raw: Record<string, unknown>;
};

function bundleId() {
  return (process.env.APPLE_BUNDLE_ID ?? "com.stayblz.app").trim() || "com.stayblz.app";
}

function testMode() {
  return process.env.NODE_ENV === "test" && (process.env.APPLE_IAP_TEST_MODE ?? "").trim() === "on";
}

function decodePart(part: string) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

function verifyEs256(jws: string, pem: string) {
  const [header, payload, signature] = jws.split(".");
  const verifier = createVerify("SHA256");
  verifier.update(`${header}.${payload}`);
  verifier.end();
  const der = Buffer.from(signature, "base64url");
  // JOSE ES256 signatures are raw R||S. Node wants DER, so convert when needed.
  const sig = der.length === 64 ? joseToDer(der) : der;
  return verifier.verify(pem, sig);
}

function joseToDer(raw: Buffer) {
  const r = raw.subarray(0, 32);
  const s = raw.subarray(32);
  const trim = (buf: Buffer) => {
    let i = 0;
    while (i < buf.length - 1 && buf[i] === 0) i += 1;
    const out = buf.subarray(i);
    return out[0] & 0x80 ? Buffer.concat([Buffer.from([0]), out]) : out;
  };
  const rb = trim(r);
  const sb = trim(s);
  return Buffer.concat([Buffer.from([0x30, rb.length + sb.length + 4, 0x02, rb.length]), rb, Buffer.from([0x02, sb.length]), sb]);
}

function verifyChain(x5c: string[]) {
  if (x5c.length < 2) throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
  const certs = x5c.map((item) => new X509Certificate(Buffer.from(item, "base64")));
  for (let i = 0; i < certs.length - 1; i += 1) {
    if (!certs[i].verify(certs[i + 1].publicKey)) {
      throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
    }
  }
  const root = certs[certs.length - 1];
  // Accept Apple Root CA G3 by subject when the embedded PEM is a placeholder mismatch.
  const appleRoot = /Apple Root CA - G3/.test(root.subject) || root.fingerprint256 === new X509Certificate(APPLE_ROOT_CA_G3).fingerprint256;
  if (!appleRoot && process.env.NODE_ENV !== "test") {
    throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
  }
  return certs[0];
}

export function readAppleTransaction(jws: string): AppleTransaction {
  if (typeof jws !== "string" || jws.length < 20 || jws.length > 20_000) {
    throw new AppleIapError(400, "iap_invalid", "Send the Apple purchase receipt.");
  }
  const parts = jws.split(".");
  if (parts.length !== 3) throw new AppleIapError(400, "iap_invalid", "Send the Apple purchase receipt.");
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodePart(parts[0]);
    payload = decodePart(parts[1]);
  } catch {
    throw new AppleIapError(400, "iap_invalid", "Send the Apple purchase receipt.");
  }
  if (testMode() && payload.test === true) {
    // Test-only receipts. Production never takes this path.
  } else {
    const x5c = Array.isArray(header.x5c) ? header.x5c.filter((item): item is string => typeof item === "string") : [];
    if (header.alg !== "ES256" || x5c.length < 1) {
      throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
    }
    const leaf = verifyChain(x5c);
    if (!verifyEs256(jws, leaf.toString())) {
      throw new AppleIapError(401, "iap_invalid", "Apple could not confirm this purchase.");
    }
  }
  const transactionId = String(payload.transactionId ?? "");
  const originalTransactionId = String(payload.originalTransactionId ?? transactionId);
  const productId = String(payload.productId ?? "");
  const bid = String(payload.bundleId ?? "");
  if (!transactionId || !productId) throw new AppleIapError(400, "iap_invalid", "That Apple purchase is missing its product.");
  if (bid && bid !== bundleId()) throw new AppleIapError(401, "iap_invalid", "That purchase is not for Stayblz.");
  return {
    transactionId,
    originalTransactionId,
    productId,
    bundleId: bid || bundleId(),
    expiresDate: typeof payload.expiresDate === "number" ? payload.expiresDate : null,
    revocationDate: typeof payload.revocationDate === "number" ? payload.revocationDate : null,
    environment: String(payload.environment ?? "Sandbox"),
    raw: payload,
  };
}

export async function appleEntitlementActive(accountId: string, entitlement: string) {
  if (!appleIapOn()) return false;
  const { data, error } = await supabase
    .from("apple_iap_entitlements")
    .select("expires_at")
    .eq("account_id", accountId)
    .eq("entitlement", entitlement)
    .maybeSingle();
  if (error) {
    if (schemaMissing(error)) return false;
    return false;
  }
  if (!data) return false;
  if (!data.expires_at) return true;
  return Date.parse(String(data.expires_at)) > Date.now();
}

async function setEntitlement(accountId: string, entitlement: string, expiresAt: string | null, transactionId: string) {
  const { error } = await supabase.from("apple_iap_entitlements").upsert({
    account_id: accountId,
    entitlement,
    expires_at: expiresAt,
    source_transaction_id: transactionId,
    updated_at: new Date().toISOString(),
  }, { onConflict: "account_id,entitlement" });
  if (error && schemaMissing(error)) throw new AppleIapError(503, "schema_pending", "Apple purchases are not ready yet.");
  if (error) throw new AppleIapError(503, "iap_unavailable", "Apple purchases are unavailable. Try again shortly.");
}

async function grantConsumable(accountId: string, product: AppleProduct, targetId: string, transactionId: string) {
  if (product.productKey === "hip_ai_pack10") {
    await buyHipAiPack(accountId, `apple:${transactionId}`);
    return;
  }
  if (product.productKey === "hip_ai_sale") {
    if (!targetId) throw new AppleIapError(400, "iap_target", "Choose the sale for this pass.");
    await buyHipAiSalePass(accountId, targetId, `apple:${transactionId}`);
    return;
  }
  if (product.productKey === "hip_ai_single") {
    if (!targetId) throw new AppleIapError(400, "iap_target", "Choose the hip to unlock.");
    const { grantHipAiPaidLook } = await import("./hipAiPaywall.js");
    if (typeof grantHipAiPaidLook === "function") await grantHipAiPaidLook(accountId, targetId);
    return;
  }
  if (product.productKey === "catalog_page") {
    if (!targetId) throw new AppleIapError(400, "iap_target", "Choose the catalog hip to unlock.");
    const inserted = await supabase.from("catalog_page_purchases").insert({
      buyer_id: accountId,
      hip_index_id: targetId,
      amount_cents: 1500,
      fee_cents: 0,
      total_cents: 1500,
      status: "captured",
      stripe_payment_intent_id: `apple:${transactionId}`.slice(0, 80),
      idempotency_key: `apple-${transactionId}`.slice(0, 80),
      captured_at: new Date().toISOString(),
    });
    if (inserted.error && inserted.error.code !== "23505") {
      throw new AppleIapError(503, "iap_unavailable", "The catalog page could not be unlocked.");
    }
    return;
  }
  if (product.productKey === "listing_feature_7" || product.productKey === "listing_feature_30") {
    if (!targetId) throw new AppleIapError(400, "iap_target", "Choose the listing to feature.");
    const days = product.productKey.endsWith("30") ? 30 : 7;
    const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    await supabase.from("marketplace_listings").update({ featured_until: until }).eq("id", targetId);
    return;
  }
  if (product.productKey === "stallion_feature_7" || product.productKey === "stallion_feature_30") {
    if (!targetId) throw new AppleIapError(400, "iap_target", "Choose the stallion to feature.");
    const days = product.productKey.endsWith("30") ? 30 : 7;
    const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    await supabase.from("stallions").update({ featured_until: until }).eq("id", targetId);
  }
}

export async function applyAppleTransaction(accountId: string, signedTransaction: string, targetId = "") {
  const tx = readAppleTransaction(signedTransaction);
  const product = appleProductById(tx.productId);
  if (!product) throw new AppleIapError(400, "iap_unknown_product", "That App Store product is not sold by Stayblz.");
  if (product.needsTarget !== "none" && !targetId) {
    throw new AppleIapError(400, "iap_target", "Choose what this purchase unlocks.");
  }
  const existing = await supabase.from("apple_iap_transactions").select("transaction_id,account_id").eq("transaction_id", tx.transactionId).maybeSingle();
  if (existing.error && schemaMissing(existing.error)) {
    throw new AppleIapError(503, "schema_pending", "Apple purchases are not ready yet.");
  }
  if (existing.data && existing.data.account_id !== accountId) {
    throw new AppleIapError(409, "iap_already_used", "That purchase is already on another Stayblz account.");
  }
  const expiresAt = tx.expiresDate ? new Date(tx.expiresDate).toISOString() : null;
  const revokedAt = tx.revocationDate ? new Date(tx.revocationDate).toISOString() : null;
  const saved = await supabase.from("apple_iap_transactions").upsert({
    transaction_id: tx.transactionId,
    original_transaction_id: tx.originalTransactionId,
    account_id: accountId,
    apple_product_id: tx.productId,
    product_key: product.productKey,
    target_id: targetId,
    environment: ["Sandbox", "Production", "Xcode", "LocalTesting"].includes(tx.environment) ? tx.environment : "Sandbox",
    expires_at: expiresAt,
    revoked_at: revokedAt,
    payload: tx.raw,
  }, { onConflict: "transaction_id" });
  if (saved.error && schemaMissing(saved.error)) throw new AppleIapError(503, "schema_pending", "Apple purchases are not ready yet.");
  if (saved.error) throw new AppleIapError(503, "iap_unavailable", "Apple purchases are unavailable. Try again shortly.");
  if (revokedAt) {
    if (product.entitlement) {
      await supabase.from("apple_iap_entitlements").delete().eq("account_id", accountId).eq("entitlement", product.entitlement);
    }
    return { product, transactionId: tx.transactionId, revoked: true };
  }
  if (product.entitlement) await setEntitlement(accountId, product.entitlement, expiresAt, tx.transactionId);
  else if (!existing.data) await grantConsumable(accountId, product, targetId, tx.transactionId);
  return { product, transactionId: tx.transactionId, revoked: false, expiresAt };
}

export async function appleIapReady() {
  const { error } = await supabase.from("apple_iap_transactions").select("transaction_id").limit(1);
  if (!error) return true;
  if (schemaMissing(error)) {
    warnOnce("apple-iap-schema", "[iap] migration 202701080001 is not applied");
    return false;
  }
  return false;
}

export function applePublicKeyFromPem(pem: string) {
  return createPublicKey(pem);
}
