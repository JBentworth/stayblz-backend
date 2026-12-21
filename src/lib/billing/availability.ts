import { supabase } from "../supabase";
import { paymentProvider, type PaymentProvider } from "./provider";
import { rpc } from "./errors";

/**
 * When a stable's card/bank payment can be paid out. A real processor decides that itself (card money usually two
 * business days later, bank money when it clears), so Stayblz asks and keeps the date with the payment
 * (billing_payments.available_from, migration 202612290001_billing_payment_rules.sql). Until the processor has said, the
 * money shows as pending and can't be paid out.
 *
 * Asked as soon as the payment goes through (so the stable's alert can say which day), then every 10 minutes by the
 * schedule for anything the processor hadn't answered.
 */
interface Waiting {
  id: string;
  paymentRef: string | null;
}

/** The processor's date, or Stayblz's own estimate for a processor that never says. null = not known yet. */
async function dateFor(provider: PaymentProvider, row: Waiting): Promise<string | null> {
  if (provider.availableOn) return row.paymentRef ? provider.availableOn({ paymentRef: row.paymentRef }) : null;
  const { data, error } = await supabase.from("billing_settings").select("payout_delay_days").eq("id", true).maybeSingle();
  if (error || !data) return null;
  return new Date(Date.now() + Number(data.payout_delay_days) * 86_400_000).toISOString();
}

/** Asks for the dates still missing (`paymentId` = only that payment, now). One failing payment doesn't stop the rest. */
export async function askPayoutDates(limit: number, paymentId: string | null = null) {
  const provider = paymentProvider();
  const waiting = await rpc<Waiting[]>(supabase, "billing_available_claim", { p_provider: provider.name, p_test: !provider.live, p_limit: limit, p_payment: paymentId });
  const out = { dated: 0, errors: 0 };
  for (const row of waiting) {
    try {
      const at = await dateFor(provider, row);
      if (!at) continue;
      await rpc(supabase, "billing_payment_available", { p_payment: row.id, p_at: at });
      out.dated++;
    } catch (error) {
      // Asked again in 10 minutes. The kind of error only (e.g. a key without the permission), once per run.
      const e = error as { type?: unknown; code?: unknown } | null;
      if (!out.errors++) console.error(`[billing] a payout date couldn't be read: ${String(e?.type ?? "error").slice(0, 40)} ${String(e?.code ?? "").slice(0, 40)}`.trim());
    }
  }
  return out;
}

/** The day one payment can be paid out (ISO), asking the processor if it isn't known yet. Never throws. */
export async function payoutDate(paymentId: string): Promise<string | null> {
  try {
    await askPayoutDates(1, paymentId);
    const { data } = await supabase.from("billing_payments").select("available_from").eq("id", paymentId).maybeSingle();
    return (data?.available_from as string | null | undefined) ?? null;
  } catch {
    return null;
  }
}
