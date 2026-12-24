/**
 * Owner-side Anna. A barn client can ask about their own bills, horses, and
 * nomination payments, and can open a pay link for their own invoice.
 * Another owner's data is never returned.
 */
import { supabase } from "./supabase";
import { BillingError } from "./billing/errors";
import { money } from "./collectionsMath";
import { nominationDues } from "./barnAssistantNominations";

type ClientRow = { id: string; stable_id: string; name: string; email: string };

export async function clientsForOwner(userId: string, email: string) {
  const linked = await supabase.from("billing_clients").select("id,stable_id,name,email").eq("linked_user_id", userId).eq("archived", false);
  const byEmail = email
    ? await supabase.from("billing_clients").select("id,stable_id,name,email").ilike("email", email).eq("archived", false)
    : { data: [] as ClientRow[] };
  const rows = [...(linked.data ?? []), ...(byEmail.data ?? [])] as ClientRow[];
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

async function ownScope(userId: string, email: string) {
  const clients = await clientsForOwner(userId, email);
  if (!clients.length) throw new BillingError(404, "not_found", "No barn bill is linked to this account yet.");
  const clientIds = clients.map((client) => client.id);
  const stableIds = [...new Set(clients.map((client) => client.stable_id))];
  return { clients, clientIds, stableIds };
}

export async function ownerAnnaStatus(userId: string, email: string) {
  const scope = await ownScope(userId, email);
  return {
    name: "Anna",
    welcome: "Hi, I'm Anna. I can tell you what you owe, which horses you have a share of, and which nomination payments are due. I only see your own bills.",
    clients: scope.clients.map((client) => ({ id: client.id, name: client.name, stableId: client.stable_id })),
  };
}

export async function ownerAnnaTurn(userId: string, email: string, message: string) {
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
    const payPath = invoice.pay_token ? `/pay/${invoice.pay_token}` : `/billing/invoices/${invoice.id}`;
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
