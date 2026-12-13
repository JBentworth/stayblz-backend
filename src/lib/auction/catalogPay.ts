/**
 * A catalog page is captured only after the accuracy gate accepts it and font emphasis is known.
 * Live Stripe keys are refused. Test mode uses sk_test_ only.
 */
import { billingRateCents } from "../billing/rate";

/** Card surcharge passed to the customer: 3.9% + 30¢, the Stayblz card rule. */
export const CATALOG_CARD_RATE = { bps: 390, fixed: 30, cap: 0 };

export function catalogPriceCents(): number {
  const raw = Number(process.env.CATALOG_PAGE_PRICE_CENTS ?? 1500);
  if (!Number.isInteger(raw) || raw < 50 || raw > 100_000) return 1500;
  return raw;
}

/** Card fee for a catalog page, from billingRateCents. $15.00 is a fee of $0.89, total $15.89. */
export function cardFeeCents(priceCents: number): number {
  return billingRateCents(priceCents, CATALOG_CARD_RATE);
}

export function catalogChargeCents(priceCents = catalogPriceCents()): { amountCents: number; feeCents: number; totalCents: number } {
  const feeCents = cardFeeCents(priceCents);
  return { amountCents: priceCents, feeCents, totalCents: priceCents + feeCents };
}

export type CatalogStripe = {
  authorize(input: { totalCents: number; idempotencyKey: string; hipIndexId: string }): Promise<{ id: string }>;
  capture(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  refund(id: string): Promise<void>;
};

let stripeOverride: CatalogStripe | null = null;

export function useCatalogStripe(next: CatalogStripe | null) {
  stripeOverride = next;
}

export function catalogStripe(): CatalogStripe {
  if (stripeOverride) return stripeOverride;
  return stripeTestClient();
}

function stripeTestClient(): CatalogStripe {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  if (key.startsWith("sk_live_")) {
    throw new Error("Catalog payments stay on Stripe test mode.");
  }
  if (!key.startsWith("sk_test_")) {
    throw new Error("Catalog payments need a Stripe test key.");
  }
  const call = async (path: string, body: URLSearchParams, idempotencyKey?: string) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
    };
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const response = await fetch(`https://api.stripe.com/v1${path}`, { method: "POST", headers, body });
    const json = (await response.json()) as { id?: string; error?: { message?: string } };
    if (!response.ok || !json.id) throw new Error(json.error?.message || "Stripe did not accept the catalog payment.");
    return json.id;
  };
  return {
    async authorize(input) {
      const id = await call(
        "/payment_intents",
        new URLSearchParams({
          amount: String(input.totalCents),
          currency: "usd",
          capture_method: "manual",
          "metadata[hipIndexId]": input.hipIndexId,
          description: "Stayblz catalog page",
        }),
        input.idempotencyKey,
      );
      return { id };
    },
    async capture(id) {
      await call(`/payment_intents/${encodeURIComponent(id)}/capture`, new URLSearchParams());
    },
    async cancel(id) {
      await call(`/payment_intents/${encodeURIComponent(id)}/cancel`, new URLSearchParams());
    },
    async refund(id) {
      await call("/refunds", new URLSearchParams({ payment_intent: id }));
    },
  };
}

const hostHits = new Map<string, number>();

/** One on-demand fetch per host per gap. Tests call this directly. */
export function takeCatalogSlot(host: string, now = Date.now(), gapMs = 2000): boolean {
  const prev = hostHits.get(host) ?? 0;
  if (now - prev < gapMs) return false;
  hostHits.set(host, now);
  return true;
}

export function resetCatalogSlots() {
  hostHits.clear();
}
