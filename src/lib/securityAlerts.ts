import { supabase } from "./supabase";
import { notifyAfter } from "./notify";

/**
 * Account security alerts (kind "security", category "Account security": always on, can't be lowered). They come
 * from the account audit log (accountStore.record in lib/accounts.ts), so a future security event only needs a line in
 * SECURITY_WORDS. Only the account owner hears; links go to Account → Security.
 *
 * "auth.signed_in" alerts only for a device (browser + system) this account hasn't signed in with in its last 50
 * sign-ins — and never for the very first sign-in.
 */
const SECURITY_WORDS: Record<string, { title: string; body: string; once?: "hour" }> = {
  "auth.signed_in": { title: "New sign-in", body: "" },
  "auth.password_changed": {
    title: "Your password was changed",
    body: "If this wasn't you, reset your password from the log in page now and turn on 2-step login.",
  },
  "auth.mfa_enabled": { title: "2-step login is on", body: "Signing in now also needs a code from your authenticator app." },
  "auth.mfa_disabled": {
    title: "2-step login was turned off",
    body: "Signing in now needs only your password. If this wasn't you, change your password now.",
  },
  "auth.mfa_failed": {
    title: "Wrong 2-step code",
    body: "A wrong 2-step code was entered for your account. If this wasn't you, change your password now.",
    once: "hour",
  },
  "auth.signed_out_everywhere": { title: "Signed out everywhere", body: "Stayblz was signed out on all your devices." },
  "auth.google_linked": {
    title: "Google was linked to your account",
    body: "You can now sign in with Google. If this wasn't you, change your password and contact Stayblz.",
  },
  "auth.passkey_added": {
    title: "A passkey was added",
    body: "This device can now sign in with its face, fingerprint, or screen lock. If this wasn't you, remove it under Account security and change your password.",
  },
  "auth.passkey_removed": {
    title: "A passkey was removed",
    body: "A passkey was removed from your account. If this wasn't you, change your password.",
  },
};
export const SECURITY_EVENTS = Object.keys(SECURITY_WORDS);

/** "Chrome on Windows", "Safari on iPhone"… from a User-Agent. Plain, never the full string. */
export function deviceLabel(agent: unknown) {
  const ua = typeof agent === "string" ? agent.slice(0, 400) : "";
  if (!ua) return "an unknown device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /SamsungBrowser\//.test(ua)
      ? "Samsung Internet"
      : /OPR\/|Opera/.test(ua)
        ? "Opera"
        : /Firefox\/|FxiOS\//.test(ua)
          ? "Firefox"
          : /Chrome\/|CriOS\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : "A browser";
  const system = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Windows/.test(ua)
          ? "Windows"
          : /Mac OS X|Macintosh/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : "";
  return system ? `${browser} on ${system}` : browser;
}

/** Called after an audit event is saved. Never throws. */
export function securityAlert(event: string, accountId: string | null, detail: Record<string, unknown>) {
  const words = SECURITY_WORDS[event];
  if (!words || !accountId) return;
  notifyAfter(async () => {
    let body = words.body;
    let ref: string | null = null;
    if (event === "auth.signed_in") {
      const device = typeof detail.device === "string" ? detail.device : "";
      if (!device) return null;
      const { data, error } = await supabase
        .from("account_events")
        .select("detail")
        .eq("account_id", accountId)
        .eq("event", "auth.signed_in")
        .order("created_at", { ascending: false })
        .limit(50);
      if (error || !Array.isArray(data)) return null;
      // Sign-ins that recorded a device count (older ones, from before 2026-12-04, didn't). With none of those
      // yet, this sign-in starts the list instead of alarming everyone after the release. created_at can tie, so
      // the row just written is not always first: drop one copy of this device, then any earlier copy is known.
      const known: string[] = [];
      let skipped = false;
      for (const seen of data.map((row: { detail?: { device?: unknown } }) => row.detail?.device)) {
        if (typeof seen !== "string" || !seen) continue;
        if (!skipped && seen === device) {
          skipped = true;
          continue;
        }
        known.push(seen);
      }
      if (!skipped || !known.length || known.includes(device)) return null;
      body = `Someone signed in to your account from ${device}. If this was you, there's nothing to do. If not, change your password now.`;
    }
    if (words.once === "hour") ref = `${event}:${new Date().toISOString().slice(0, 13)}`;
    return { kind: "security", to: [accountId], actor: null, title: words.title, body, link: "/account/security", ref };
  });
}
