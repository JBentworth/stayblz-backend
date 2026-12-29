import { randomBytes } from "node:crypto";

/** Existing pay links: 32 random bytes as 64 hex characters (256 bits). */
export const LEGACY_PAY_TOKEN = /^[0-9a-f]{64}$/;
/** New pay links: 16 random bytes as unpadded base64url (128 bits, 22 characters). */
export const SHORT_PAY_TOKEN = /^[A-Za-z0-9_-]{22}$/;

export function isPayToken(value: unknown): value is string {
  return typeof value === "string" && (LEGACY_PAY_TOKEN.test(value) || SHORT_PAY_TOKEN.test(value));
}

/** 128 bits of randomness, short enough to sit on one line in iMessage. */
export function newPayToken(): string {
  return randomBytes(16).toString("base64url");
}
