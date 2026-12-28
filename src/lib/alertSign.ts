import { createHmac, timingSafeEqual } from "node:crypto";

function secret() {
  return (process.env.ALERT_UNSUB_SECRET || process.env.SUPABASE_SECRET_KEY || "stayblz-alert-unsub").trim();
}

export function signAlertToken(parts: string[]) {
  const payload = parts.join(".");
  const sig = createHmac("sha256", secret()).update(payload).digest("base64url");
  return `${Buffer.from(payload).toString("base64url")}.${sig}`;
}

export function readAlertToken(token: string): string[] | null {
  const cut = token.lastIndexOf(".");
  if (cut < 1) return null;
  const payload = Buffer.from(token.slice(0, cut), "base64url").toString("utf8");
  const expected = createHmac("sha256", secret()).update(payload).digest("base64url");
  const got = token.slice(cut + 1);
  if (expected.length !== got.length) return null;
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(got))) return null;
  return payload.split(".");
}
