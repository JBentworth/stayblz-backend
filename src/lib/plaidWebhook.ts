import { createHash, createPublicKey, createVerify } from "node:crypto";

type Jwk = { kty?: string; crv?: string; x?: string; y?: string; kid?: string };

function b64url(value: string) {
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

/** Plaid signs the raw body with ES256. The JWT's body hash and age must both match. */
export function verifyPlaidWebhook(raw: Buffer, token: string, jwk: Jwk, now = Date.now()) {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new Error("webhook_signature");
  const header = JSON.parse(b64url(parts[0]).toString("utf8")) as { alg?: string; kid?: string };
  if (header.alg !== "ES256") throw new Error("webhook_signature");
  if (jwk.kid && header.kid && jwk.kid !== header.kid) throw new Error("webhook_signature");
  const key = createPublicKey({ key: jwk as never, format: "jwk" });
  const verifier = createVerify("SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  const ok = verifier.verify({ key, dsaEncoding: "ieee-p1363" }, b64url(parts[2]));
  if (!ok) throw new Error("webhook_signature");
  const payload = JSON.parse(b64url(parts[1]).toString("utf8")) as { request_body_sha256?: string; iat?: number };
  const hash = createHash("sha256").update(raw).digest("hex");
  if (payload.request_body_sha256 !== hash) throw new Error("webhook_signature");
  if (typeof payload.iat !== "number" || Math.abs(now / 1000 - payload.iat) > 60 * 5) throw new Error("webhook_signature");
  return JSON.parse(raw.toString("utf8")) as { webhook_type?: string; webhook_code?: string; item_id?: string };
}
