#!/usr/bin/env node
/**
 * Local Stripe TEST-mode billing check.
 * Reads STRIPE_TEST_SECRET_KEY and STRIPE_TEST_PUBLISHABLE_KEY.
 * Never prints key values. Refuses live keys.
 *
 *   npm run billing:e2e:stripe-test
 */
"use strict";

const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Stripe = require("stripe");

const backendRoot = path.resolve(__dirname, "..");
const frontendRoot = process.env.STAYBLZ_FRONTEND || path.resolve(backendRoot, "../stayblz-frontend");
const results = [];

function redact(text) {
  return String(text ?? "")
    .replace(/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+/g, "[redacted]")
    .replace(/\bwhsec_[A-Za-z0-9]+/g, "[redacted]");
}

function record(name, ok, detail) {
  results.push({ name, ok, detail: redact(detail || "") });
}

function keys() {
  const secret = (process.env.STRIPE_TEST_SECRET_KEY || "").trim();
  const publishable = (process.env.STRIPE_TEST_PUBLISHABLE_KEY || "").trim();
  if (!secret || !publishable) {
    throw new Error("Set STRIPE_TEST_SECRET_KEY and STRIPE_TEST_PUBLISHABLE_KEY. Live keys are refused.");
  }
  if (!secret.startsWith("sk_test_") && !secret.startsWith("rk_test_")) {
    throw new Error("STRIPE_TEST_SECRET_KEY must be a Stripe test secret key.");
  }
  if (!publishable.startsWith("pk_test_")) {
    throw new Error("STRIPE_TEST_PUBLISHABLE_KEY must be a Stripe test publishable key.");
  }
  return { secret, publishable };
}

function printTable() {
  const width = Math.max(...results.map((row) => row.name.length), 12);
  console.log("");
  console.log("Stayblz Stripe test-mode billing");
  console.log(`${"Check".padEnd(width)}  Result  Detail`);
  for (const row of results) {
    console.log(`${row.name.padEnd(width)}  ${row.ok ? "PASS" : "FAIL"}    ${row.detail}`);
  }
  const failed = results.filter((row) => !row.ok).length;
  console.log("");
  if (!results.length) {
    console.log("No checks ran.");
    return false;
  }
  console.log(failed ? `${failed} check(s) failed.` : "All checks passed.");
  return failed === 0;
}

async function waitFor(url, ms = 60000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    try {
      const response = await fetch(url);
      if (response.ok || response.status === 404) return;
    } catch {
      /* still starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("A local server did not start.");
}

async function main() {
  process.chdir(backendRoot);
  const { secret, publishable } = keys();
  const webhookSecret = "whsec_" + crypto.randomBytes(24).toString("hex");

  process.env.NODE_ENV = "development";
  process.env.ENABLE_PUBLIC_DEMO = "true";
  process.env.DEMO_ADMIN_PASSWORD = "local-e2e-only";
  process.env.SUPABASE_URL = "http://127.0.0.1:1";
  process.env.SUPABASE_SECRET_KEY = "local-e2e-only";
  process.env.BILLING_PROVIDER = "stripe";
  process.env.STRIPE_SECRET_KEY = secret;
  process.env.STRIPE_PUBLISHABLE_KEY = publishable;
  process.env.STRIPE_WEBHOOK_SECRET = webhookSecret;
  process.env.BILLING_PLANS_ENABLED = "on";
  process.env.USAGE_BILLING_ENABLED = "on";
  process.env.PAYWALLS_ENABLED = "on";
  process.env.FRONTEND_URL = "http://127.0.0.1:5178";
  process.env.AUTH_SITE_URL = "http://127.0.0.1:5178";
  process.env.PORT = "4000";

  const stripe = new Stripe(secret, { apiVersion: "2026-11-18.endive", maxNetworkRetries: 2, timeout: 30000 });

  if (!fs.existsSync(path.join(backendRoot, "dist/app.js"))) {
    throw new Error("Build the backend first: NODE_OPTIONS=--max-old-space-size=4096 npm run build");
  }

  const { installDatabase } = require("../tests/support/pgrest.cjs");
  const { app } = require("../dist/app");
  const auth = require("../dist/middleware/auth");
  const { supabase } = require("../dist/lib/supabase");
  const { ensurePlanCatalog } = require("../dist/lib/plans/stripeSync");
  const { recordUsage } = require("../dist/lib/plans/usage");
  const { handlePlanStripeEvent } = require("../dist/lib/plans/webhooks");

  const database = await installDatabase(supabase);
  const db = database.db;
  const accountId = "a1111111-1111-4111-8111-111111111111";
  const barnId = "b2222222-2222-4222-8222-222222222222";
  await db.query("insert into auth.users(id, email) values ($1, $2), ($3, $4)", [accountId, "owner@example.test", barnId, "barn@example.test"]);
  await db.query("update accounts set email='owner@example.test', first_name='Owner', last_name='User' where id=$1", [accountId]);
  await db.query("update accounts set email='barn@example.test', first_name='Barn', last_name='Owner' where id=$1", [barnId]);
  const token = auth.createSession({ id: accountId, username: "owner@example.test", displayName: "Owner User", role: "member", email: "owner@example.test" });
  const barnToken = auth.createSession({ id: barnId, username: "barn@example.test", displayName: "Barn Owner", role: "member", email: "barn@example.test" });

  const server = app.listen(4000, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const api = "http://127.0.0.1:4000";

  let frontend = null;
  try {
    const catalog = await ensurePlanCatalog();
    record("Create test products", catalog.created.length >= 7, `${catalog.created.length} prices`);

    if (!fs.existsSync(path.join(frontendRoot, "package.json"))) throw new Error("Frontend repo was not found.");
    frontend = spawn("npm", ["run", "dev", "--", "--host", "127.0.0.1", "--port", "5178", "--strictPort"], {
      cwd: frontendRoot,
      env: { ...process.env, VITE_API_URL: "http://127.0.0.1:5178" },
      stdio: "ignore",
    });
    await waitFor("http://127.0.0.1:5178");
    record("Start local backend and frontend", true, "http://127.0.0.1:5178");

    const { chromium } = require(path.join(frontendRoot, "node_modules/playwright"));
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.addInitScript((session) => {
      localStorage.setItem("stayblz.token", session);
      localStorage.setItem("stayblz.session", "1");
    }, token);

    async function apiCall(session, pathname, body, stable) {
      const response = await fetch(api + pathname, {
        method: body ? "POST" : "GET",
        headers: {
          Authorization: "Bearer " + session,
          "Content-Type": "application/json",
          ...(stable ? { "X-Stayblz-Stable": stable } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const data = await response.json().catch(() => null);
      return { status: response.status, data };
    }

    const checkout = await apiCall(token, "/api/plans/checkout", { plan: "pro", interval: "month", confirm: true });
    if (!checkout.data?.url) throw new Error(checkout.data?.error || "Checkout did not return a Stripe URL.");
    await page.goto(checkout.data.url);
    await page.locator('input[name="cardNumber"], input[autocomplete="cc-number"]').first().fill("4242424242424242").catch(async () => {
      const frame = page.frameLocator("iframe").first();
      await frame.locator('input[name="cardnumber"], input[autocomplete="cc-number"]').fill("4242424242424242");
    });
    const expiry = page.locator('input[name="cardExpiry"], input[autocomplete="cc-exp"]');
    if (await expiry.count()) await expiry.first().fill("1234");
    const cvc = page.locator('input[name="cardCvc"], input[autocomplete="cc-csc"]');
    if (await cvc.count()) await cvc.first().fill("123");
    const name = page.locator('input[name="billingName"]');
    if (await name.count()) await name.first().fill("Owner User");
    await page.getByRole("button", { name: /Subscribe|Pay|Start/i }).first().click();
    await page.waitForURL(/billing\/plans/, { timeout: 60000 });

    const sessions = await stripe.checkout.sessions.list({ limit: 5 });
    const paid = sessions.data.find((row) => row.client_reference_id === accountId && row.status === "complete");
    if (paid) {
      await handlePlanStripeEvent({
        id: "evt_e2e_checkout",
        type: "checkout.session.completed",
        data: { object: paid },
      });
    }
    const status = await apiCall(token, "/api/plans/status");
    record("Subscribe with 4242", status.data?.plan === "pro" && status.data?.status === "active", `plan ${status.data?.plan || "none"}`);

    const customer = (await db.query("select stripe_customer_id from platform_plan_subscriptions where account_id=$1", [accountId])).rows[0]?.stripe_customer_id;
    const bank = await stripe.paymentMethods.create({
      type: "us_bank_account",
      us_bank_account: { account_number: "000123456789", routing_number: "110000000", account_holder_type: "individual" },
      billing_details: { name: "Owner User", email: "owner@example.test" },
    });
    if (customer) await stripe.paymentMethods.attach(bank.id, { customer });
    const setup = await stripe.setupIntents.create({
      customer,
      payment_method: bank.id,
      payment_method_types: ["us_bank_account"],
      confirm: true,
      mandate_data: { customer_acceptance: { type: "offline" } },
    });
    const savedBank = await apiCall(token, "/api/billing/methods", { type: "bank", token: bank.id, holderName: "Owner User" });
    record("ACH with a test bank", savedBank.status === 201 && setup.status !== "requires_payment_method", savedBank.data?.method?.last4 ? `bank ending ${savedBank.data.method.last4}` : savedBank.data?.error || setup.status);

    const customerEarly = (await db.query("select stripe_customer_id, stripe_subscription_id from platform_plan_subscriptions where account_id=$1", [accountId])).rows[0];
    await recordUsage({ accountId, kind: "texts", quantity: 51, idempotencyKey: "e2e-overage", stripeCustomerId: customerEarly?.stripe_customer_id });
    let overage = false;
    for (let attempt = 0; attempt < 8 && !overage; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (!customerEarly?.stripe_customer_id || !customerEarly?.stripe_subscription_id) break;
      const preview = await stripe.invoices.createPreview({ customer: customerEarly.stripe_customer_id, subscription: customerEarly.stripe_subscription_id }).catch(() => null);
      const lines = preview?.lines?.data || [];
      overage = lines.some((line) => (line.amount || 0) > 0 && /text|overage|usage/i.test(`${line.description || ""} ${line.pricing?.price_details?.price || ""}`));
    }
    record("Overage line on the upcoming invoice", overage, overage ? "upcoming invoice includes usage" : "no overage line yet");

    let capped = false;
    try {
      await recordUsage({ accountId, kind: "texts", quantity: 1000, idempotencyKey: "e2e-texts-cap", stripeCustomerId: customerEarly?.stripe_customer_id });
    } catch (error) {
      capped = error?.code === "USAGE_CAP" || /limit/i.test(error?.message || "");
    }
    await page.goto("http://127.0.0.1:5178/billing/plans");
    const capVisible = await page.getByRole("heading", { name: "This month's limit is reached" }).isVisible().catch(() => false);
    record("Hit a cap", capped || capVisible, capped ? "server stopped the extra texts" : "cap prompt");

    const upgraded = await apiCall(token, "/api/plans/checkout", { plan: "barn", interval: "month", confirm: true });
    const afterUpgrade = await apiCall(token, "/api/plans/status");
    record("Upgrade", afterUpgrade.data?.plan === "barn" || upgraded.data?.changed === true, `plan ${afterUpgrade.data?.plan || "none"}`);

    const subId = (await db.query("select stripe_subscription_id from platform_plan_subscriptions where account_id=$1", [accountId])).rows[0]?.stripe_subscription_id;
    if (subId) await stripe.subscriptions.update(subId, { cancel_at_period_end: true });
    if (subId) {
      const sub = await stripe.subscriptions.retrieve(subId);
      await handlePlanStripeEvent({ id: "evt_e2e_cancel", type: "customer.subscription.updated", data: { object: sub } });
    }
    const afterCancel = await apiCall(token, "/api/plans/status");
    record("Cancel", afterCancel.data?.cancelAtPeriodEnd === true, afterCancel.data?.cancelAtPeriodEnd ? "cancels at period end" : "cancel flag missing");

    const workspace = await apiCall(barnToken, "/api/workspaces", { name: "Bishop Racing" });
    const stable = workspace.data?.stable?.id;
    let guestSaved = false;
    let guestDetail = workspace.data?.error || "barn workspace failed";
    if (stable) {
      const connected = await stripe.accounts.create({
        type: "custom",
        country: "US",
        capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
        business_type: "company",
        company: { name: "Bishop Racing LLC" },
      });
      await db.query(
        `insert into billing_merchants(stable_id, legal_name, business_type, email, statement_name, invoice_prefix, terms_accepted_at, terms_accepted_by, provider, test, account_ref, charges_enabled, payouts_enabled, status)
         values ($1, 'Bishop Racing LLC', 'company', 'office@bishop.test', 'BISHOP RACING', 'BR', now(), $2, 'stripe', true, $3, true, true, 'active')
         on conflict (stable_id) do update set account_ref = excluded.account_ref, provider = 'stripe', charges_enabled = true, status = 'active'`,
        [stable, barnId, connected.id],
      );
      const client = await apiCall(barnToken, "/api/workspace/billing/clients", { name: "Owner User", email: "owner@example.test" }, stable);
      const draft = await apiCall(
        barnToken,
        "/api/workspace/billing/invoices",
        { clientId: client.data?.client?.id, lines: [{ category: "board", description: "Board", quantity: 1, unitCents: 1000 }] },
        stable,
      );
      const sent = await apiCall(barnToken, `/api/workspace/billing/invoices/${draft.data?.invoice?.id}/send`, {}, stable);
      const payToken = sent.data?.invoice?.payToken || sent.data?.invoice?.pay_token;
      if (payToken) {
        await page.goto(`http://127.0.0.1:5178/pay/${payToken}`);
        const save = page.getByRole("switch", { name: /Save this payment method/ });
        if (await save.count()) await save.check();
        const card = await stripe.paymentMethods.create({ type: "card", card: { token: "tok_visa" } });
        const quote = await fetch(`${api}/api/pay/${payToken}/quote`, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ type: "card", token: card.id }),
        }).then((response) => response.json());
        const paid = await fetch(`${api}/api/pay/${payToken}/pay`, {
          method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ type: "card", token: card.id, key: crypto.randomUUID(), saveMethod: true, ...(quote?.feeAcceptance || quote || {}) }),
        });
        const methods = await apiCall(token, "/api/billing/overview");
        guestSaved = paid.ok && (methods.data?.methods || []).some((method) => method.last4 === "4242");
        guestDetail = guestSaved ? "saved card 4242 from the pay link" : "pay link did not save the method";
      } else {
        guestDetail = sent.data?.error || "invoice was not sent";
      }
    }
    record("Guest pay link saving a method", guestSaved, guestDetail);

    await page.goto("http://127.0.0.1:5178/billing/methods");
    const autopay = page.getByRole("switch", { name: /Autopay/ });
    const switchVisible = await autopay.isVisible().catch(() => false);
    record("Autopay switch", switchVisible, switchVisible ? "switch is on the payment methods page" : "switch not shown");

    await browser.close();
  } catch (error) {
    record("Stripe test run", false, error instanceof Error ? error.message : "run failed");
  } finally {
    if (frontend) frontend.kill("SIGTERM");
    auth.destroySession(token);
    auth.destroySession(barnToken);
    await new Promise((resolve) => server.close(resolve));
    await database.close();
  }

  const ok = printTable();
  process.exit(ok ? 0 : 1);
}

main().catch((error) => {
  console.error(redact(error instanceof Error ? error.message : "Stripe test run failed."));
  printTable();
  process.exit(1);
});
