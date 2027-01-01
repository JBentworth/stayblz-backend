/**
 * Per-horse owner statement. Shows the horse photo, charges, receipts, race entries
 * and results on file, and each partner's share.
 */
import { supabase } from "./supabase";
import { BillingError } from "./billing/errors";
import { listPurseStarts } from "./barnPurseLedger";
import { listRaceRecaps } from "./barnRaceRecap";

function horseName(inventory: unknown) {
  return String((inventory as { horseName?: string } | null)?.horseName ?? "Horse");
}

function photoUrl(horseId: string, inventory: unknown) {
  const photo = (inventory as { photo?: { version?: string } | string } | null)?.photo;
  const version = typeof photo === "string" ? photo : photo && typeof photo === "object" ? String(photo.version ?? "") : "";
  return version ? `/api/inventory-photos/${horseId}/${version}` : null;
}

export async function horseStatement(stableId: string, horseId: string, clientId: string | null) {
  const { data: horse } = await supabase.from("member_horses").select("id,inventory").eq("id", horseId).eq("stable_id", stableId).maybeSingle();
  if (!horse) throw new BillingError(404, "not_found", "That horse is not in this barn.");
  const name = horseName(horse.inventory);
  const { data: owners } = await supabase.from("billing_horse_owners").select("client_id,share_bps").eq("stable_id", stableId).eq("horse_id", horseId);
  const { data: clients } = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId);
  const names = new Map((clients ?? []).map((row) => [String(row.id), String(row.name)]));
  const partners = (owners ?? []).map((row) => ({
    clientId: String(row.client_id),
    name: names.get(String(row.client_id)) ?? "Owner",
    shareBps: Number(row.share_bps),
  }));
  if (clientId && !partners.some((partner) => partner.clientId === clientId)) {
    throw new BillingError(404, "not_found", "That owner does not have a share of this horse.");
  }
  const { data: charges } = await supabase.from("billing_charges").select("id,description,amount_cents,service_on,category,status").eq("stable_id", stableId).eq("horse_id", horseId).order("service_on", { ascending: false }).limit(100);
  const chargeIds = (charges ?? []).map((row) => String(row.id));
  const receipts = chargeIds.length
    ? (await supabase.from("billing_charge_receipts").select("charge_id,file_name").eq("stable_id", stableId).in("charge_id", chargeIds)).data ?? []
    : [];
  const receiptByCharge = new Map(receipts.map((row) => [String(row.charge_id), String(row.file_name)]));
  const { data: barnInvoices } = await supabase.from("billing_invoices").select("id,number,status,client_id,total_cents,amount_paid_cents,due_on").eq("stable_id", stableId).limit(1000);
  const barnInvoiceIds = (barnInvoices ?? []).map((row) => String(row.id));
  const { data: lines } = barnInvoiceIds.length
    ? await supabase.from("billing_invoice_lines").select("invoice_id,description,amount_cents,horse_name,share_bps").in("invoice_id", barnInvoiceIds).eq("horse_name", name).limit(200)
    : { data: [] as { invoice_id: string }[] };
  const invoiceIds = new Set((lines ?? []).map((row) => String(row.invoice_id)));
  const invoices = (barnInvoices ?? []).filter((row) => invoiceIds.has(String(row.id)));
  const visibleInvoices = clientId ? invoices.filter((row) => String(row.client_id) === clientId) : invoices;
  let entries: { raceDate: string; raceNumber: number | null; track: string }[] = [];
  let results: { raceDate: string; finish: string; track: string }[] = [];
  try {
    const found = await supabase.from("formfav_entries").select("race_date,race_number,slug,horse_name").ilike("horse_name", name).limit(20);
    entries = (found.data ?? []).map((row) => ({ raceDate: String(row.race_date).slice(0, 10), raceNumber: row.race_number == null ? null : Number(row.race_number), track: String(row.slug ?? "") }));
  } catch {
    entries = [];
  }
  try {
    const profile = await supabase.from("formfav_horse_profiles").select("details").ilike("horse_name", name).limit(1).maybeSingle();
    const details = profile.data?.details as { career?: { date?: string; finish?: string; track?: string }[] } | null;
    results = (details?.career ?? []).slice(0, 12).map((row) => ({ raceDate: String(row.date ?? ""), finish: String(row.finish ?? ""), track: String(row.track ?? "") }));
  } catch {
    results = [];
  }
  const share = clientId ? partners.find((partner) => partner.clientId === clientId)?.shareBps ?? 10000 : 10000;
  const purses = await listPurseStarts(stableId, horseId).catch(() => []);
  const recaps = await listRaceRecaps(stableId, horseId).catch(() => []);
  return {
    horse: { id: horseId, name, photoUrl: photoUrl(horseId, horse.inventory) },
    partners,
    charges: (charges ?? []).map((row) => ({
      id: String(row.id),
      description: String(row.description),
      category: String(row.category),
      amountCents: Number(row.amount_cents),
      ownerCents: Math.round(Number(row.amount_cents) * share / 10000),
      serviceOn: String(row.service_on).slice(0, 10),
      status: String(row.status),
      receiptName: receiptByCharge.get(String(row.id)) ?? null,
      receiptUrl: receiptByCharge.has(String(row.id)) ? `/api/workspace/billing/pass-through/${row.id}/receipt` : null,
    })),
    invoices: visibleInvoices.map((row) => ({
      id: String(row.id),
      number: row.number,
      status: row.status,
      totalCents: Number(row.total_cents),
      paidCents: Number(row.amount_paid_cents),
      dueOn: row.due_on ? String(row.due_on).slice(0, 10) : null,
    })),
    entries,
    results,
    purses: purses.map((row) => {
      const partner = clientId
        ? (row.partners as { clientId?: string; netCents?: number }[]).find((item) => item.clientId === clientId)
        : null;
      return {
        id: row.id,
        raceDate: row.raceDate,
        track: row.track,
        earningsCents: row.earningsCents,
        trainerCents: row.trainerCents,
        stakeCents: row.stakeCents,
        netCents: partner ? Number(partner.netCents ?? 0) : row.netCents,
        creditBill: row.creditBill,
        credited: row.credited,
      };
    }),
    recaps,
  };
}
