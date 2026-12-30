/**
 * A catalog page is captured only after the accuracy gate accepts it and font emphasis is known.
 * Test keys work whenever the paywall charges. Live keys work only while FEATURE_CATALOG_PAYWALL is on.
 * Production may use a restricted key (`rk_live_…`); catalog checkout accepts the same key kinds as billing.
 */
import { billingRateCents } from "../billing/rate";
import { catalogPaywallOn } from "../features";
import { supabase } from "../supabase";

/** Used only when billing_settings.fees.card cannot be read. */
export const CATALOG_CARD_RATE = { bps: 390, fixed: 30, cap: 0 };

export type CatalogCardRate = { bps: number; fixed: number; cap: number };

let rateOverride: CatalogCardRate | null = null;

export function useCatalogCardRate(next: CatalogCardRate | null) {
  rateOverride = next;
}

function rateFromFees(fees: unknown): CatalogCardRate | null {
  if (!fees || typeof fees !== "object") return null;
  const card = (fees as { card?: unknown }).card;
  if (!card || typeof card !== "object") return null;
  const row = card as { bps?: unknown; fixed?: unknown; cap?: unknown };
  if (!Number.isInteger(row.bps) || !Number.isInteger(row.fixed)) return null;
  const cap = Number.isInteger(row.cap) ? (row.cap as number) : 0;
  return { bps: row.bps as number, fixed: row.fixed as number, cap };
}

/** Card rate from billing_settings.fees.card. Falls back to the previous catalog rate if that row cannot be read. */
export async function catalogCardRate(): Promise<CatalogCardRate> {
  if (rateOverride) return rateOverride;
  try {
    const { data } = await supabase.from("billing_settings").select("fees").eq("id", true).maybeSingle();
    return rateFromFees(data?.fees) ?? CATALOG_CARD_RATE;
  } catch {
    return CATALOG_CARD_RATE;
  }
}

export function catalogPriceCents(): number {
  const raw = Number(process.env.CATALOG_PAGE_PRICE_CENTS ?? 1500);
  if (!Number.isInteger(raw) || raw < 50 || raw > 100_000) return 1500;
  return raw;
}

/** Card fee for a catalog page. The sync form uses the fallback rate; charges use catalogChargeCents. */
export function cardFeeCents(priceCents: number, rate: CatalogCardRate = CATALOG_CARD_RATE): number {
  return billingRateCents(priceCents, rate);
}

export async function catalogChargeCents(priceCents = catalogPriceCents()): Promise<{ amountCents: number; feeCents: number; totalCents: number }> {
  const feeCents = cardFeeCents(priceCents, await catalogCardRate());
  return { amountCents: priceCents, feeCents, totalCents: priceCents + feeCents };
}

export function catalogPublishableKey(): string {
  return (process.env.STRIPE_PUBLISHABLE_KEY ?? "").trim();
}

export type CatalogStripeIntent = { id: string; clientSecret: string; status: string };

export type CatalogStripe = {
  authorize(input: { totalCents: number; idempotencyKey: string; hipIndexId: string }): Promise<CatalogStripeIntent>;
  retrieve(id: string): Promise<CatalogStripeIntent>;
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
  return stripeCatalogClient();
}

function stripeKeyMode(key: string): "live" | "test" | "" {
  if (/^(?:sk|rk)_live_/.test(key)) return "live";
  if (/^(?:sk|rk)_test_/.test(key)) return "test";
  return "";
}

function stripeCatalogClient(): CatalogStripe {
  const key = (process.env.STRIPE_SECRET_KEY ?? "").trim();
  const mode = stripeKeyMode(key);
  if (mode === "live" && !catalogPaywallOn()) {
    throw new Error("Catalog payments use a live Stripe key only while the catalog paywall is on.");
  }
  if (!mode) {
    throw new Error("Catalog payments need a Stripe test key, or a live key while the catalog paywall is on.");
  }
  const call = async (path: string, body?: URLSearchParams, idempotencyKey?: string, method: "POST" | "GET" = "POST") => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
    };
    if (method === "POST") headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const response = await fetch(`https://api.stripe.com/v1${path}`, { method, headers, body: method === "POST" ? body : undefined });
    const json = (await response.json()) as { id?: string; client_secret?: string; status?: string; error?: { message?: string } };
    if (!response.ok || !json.id) throw new Error(json.error?.message || "Stripe did not accept the catalog payment.");
    return json;
  };
  const intentOf = (json: { id?: string; client_secret?: string; status?: string }): CatalogStripeIntent => ({
    id: json.id || "",
    clientSecret: json.client_secret || "",
    status: json.status || "",
  });
  return {
    async authorize(input) {
      const json = await call(
        "/payment_intents",
        new URLSearchParams({
          amount: String(input.totalCents),
          currency: "usd",
          capture_method: "manual",
          "automatic_payment_methods[enabled]": "true",
          "metadata[hipIndexId]": input.hipIndexId,
          description: "Stayblz catalog page",
        }),
        input.idempotencyKey,
      );
      return intentOf(json);
    },
    async retrieve(id) {
      const json = await call(`/payment_intents/${encodeURIComponent(id)}`, undefined, undefined, "GET");
      return intentOf(json);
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
