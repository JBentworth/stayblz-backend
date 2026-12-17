/** Plaid REST calls. Tests replace `plaidFetch`. Secrets stay in the request body and are never logged. */

export type PlaidFetch = (path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

let replaced: PlaidFetch | null = null;

export function setPlaidFetch(next: PlaidFetch | null) {
  replaced = next;
}

function host() {
  const env = (process.env.PLAID_ENV ?? "sandbox").trim();
  if (env === "production") return "https://production.plaid.com";
  if (env === "development") return "https://development.plaid.com";
  return "https://sandbox.plaid.com";
}

export class PlaidError extends Error {
  code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export async function plaid(path: string, body: Record<string, unknown>) {
  if (replaced) return replaced(path, body);
  const clientId = (process.env.PLAID_CLIENT_ID ?? "").trim();
  const secret = (process.env.PLAID_SECRET ?? "").trim();
  if (!clientId || !secret) throw new PlaidError("plaid_unconfigured");
  const response = await fetch(`${host()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId, secret, ...body }),
  });
  const json = (await response.json().catch(() => ({}))) as { error_code?: string };
  if (!response.ok) throw new PlaidError(typeof json.error_code === "string" ? json.error_code : "plaid_error");
  return json as Record<string, unknown>;
}

export function createLinkToken(userId: string, stableId: string) {
  const webhook = (process.env.PLAID_WEBHOOK_URL ?? "").trim();
  return plaid("/link/token/create", {
    user: { client_user_id: `${stableId}:${userId}`.slice(0, 120) },
    client_name: "Stayblz",
    products: ["transactions"],
    country_codes: ["US"],
    language: "en",
    ...(webhook ? { webhook } : {}),
  });
}

export function exchangePublicToken(publicToken: string) {
  return plaid("/item/public_token/exchange", { public_token: publicToken });
}

export function removeItem(accessToken: string) {
  return plaid("/item/remove", { access_token: accessToken });
}

export function accountsBalance(accessToken: string) {
  return plaid("/accounts/balance/get", { access_token: accessToken });
}

export function transactionsSync(accessToken: string, cursor: string) {
  return plaid("/transactions/sync", { access_token: accessToken, cursor, count: 100 });
}

export function webhookVerificationKey(keyId: string) {
  return plaid("/webhook_verification_key/get", { key_id: keyId });
}
