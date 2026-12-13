/**
 * Alerts on the iOS and Android apps. Web Push is unchanged.
 * Missing APNs or FCM settings means that platform is skipped. A dead token is removed.
 */
import { createSign, sign as cryptoSign } from "node:crypto";
import { supabase } from "./supabase";
import { featureOn } from "./features";

export interface NativeAlert {
  userId: string;
  title: string;
  body: string;
  url: string;
}

type SendResult = "ok" | "dead" | "skip";

const transports = {
  async ios(token: string, alert: NativeAlert): Promise<SendResult> {
    const jwt = apnsJwt();
    const bundle = process.env.APNS_BUNDLE_ID?.trim() || "";
    if (!jwt || !bundle) return "skip";
    const host = process.env.APNS_USE_SANDBOX === "on" ? "api.sandbox.push.apple.com" : "api.push.apple.com";
    const response = await fetch(`https://${host}/3/device/${encodeURIComponent(token)}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": bundle,
        "apns-push-type": "alert",
        "content-type": "application/json",
      },
      body: JSON.stringify({ aps: { alert: { title: alert.title, body: alert.body } }, url: alert.url }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return "ok";
    if (response.status === 410 || response.status === 400) return "dead";
    return "skip";
  },
  async android(token: string, alert: NativeAlert): Promise<SendResult> {
    const account = fcmAccount();
    if (!account) return "skip";
    const access = await fcmAccessToken(account);
    if (!access) return "skip";
    const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: alert.title, body: alert.body },
          data: { url: alert.url },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return "ok";
    const text = await response.text().catch(() => "");
    if (response.status === 404 || /UNREGISTERED|NOT_FOUND/.test(text)) return "dead";
    return "skip";
  },
};

let override: typeof transports | null = null;

/** Tests replace the network calls. */
export function useNativeTransport(next: typeof transports | null) {
  override = next;
}

export async function pushNativeAlerts(alerts: NativeAlert[]) {
  if (!featureOn("nativePush") || !alerts.length) return;
  const ids = [...new Set(alerts.map((alert) => alert.userId))];
  const { data } = await supabase.from("native_push_tokens").select("token,platform,user_id").in("user_id", ids);
  const tokens = data ?? [];
  const byUser = new Map<string, { token: string; platform: string }[]>();
  for (const row of tokens) {
    const list = byUser.get(row.user_id) ?? [];
    list.push({ token: row.token, platform: row.platform });
    byUser.set(row.user_id, list);
  }
  const sender = override ?? transports;
  await Promise.all(
    alerts.map(async (alert) => {
      for (const device of byUser.get(alert.userId) ?? []) {
        try {
          const result = device.platform === "ios" ? await sender.ios(device.token, alert) : await sender.android(device.token, alert);
          if (result === "dead") await supabase.from("native_push_tokens").delete().eq("token", device.token);
        } catch {
          /* A failed alert never fails the request that caused it. */
        }
      }
    }),
  );
}

let apnsCached: { jwt: string; until: number } | null = null;

function apnsJwt(): string | null {
  const keyId = process.env.APNS_KEY_ID?.trim() ?? "";
  const team = process.env.APNS_TEAM_ID?.trim() ?? "";
  const pem = process.env.APNS_KEY_P8?.trim() ?? "";
  if (!keyId || !team || !pem) return null;
  if (apnsCached && apnsCached.until > Date.now()) return apnsCached.jwt;
  const header = b64(JSON.stringify({ alg: "ES256", kid: keyId }));
  const payload = b64(JSON.stringify({ iss: team, iat: Math.floor(Date.now() / 1000) }));
  const raw = cryptoSign("sha256", Buffer.from(`${header}.${payload}`), { key: pem.replace(/\\n/g, "\n"), dsaEncoding: "ieee-p1363" });
  const jwt = `${header}.${payload}.${raw.toString("base64url")}`;
  apnsCached = { jwt, until: Date.now() + 50 * 60_000 };
  return jwt;
}

function fcmAccount(): { project_id: string; client_email: string; private_key: string } | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON?.trim() ?? "";
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { project_id?: string; client_email?: string; private_key?: string };
    if (!parsed.project_id || !parsed.client_email || !parsed.private_key) return null;
    return { project_id: parsed.project_id, client_email: parsed.client_email, private_key: parsed.private_key };
  } catch {
    return null;
  }
}

let fcmCached: { token: string; until: number } | null = null;

async function fcmAccessToken(account: { client_email: string; private_key: string }): Promise<string | null> {
  if (fcmCached && fcmCached.until > Date.now()) return fcmCached.token;
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64(JSON.stringify({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const assertion = `${header}.${payload}.${signer.sign(account.private_key.replace(/\\n/g, "\n")).toString("base64url")}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const json = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) return null;
  fcmCached = { token: json.access_token, until: Date.now() + Math.max(60, (json.expires_in ?? 3600) - 60) * 1000 };
  return json.access_token;
}

function b64(value: string) {
  return Buffer.from(value).toString("base64url");
}

export function resetNativePush() {
  apnsCached = null;
  fcmCached = null;
  override = null;
}
