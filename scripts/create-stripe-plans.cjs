#!/usr/bin/env node
/**
 * Creates Stayblz plan Products and Prices in Stripe, keyed by lookup_key.
 * Default: test mode only. Live mode needs --live --confirm-live.
 * Never prints secret keys.
 */
"use strict";

const live = process.argv.includes("--live");
const confirmLive = process.argv.includes("--confirm-live");
const apple = process.argv.includes("--apple-pay-domain");

async function main() {
  require("dotenv").config();
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (!key) {
    console.error("STRIPE_SECRET_KEY is missing.");
    process.exit(1);
  }
  const isLive = key.includes("_live_");
  if (live) {
    if (!isLive) {
      console.error(" --live was set but STRIPE_SECRET_KEY is not a live key.");
      process.exit(1);
    }
    if (!confirmLive) {
      console.error("Refusing live mode. Re-run with --live --confirm-live after Jason asks.");
      process.exit(1);
    }
  } else if (isLive) {
    console.error("This script creates test products by default. The current key is live. Use a test key, or pass --live --confirm-live.");
    process.exit(1);
  }

  process.env.BILLING_PLANS_ENABLED = "on";
  const { ensurePlanCatalog, registerApplePayDomain } = require("../dist/lib/plans/stripeSync");
  const result = await ensurePlanCatalog({ confirmLive: live && confirmLive });
  console.log(JSON.stringify({ mode: result.live ? "live" : "test", prices: result.created.map((row) => row.lookup), meters: result.meters }, null, 2));
  if (apple) {
    const domain = await registerApplePayDomain("stayblz-app.com");
    console.log(JSON.stringify({ applePayDomain: domain.domain_name, id: domain.id }, null, 2));
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Plan catalog setup failed.");
  process.exit(1);
});
