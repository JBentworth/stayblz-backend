import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM for QuickBooks tokens. Key is 32 bytes of base64 in QUICKBOOKS_TOKEN_ENC_KEY. */
function keyBytes() {
  const raw = (process.env.QUICKBOOKS_TOKEN_ENC_KEY ?? "").trim();
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("quickbooks_key");
  return key;
}

export function encryptQuickbooksToken(plain: string) {
  if (!plain) throw new Error("quickbooks_key");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64url"), tag.toString("base64url"), data.toString("base64url")].join(".");
}

export function decryptQuickbooksToken(packed: string) {
  const [ver, iv, tag, data] = packed.split(".");
  if (ver !== "v1" || !iv || !tag || !data) throw new Error("quickbooks_key");
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

export function quickbooksCryptoReady() {
  try {
    keyBytes();
    return true;
  } catch {
    return false;
  }
}
