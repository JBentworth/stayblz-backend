import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM. The key is 32 bytes of base64 in BANK_TOKEN_ENC_KEY. The packed string never includes the plaintext. */
function keyBytes() {
  const raw = (process.env.BANK_TOKEN_ENC_KEY ?? "").trim();
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("bank_key");
  return key;
}

export function encryptToken(plain: string) {
  if (!plain) throw new Error("bank_key");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64url"), tag.toString("base64url"), data.toString("base64url")].join(".");
}

export function decryptToken(packed: string) {
  const [ver, iv, tag, data] = packed.split(".");
  if (ver !== "v1" || !iv || !tag || !data) throw new Error("bank_key");
  try {
    const decipher = createDecipheriv("aes-256-gcm", keyBytes(), Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("bank_key");
  }
}
