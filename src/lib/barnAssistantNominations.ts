/**
 * Nomination payment help for Anna. Reads the signed-in owner's upcoming nomination
 * deadlines and matches them to this barn's horses and billing clients. Stayblz does
 * not pay the track from this path.
 */
import { nominationsOn } from "./features";
import { upcoming } from "./nominations";
import { supabase } from "./supabase";
import { money } from "./collectionsMath";
import { deliverClientNotice } from "./barnAssistantSend";

type Due = {
  horseName: string;
  horseId: string | null;
  raceName: string;
  label: string;
  dueOn: string | null;
  amountCents: number | null;
  paymentStatus: string | null;
  howToPay: string;
};

function fold(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export async function nominationDues(userId: string, stableId: string, horseName: string | null) {
  if (!nominationsOn()) {
    return { available: false, dues: [] as Due[], note: "The nominations calendar is off, so Anna cannot read nomination deadlines yet." };
  }
  const barnHorses = await supabase.from("member_horses").select("id,inventory,owner_horse_id").eq("stable_id", stableId).limit(500);
  const barn = (barnHorses.data ?? []).map((row) => ({
    id: String(row.id),
    name: String((row.inventory as { horseName?: string } | null)?.horseName ?? ""),
    ownerHorseId: typeof row.owner_horse_id === "string" ? row.owner_horse_id : null,
  }));
  let upcomingRows: Record<string, unknown>[] = [];
  try {
    upcomingRows = ((await upcoming(userId)).deadlines ?? []) as Record<string, unknown>[];
  } catch {
    return { available: true, dues: [] as Due[], note: "Nomination deadlines could not be read right now." };
  }
  const want = horseName ? fold(horseName) : "";
  const dues: Due[] = [];
  for (const row of upcomingRows) {
    const subject = row.subject && typeof row.subject === "object" ? (row.subject as Record<string, unknown>) : {};
    const race = row.race && typeof row.race === "object" ? (row.race as Record<string, unknown>) : {};
    const deadline = row.deadline && typeof row.deadline === "object" ? (row.deadline as Record<string, unknown>) : {};
    const name = String(subject.name || subject.label || "");
    if (want && !fold(name).includes(want) && !want.includes(fold(name))) continue;
    const paymentStatus = typeof row.paymentStatus === "string" ? row.paymentStatus : null;
    if (paymentStatus === "paid" || paymentStatus === "confirmed" || paymentStatus === "not_applicable") continue;
    const subjectHorseId = typeof subject.horseId === "string" ? subject.horseId : null;
    const barnHorse = barn.find((horse) => fold(horse.name) === fold(name) || (horse.ownerHorseId && horse.ownerHorseId === subjectHorseId));
    dues.push({
      horseName: name || "Horse",
      horseId: barnHorse?.id ?? subjectHorseId,
      raceName: String(race.name || "Nomination"),
      label: String(deadline.label || "Nomination payment"),
      dueOn: typeof deadline.dueOn === "string" ? deadline.dueOn : typeof row.date === "string" ? row.date : null,
      amountCents: typeof row.amountDueCents === "number" ? row.amountDueCents : typeof deadline.amountCents === "number" ? deadline.amountCents : null,
      paymentStatus,
      howToPay: "Open Nominations for the official payee, amount, and how to pay. Stayblz does not send that payment to the track from this reminder.",
    });
  }
  return { available: true, dues, note: dues.length ? "" : "No unpaid nomination payment is on file for that horse." };
}

export async function clientsForHorse(stableId: string, horseId: string | null) {
  if (!horseId) return [] as { clientId: string; clientName: string }[];
  const { data: owners } = await supabase.from("billing_horse_owners").select("client_id").eq("stable_id", stableId).eq("horse_id", horseId);
  const ids = [...new Set((owners ?? []).map((row) => String(row.client_id)).filter(Boolean))];
  if (!ids.length) return [];
  const { data: clients } = await supabase.from("billing_clients").select("id,name").eq("stable_id", stableId).in("id", ids);
  return (clients ?? []).map((row) => ({ clientId: String(row.id), clientName: String(row.name) }));
}

export function nominationReply(dues: Due[], horseName: string | null) {
  if (!dues.length) return horseName ? `I don't see an unpaid nomination payment for ${horseName}.` : "I don't see an unpaid nomination payment right now.";
  return dues
    .slice(0, 8)
    .map((due) => {
      const amount = due.amountCents != null ? money(due.amountCents) : "amount not on file";
      const when = due.dueOn ? `due ${due.dueOn}` : "due date not on file";
      return `${due.horseName}: ${due.label} for ${due.raceName}, ${amount}, ${when}. ${due.howToPay}`;
    })
    .join("\n");
}

export async function sendNominationReminders(input: {
  stableId: string;
  userId: string;
  dues: Due[];
}) {
  const sent: { clientId: string; delivered: boolean; note: string }[] = [];
  for (const due of input.dues) {
    const clients = await clientsForHorse(input.stableId, due.horseId);
    const amount = due.amountCents != null ? money(due.amountCents) : "the amount on the nomination form";
    const body = `Hi, a nomination payment for ${due.horseName} is coming up: ${due.label} for ${due.raceName}, ${amount}${due.dueOn ? `, due ${due.dueOn}` : ""}. Please check Nominations for the official payee and how to pay.`;
    for (const client of clients) {
      const notice = await deliverClientNotice({
        stableId: input.stableId,
        accountId: input.userId,
        clientId: client.clientId,
        subject: `Nomination payment for ${due.horseName}`,
        body,
        channel: "email",
      });
      sent.push({ clientId: client.clientId, delivered: notice.delivered, note: notice.deliveryNote });
    }
  }
  return { sent };
}
