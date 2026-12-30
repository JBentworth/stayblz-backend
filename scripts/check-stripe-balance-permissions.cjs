#!/usr/bin/env node
/**
 * Read-only check: can the live Stripe key read a connected account's balance,
 * balance transactions, and payouts? Prints ok/denied per permission.
 * Never prints secrets, account ids, or amounts.
 */
const fs = require("node:fs");

function loadEnv() {
  const env = { ...process.env };
  try {
    for (const line of fs.readFileSync(".env", "utf8").split(/\n/)) {
      const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (match && env[match[1]] == null) env[match[1]] = match[2].replace(/^["']|["']$/g, "");
    }
  } catch {
    // Server .env is optional when the process environment already has the names.
  }
  return env;
}

function kind(key) {
  if (/^rk_(?:test|live)_/.test(key)) return "restricted";
  if (/^sk_(?:test|live)_/.test(key)) return "secret";
  return key ? "unrecognized" : "missing";
}

function verdict(status) {
  if (status >= 200 && status < 300) return "ok";
  if (status === 401 || status === 403) return "denied";
  return "denied";
}

async function stripeGet(key, path, account) {
  const response = await fetch("https://api.stripe.com" + path, {
    headers: {
      Authorization: "Bearer " + key,
      ...(account ? { "Stripe-Account": account } : {}),
    },
  });
  return response.status;
}

async function main() {
  const env = loadEnv();
  const key = String(env.STRIPE_SECRET_KEY || "").trim();
  console.log("STRIPE_BALANCE_PERM key_kind", kind(key));
  if (!key) {
    console.log("STRIPE_BALANCE_PERM balance denied");
    console.log("STRIPE_BALANCE_PERM balance_transactions denied");
    console.log("STRIPE_BALANCE_PERM payouts denied");
    process.exit(1);
  }
  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const dbKey = String(env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!url || !dbKey) {
    console.log("STRIPE_BALANCE_PERM connected_account missing");
    process.exit(1);
  }
  const headers = { apikey: dbKey, Authorization: "Bearer " + dbKey };
  const listed = await fetch(url + "/rest/v1/billing_merchants?select=account_ref&account_ref=not.is.null&limit=1", { headers });
  const rows = listed.ok ? await listed.json() : [];
  const account = Array.isArray(rows) && rows[0] && typeof rows[0].account_ref === "string" ? rows[0].account_ref : "";
  if (!/^acct_[A-Za-z0-9]+$/.test(account)) {
    console.log("STRIPE_BALANCE_PERM connected_account missing");
    process.exit(1);
  }
  console.log("STRIPE_BALANCE_PERM connected_account present");
  const checks = [
    ["balance", "/v1/balance"],
    ["balance_transactions", "/v1/balance_transactions?limit=1"],
    ["payouts", "/v1/payouts?limit=1"],
  ];
  let failed = false;
  for (const [name, path] of checks) {
    let status = 0;
    try {
      status = await stripeGet(key, path, account);
    } catch {
      status = 0;
    }
    const result = verdict(status);
    if (result !== "ok") failed = true;
    console.log("STRIPE_BALANCE_PERM", name, result);
  }
  process.exit(failed ? 1 : 0);
}

main().catch(() => {
  console.log("STRIPE_BALANCE_PERM failed");
  process.exit(1);
});
