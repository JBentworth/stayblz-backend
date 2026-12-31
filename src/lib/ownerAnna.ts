/**
 * Owner-side Anna. A barn client can ask about their own bills, horses, and
 * nomination payments, and can open a pay link for their own invoice.
 * Another owner's data is never returned.
 */
import { supabase } from "./supabase";
import { BillingError } from "./billing/errors";
import { isPayToken, issuePayToken } from "./billing/payToken";
import { money } from "./collectionsMath";
import { nominationDues } from "./barnAssistantNominations";

type ClientRow = { id: string; stable_id: string; name: string; email: string };

export async function clientsForOwner(userId: string, _email: string) {
  const linked = await supabase.from("billing_clients").select("id,stable_id,name,email").eq("linked_user_id", userId).eq("archived", false);
  return (linked.data ?? []) as ClientRow[];
}

/** Linked owners can open bills that were saved before the invite, including imported invoices with no bill-to email. */
export async function attachLinkedClientBills(userId: string) {
  const clients = await clientsForOwner(userId, "");
  for (const client of clients) {
    await supabase
      .from("billing_invoices")
      .update({ account_id: userId })
      .eq("client_id", client.id)
      .eq("stable_id", client.stable_id)
      .is("account_id", null);
  }
}

async function payPathFor(invoice: { id: string; stable_id: string; pay_token: string | null }) {
  if (isPayToken(invoice.pay_token)) return `/pay/${invoice.pay_token}`;
  const token = await issuePayToken();
  const saved = await supabase
    .from("billing_invoices")
    .update({ pay_token: token, updated_at: new Date().toISOString() })
    .eq("id", invoice.id)
    .eq("stable_id", invoice.stable_id)
    .eq("status", "open")
    .is("pay_token", null)
    .select("pay_token")
    .maybeSingle();
  if (isPayToken(saved.data?.pay_token)) return `/pay/${saved.data.pay_token}`;
  const again = await supabase.from("billing_invoices").select("pay_token").eq("id", invoice.id).eq("stable_id", invoice.stable_id).maybeSingle();
  return isPayToken(again.data?.pay_token) ? `/pay/${again.data.pay_token}` : null;
}

async function ownScope(userId: string, email: string) {
  const clients = await clientsForOwner(userId, email);
  if (!clients.length) throw new BillingError(404, "not_found", "No barn bill is linked to this account yet.");
  const clientIds = clients.map((client) => client.id);
  const stableIds = [...new Set(clients.map((client) => client.stable_id))];
  return { clients, clientIds, stableIds };
}

export async function ownerAnnaStatus(userId: string, email: string) {
  await attachLinkedClientBills(userId);
  const scope = await ownScope(userId, email);
  return {
    name: "Anna",
    welcome: "Hi, I'm Anna. I can tell you what you owe, which horses you have a share of, and which nomination payments are due. I only see your own bills.",
    clients: scope.clients.map((client) => ({ id: client.id, name: client.name, stableId: client.stable_id })),
  };
}

export async function ownerAnnaTurn(userId: string, email: string, message: string) {
  await attachLinkedClientBills(userId);
  const scope = await ownScope(userId, email);
  const text = message.trim().toLowerCase();
  const { data: invoices } = await supabase
    .from("billing_invoices")
    .select("id,number,status,total_cents,amount_paid_cents,due_on,client_id,stable_id,pay_token")
    .in("client_id", scope.clientIds)
    .eq("status", "open")
    .limit(50);
  const open = invoices ?? [];
  if (/\b(pay|payment link)\b/.test(text)) {
    const invoice = open[0];
    if (!invoice) return { reply: "You have no open bill to pay.", payPath: null as string | null, speaker: "Anna" };
    const payPath = await payPathFor(invoice);
    return { reply: `You can pay invoice ${invoice.number} for ${money(Number(invoice.total_cents) - Number(invoice.amount_paid_cents))}.`, payPath, speaker: "Anna" };
  }
  if (/\bnominat/.test(text)) {
    const notes: string[] = [];
    for (const stableId of scope.stableIds) {
      const found = await nominationDues(userId, stableId, null);
      for (const due of found.dues) notes.push(`${due.horseName}: ${due.label}${due.amountCents != null ? ` ${money(due.amountCents)}` : ""}`);
    }
    return { reply: notes.length ? notes.join("\n") : "No nomination payment is due on your horses right now.", payPath: null, speaker: "Anna" };
  }
  if (/\bhorse/.test(text)) {
    const { data: shares } = await supabase.from("billing_horse_owners").select("horse_id,share_bps,client_id").in("client_id", scope.clientIds);
    const horseIds = [...new Set((shares ?? []).map((row) => String(row.horse_id)))];
    const horses = horseIds.length ? (await supabase.from("member_horses").select("id,inventory").in("id", horseIds)).data ?? [] : [];
    const lines = horses.map((horse) => {
      const share = (shares ?? []).find((row) => row.horse_id === horse.id);
      return `${String((horse.inventory as { horseName?: string } | null)?.horseName ?? "Horse")}: ${Number(share?.share_bps ?? 0) / 100}%`;
    });
    return { reply: lines.length ? lines.join("\n") : "No horse share is linked to your account.", payPath: null, speaker: "Anna" };
  }
  const owed = open.reduce((sum, invoice) => sum + Number(invoice.total_cents) - Number(invoice.amount_paid_cents), 0);
  const lines = open.map((invoice) => `${invoice.number}: ${money(Number(invoice.total_cents) - Number(invoice.amount_paid_cents))}`);
  return {
    reply: open.length ? `You owe ${money(owed)}.\n${lines.join("\n")}` : "You have no open barn bills.",
    payPath: null,
    speaker: "Anna",
  };
}
